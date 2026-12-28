import { requireAdmission, assertCurrentAdmissionReviewer, closureWaits } from './admission.ts';
import { isDeepStrictEqual } from 'node:util';
import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { C, type CommandCaseRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { requireCapability } from '../../plugins/auth.ts';
import { assertInScope } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { hash } from '../damage/service.ts';
import { tellNext } from '../next-person/people.ts';
import { COMMAND_NEEDS_DETAILS, COMMAND_TEAM_CALLED_BACK } from '../notifications/case-notices.ts';
import { access, officeAllowed, eventAllowed, scoped } from './access.ts';
import { attachStage, evidence, staffBundle, citizenDto, reviewOutcome } from './media.ts';
import { allocate, canonicalPerson, release } from './resources.ts';
import type {
  Create,
  StaffCreate,
  ReportFieldsType,
  Verify,
  Edit,
  Dispatch,
  Response,
  ProposeClosure,
  Review,
  LinkDisaster,
} from './schemas.ts';
import { displayName } from '../../lib/format-name.ts';

const normalizeReport = (data: ReportFieldsType): ReportFieldsType => ({
  ...data,
  location: { ...data.location, observed_at: data.location.observed_at ? new Date(data.location.observed_at).toISOString() : null },
});
/** The place the app writes when the resident gave none and sent the phone's position (incident_report_screen.dart). */
const PHONE_ONLY_PLACE = /(^|: )(Resident-confirmed device location|Phone's location|Phone's last known location)$/;
/** The app's own words for an SOS sent without any position. */
const NO_PLACE = 'Exact place not known';
/**
 * A resident's report or SOS is never refused over the phone's position (25 Dec 2026). Its schema already made null every
 * part that can't be read. Here a time ahead of the server, from a phone clock that runs fast, becomes the moment the
 * server received it, and a position without both coordinates and a time is left out: the mode is then `unavailable`,
 * which staff read as "phone location unavailable" (`lost`). What staff send themselves is still checked
 * (validateReport), so a slip is corrected on the form.
 */
function residentPosition(req: FastifyRequest, data: ReportFieldsType): { data: ReportFieldsType; lost: boolean } {
  const now = req.server.deps.clock.now(),
    l = data.location,
    observed_at = l.observed_at && Date.parse(l.observed_at) > now.getTime() ? now.toISOString() : l.observed_at,
    paired = l.lat !== null && l.lng !== null;
  if (l.mode !== 'device_approximate') {
    const kept = l.mode === 'manual' && paired ? { lat: l.lat, lng: l.lng } : { lat: null, lng: null };
    return { data: { ...data, location: { ...l, ...kept, accuracy_m: null, observed_at } }, lost: false };
  }
  if (paired && observed_at) return { data: { ...data, location: { ...l, observed_at } }, lost: false };
  const phoneOnly = PHONE_ONLY_PLACE.test(l.description);
  if (phoneOnly && data.type !== 'sos')
    throw new AppError(
      400,
      'REPORT_PLACE_REQUIRED',
      'Your phone’s position could not be read. Add the place or a landmark, then send the report again.',
      { field: 'location', reason: 'PHONE_POSITION_UNUSABLE' },
    );
  const description = phoneOnly ? l.description.replace(PHONE_ONLY_PLACE, `$1${NO_PLACE}`) : l.description;
  const location = { mode: 'unavailable' as const, description, lat: null, lng: null, accuracy_m: null, observed_at: null };
  return { data: { ...data, location }, lost: true };
}
/** `saved`: the report's place before an edit. A phone position saved without its accuracy can be sent back so. */
export function validateReport(req: FastifyRequest, data: ReportFieldsType, saved?: ReportFieldsType['location']) {
  const l = data.location,
    noAccuracy = saved?.mode === 'device_approximate' && saved.accuracy_m === null;
  if ((l.lat === null) !== (l.lng === null)) throw new AppError(400, 'LOCATION_COORDINATE_PAIR', 'Supply both coordinates or neither');
  if (l.observed_at && Date.parse(l.observed_at) > req.server.deps.clock.now().getTime())
    throw new AppError(400, 'LOCATION_FUTURE', 'Location observation cannot be future dated');
  if (l.mode === 'device_approximate' && (l.lat === null || (l.accuracy_m === null && !noAccuracy) || !l.observed_at))
    throw new AppError(400, 'DEVICE_LOCATION_EVIDENCE', 'Approximate device location needs coordinates, accuracy and observation time');
  if (l.mode !== 'device_approximate' && l.accuracy_m !== null)
    throw new AppError(400, 'MANUAL_LOCATION_NOT_GPS', 'Manual/failed location is not a device-accuracy confirmation');
  if (['denied', 'unavailable'].includes(l.mode) && (l.lat !== null || l.lng !== null))
    throw new AppError(400, 'LOCATION_STATE_MISMATCH', 'Denied/unavailable location must not retain claimed device coordinates');
  if (
    data.relation.kind === 'none'
      ? !!data.relation.reported_id || !!data.relation.source
      : !data.relation.reported_id || !data.relation.source
  )
    throw new AppError(400, 'REPORTED_RELATION_SOURCE', 'Reference and source must match the reported-only relation choice');
}
const dependencies = { centre_admission: 'unavailable' as const, relief: 'unavailable' as const, alerts: 'unavailable' as const };
export async function record(
  req: FastifyRequest,
  tx: RepositoryFactory,
  row: CommandCaseRow,
  action: string,
  source: string,
  actor: { user: { id: string }; person?: { id: string } },
  occurredAt?: string,
) {
  const now = req.server.deps.clock.now().toISOString();
  const event = row.event_id ? await tx.repo(C.damageEvents).require(row.event_id) : null;
  await tx.repo(C.commandHistory).insert({
    event_snapshot: event ? { id: event.id, version: event.version, label: event.name } : null,
    incident_id: row.id,
    action,
    source,
    actor_user_id: actor.user.id,
    acting_person_id: actor.person?.id ?? actor.user.id,
    occurred_at: occurredAt ?? now,
    recorded_at: now,
    snapshot: row,
  });
}
export async function legacySync(req: FastifyRequest, tx: RepositoryFactory, row: CommandCaseRow, publicMessage: string) {
  const base = await tx.repo(C.incidents).require(row.id);
  const status =
    row.phase === 'closed' || row.phase === 'legacy_closed'
      ? 'Closed'
      : row.verified_revision === row.content_revision || ['dispatched', 'responding', 'closure_review'].includes(row.phase)
        ? 'Acknowledged'
        : 'New';
  const at = req.server.deps.clock.now().toISOString();
  await tx
    .repo(C.incidents)
    .update(
      base.id,
      { status, command_managed: true, history: [...base.history, { status, by: 'Command service', at, remarks: publicMessage || null }] },
      base.version,
    );
}
export function createCase(
  req: FastifyRequest,
  tx: RepositoryFactory,
  body: z.infer<typeof StaffCreate>,
  staff: true,
): Promise<Awaited<ReturnType<typeof staffBundle>>>;
export function createCase(
  req: FastifyRequest,
  tx: RepositoryFactory,
  body: z.infer<typeof Create>,
  staff?: false,
): Promise<ReturnType<typeof citizenDto>>;
export async function createCase(
  req: FastifyRequest,
  tx: RepositoryFactory,
  body: z.infer<typeof Create> | z.infer<typeof StaffCreate>,
  staff = false,
) {
  const user = staff ? (await access(req, tx, 'Edit')).user : (await requireCapability(req, 'sakuna_incident')).user;
  const ctx = staff ? await access(req, tx, 'Edit') : null;
  const account = staff ? null : (await requireCapability(req, 'sakuna_incident')).account;
  const sent = normalizeReport(body.data),
    { data, lost } = staff ? { data: sent, lost: false } : residentPosition(req, sent);
  validateReport(req, data, staff ? undefined : data.location);
  const input = body as z.infer<typeof StaffCreate>;
  const office = staff ? await tx.repo(C.offices).require(input.office_id) : await tx.repo(C.offices).findOne({ key: 'mdrrmo' });
  if (!office)
    throw new AppError(409, 'COMMAND_INTAKE_OFFICE_UNAVAILABLE', 'The MDRRMO office is not set up yet. Ask an administrator to set it up.');
  const barangay = await tx.repo(C.barangays).require(body.barangay_id ?? account!.barangay_id);
  if (ctx) {
    officeAllowed(ctx.offices, office.id);
    eventAllowed(ctx.events, body.event_id);
    assertInScope(ctx.person, 'sakuna', barangay.name);
  }
  if (body.event_id) await tx.repo(C.damageEvents).require(body.event_id);
  // Of what was sent, not of what was put in its place: the app sending the same report again must match the first one.
  const digest = hash({
    action: staff ? 'staff_create' : 'citizen_create',
    body: { ...body, data: sent },
    acting_person_id: ctx?.person.id ?? user.id,
  });
  const prior = await tx.repo(C.commandCommands).findOne({ actor_user_id: user.id, client_uuid: body.client_uuid });
  if (prior) {
    if (prior.request_hash !== digest || prior.result_kind !== 'case')
      throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This intake was already sent with different details. Start a new intake.');
    const saved = prior.result as CommandCaseRow;
    if (staff) await scoped(req, tx, saved.id);
    else if (saved.owner_user_id !== user.id) throw new AppError(403, 'INCIDENT_NOT_OWNED', 'Report is not owned');
    markNoChange(req);
    return staff ? staffBundle(req, tx, saved) : citizenDto(saved);
  }
  if (await tx.repo(C.incidents).findOne({ user_id: user.id, client_uuid: body.client_uuid }))
    throw new AppError(
      409,
      'INTAKE_UUID_ALREADY_USED',
      'This intake was already recorded as an older-app report. Adopt that report instead of making a duplicate.',
    );
  const ref = await req.server.deps.refs.next('IR');
  const now = req.server.deps.clock.now().toISOString();
  const reporter = staff ? input.reporter : displayName(account!);
  const incident = await tx.repo(C.incidents).insert({
    ref,
    client_uuid: body.client_uuid,
    user_id: user.id,
    account_id: account?.id ?? '',
    reporter_name: reporter,
    reporter_mobile: account?.mobile ?? null,
    type_key: data.type,
    type: data.type,
    title: data.title,
    severity:
      data.reported_urgency === 'unknown'
        ? null
        : data.reported_urgency === 'moderate'
          ? 'medium'
          : data.reported_urgency === 'critical'
            ? 'high'
            : data.reported_urgency,
    barangay: barangay.name,
    sitio: data.location.description,
    description: data.description,
    lat: data.location.lat,
    lng: data.location.lng,
    photo_file_id: null,
    status: 'New',
    source: staff ? 'Staff intake' : 'Mobile App',
    command_managed: true,
    history: [{ status: 'New', by: 'Reporter', at: now, remarks: null }],
  });
  let saved = await tx.repo(C.commandCases).insert({
    id: incident.id,
    incident_id: incident.id,
    ref,
    owner_user_id: staff ? null : user.id,
    office_id: office.id,
    barangay_id: barangay.id,
    barangay: barangay.name,
    event_id: body.event_id,
    intake: data,
    assessment: data,
    reporter,
    intake_source: staff ? input.source : 'citizen',
    phase: 'received',
    legacy_origin: null,
    content_revision: 1,
    verified_revision: null,
    triage: null,
    response_revision: 0,
    response_evidence_ids: [],
    last_response: null,
    evacuees_transported: false,
    active_assignment_id: null,
    current_handoff_id: null,
    receiving_status: 'not_requested',
    closure: null,
    retained_evidence_ids: [],
    public_updates: [
      { phase: 'received', message: 'Report received by the server; staff review pending', occurred_at: now, recorded_at: now },
    ],
  });
  const retained = await attachStage(req, tx, saved, data.evidence_ids, user.id, !staff);
  // Initial retained references belong to the same creation revision, not a second user edit.
  if (retained.length) saved = await tx.repo(C.commandCases).update(saved.id, { retained_evidence_ids: retained }, saved.version);
  const source = lost ? 'Canonical intake; the phone sent a position that could not be used' : 'Canonical intake';
  await record(req, tx, saved, 'create', source, ctx ?? { user });
  if (staff) await appendAudit(tx, req, { action: 'command.intake', entity: 'command_incident', entity_id: saved.id, after: saved });
  await tx
    .repo(C.commandCommands)
    .insert({ actor_user_id: user.id, client_uuid: body.client_uuid, request_hash: digest, result_kind: 'case', result: saved });
  if (!staff)
    await req.server.deps.events.emit(
      tx,
      {
        type: 'incident.reported',
        entity: 'incident',
        entity_id: saved.id,
        payload: { user_id: user.id, ref, barangay: barangay.name, type: data.type },
      },
      { actor_user_id: user.id, request_id: req.id },
    );
  return staff ? staffBundle(req, tx, saved) : citizenDto(saved);
}
/**
 * E2E 10 Dec 2026: the tracking line for a review that found the report not actionable or a duplicate, when staff wrote
 * none (the triage has no message for the resident). It replaces the stock "Staff review pending".
 */
const REVIEW_OUTCOME_LINE: Record<NonNullable<ReturnType<typeof reviewOutcome>>, string> = {
  // Sakuna test matrix (23 Dec 2026): in the resident's words, not the office's ("not actionable").
  not_actionable: 'Staff reviewed your report. The office will not send a team for it.',
  duplicate: 'Staff reviewed your report. It is the same as another report, which the office is handling.',
};
/** Whether responders were already recorded as arrived for the current dispatch (any update since the last one at Assigned). */
function arrivedSinceDispatch(row: CommandCaseRow): boolean {
  return sinceDispatch(row, 'arrived');
}
/** Whether a responder update of this kind was already recorded for the current dispatch. */
function sinceDispatch(row: CommandCaseRow, kind: z.infer<typeof Response>['action']): boolean {
  const updates = row.public_updates;
  return updates.slice(updates.findLastIndex((u) => u.phase === 'dispatched') + 1).some((u) => u.kind === kind);
}
type Mutation =
  | z.infer<typeof Edit>
  | z.infer<typeof LinkDisaster>
  | z.infer<typeof Verify>
  | z.infer<typeof Dispatch>
  | z.infer<typeof Response>
  | z.infer<typeof ProposeClosure>
  | z.infer<typeof Review>
  | { client_uuid: string; expected_version: number; reason: string; resource_versions: Record<string, number> };
export async function mutate(
  req: FastifyRequest,
  tx: RepositoryFactory,
  id: string,
  action: 'edit' | 'link' | 'verify' | 'dispatch' | 'cancel' | 'response' | 'closure' | 'review',
  body: Mutation,
) {
  const required = {
    edit: 'Edit',
    link: 'Edit',
    verify: 'Verify',
    dispatch: 'Dispatch',
    cancel: 'Dispatch',
    response: 'Respond',
    closure: 'Respond',
    review: 'Close',
  }[action];
  const { ctx, incident: row } = await scoped(req, tx, id, required);
  const digest = hash({ action, id, body, acting_person_id: ctx.person.id });
  const prior = await tx.repo(C.commandCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid });
  if (prior) {
    if (prior.request_hash !== digest || prior.result_kind !== 'case')
      throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for a different action. Start again from the page.');
    if (
      action === 'review' &&
      (body as z.infer<typeof Review>).decision === 'approve' &&
      ((prior.result as CommandCaseRow).closure?.admission_revision || (prior.result as CommandCaseRow).closure?.arrival_places)
    )
      await assertCurrentAdmissionReviewer(req, tx, prior.result as CommandCaseRow);
    markNoChange(req);
    return staffBundle(req, tx, prior.result as CommandCaseRow);
  }
  assertVersion('command_cases', row, body.expected_version, row.ref);
  if (row.public_updates.length >= 1000)
    throw new AppError(409, 'COMMAND_LOCAL_HISTORY_LIMIT', 'Local incident command limit reached; no history is silently truncated');
  const next = structuredClone(row);
  const now = req.server.deps.clock.now().toISOString();
  let source = action as string;
  let occurred = now;
  let publicMessage = 'public_message' in body ? body.public_message : '';
  // BE-22: the message staff wrote for the resident themselves (not a default line), for the Processing notice.
  const typed = ('public_message' in body ? body.public_message : '').trim();
  if (action === 'edit') {
    if (!['received', 'validated'].includes(row.phase))
      throw new AppError(409, 'INCIDENT_CONTENT_LOCKED', 'Cancel/reopen the appropriate workflow before changing reviewed content');
    const b = body as z.infer<typeof Edit>;
    next.assessment = normalizeReport(b.data);
    validateReport(req, next.assessment, row.assessment.location);
    source = b.reason;
    if (b.event_id !== undefined) {
      eventAllowed(ctx.events, b.event_id);
      if (b.event_id) await tx.repo(C.damageEvents).require(b.event_id);
      next.event_id = b.event_id;
    }
    // Sakuna step 6 (Kim, 20 Nov 2026): only a change to the report itself re-opens review; a disaster link does not.
    if (!isDeepStrictEqual(next.assessment, row.assessment)) {
      next.content_revision++;
      next.verified_revision = null;
      next.triage = null;
      next.phase = 'received';
    }
    next.retained_evidence_ids = await attachStage(req, tx, next, next.assessment.evidence_ids, ctx.user.id);
  } else if (action === 'link') {
    // Sakuna step 6: the disaster a report belongs to, set or cleared at any phase; triage, response and closure stay.
    const b = body as z.infer<typeof LinkDisaster>;
    if (b.event_id) {
      eventAllowed(ctx.events, b.event_id);
      await tx.repo(C.damageEvents).require(b.event_id);
    }
    next.event_id = b.event_id;
    source = b.reason.trim() || (b.event_id ? 'Linked to a disaster' : 'Unlinked from its disaster');
  } else if (action === 'verify') {
    if (!['received', 'validated'].includes(row.phase))
      throw new AppError(409, 'INVALID_COMMAND_PHASE', 'Only received/validated content can be triaged');
    const b = (body as z.infer<typeof Verify>).triage;
    if (new Set(b.requirements.map((n) => `${n.capability}:${n.unit}`)).size !== b.requirements.length)
      throw new AppError(400, 'DUPLICATE_CAPABILITY_REQUIREMENT', 'Reviewed capability/unit pairs must be unique');
    if (!b.duplicates_checked)
      throw new AppError(400, 'DUPLICATE_REVIEW_REQUIRED', 'Confirm duplicates were checked before recording triage', [
        { path: '/triage/duplicates_checked', message: 'Confirm duplicates were checked' },
      ]);
    if (b.decision === 'validate') {
      // details use the validation shape ({path,message}) so clients can point at each missing review item.
      const missing = [
        !b.location_reviewed && { path: '/triage/location_reviewed', message: 'Confirm the location was reviewed' },
        !b.source_checked && { path: '/triage/source_checked', message: 'Confirm the source was checked' },
        !b.needs_reviewed && { path: '/triage/needs_reviewed', message: 'Confirm the needs were reviewed' },
        b.severity === 'unknown' && { path: '/triage/severity', message: 'Choose a severity other than unknown' },
        !b.requirements.length && { path: '/triage/requirements', message: 'Add at least one capability requirement' },
      ].filter((x): x is { path: string; message: string } => !!x);
      if (missing.length)
        throw new AppError(
          400,
          'TRIAGE_EVIDENCE_REQUIRED',
          `Before validating: ${missing.map((m) => m.message.charAt(0).toLowerCase() + m.message.slice(1)).join('; ')}`,
          missing,
        );
    }
    if (b.decision === 'duplicate') {
      if (!b.duplicate_of || b.duplicate_of === row.id)
        throw new AppError(400, 'INVALID_DUPLICATE_REFERENCE', 'Choose a different incident that you can open.');
      let target = b.duplicate_of;
      const seen = new Set([row.id]);
      for (let n = 0; n < 32; n++) {
        if (seen.has(target)) throw new AppError(409, 'DUPLICATE_CYCLE', 'Duplicate references cannot cycle');
        seen.add(target);
        const other = (await scoped(req, tx, target)).incident;
        if (row.event_id && other.event_id && row.event_id !== other.event_id)
          throw new AppError(400, 'DUPLICATE_EVENT_MISMATCH', 'Explicit different events cannot be merged');
        if (!other.triage?.duplicate_of) break;
        target = other.triage.duplicate_of;
        if (n === 31) throw new AppError(409, 'DUPLICATE_CHAIN_LIMIT', 'Duplicate chain exceeds bounded review');
      }
    } else if (b.duplicate_of) throw new AppError(400, 'DUPLICATE_REFERENCE_STATE', 'Clear duplicate reference for this decision');
    next.triage = { ...b, actor_user_id: ctx.user.id, acting_person_id: ctx.person.id, recorded_at: now };
    next.phase = b.decision === 'validate' ? 'validated' : 'received';
    next.verified_revision = b.decision === 'validate' ? row.content_revision : null;
    source = b.source;
  } else if (action === 'dispatch') {
    const assignment = await allocate(req, tx, row, body as z.infer<typeof Dispatch>);
    next.active_assignment_id = assignment.id;
    next.phase = 'dispatched';
    // S2.39: a unit sent outside its barangays keeps the reason in the incident's history too.
    if (assignment.outside_area?.length)
      source = 'Sent outside its usual barangays: ' + assignment.outside_area.map((o) => o.reason).join('; ');
  } else if (action === 'cancel') {
    const b = body as { reason: string; resource_versions: Record<string, number> };
    if (row.phase !== 'dispatched' || row.response_revision)
      throw new AppError(409, 'CANCEL_NOT_PERMITTED', 'Only an unstarted dispatch can be cancelled; response needs a reviewed closure');
    await release(req, tx, row, b.reason, b.resource_versions);
    next.active_assignment_id = null;
    next.phase = 'validated';
    source = b.reason;
  } else if (action === 'response') {
    if (!['dispatched', 'responding'].includes(row.phase))
      throw new AppError(409, 'RESPONSE_NOT_DISPATCHED', 'An active dispatch is required for a response action');
    const b = body as z.infer<typeof Response>;
    occurred = new Date(b.occurred_at).toISOString();
    source = b.notes;
    if (occurred > now || occurred < row.created_at || (row.last_response && occurred < row.last_response.occurred_at))
      throw new AppError(400, 'INVALID_RESPONSE_TIME', 'Occurred time must be nonfuture, after intake and chronological');
    if (b.action === 'evacuees_transported' && (b.people === null || b.people < 1))
      throw new AppError(400, 'TRANSPORT_PEOPLE_REQUIRED', 'Transport needs an explicit positive evacuee count');
    next.retained_evidence_ids = await attachStage(req, tx, row, b.evidence_ids, ctx.user.id);
    next.response_evidence_ids = b.evidence_ids;
    next.last_response = { action: b.action, people: b.people, notes: b.notes, occurred_at: occurred };
    next.response_revision++;
    next.phase = 'responding';
    if (row.receiving_status !== 'not_requested') next.receiving_status = 'review_needed';
    if (b.action === 'evacuees_transported') next.evacuees_transported = true;
  } else if (action === 'closure') {
    const b = (body as z.infer<typeof ProposeClosure>).closure;
    const exceptionPath = row.phase === 'received' && ['duplicate', 'not_actionable'].includes(row.triage?.decision ?? '');
    if (row.phase !== 'responding' && !exceptionPath)
      throw new AppError(
        409,
        'RESPONSE_REQUIRED',
        'Record response, or reviewed duplicate/not-actionable exception, before closure proposal',
      );
    if (b.people === null) throw new AppError(400, 'CLOSURE_COUNT_REQUIRED', 'Record assisted people, including explicit zero');
    if ((exceptionPath || (!b.evidence_ids.length && !row.response_evidence_ids.length)) && !b.exception)
      throw new AppError(400, 'CLOSURE_EVIDENCE_REQUIRED', 'Provide response originals or an explicit justified exception');
    const expected = (body as z.infer<typeof ProposeClosure>).expected_admission_revision;
    // S8 (26 Dec 2026): one center's check-in of everyone, or a line for each place they were taken to.
    const byPlaces = row.evacuees_transported && !expected && !!b.arrival_places;
    const admissionRevision = row.evacuees_transported && !byPlaces ? await requireAdmission(req, tx, row, expected) : undefined;
    if (row.receiving_status !== 'not_requested' && !b.handoff_required)
      throw new AppError(
        409,
        'RECEIVING_HANDOFF_APPLICABLE',
        'Requested receiving coordination requires current acknowledgment; it cannot be waived by a checkbox',
      );
    if (b.handoff_required) await validHandoff(tx, row);
    else if (!b.no_handoff_reason) throw new AppError(400, 'NO_HANDOFF_REASON_REQUIRED', 'Explain why receiving handoff does not apply');
    if (b.outcome === 'unable_to_complete') {
      if (!b.followup || !b.followup_owner_person_id)
        throw new AppError(400, 'FOLLOWUP_OWNER_REQUIRED', 'Unresolved response needs an accountable follow-up');
      const owner = await canonicalPerson(tx, b.followup_owner_person_id);
      const acl = await tx.repo(C.commandAccess).findOne({ person_id: owner.person_id });
      if (
        (!owner.super_admin && !acl?.office_ids.includes(row.office_id)) ||
        (owner.scope !== 'lgu' && !owner.scope.includes(row.barangay))
      )
        throw new AppError(400, 'FOLLOWUP_OWNER_OUT_OF_SCOPE', 'Follow-up owner must be assigned to this command office and barangay');
      if (!owner.super_admin) eventAllowed(acl?.event_ids ?? null, row.event_id);
    }
    next.retained_evidence_ids = await attachStage(req, tx, row, b.evidence_ids, ctx.user.id);
    const { arrival_places, ...rest } = b;
    next.closure = {
      ...rest,
      ...(byPlaces ? { arrival_places } : {}),
      ...(admissionRevision ? { admission_revision: admissionRevision } : {}),
      response_revision: row.response_revision,
      proposed_by_user_id: ctx.user.id,
      proposed_at: now,
    };
    next.phase = 'closure_review';
  } else {
    const b = body as z.infer<typeof Review>;
    source = b.reason;
    if (b.decision === 'reopen') {
      if (!['closed', 'legacy_closed'].includes(row.phase))
        throw new AppError(409, 'INVALID_REOPEN', 'Only closed incidents can be explicitly reopened');
      next.phase = 'received';
      next.closure = null;
      next.triage = null;
      next.verified_revision = null;
      next.content_revision++;
      next.current_handoff_id = null;
      next.receiving_status = 'not_requested';
      next.response_evidence_ids = [];
      next.last_response = null;
      next.response_revision = 0;
    } else {
      if (row.phase !== 'closure_review' || !row.closure)
        throw new AppError(409, 'CLOSURE_PROPOSAL_REQUIRED', 'Submit a closure proposal before separate review');
      if (b.decision === 'return') {
        next.phase = row.active_assignment_id ? 'responding' : 'received';
        next.closure = null;
        next.current_handoff_id = null;
        if (row.receiving_status !== 'not_requested') next.receiving_status = 'review_needed';
      } else {
        if (ctx.user.id === row.closure.proposed_by_user_id || ctx.viewingAs)
          throw new AppError(
            403,
            'INDEPENDENT_CLOSURE_REVIEW_REQUIRED',
            "A different reviewer with Close permission must approve this closure. You can't approve your own, and viewing as someone else does not count.",
          );
        if (!b.evidence_attested) throw new AppError(400, 'CLOSURE_REVIEW_ATTESTATION', 'Explicit evidence/exception review required');
        const media = await evidence(req, tx, row);
        if (b.evidence_digest !== media.evidence_digest)
          throw new AppError(
            409,
            'EVIDENCE_REVIEW_CHANGED',
            'The evidence for this case changed. Reload it and inspect the current evidence before you continue.',
          );
        const relevant = row.closure.evidence_ids.length ? row.closure.evidence_ids : row.response_evidence_ids;
        const required = media.evidence.filter((f) => relevant.includes(f.id));
        if (!row.closure.exception && (!required.length || required.some((f) => !f.available || f.representation !== 'original')))
          throw new AppError(
            409,
            'CLOSURE_ORIGINAL_UNAVAILABLE',
            'Current response originals are unavailable; return for correction or evidenced exception',
          );
        if (row.closure.response_revision !== row.response_revision)
          throw new AppError(409, 'CLOSURE_DEPENDENCY_CHANGED', 'Closure must match current response revision');
        if (row.closure.handoff_required) await validHandoff(tx, row);
        if (row.evacuees_transported && row.closure.arrival_places && !row.closure.admission_revision) {
          if (!b.arrival_places_attested)
            throw new AppError(
              409,
              'ARRIVAL_PLACES_REVIEW_REQUIRED',
              'Check with the places where the people were taken, and confirm that, before you approve this closure.',
            );
          await assertCurrentAdmissionReviewer(req, tx, row);
        } else if (row.evacuees_transported) {
          if (!b.admission_review_attested || b.expected_admission_revision !== row.closure.admission_revision)
            throw new AppError(409, 'ADMISSION_REVIEW_REQUIRED', 'Attest and review the exact proposed admission revision');
          await requireAdmission(req, tx, row, b.expected_admission_revision, true);
        }
        await release(req, tx, row, 'Reviewed closure');
        next.active_assignment_id = null;
        next.phase = 'closed';
      }
    }
  }
  if (isDeepStrictEqual(next, row)) {
    markNoChange(req);
    await tx
      .repo(C.commandCommands)
      .insert({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid, request_hash: digest, result_kind: 'case', result: row });
    return staffBundle(req, tx, row);
  }
  // E2E 10 Dec 2026: a review that found the report not actionable or a duplicate (it stays Submitted).
  const outcome = action === 'verify' ? reviewOutcome(next) : null;
  const needsDetails = action === 'verify' && next.triage?.decision === 'needs_information';
  if (action !== 'link') {
    // What the review found, not the stock "Staff review pending", which read as if nobody had looked at it.
    if (!publicMessage && outcome) publicMessage = REVIEW_OUTCOME_LINE[outcome];
    // Sakuna test matrix (23 Dec 2026): "needs more information" told the resident only "Staff review pending", and a
    // closure sent back read as a responder update; each now says what it means.
    if (!publicMessage && needsDetails) publicMessage = COMMAND_NEEDS_DETAILS;
    if (!publicMessage && action === 'review' && 'decision' in body && body.decision === 'return')
      publicMessage = 'The office is still working on your report.';
    if (!publicMessage)
      publicMessage = {
        received: 'Staff review pending',
        validated: 'Staff reviewed the report',
        dispatched: 'Response resources assigned',
        responding: 'Response update recorded',
        closure_review: 'Closure proposed; independent review pending',
        closed: 'Closure reviewed',
        legacy_closed: 'Legacy closure requires command review',
      }[next.phase];
    if (action === 'cancel') publicMessage = COMMAND_TEAM_CALLED_BACK;
    if (next.phase === 'closed' && next.closure?.outcome === 'unable_to_complete' && !('public_message' in body && body.public_message))
      publicMessage = 'Closure reviewed; unresolved need and accountable follow-up recorded';
    next.public_updates.push({
      phase: next.phase,
      message: publicMessage,
      occurred_at: occurred,
      recorded_at: now,
      // E2E 10 Dec 2026: a responder update says which kind it was, so the app can say "Responders arrived".
      ...(action === 'response' ? { kind: (body as z.infer<typeof Response>).action } : {}),
    });
  }
  const { id: _id, version: _v, created_at: _c, updated_at: _u, ...patch } = next;
  const saved = await tx.repo(C.commandCases).update(id, patch, row.version);
  if (action !== 'link') await legacySync(req, tx, saved, publicMessage);
  await record(
    req,
    tx,
    saved,
    action === 'response' ? `response:${(body as z.infer<typeof Response>).action}` : action,
    source,
    ctx,
    occurred,
  );
  await appendAudit(tx, req, { action: `command.${action}`, entity: 'command_incident', entity_id: id, before: row, after: saved });
  if (action === 'closure')
    await tellNext(
      tx,
      await closureWaits(tx, saved),
      { user_id: ctx.user.id },
      {
        category: 'sakuna',
        level: 'info',
        title: `Closing ${saved.ref} waits for your approval`,
        detail: `Barangay ${saved.barangay}. Read what was done, then approve the closing or send it back.`,
        link: `/sakuna/command-and-response/closure-review/${id}`,
        link_label: 'Open the incident',
        key: `incident:${id}:to-close:${saved.version}`,
      },
    );
  // E2E 10 Dec 2026: a review that newly finds a resident's report not actionable or a duplicate tells them so (Under
  // Review, with what staff found), in place of a phase notice: the report stays Submitted, or goes back to it.
  // Recording the same finding again tells them nothing new, so it sends nothing.
  if (saved.owner_user_id && outcome && outcome !== reviewOutcome(row))
    await req.server.deps.events.emit(
      tx,
      {
        type: 'command.review_recorded',
        entity: 'incident',
        entity_id: saved.id,
        payload: { user_id: saved.owner_user_id, ref: saved.ref, phase: saved.phase, previous_phase: row.phase, outcome },
      },
      { actor_user_id: ctx.user.id, request_id: req.id },
    );
  // Decided 11 Dec 2026 by the team on the owner's behalf: the resident who sent the SOS or report is told when
  // responders arrive, once per dispatch, in place of the Processing notice when the arrival is also the first response
  // (its title carries Processing). Other response updates (en route, helping, ...) send nothing new, to avoid noise.
  else if (
    saved.owner_user_id &&
    action === 'response' &&
    (body as z.infer<typeof Response>).action === 'arrived' &&
    !arrivedSinceDispatch(row)
  )
    await req.server.deps.events.emit(
      tx,
      {
        type: 'command.responders_arrived',
        entity: 'incident',
        entity_id: saved.id,
        payload: {
          user_id: saved.owner_user_id,
          ref: saved.ref,
          phase: saved.phase,
          previous_phase: row.phase,
          ...(typed ? { message: typed } : {}),
        },
      },
      { actor_user_id: ctx.user.id, request_id: req.id },
    );
  // Asked for 14 Dec 2026 after the live Flow 2 test ("when staff say help is on the way, the resident should be told"):
  // the resident is told when responders are en route, once per dispatch, in the app's own words for it ("Responders are
  // on the way."), in place of the Processing notice when it is also the first response, as for an arrival.
  else if (
    saved.owner_user_id &&
    action === 'response' &&
    (body as z.infer<typeof Response>).action === 'en_route' &&
    !sinceDispatch(row, 'en_route')
  )
    await req.server.deps.events.emit(
      tx,
      {
        type: 'command.responders_en_route',
        entity: 'incident',
        entity_id: saved.id,
        payload: {
          user_id: saved.owner_user_id,
          ref: saved.ref,
          phase: saved.phase,
          previous_phase: row.phase,
          ...(typed ? { message: typed } : {}),
        },
      },
      { actor_user_id: ctx.user.id, request_id: req.id },
    );
  // Resident case update (P1-MDR-01): only a real phase change on a resident-owned report; the command notices are on by owner ruling of 18 Nov 2026 (case-notice-rulings.ts).
  else if (saved.owner_user_id && !outcome && saved.phase !== row.phase)
    await req.server.deps.events.emit(
      tx,
      {
        type: 'command.phase_changed',
        entity: 'incident',
        entity_id: saved.id,
        payload: {
          user_id: saved.owner_user_id,
          ref: saved.ref,
          phase: saved.phase,
          previous_phase: row.phase,
          action,
          // A validated report put back because it needs more details says what is asked of the resident (25 Dec 2026).
          ...(typed || needsDetails ? { message: typed || COMMAND_NEEDS_DETAILS } : {}),
          // The standing not-actionable or duplicate finding, so the Completed notice says why no team came (11 Dec 2026).
          ...(reviewOutcome(saved) ? { outcome: reviewOutcome(saved) } : {}),
        },
      },
      { actor_user_id: ctx.user.id, request_id: req.id },
    );
  // 25 Dec 2026: a check that newly finds the report needs more details, with no change of phase to tell. Once per check:
  // the same answer saved again tells them nothing new.
  else if (saved.owner_user_id && needsDetails && row.triage?.decision !== 'needs_information')
    await req.server.deps.events.emit(
      tx,
      {
        type: 'command.update_posted',
        entity: 'incident',
        entity_id: saved.id,
        payload: { user_id: saved.owner_user_id, ref: saved.ref, phase: saved.phase, action, needs_details: true },
      },
      { actor_user_id: ctx.user.id, request_id: req.id },
    );
  // Asked for 14 Dec 2026 after the live Flow 2 test: a message staff wrote for the resident reaches them even when no
  // notice above went out (a later response update: en route, helping, ...; a re-recorded review). An update without a
  // message still sends nothing (11 Dec 2026: no noise), and neither do the same words as the update before it.
  else if (saved.owner_user_id && action !== 'link' && typed && typed !== row.public_updates.at(-1)?.message?.trim())
    await req.server.deps.events.emit(
      tx,
      {
        type: 'command.update_posted',
        entity: 'incident',
        entity_id: saved.id,
        payload: { user_id: saved.owner_user_id, ref: saved.ref, phase: saved.phase, action, message: typed },
      },
      { actor_user_id: ctx.user.id, request_id: req.id },
    );
  await tx
    .repo(C.commandCommands)
    .insert({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid, request_hash: digest, result_kind: 'case', result: saved });
  return { ...(await staffBundle(req, tx, saved)), dependencies };
}
async function validHandoff(tx: RepositoryFactory, row: CommandCaseRow) {
  const handoff = row.current_handoff_id ? await tx.repo(C.commandHandoffs).get(row.current_handoff_id) : null;
  if (!handoff || handoff.state !== 'acknowledged' || handoff.response_revision !== row.response_revision)
    throw new AppError(
      409,
      'RECEIVING_ACKNOWLEDGEMENT_REQUIRED',
      'A current real receiving-office acknowledgment is required; text/proposed destination is not confirmation',
    );
}
