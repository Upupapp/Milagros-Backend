import { ZodError } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { C, type CommandCaseRow, type CommandAdmissionRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { NotFoundError, type RepositoryFactory } from '../../ports/repository.ts';
import { requireCapability } from '../../plugins/auth.ts';
import { loadPerson, requireStaff } from '../access/service.ts';
import { can, canOpenSub, inScope } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import { hash } from '../damage/service.ts';
import { canonicalFamily, evacuationFamily } from '../evacuees/identity.ts';
import { activeOutsideFamily, validateState } from '../evacuees/transitions.ts';
import { isSessionRevoked } from '../identity/sessions.ts';
import { centreScope, bounded } from '../centre-readiness/basis.ts';
import { recover as recoverArrival } from '../normal-arrival/service.ts';
import { recover as recoverTransfer } from '../normal-transfer/service.ts';
import type { Waits } from '../next-person/people.ts';
import { Original as ArrivalOriginal } from '../normal-arrival/schemas.ts';
import { Original as TransferOriginal } from '../normal-transfer/schemas.ts';
import { access, guard, scoped, officeAllowed, eventAllowed } from './access.ts';
import { record, legacySync } from './cases.ts';
import { staffBundle, citizenDto, seenAt } from './media.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { type ConfirmAdmission, type AdmissionQuery, type AdmissionContext, OwnAdmission } from './admission-schemas.ts';

type ReviewReason = NonNullable<z.infer<typeof AdmissionContext>['authority']['review']>['reasons'][number];

const time = (req: FastifyRequest) => req.server.deps.clock.now().toISOString();
const fail = (message: string) => new AppError(409, 'ADMISSION_REVIEW_REQUIRED', message);
function checkMovement(state: Parameters<typeof validateState>[0]) {
  try {
    validateState(state);
  } catch (error) {
    if (error instanceof ZodError)
      throw new AppError(409, 'ADMISSION_MOVEMENT_UNAVAILABLE', 'Current physical state is malformed; retain historical proof separately');
    throw error;
  }
}
const known = (error: unknown) =>
  error instanceof NotFoundError || (error instanceof AppError && [400, 403, 404, 409, 503].includes(error.statusCode));
async function liveStaff(req: FastifyRequest, tx: RepositoryFactory) {
  req.staffCtx = undefined;
  const ctx = await requireStaff(req),
    user = await tx.repo(C.users).require(ctx.user.id),
    session = req.auth?.session;
  if (
    user.disabled_at ||
    user.token_version !== ctx.user.token_version ||
    (session && (session.expiresAt <= req.server.deps.clock.now() || (session.key && (await isSessionRevoked(tx, session.key)))))
  )
    throw new AppError(401, 'SESSION_REVOKED', 'Current authenticated staff session required');
  return ctx;
}
async function event(tx: RepositoryFactory, id: string | null) {
  if (!id) return null;
  const e = await tx.repo(C.damageEvents).require(id);
  return { id: e.id, version: e.version, label: e.name };
}
async function anchors(tx: RepositoryFactory, row: CommandCaseRow) {
  const histories = await tx
    .repo(C.commandHistory)
    .find({ where: { incident_id: row.id, action: 'response:evacuees_transported' }, limit: 3 });
  // A reopened incident's previous response is not a new trip. Multiple physical trips need a separate contract.
  return histories.map((h) => {
    if (h.snapshot.event_id && !h.event_snapshot)
      throw new AppError(
        503,
        'ADMISSION_ANCHOR_UNAVAILABLE',
        'Historical transport event snapshot unavailable; no backfill or invented event',
      );
    return {
      history_id: h.id,
      response_revision: h.snapshot.response_revision,
      people: h.snapshot.last_response!.people!,
      occurred_at: h.occurred_at,
      recorded_at: h.recorded_at,
      event: h.event_snapshot ?? null,
    };
  });
}
async function head(tx: RepositoryFactory, id: string) {
  const rows = await tx.repo(C.commandAdmissions).find({ where: { incident_id: id }, limit: 1001 });
  if (rows.length > 1000) throw fail('Admission revision limit reached');
  return rows.sort((a, b) => b.revision - a.revision)[0] ?? null;
}
type SourceContractName = 'S06-ARRIVAL-1' | 'S06-TRANSFER-1';
/**
 * A stored arrival or transfer command as a completed physical original, or null when it is a draft, reservation or
 * other step, or a stored row that no longer reads as an original (never a 500 for one old row in a list).
 */
function completed(contract: SourceContractName, command: { original: unknown }) {
  const parsed = contract === 'S06-ARRIVAL-1' ? ArrivalOriginal.safeParse(command.original) : TransferOriginal.safeParse(command.original);
  if (!parsed.success) return null;
  const original = parsed.data;
  if (
    (original.namespace === 'S06-ARRIVAL-1'
      ? original.kind !== 'arrive'
      : original.kind !== 'receive' || original.transfer_state !== 'received' || original.selection.phase !== 'receive') ||
    !original.selection ||
    !original.counter_results.length
  )
    return null;
  const selection = original.selection;
  const destination =
    'placement' in selection
      ? {
          centre_id: selection.placement.centre_id,
          room_id: selection.placement.room_id,
          centre_label: selection.centre_label,
          room_label: selection.room_label,
        }
      : selection.destination;
  return { original, selection, destination };
}
async function source(tx: RepositoryFactory, contract: SourceContractName, actor: string, uuid: string) {
  const command =
    contract === 'S06-ARRIVAL-1'
      ? await tx.repo(C.normalArrivalCommands).findOne({ actor_user_id: actor, client_uuid: uuid })
      : await tx.repo(C.normalTransferCommands).findOne({ actor_user_id: actor, client_uuid: uuid });
  if (!command) throw new AppError(404, 'ADMISSION_SOURCE_UNAVAILABLE', 'No own completed physical source');
  const done = completed(contract, command);
  if (!done) throw fail('Select a completed normal physical arrival or destination receipt, not a draft/reservation');
  const { original, selection, destination } = done;
  if (original.actor_user_id !== actor || original.client_uuid !== uuid || original.acting_person_id !== command.acting_person_id)
    throw fail('Physical original actor/reference integrity changed');
  const profile = await tx.repo(C.staffProfiles).findOne({ user_id: actor });
  if (!profile || profile.person_id !== original.acting_person_id) throw fail('Original recorder identity no longer resolves');
  return { original, selection, destination, profile };
}
async function recorderAuthority(req: FastifyRequest, tx: RepositoryFactory, row: CommandCaseRow, s: Awaited<ReturnType<typeof source>>) {
  const user = await tx.repo(C.users).require(s.profile.user_id),
    person = await loadPerson(tx, s.profile);
  if (user.disabled_at || user.kind !== 'staff' || person.id !== s.original.acting_person_id)
    throw fail('Original recorder is unavailable');
  if (
    !canOpenSub(person, 'sakuna', 'command-and-response') ||
    !can(person, 'sakuna', 'Command & response', 'View') ||
    !can(person, 'sakuna', 'Command & response', 'Respond') ||
    !inScope(person, 'sakuna', row.barangay)
  )
    throw fail('Original recorder needs current command Respond and incident scope');
  const commandAcl = await tx.repo(C.commandAccess).findOne({ person_id: person.id });
  officeAllowed(person.superAdmin ? null : (commandAcl?.office_ids ?? []), row.office_id);
  eventAllowed(person.superAdmin ? null : (commandAcl?.event_ids ?? null), row.event_id);
  const action = s.original.namespace === 'S06-ARRIVAL-1' ? 'Manage evacuation' : 'Receive evacuation';
  if (
    !canOpenSub(person, 'sakuna', 'evacuee-monitoring') ||
    !can(person, 'sakuna', 'Evacuee monitoring', 'View') ||
    !can(person, 'sakuna', 'Evacuee monitoring', action) ||
    !can(person, 'sakuna', 'Evacuee monitoring', 'View evacuee needs')
  )
    throw fail('Original recorder needs current applicable normal S06 authority');
  const acl = await tx.repo(C.evacuationAccess).findOne({ person_id: person.id });
  if (!person.superAdmin && !acl?.office_ids.includes(s.original.office_id))
    throw fail('Original recorder evacuation office assignment changed');
  if (s.original.namespace === 'S06-TRANSFER-1' && !acl?.receiving_centre_ids.includes(s.destination.centre_id))
    throw fail('Original recorder receiving-center assignment changed');
  const aggregate = await tx.repo(C.evacuationFamilies).require(s.original.aggregate_id),
    family = await evacuationFamily(tx, s.original.family_id);
  if (
    aggregate.family_id !== family.family_id ||
    aggregate.owner_user_id !== family.owner_user_id ||
    aggregate.owner_account_id !== family.owner_account_id ||
    aggregate.household_id !== family.household_id ||
    s.selection.member_ids.some((id) => !family.member_ids.includes(id))
  )
    throw fail('Canonical original membership changed');
  for (const id of new Set([
    aggregate.barangay_id,
    family.barangay_id,
    ...('family_barangay_id' in s.selection ? [s.selection.family_barangay_id] : []),
  ])) {
    const b = await tx.repo(C.barangays).require(id);
    if (!inScope(person, 'sakuna', b.name)) throw fail('Original recorder family scope changed');
  }
  const scopeContext = { user, profile: s.profile, person, actor: person, viewingAs: null };
  for (const binding of s.selection.sources) await centreScope(tx, scopeContext, binding.centre_id);
  const history = await tx.repo(C.evacuationHistory).find({ where: { aggregate_id: aggregate.id }, limit: 1001 });
  bounded(history.length, 1000);
  for (const h of history) {
    const bar = await tx.repo(C.barangays).require(h.snapshot.barangay_id);
    if (!inScope(person, 'sakuna', bar.name)) throw fail('Original recorder historical family scope changed');
  }
  const placements = 'placement' in s.selection ? [s.selection.placement] : [s.selection.source, s.selection.destination];
  await req.server.deps.evacuationAuthority.assertScope(tx, { actor_user_id: user.id, acting_person_id: person.id, placements });
  if (
    req.server.deps.evacuationAuthority.kind === 'test_only' ||
    req.server.config.SYNTHETIC_ARRIVAL ||
    req.server.config.SYNTHETIC_CHECKOUT ||
    req.server.config.EVAC_PLANNING_SYNTHETIC ||
    req.server.config.CENTRE_REVIEW_SYNTHETIC
  )
    throw fail('Normal physical-source authority is required');
  return { aggregate, family };
}
async function reviewer(req: FastifyRequest, tx: RepositoryFactory, row: CommandCaseRow) {
  await liveStaff(req, tx);
  const ctx = await access(req, tx, 'Close');
  if (ctx.viewingAs) throw new AppError(403, 'ACTUAL_MDRRMO_REVIEWER_REQUIRED', 'Use actual assigned MDRRMO reviewer');
  officeAllowed(ctx.offices, row.office_id);
  eventAllowed(ctx.events, row.event_id);
  if (!inScope(ctx.person, 'sakuna', row.barangay))
    throw new AppError(403, 'COMMAND_SCOPE_REQUIRED', 'Current original incident barangay scope required');
  const office = await tx.repo(C.offices).findOne({ key: 'mdrrmo' }),
    acl = await tx.repo(C.commandAccess).findOne({ person_id: ctx.person.id });
  if (!office || !acl?.office_ids.includes(office.id))
    throw new AppError(
      403,
      'MDRRMO_ASSIGNMENT_REQUIRED',
      'This needs a current MDRRMO assignment, administrators included. Ask for the assignment first.',
    );
  return ctx;
}
async function applicable(req: FastifyRequest, tx: RepositoryFactory, row: CommandCaseRow, link: CommandAdmissionRow) {
  const a = await anchors(tx, row);
  if (a.length !== 1 || a[0]!.history_id !== link.transport_history_id) throw fail('Exactly one current transported trip is supported');
  const h = await tx.repo(C.commandHistory).require(link.transport_history_id);
  if (hash(h) !== link.anchor_hash || row.response_revision < h.snapshot.response_revision || !row.evacuees_transported)
    throw fail('Transport history changed or incident was reopened');
  if (!isDeepStrictEqual(await event(tx, row.event_id), link.event))
    throw fail('Incident/event association changed; correct and reconfirm');
  const s = await source(tx, link.source.contract, link.source_actor_user_id, link.source.original_command_uuid);
  if (hash(s.original) !== link.source_hash) throw fail('Physical original integrity changed');
  const { family } = await recorderAuthority(req, tx, row, s),
    recorderAcl = await tx.repo(C.commandAccess).findOne({ person_id: s.original.acting_person_id });
  eventAllowed(s.profile.super_admin ? null : (recorderAcl?.event_ids ?? null), h.snapshot.event_id);
  if (
    family.fingerprint !== link.identity_fingerprint ||
    a[0]!.people !== link.member_ids.length ||
    link.member_ids.some((id) => !s.selection.member_ids.includes(id))
  )
    throw fail('Selected identity/count/source changed; correct and reconfirm');
  for (const member_id of link.member_ids) {
    const claim = await tx
      .repo(C.commandAdmissionClaims)
      .findOne({ source_key: link.source.contract + ':' + link.source_actor_user_id + ':' + link.source.original_command_uuid, member_id });
    if (!claim || claim.incident_id !== row.id || claim.transport_history_id !== link.transport_history_id)
      throw fail('Passenger attribution is unavailable');
  }
  return s;
}
async function movement(
  req: FastifyRequest,
  tx: RepositoryFactory,
  link: Pick<CommandAdmissionRow, 'aggregate_id' | 'member_ids' | 'destination_centre_id' | 'destination_room_id' | 'source'>,
) {
  const ctx = await access(req, tx);
  if (!canOpenSub(ctx.person, 'sakuna', 'evacuee-monitoring') || !can(ctx.person, 'sakuna', 'Evacuee monitoring', 'View'))
    return { availability: 'unavailable' as const, as_of: time(req), members: [] };
  const agg = await tx.repo(C.evacuationFamilies).require(link.aggregate_id),
    b = await tx.repo(C.barangays).require(agg.barangay_id),
    acl = await tx.repo(C.evacuationAccess).findOne({ person_id: ctx.person.id });
  if (!inScope(ctx.person, 'sakuna', b.name) || (!ctx.person.superAdmin && !acl?.office_ids.includes(agg.office_id)))
    return { availability: 'unavailable' as const, as_of: time(req), members: [] };
  // Do not broaden current centre visibility merely because an older linked destination was authorized.
  try {
    checkMovement(agg.state);
  } catch (e) {
    if (!known(e)) throw e;
    return { availability: 'unavailable' as const, as_of: time(req), members: [] };
  }
  const stays = link.member_ids.map((id) => agg.state.stays.find((s) => s.member_id === id));
  for (const stay of stays)
    if (stay?.placement)
      try {
        await req.server.deps.evacuationAuthority.assertScope(tx, {
          actor_user_id: ctx.user.id,
          acting_person_id: ctx.person.id,
          placements: [stay.placement],
        });
      } catch (e) {
        if (!known(e)) throw e;
        return { availability: 'unavailable' as const, as_of: time(req), members: [] };
      }
  return {
    availability: 'available' as const,
    as_of: time(req),
    members: await Promise.all(
      link.member_ids.map(async (member_id, i) => {
        const stay = stays[i],
          centre = stay?.placement ? await tx.repo(C.evacuationCentres).get(stay.placement.centre_id) : null,
          cfg = centre ? await tx.repo(C.centreConfigurations).findOne({ centre_id: centre.id }) : null;
        return {
          member_id,
          state: stay?.state ?? ('unknown' as const),
          centre_label: centre?.profile_state?.profile.name ?? null,
          room_label: cfg?.inventory.rooms.find((r) => r.id === stay?.placement?.room_id)?.name ?? null,
        };
      }),
    ),
  };
}
export async function admissionContext(req: FastifyRequest, tx: RepositoryFactory, id: string, query: z.infer<typeof AdmissionQuery>) {
  await liveStaff(req, tx);
  const { ctx, incident: row } = await scoped(req, tx, id),
    a = await anchors(tx, row),
    link = await head(tx, id),
    now = time(req);
  for (const anchor of a) eventAllowed(ctx.events, anchor.event?.id ?? null);
  let state: 'not_transported' | 'pending' | 'partial' | 'confirmed' | 'review_needed' = 'not_transported',
    reason: string | null = null;
  if (row.evacuees_transported) {
    state = link ? 'confirmed' : 'pending';
    if (a.length !== 1) {
      state = 'review_needed';
      reason = 'Exactly one immutable transported trip is supported';
    } else if (link)
      try {
        await applicable(req, tx, row, link);
      } catch (e) {
        if (!known(e)) throw e;
        state = 'review_needed';
        reason = 'Current source, identity or authority requires correction/reconfirmation';
      }
  }
  let canReview = false;
  try {
    await reviewer(req, tx, row);
    canReview = ctx.user.id !== link?.source_actor_user_id;
  } catch (e) {
    if (!known(e)) throw e;
  }
  const review = await reviewCapability(req, tx, ctx, row, link);
  const canConfirm = !ctx.viewingAs && can(ctx.person, 'sakuna', 'Command & response', 'Respond');
  let preview = null;
  let canonicalTrip: null | { reference: string; incident_id: string | null } = null;
  if ('mode' in query) {
    await access(req, tx, 'Respond');
    if (ctx.viewingAs) throw new AppError(403, 'ADMISSION_ACTUAL_RECORDER_REQUIRED', 'Use the actual physical recorder');
    if (query.source_contract === 'S06-ARRIVAL-1') await recoverArrival(req, tx, query.original_command_uuid);
    else await recoverTransfer(req, tx, query.original_command_uuid);
    const s = await source(tx, query.source_contract, ctx.user.id, query.original_command_uuid),
      { family } = await recorderAuthority(req, tx, row, s);
    const summary = {
      contract: query.source_contract,
      kind: s.original.kind as 'arrive' | 'receive',
      original_command_uuid: query.original_command_uuid,
      recorded_at: s.original.recorded_at,
      centre_label: s.destination.centre_label,
      room_label: s.destination.room_label,
      recorder_label: s.profile.display_name,
    };
    preview = {
      source: summary,
      family_id: family.family_id,
      aggregate_id: s.original.aggregate_id,
      family_reference: family.display.family_name,
      members: family.display.members
        .filter((m) => s.selection.member_ids.includes(m.member_id))
        .map((m) => ({ member_id: m.member_id, display_name: m.name })),
      current: await movement(req, tx, {
        aggregate_id: s.original.aggregate_id,
        member_ids: s.selection.member_ids,
        destination_centre_id: s.destination.centre_id,
        destination_room_id: s.destination.room_id,
        source: summary,
      }),
    };
  }
  if (preview && a.length === 1 && preview.members.length < a[0]!.people) {
    state = 'partial';
    reason = 'Physical source covers fewer than the transported manifest; split originals are unsupported';
  }
  if (preview) {
    const key = preview.source.contract + ':' + ctx.user.id + ':' + preview.source.original_command_uuid;
    for (const member of preview.members) {
      const claim = await tx.repo(C.commandAdmissionClaims).findOne({ source_key: key, member_id: member.member_id });
      if (claim && claim.incident_id !== id) {
        try {
          const target = await scoped(req, tx, claim.incident_id);
          canonicalTrip = { reference: target.incident.ref, incident_id: target.incident.id };
        } catch (e) {
          if (!known(e)) throw e;
        }
        state = 'review_needed';
        reason = 'Admission passengers already attributed; use the authorized canonical trip';
        break;
      }
    }
  }
  const reviews = link
    ? await tx.repo(C.commandAdmissionReviews).find({ where: { incident_id: id, link_revision: link.revision }, order: 'desc', limit: 1 })
    : [];
  return {
    contract: 'S03-TRANSPORT-ADMISSION-1' as const,
    mode: 'mode' in query ? ('source_preview' as const) : ('current_link' as const),
    case_version: row.version,
    checked_at: now,
    state,
    reason,
    anchors: a,
    incident_event: await event(tx, row.event_id),
    link_revision: link?.revision ?? 0,
    by_places: true as const,
    link: link
      ? {
          ...link,
          selected_count: link.member_ids.length,
          current: await movement(req, tx, link),
          mdrrmo_review: reviews[0]
            ? { by_label: reviews[0].by_label, recorded_at: reviews[0].recorded_at, link_revision: reviews[0].link_revision }
            : null,
        }
      : null,
    preview,
    authority: {
      can_confirm: canConfirm,
      confirm_reason: canConfirm
        ? null
        : 'Actual Command Respond required; source confirmation separately checks original recorder and S06 authority',
      can_mdrrmo_review: canReview,
      review_reason: canReview ? null : 'Actual Close and explicit canonical MDRRMO assignment required',
      review,
    },
    canonical_trip: canonicalTrip,
  };
}
/**
 * Sakuna live test S3.19 (25 Dec 2026): whether this person may approve the closure of this transport, and every reason
 * why not, worked out before anything is filled in, so the page can say so up front. The same checks as the approval
 * (cases.ts review: Close and scope, a closure proposal waiting, someone other than the proposer; then requireAdmission:
 * the admission the closure names, still applicable, and reviewer() with the MDRRMO assignment and someone other than
 * the recorder), listed in that order. Not covered: what the approval body itself attests (evidence, originals, response
 * revision, handoff). Null without a transport: the approval then needs none of the admission or MDRRMO checks.
 * `mdrrmo_assignment.can_assign`: this person can give the MDRRMO assignment to someone else (Access › Permissions Grant
 * and Revoke, PUT /staff/command-office-access/{personId}). A Super Admin can't hold it (SUPER_ADMIN_IMMUTABLE there),
 * so for one the code is MDRRMO_ASSIGNMENT_SUPER_ADMIN.
 */
async function reviewCapability(
  req: FastifyRequest,
  tx: RepositoryFactory,
  ctx: Awaited<ReturnType<typeof scoped>>['ctx'],
  row: CommandCaseRow,
  link: CommandAdmissionRow | null,
) {
  if (!row.evacuees_transported) return null;
  const reasons: ReviewReason[] = [];
  if (!can(ctx.person, 'sakuna', 'Command & response', 'Close')) reasons.push('MISSING_ACTION');
  if (
    (ctx.offices && !ctx.offices.includes(row.office_id)) ||
    (ctx.events && row.event_id && !ctx.events.includes(row.event_id)) ||
    !inScope(ctx.person, 'sakuna', row.barangay)
  )
    reasons.push('COMMAND_SCOPE_REQUIRED');
  if (row.phase !== 'closure_review' || !row.closure) reasons.push('CLOSURE_PROPOSAL_REQUIRED');
  if (row.closure?.proposed_by_user_id === ctx.user.id) reasons.push('INDEPENDENT_CLOSURE_REVIEW_REQUIRED');
  // S8 (26 Dec 2026): the closure says place by place where they are, so no center's check-in is needed to approve it.
  if (row.closure?.arrival_places && !row.closure.admission_revision) link = null;
  else if (!link || (row.closure && link.revision !== row.closure.admission_revision))
    reasons.push('CENTRE_ADMISSION_DEPENDENCY_UNAVAILABLE');
  else
    try {
      await applicable(req, tx, row, link);
    } catch (e) {
      if (!known(e)) throw e;
      reasons.push('ADMISSION_REVIEW_REQUIRED');
    }
  if (ctx.viewingAs) reasons.push('ACTUAL_MDRRMO_REVIEWER_REQUIRED');
  const office = await tx.repo(C.offices).findOne({ key: 'mdrrmo' }),
    acl = await tx.repo(C.commandAccess).findOne({ person_id: ctx.person.id }),
    held = !!office && !!acl?.office_ids.includes(office.id);
  if (!held) reasons.push(ctx.person.superAdmin ? 'MDRRMO_ASSIGNMENT_SUPER_ADMIN' : 'MDRRMO_ASSIGNMENT_REQUIRED');
  if (link && link.source_actor_user_id === ctx.user.id) reasons.push('INDEPENDENT_ADMISSION_REVIEW_REQUIRED');
  return {
    allowed: !reasons.length,
    reasons,
    mdrrmo_assignment: {
      held,
      office_id: office?.id ?? null,
      can_assign: !ctx.viewingAs && can(ctx.person, 'access', 'Permissions', 'Grant') && can(ctx.person, 'access', 'Permissions', 'Revoke'),
    },
  };
}
/**
 * Who approves the closure of this incident: "Close" for its office, disaster and barangay, never the one who proposed it. When
 * people were taken somewhere, the MDRRMO's own assignment too (reviewer), and not whoever recorded their arrival.
 */
export async function closureWaits(tx: RepositoryFactory, row: CommandCaseRow): Promise<Waits> {
  const acl = new Map((await tx.repo(C.commandAccess).find({})).map((a) => [a.person_id, a])),
    mdrrmo = row.evacuees_transported ? ((await tx.repo(C.offices).findOne({ key: 'mdrrmo' }))?.id ?? '') : null,
    link = row.evacuees_transported && row.closure?.admission_revision ? await head(tx, row.id) : null;
  return {
    waiting: row.phase === 'closure_review' && !!row.closure,
    needs: { item: guard.item, action: 'Close' },
    may: (p) => {
      const a = acl.get(p.id);
      return (
        canOpenSub(p, guard.tab, subSlug(guard.item)) &&
        can(p, guard.tab, guard.item, 'View') &&
        can(p, guard.tab, guard.item, 'Close') &&
        inScope(p, guard.tab, row.barangay) &&
        (p.superAdmin || !!a?.office_ids.includes(row.office_id)) &&
        (p.superAdmin || !row.event_id || !a?.event_ids || a.event_ids.includes(row.event_id)) &&
        (mdrrmo === null || !!a?.office_ids.includes(mdrrmo))
      );
    },
    did: (m) => m.user_id === row.closure?.proposed_by_user_id || m.user_id === link?.source_actor_user_id,
  };
}
const SOURCES_MAX = 50;
/**
 * Sakuna live test S3.18 (25 Dec 2026): the closure page picks the admission from the server instead of a reference kept
 * in one browser. Lists the caller's own completed arrivals and destination receipts that could support this incident's
 * single transported trip: recorded at or after the transport and not in the future, newest first, at most 50 of each
 * kind (`complete` false past that). Only the actual recorder can confirm a source (confirmAdmission), so only their own
 * are listed, and only families in their barangays. Choosing one still goes through the source preview and the
 * confirmation, which recheck everything; this read decides nothing and writes nothing.
 */
export async function admissionSources(req: FastifyRequest, tx: RepositoryFactory, id: string) {
  await liveStaff(req, tx);
  const { ctx, incident: row } = await scoped(req, tx, id, 'Respond');
  if (ctx.viewingAs)
    throw new AppError(
      403,
      'ADMISSION_ACTUAL_RECORDER_REQUIRED',
      'Return to your own account: only the person who recorded the arrival can link it.',
    );
  const a = await anchors(tx, row),
    now = time(req);
  for (const anchor of a) eventAllowed(ctx.events, anchor.event?.id ?? null);
  const out = {
    contract: 'S03-TRANSPORT-ADMISSION-1' as const,
    checked_at: now,
    transport: null as null | { history_id: string; people: number; occurred_at: string },
    items: [] as Array<{
      contract: SourceContractName;
      kind: 'arrive' | 'receive';
      original_command_uuid: string;
      reference: string;
      recorded_at: string;
      centre_label: string;
      room_label: string;
      family_reference: string;
      selected_count: number;
      usable: boolean;
      reason: 'FEWER_THAN_TRANSPORTED' | 'LINKED_TO_ANOTHER_TRIP' | 'RECORDER_CHECK_FAILED' | null;
      linked_here: boolean;
    }>,
    complete: true,
  };
  if (!row.evacuees_transported || a.length !== 1) return out;
  const trip = a[0]!;
  out.transport = { history_id: trip.history_id, people: trip.people, occurred_at: trip.occurred_at };
  const since = { field: 'created_at' as const, gte: trip.occurred_at };
  const lists = [
    {
      contract: 'S06-ARRIVAL-1' as const,
      rows: await tx
        .repo(C.normalArrivalCommands)
        .find({ where: { actor_user_id: ctx.user.id, kind: 'arrive' }, range: since, order: 'desc', limit: SOURCES_MAX + 1 }),
    },
    {
      contract: 'S06-TRANSFER-1' as const,
      rows: await tx
        .repo(C.normalTransferCommands)
        .find({ where: { actor_user_id: ctx.user.id, kind: 'receive' }, range: since, order: 'desc', limit: SOURCES_MAX + 1 }),
    },
  ];
  for (const { contract, rows } of lists) {
    if (rows.length > SOURCES_MAX) out.complete = false;
    for (const command of rows.slice(0, SOURCES_MAX)) {
      const done = completed(contract, command);
      if (!done || done.original.actor_user_id !== ctx.user.id || done.original.acting_person_id !== ctx.person.id) continue;
      const { original, selection, destination } = done;
      // The confirmation's own time rules: at or after the transport, never in the future.
      if (original.recorded_at < trip.occurred_at || original.recorded_at > now) continue;
      const aggregate = await tx.repo(C.evacuationFamilies).get(original.aggregate_id),
        family = await tx.repo(C.families).get(original.family_id);
      if (!aggregate || !family) continue;
      // Never a family outside the recorder's barangays: the evacuation record's, the family's and the selection's.
      let visible = true;
      for (const b of new Set([
        aggregate.barangay_id,
        family.barangay_id,
        ...('family_barangay_id' in selection ? [selection.family_barangay_id] : []),
      ])) {
        const named = await tx.repo(C.barangays).get(b);
        if (!named || !inScope(ctx.person, 'sakuna', named.name)) visible = false;
      }
      if (!visible) continue;
      // The confirmation's own recorder checks (permissions, evacuation office and receiving center, the family's members
      // and past barangays): an arrival they would refuse is listed as not usable.
      let checked = true;
      try {
        await recorderAuthority(req, tx, row, await source(tx, contract, ctx.user.id, original.client_uuid));
      } catch (e) {
        if (!known(e)) throw e;
        checked = false;
      }
      const key = contract + ':' + ctx.user.id + ':' + original.client_uuid;
      let here = false,
        elsewhere = false;
      for (const member_id of selection.member_ids) {
        const claim = await tx.repo(C.commandAdmissionClaims).findOne({ source_key: key, member_id });
        if (claim?.incident_id === id) here = true;
        else if (claim) elsewhere = true;
      }
      const reason = elsewhere
        ? ('LINKED_TO_ANOTHER_TRIP' as const)
        : !checked
          ? ('RECORDER_CHECK_FAILED' as const)
          : selection.member_ids.length < trip.people
            ? ('FEWER_THAN_TRANSPORTED' as const)
            : null;
      out.items.push({
        contract,
        kind: contract === 'S06-ARRIVAL-1' ? 'arrive' : 'receive',
        original_command_uuid: original.client_uuid,
        reference: (contract === 'S06-ARRIVAL-1' ? 'ARRIVAL:' : 'TRANSFER:') + original.client_uuid,
        recorded_at: original.recorded_at,
        centre_label: destination.centre_label,
        room_label: destination.room_label,
        family_reference: family.family_name,
        selected_count: selection.member_ids.length,
        usable: !reason,
        reason,
        linked_here: here,
      });
    }
  }
  out.items.sort((x, y) => y.recorded_at.localeCompare(x.recorded_at) || x.reference.localeCompare(y.reference));
  return out;
}
export async function confirmAdmission(req: FastifyRequest, tx: RepositoryFactory, id: string, b: z.infer<typeof ConfirmAdmission>) {
  await liveStaff(req, tx);
  const { ctx, incident: row } = await scoped(req, tx, id, 'Respond');
  if (ctx.viewingAs) throw new AppError(403, 'ADMISSION_ACTUAL_RECORDER_REQUIRED', 'Use actual original physical recorder');
  const digest = hash({ action: 'admission', id, body: b, acting_person_id: ctx.person.id }),
    prior = await tx.repo(C.commandCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: b.client_uuid });
  if (prior) {
    if (prior.request_hash !== digest || prior.result_kind !== 'case')
      throw new AppError(
        409,
        'IDEMPOTENCY_CONFLICT',
        'This admission request was already used for a different action. Start again from the page.',
      );
    const oldLink = await head(tx, id);
    if (!oldLink) throw fail('Admission reference unavailable');
    await recorderAuthority(req, tx, row, await source(tx, oldLink.source.contract, ctx.user.id, oldLink.source.original_command_uuid));
    markNoChange(req);
    return staffBundle(req, tx, prior.result as CommandCaseRow);
  }
  assertVersion('command_cases', row, b.expected_version);
  if (!['responding', 'closure_review'].includes(row.phase)) throw fail('Active transported response required');
  const a = await anchors(tx, row);
  if (!row.evacuees_transported || a.length !== 1 || a[0]!.history_id !== b.transport_history_id)
    throw fail('Select the single immutable transported response');
  eventAllowed(ctx.events, a[0]!.event?.id ?? null);
  const old = await head(tx, id);
  if ((old?.revision ?? 0) >= 1000 || row.public_updates.length >= 1000) throw fail('Local immutable admission/history limit reached');
  if ((old?.revision ?? 0) !== b.expected_link_revision) throw fail('Admission revision changed; reload');
  if (old && !b.correction_reason) throw fail('Correction reason and new confirmation required');
  if (
    old &&
    (old.family_id !== b.family_id ||
      old.aggregate_id !== b.aggregate_id ||
      old.source.contract !== b.source_contract ||
      old.source.original_command_uuid !== b.original_command_uuid ||
      !isDeepStrictEqual(old.member_ids, [...b.member_ids].sort()))
  )
    throw fail('Passenger/source reassignment is outside this one-trip slice; retain the prior attribution');
  const s = await source(tx, b.source_contract, ctx.user.id, b.original_command_uuid),
    { family } = await recorderAuthority(req, tx, row, s);
  if (
    s.original.acting_person_id !== ctx.person.id ||
    s.original.family_id !== b.family_id ||
    s.original.aggregate_id !== b.aggregate_id ||
    b.member_ids.some((m) => !s.selection.member_ids.includes(m)) ||
    b.member_ids.length !== a[0]!.people
  )
    throw fail('Exact unique canonical selected manifest/count must match physical source');
  if (s.original.recorded_at > time(req) || a[0]!.recorded_at > time(req))
    throw fail('Recorded physical/transport proof is future to confirmation; no backdating');
  if (s.original.recorded_at < a[0]!.occurred_at)
    throw fail('Physical original predates transport occurrence; correct the source association without backdating');
  const anchor = await tx.repo(C.commandHistory).require(b.transport_history_id);
  if (row.response_revision < anchor.snapshot.response_revision) throw fail('Transport event association changed or incident reopened');
  const source_key = b.source_contract + ':' + ctx.user.id + ':' + b.original_command_uuid;
  for (const member_id of b.member_ids) {
    const claim = await tx.repo(C.commandAdmissionClaims).findOne({ source_key, member_id });
    if (claim && (claim.incident_id !== id || claim.transport_history_id !== b.transport_history_id))
      throw fail('Admission passenger already attributed to another trip; use the canonical trip, do not count again');
    if (!claim)
      await tx
        .repo(C.commandAdmissionClaims)
        .insert({ source_key, member_id, incident_id: id, transport_history_id: b.transport_history_id });
  }
  const summary = {
    contract: b.source_contract,
    kind: s.original.kind as 'arrive' | 'receive',
    original_command_uuid: b.original_command_uuid,
    recorded_at: s.original.recorded_at,
    centre_label: s.destination.centre_label,
    room_label: s.destination.room_label,
    recorder_label: s.profile.display_name,
  };
  const now = time(req),
    link = await tx.repo(C.commandAdmissions).insert({
      incident_id: id,
      revision: (old?.revision ?? 0) + 1,
      transport_history_id: b.transport_history_id,
      anchor_hash: hash(anchor),
      family_id: b.family_id,
      aggregate_id: b.aggregate_id,
      member_ids: [...b.member_ids].sort(),
      identity_fingerprint: family.fingerprint,
      source: summary,
      source_actor_user_id: ctx.user.id,
      source_acting_person_id: ctx.person.id,
      source_hash: hash(s.original),
      source_centre_ids: [...new Set(s.selection.sources.map((x) => x.centre_id))],
      destination_centre_id: s.destination.centre_id,
      destination_room_id: s.destination.room_id,
      office_id: s.original.office_id,
      family_reference: family.display.family_name,
      members: family.display.members
        .filter((m) => b.member_ids.includes(m.member_id))
        .map((m) => ({ member_id: m.member_id, display_name: m.name })),
      event: await event(tx, row.event_id),
      event_association_source: b.event_association_source,
      confirmed_by_label: ctx.person.name,
      confirmed_at: now,
      supersedes_revision: old?.revision ?? null,
      correction_reason: old ? b.correction_reason : null,
    });
  const saved = await tx.repo(C.commandCases).update(
    id,
    {
      phase: 'responding',
      closure: null,
      public_updates: [
        ...row.public_updates,
        {
          phase: 'responding',
          message: 'Recorded admission association confirmed; closure review remains separate',
          occurred_at: now,
          recorded_at: now,
        },
      ],
    },
    row.version,
  );
  await record(req, tx, saved, 'admission.confirm', b.event_association_source, ctx);
  await legacySync(req, tx, saved, 'Admission association recorded');
  await appendAudit(tx, req, {
    action: 'command.admission',
    entity: 'command_incident',
    entity_id: id,
    after: { link_id: link.id, revision: link.revision, selected_count: link.member_ids.length },
  });
  // Resident case update (P1-MDR-01): only a real phase change (closure_review → responding); the command notices are on by owner ruling of 18 Nov 2026 (case-notice-rulings.ts).
  if (saved.owner_user_id && saved.phase !== row.phase)
    await req.server.deps.events.emit(
      tx,
      {
        type: 'command.phase_changed',
        entity: 'incident',
        entity_id: saved.id,
        payload: { user_id: saved.owner_user_id, ref: saved.ref, phase: saved.phase, previous_phase: row.phase, action: 'admission' },
      },
      { actor_user_id: ctx.user.id, request_id: req.id },
    );
  await tx
    .repo(C.commandCommands)
    .insert({ actor_user_id: ctx.user.id, client_uuid: b.client_uuid, request_hash: digest, result_kind: 'case', result: saved });
  return staffBundle(req, tx, saved);
}
export async function assertCurrentAdmissionReviewer(req: FastifyRequest, tx: RepositoryFactory, row: CommandCaseRow) {
  await reviewer(req, tx, row);
}
export async function requireAdmission(
  req: FastifyRequest,
  tx: RepositoryFactory,
  row: CommandCaseRow,
  expected: number | undefined,
  review = false,
) {
  await liveStaff(req, tx);
  const caller = await scoped(req, tx, row.id, review ? 'Close' : 'Respond');
  const link = await head(tx, row.id);
  if (!link || !expected || link.revision !== expected)
    throw new AppError(409, 'CENTRE_ADMISSION_DEPENDENCY_UNAVAILABLE', 'Current complete confirmed admission revision required');
  const transport = await tx.repo(C.commandHistory).require(link.transport_history_id);
  eventAllowed(caller.ctx.events, transport.snapshot.event_id);
  await applicable(req, tx, row, link);
  if (review) {
    const ctx = await reviewer(req, tx, row);
    if (ctx.user.id === link.source_actor_user_id)
      throw new AppError(403, 'INDEPENDENT_ADMISSION_REVIEW_REQUIRED', 'MDRRMO reviewer must differ from original recorder');
    await tx.repo(C.commandAdmissionReviews).insert({
      incident_id: row.id,
      link_revision: link.revision,
      by_label: ctx.person.name,
      actor_user_id: ctx.user.id,
      recorded_at: time(req),
    });
  }
  return link.revision;
}
export async function ownAdmission(req: FastifyRequest, tx: RepositoryFactory, row: CommandCaseRow) {
  const now = time(req),
    who = await requireCapability(req, 'sakuna_incident');
  if (row.owner_user_id !== who.user.id) throw new AppError(403, 'INCIDENT_NOT_OWNED', 'Only own report');
  const currentUser = await tx.repo(C.users).require(who.user.id),
    session = req.auth?.session;
  if (
    currentUser.disabled_at ||
    currentUser.token_version !== who.user.token_version ||
    (session && (session.expiresAt <= req.server.deps.clock.now() || (session.key && (await isSessionRevoked(tx, session.key)))))
  )
    throw new AppError(401, 'SESSION_REVOKED', 'Current own session required');
  const link = await head(tx, row.id);
  const seen_at = await seenAt(tx, row);
  let valid = false;
  if (link)
    try {
      await applicable(req, tx, row, link);
      valid = true;
    } catch (e) {
      if (!known(e)) throw e;
    }
  const byPlaces = row.phase === 'closed' && !!row.closure?.arrival_places && !row.closure.admission_revision;
  const movement: z.infer<typeof OwnAdmission>['movement'] = { availability: 'unavailable', as_of: now, counts: null };
  if (link && valid)
    try {
      const agg = await tx.repo(C.evacuationFamilies).require(link.aggregate_id),
        family = await canonicalFamily(tx, link.family_id);
      if (
        family.owner_user_id === who.user.id &&
        family.owner_account_id === who.account.id &&
        agg.owner_user_id === who.user.id &&
        agg.owner_account_id === who.account.id &&
        agg.family_id === family.family_id &&
        agg.household_id === family.household_id &&
        link.member_ids.every((id) => family.member_ids.includes(id))
      ) {
        checkMovement(agg.state);
        if (activeOutsideFamily(agg.state, family.family_id, family.member_ids))
          throw new AppError(
            409,
            'ADMISSION_MOVEMENT_UNAVAILABLE',
            'The selected movement changed. Reload the case and choose the movement again.',
          );
        const counts = { present: 0, in_transit: 0, departed: 0, unrecorded: 0 };
        for (const id of link.member_ids) {
          const stay = agg.state.stays.find((s) => s.member_id === id);
          counts[stay?.state ?? 'unrecorded']++;
        }
        return {
          ...citizenDto(row),
          seen_at,
          admission: OwnAdmission.parse({
            contract: 'S03-OWN-ADMISSION-1',
            state: 'confirmed',
            as_of: now,
            historical: {
              selected_count: link.member_ids.length,
              physical_kind: link.source.kind === 'arrive' ? 'arrival' : 'transfer_receipt',
              physical_recorded_at: link.source.recorded_at,
              confirmed_at: link.confirmed_at,
            },
            movement: { availability: 'available', as_of: now, counts },
          }),
        };
      }
    } catch (e) {
      if (!known(e)) throw e;
    }
  return {
    ...citizenDto(row),
    seen_at,
    admission: OwnAdmission.parse({
      contract: 'S03-OWN-ADMISSION-1',
      // S8: closed with the places they were taken to: no center's check-in is waited for any more.
      state: byPlaces ? 'not_linked' : link ? (valid ? 'confirmed' : 'review_needed') : row.evacuees_transported ? 'pending' : 'not_linked',
      as_of: now,
      historical:
        link && valid
          ? {
              selected_count: link.member_ids.length,
              physical_kind: link.source.kind === 'arrive' ? 'arrival' : 'transfer_receipt',
              physical_recorded_at: link.source.recorded_at,
              confirmed_at: link.confirmed_at,
            }
          : null,
      movement,
    }),
  };
}
