import type { FastifyRequest } from 'fastify';
import { resolveOfficeLabel } from '../reference/offices.ts';
import type { z } from 'zod';
import { C } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { pageAfterId } from '../../lib/pagination.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { assertCan, assertSub, assertInScope } from '../access/service.ts';
import { can, canOpenSub } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import type { Person } from '../access/portal/types.ts';
import { staffContext, staffDetail, bodyHash, reviewOpen, withWaitingDay } from '../relief-intake/service.ts';
import { liveDefinition } from '../catalog/service.ts';
import { approvalsByState, termsVersion } from '../tulong/windows.ts';
import { canonicalFamily } from '../evacuees/identity.ts';
import { appendAudit } from '../audit/audit.ts';
import { markNoChange } from '../audit/no-change.ts';
import { atoms, positive, sameUnit } from '../relief/quantity.ts';
import { requestsIn } from '../relief/open-requests.ts';
import { referenceChecked } from '../relief/service.ts';
import { preview } from './preview.ts';
import * as S from './schemas.ts';
import { assertWithin } from '../../lib/row-limits.ts';
import { displayName } from '../../lib/format-name.ts';
import { operationEnded, operationOpen, programHolds, publicationHolds } from './holds.ts';
import { familyPacks, type FamilyPack } from '../relief-coverage/allowance.ts';
import { recipientAliases } from '../residents/identity-aliases.ts';
import { pendingDraft } from './pending.ts';
import { isDeepStrictEqual } from 'node:util';
const now = (r: FastifyRequest) => r.server.deps.clock.now().toISOString();
const bound = (n: number) => {
  assertWithin(n, 500, 'rule references', { message: 'Complete scoped references unavailable; narrow scope' });
};
const cap = (allowed: boolean, code = 'RULE_ACTION_REQUIRED', detail = 'Current assignment and fine action required') => ({
  allowed,
  reasons: allowed ? [] : [{ code, detail }],
});
const conflict = (ok: boolean) => {
  if (!ok) throw new AppError(409, 'RULE_VERSION_CONFLICT', 'Refresh and compare current versions and reviewed material');
};
async function staff(req: FastifyRequest, tx: RepositoryFactory) {
  const context = await staffContext(req, tx),
    ctx = req.staffCtx!;
  assertSub(ctx.person, 'sakuna', 'Relief & logistics');
  assertCan(ctx.person, 'sakuna', 'Relief & logistics', 'View');
  return { context, ctx, actor: context.actor };
}
/**
 * The program, for staff assigned to it. `archived`: also one archived since, for a request already matched to it (25 Dec
 * 2026). Its page gave 404, so its appeals and requests could be neither declined nor matched to another program. It opens
 * for that; whatever gives relief checks that the program is published.
 *
 * `use` 'relief' is deciding a family's relief: "Approve relief", the assignment to the program and its office are enough
 * (decided 26 Dec 2026; the MDRRMO roles have them but no Tulong program, so no ready-made role could give relief).
 * 'allowance' is saving or publishing what the program gives, which stays with whoever approves in that Tulong program.
 * 'read' is seeing it: the relief pages show both groups which programs give relief, and how much. Whoever only gives relief
 * doesn't see the other Tulong programs, which have no allowance.
 */
type ProgramUse = 'read' | 'allowance' | 'relief';
export async function program(req: FastifyRequest, tx: RepositoryFactory, key: string, use: ProgramUse, archived = false) {
  const who = await staff(req, tx),
    svc = await tx.repo(C.services).findOne({ kind: 'tulong', key });
  if (!svc || svc.published_version === null || (svc.status === 'Archived' && !archived))
    throw new AppError(404, 'RULE_PROGRAM_UNAVAILABLE', 'Current published program required');
  const def = await liveDefinition(tx, svc);
  if (!def) throw new AppError(503, 'RULE_SOURCE_UNAVAILABLE', 'Published program source unavailable');
  const assignment = who.context.assignments.find((a) => a.scope.kind === 'tulong_overall' || a.scope.program.key === key);
  if (!assignment) throw new AppError(403, 'RULE_ASSIGNMENT_REQUIRED', 'Actual program or overall assignment required');
  const gives = (action: string) => can(who.ctx.person, 'sakuna', 'Relief & logistics', action);
  if (use === 'relief') assertCan(who.ctx.person, 'sakuna', 'Relief & logistics', 'Approve relief');
  else if (use === 'allowance' || !(gives('Approve relief') || gives('Release relief')) || !(await head(tx, key))) {
    assertCan(who.ctx.person, 'tulong', svc.item, 'View');
    assertCan(who.ctx.person, 'tulong', svc.item, 'Approve');
  }
  const officeRow = await resolveOfficeLabel(tx, def.office);
  if (!officeRow)
    throw new AppError(503, 'RULE_OFFICE_SOURCE_UNAVAILABLE', `The program's office "${def.office}" is not in the office directory`, {
      office: def.office,
    });
  const acl = await tx.repo(C.reliefAccess).findOne({ person_id: who.ctx.person.id });
  if (!acl?.office_ids.includes(officeRow.id))
    throw new AppError(403, 'RULE_OFFICE_OUT_OF_SCOPE', 'Explicit office assignment required, including for controller accounts');
  const window = await tx.repo(C.programWindows).findOne({ service_key: key });
  return { ...who, svc, def, assignment, officeRow, window, label: { key, label: def.name, label_source: 'current_lookup' as const } };
}
/**
 * Who may decide relief of this program, as `program` ('relief') lets them in: every right in `actions`, an assignment to the
 * program or to every relief program, and its office (none for a request not matched to a program yet). The Super Admins need the
 * assignments too.
 */
export async function reliefDeciders(
  tx: RepositoryFactory,
  program_key: string | null,
  office_id: string | null,
  actions: readonly string[],
): Promise<(p: Person) => boolean> {
  const assigned = new Set(
      (await tx.repo(C.reliefIntakeAssignments).find({ where: { active: true } }))
        .filter((a) => a.program_key === null || a.program_key === program_key)
        .map((a) => a.person_id),
    ),
    offices = new Map((await tx.repo(C.reliefAccess).find({})).map((a) => [a.person_id, a.office_ids]));
  return (p) =>
    canOpenSub(p, 'sakuna', subSlug('Relief & logistics')) &&
    ['View', ...actions].every((action) => can(p, 'sakuna', 'Relief & logistics', action)) &&
    assigned.has(p.id) &&
    (office_id === null || !!offices.get(p.id)?.includes(office_id));
}
async function options(tx: RepositoryFactory, p: Awaited<ReturnType<typeof program>>) {
  const [cycles, items] = await Promise.all([
    tx.repo(C.reliefCycles).find({ where: { office_id: p.officeRow.id }, limit: 501 }),
    tx.repo(C.reliefItems).find({ where: { office_id: p.officeRow.id }, limit: 501 }),
  ]);
  bound(cycles.length);
  bound(items.length);
  const office = { id: p.officeRow.id, label: p.officeRow.name };
  // Stage C (21 Dec 2026): a draft operation is not offered: no rule is published for it and step 2 never lists it.
  const started = cycles.filter((c) => !c.draft);
  return {
    eligibility: [
      {
        key: p.svc.key,
        label: p.def.name,
        program_key: p.svc.key,
        service_version: p.svc.published_version!,
        // The terms, not the count of applications: a filing between reviewing a rule and publishing it changes neither.
        window_version: termsVersion(p.window),
        source_hash: bodyHash({ definition: p.def }),
      },
    ],
    cycles: started.map((c) => ({
      id: c.id,
      version: c.version,
      label: c.name,
      office,
      opens_at: c.opens_at,
      closes_at: c.closes_at,
      active: c.active,
    })),
    items: items.map((i) => ({
      id: i.id,
      version: i.version,
      label: i.name,
      office,
      unit: { unit_code: i.unit_code, precision: i.precision, item_version: i.version },
      active: i.active,
    })),
    complete: true as const,
  };
}
const head = (tx: RepositoryFactory, key: string) => tx.repo(C.reliefRuleHeads).findOne({ program_key: key });
type Pub = z.infer<typeof S.Publication>;
type Options = Awaited<ReturnType<typeof options>>;
/**
 * Ella (20 Dec 2026): staff choose which open relief operation a request goes into; the newest is picked for them.
 * An earlier operation can be chosen while it is open, through the program's last rule for it, when that rule still
 * holds next to the active one (relief plan 4.2: same item, same unit) and was made for the program as it is now.
 * The newest first; the active rule's own operation is not repeated.
 */
async function earlierOperations(tx: RepositoryFactory, p: Awaited<ReturnType<typeof program>>, o: Options, active: Pub, at: string) {
  const rows = await tx.repo(C.reliefRulePublications).find({ where: { program_key: p.svc.key }, limit: 501 });
  bound(rows.length);
  const last = new Map<string, Pub>();
  for (const r of rows) {
    const pub = S.Publication.parse(r.material),
      cycle = pub.material.cycle_id;
    if (cycle === active.material.cycle_id) continue;
    if ((last.get(cycle)?.revision ?? 0) < pub.revision) last.set(cycle, pub);
  }
  const out: { publication: Pub; cycle: Options['cycles'][number]; item: Options['items'][number] }[] = [];
  for (const pub of last.values()) {
    const m = pub.material,
      cycle = o.cycles.find((c) => c.id === m.cycle_id && c.active),
      item = o.items.find((i) => i.id === m.items[0].item_id && i.active);
    if (!cycle || !item || cycle.office.id !== item.office.id || !operationOpen(cycle, at)) continue;
    if (!publicationHolds(active, pub, m)) continue;
    if (!programHolds(m, p.svc, p.window)) continue;
    out.push({ publication: pub, cycle, item });
  }
  return out.sort((a, b) => b.cycle.opens_at.localeCompare(a.cycle.opens_at) || a.cycle.id.localeCompare(b.cycle.id));
}
/** Stage C (21 Dec 2026): a rule can not be published for a draft operation (the safer option: see draftOperation). */
const DRAFT_DETAIL = 'This relief operation is still a draft. Start it before publishing a rule for it.';
const DRAFT_ISSUE = { field: 'cycle_id' as const, code: 'RELIEF_OPERATION_DRAFT', detail: DRAFT_DETAIL, severity: 'error' as const };
/**
 * Whether the rule form names a draft operation. Publishing a rule replaces the program's active rule, and step 2 lists
 * a program only through its active rule's operation: a rule for a draft would take the program out of step 2 (and out
 * of the family's eligibility) until the operation started. So it is refused (409 RELIEF_OPERATION_DRAFT) instead.
 */
async function draftOperation(tx: RepositoryFactory, cycleId: string) {
  return !!(await namedOperation(tx, cycleId))?.draft;
}
/** The operation a rule form names, when its cycle_id is an id at all (anything else is the preview's own issue). */
async function namedOperation(tx: RepositoryFactory, cycleId: string) {
  return /^[0-9a-f-]{36}$/i.test(cycleId) ? await tx.repo(C.reliefCycles).get(cycleId) : null;
}
/** Archive (22 Dec 2026): no rule is saved or published for an archived operation (409 RELIEF_OPERATION_ARCHIVED). */
const ARCHIVED_DETAIL = 'This relief operation is archived. Unarchive it first.';
const ARCHIVED_ISSUE = {
  field: 'cycle_id' as const,
  code: 'RELIEF_OPERATION_ARCHIVED',
  detail: ARCHIVED_DETAIL,
  severity: 'error' as const,
};
async function assertOperationNotArchived(tx: RepositoryFactory, cycleId: string) {
  if ((await namedOperation(tx, cycleId))?.archived_at)
    throw new AppError(409, 'RELIEF_OPERATION_ARCHIVED', ARCHIVED_DETAIL, { cycle_id: cycleId });
}
async function currentPreview(
  req: FastifyRequest,
  tx: RepositoryFactory,
  key: string,
  form: S.FormType,
  o: Awaited<ReturnType<typeof options>>,
) {
  const result = preview(key, form, o);
  // Stage C: name a draft operation plainly instead of "select an active cycle"; an archived one (archived first) too.
  const named = await namedOperation(tx, form.cycle_id),
    flag = named?.archived_at ? ARCHIVED_ISSUE : named?.draft ? DRAFT_ISSUE : null;
  if (flag) {
    result.issues = [...result.issues.filter((i) => i.field !== 'cycle_id'), flag];
    result.material = null;
    result.material_hash = null;
  }
  if (result.material) {
    const refs = [
      { field: 'cycle_id' as const, row: await tx.repo(C.reliefCycles).require(result.material.cycle_id) },
      { field: 'item_id' as const, row: await tx.repo(C.reliefItems).require(result.material.items[0].item_id) },
    ];
    for (const ref of refs) {
      try {
        referenceChecked(req, ref.row.provenance);
      } catch (e) {
        if (!(e instanceof AppError && e.code === 'RELIEF_SOURCE_NOT_CURRENT')) throw e;
        result.issues.push({ field: ref.field, code: e.code, detail: e.message, severity: 'error' });
        result.material = null;
        result.material_hash = null;
      }
    }
  }
  return result;
}
export async function ruleContext(req: FastifyRequest, tx: RepositoryFactory, key: string) {
  const p = await program(req, tx, key, 'read'),
    o = await options(tx, p),
    h = await head(tx, key),
    rows = await tx.repo(C.reliefRuleHistory).find({ where: { program_key: key }, limit: 501 });
  bound(rows.length);
  rows.sort((a, b) => a.record_version - b.record_version);
  if (h && (rows.length !== h.version || rows.some((x, i) => x.record_version !== i + 1)))
    throw new AppError(503, 'RULE_HISTORY_INCOMPLETE', 'Rule history requires verification');
  const draft = h?.draft ? { ...h.draft, preview: await currentPreview(req, tx, key, h.draft.form, o) } : null;
  const allowed = can(p.ctx.person, 'tulong', p.svc.item, 'Approve');
  return S.RuleContext.parse({
    contract: S.RULES,
    actor: p.actor,
    program: p.label,
    applicable_assignment: p.assignment,
    head: h ? { ...h, draft } : null,
    options: o,
    capabilities: {
      save_draft: cap(allowed),
      publish: cap(allowed && !!draft?.preview.material, 'RULE_PUBLISH_UNAVAILABLE', 'Complete current reviewed saved material required'),
      revoke: cap(allowed && !!h?.active),
    },
    history: rows.map((r) => ({ ...r, draft_version: r.draft_version, publication_revision: r.publication_revision })),
    history_complete: true,
    server_time: now(req),
    draft_pending: await pendingDraft(tx, h),
  });
}
export async function rulePrograms(req: FastifyRequest, tx: RepositoryFactory, q: z.infer<typeof S.RuleQuery>) {
  const who = await staff(req, tx),
    all = await tx.repo(C.services).find({ where: { kind: 'tulong' }, limit: 501 });
  bound(all.length);
  const rows = [];
  for (const svc of all) {
    if (svc.published_version === null || svc.status === 'Archived') continue;
    try {
      const p = await program(req, tx, svc.key, 'read');
      rows.push({ id: svc.id, program: p.label, applicable_assignment: p.assignment, can_open: cap(true) });
    } catch (e) {
      if (e instanceof AppError && e.statusCode === 403) continue;
      // E2E1-04: one programme whose office is not in the office directory must not take the whole list down. It is listed,
      // not openable, with the reason (an LGU data fix: name the office as the directory does, or add it).
      if (e instanceof AppError && e.code === 'RULE_OFFICE_SOURCE_UNAVAILABLE') {
        const def = await liveDefinition(tx, svc);
        const assignment =
          who.context.assignments.find((a) => a.scope.kind === 'tulong_overall' || a.scope.program.key === svc.key) ?? null;
        rows.push({
          id: svc.id,
          program: { key: svc.key, label: def?.name ?? svc.item, label_source: 'current_lookup' as const },
          applicable_assignment: assignment,
          can_open: cap(
            false,
            'RULE_OFFICE_SOURCE_UNAVAILABLE',
            `The program's office "${def?.office ?? ''}" is not in the office directory; ask the LGU to name it as the directory does, or add it`,
          ),
        });
        continue;
      }
      throw e;
    }
  }
  const page = pageAfterId(
    rows,
    q.cursor,
    q.limit,
    bodyHash({ actor: who.actor, person: who.ctx.person, assignments: who.context.assignments, rows }) + ':',
  );
  return S.RulePrograms.parse({
    contract: S.RULES,
    actor: who.actor,
    ...page,
    items: page.items.map(({ id, ...row }) => {
      void id;
      return row;
    }),
    complete_page: true,
    server_time: now(req),
  });
}
async function command(
  req: FastifyRequest,
  tx: RepositoryFactory,
  b: { client_uuid: string },
  namespace: string,
  kind: string,
  resource: string,
) {
  const who = await staff(req, tx),
    digest = bodyHash({ body_hash: req.intakeBodyHash, namespace, kind, resource, actor: who.actor }),
    old = await tx.repo(C.reliefRuleCommands).findOne({ actor_user_id: who.actor.user_id, client_uuid: b.client_uuid });
  if (
    (await tx.repo(C.reliefPhysicalCommands).findOne({ actor_user_id: who.actor.user_id, client_uuid: b.client_uuid })) ||
    (await tx.repo(C.reliefCoverageCommands).findOne({ actor_user_id: who.actor.user_id, client_uuid: b.client_uuid }))
  )
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for coverage or a decision. Start again from the page.');
  if (
    (await tx.repo(C.reliefIntakeCommands).findOne({ actor_user_id: who.actor.user_id, client_uuid: b.client_uuid })) ||
    (await tx.repo(C.reliefCommands).findOne({ actor_user_id: who.actor.user_id, client_uuid: b.client_uuid }))
  )
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for a relief action. Start again from the page.');
  if (old && (old.digest !== digest || old.acting_person_id !== who.actor.person_id))
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for a different action. Start again from the page.');
  if (old) markNoChange(req);
  return { who, digest, old };
}
async function remember(
  req: FastifyRequest,
  tx: RepositoryFactory,
  namespace: string,
  kind: string,
  resource: string,
  b: { client_uuid: string },
  digest: string,
  result: unknown,
) {
  const actor = req.staffCtx!;
  await tx.repo(C.reliefRuleCommands).insert({
    actor_user_id: actor.user.id,
    acting_person_id: actor.person.id,
    client_uuid: b.client_uuid,
    namespace,
    kind,
    resource_id: resource,
    digest,
    result,
  });
  await appendAudit(tx, req, {
    action: 'relief_rules.' + kind,
    entity: namespace === S.RULES ? 'relief_rule' : 'relief_operation',
    entity_id: resource,
    after: result,
  });
}
export async function writeRule(
  req: FastifyRequest,
  tx: RepositoryFactory,
  key: string,
  kind: 'save_draft' | 'publish' | 'revoke',
  b: z.infer<typeof S.Save> | z.infer<typeof S.Publish> | z.infer<typeof S.Revoke>,
) {
  const p = await program(req, tx, key, 'allowance'),
    cmd = await command(req, tx, b, S.RULES, kind, key);
  if (cmd.old) return { original: S.RuleOriginal.parse(cmd.old.result), current: await ruleContext(req, tx, key) };
  const before = await head(tx, key);
  conflict(b.expected_record_version === (before?.version ?? 0) && b.expected_active_revision === (before?.active?.revision ?? null));
  if (kind !== 'revoke') conflict('expected_draft_version' in b && b.expected_draft_version === (before?.draft?.version ?? 0));
  let draft = before?.draft ?? null,
    active = before?.active ?? null,
    sequence = before?.publication_sequence ?? 0,
    revocation = before?.last_revocation ?? null;
  if (kind === 'save_draft') {
    const form = S.Save.parse(b).draft_form;
    await assertOperationNotArchived(tx, form.cycle_id);
    draft = {
      id: draft?.id ?? req.server.deps.ids.uuid(),
      version: (draft?.version ?? 0) + 1,
      form,
      form_hash: bodyHash(form),
      preview: await currentPreview(req, tx, key, form, await options(tx, p)),
      updated_at: now(req),
    };
  } else if (kind === 'publish') {
    const body = S.Publish.parse(b);
    if (!draft) throw new AppError(422, 'RULE_DRAFT_REQUIRED', 'Save a complete draft before publication');
    await assertOperationNotArchived(tx, draft.form.cycle_id);
    if (await draftOperation(tx, draft.form.cycle_id))
      throw new AppError(409, 'RELIEF_OPERATION_DRAFT', DRAFT_DETAIL, { cycle_id: draft.form.cycle_id });
    const review = await currentPreview(req, tx, key, draft.form, await options(tx, p));
    if (!review.material)
      throw new AppError(422, 'RULE_CONFIGURATION_INCOMPLETE', 'Complete the explicit policy settings', { issues: review.issues });
    conflict(body.reviewed_form_hash === draft.form_hash && body.reviewed_material_hash === review.material_hash);
    sequence++;
    active = {
      id: req.server.deps.ids.uuid(),
      revision: sequence,
      material: review.material,
      material_hash: review.material_hash!,
      published_at: now(req),
      actor: p.actor,
    };
    await tx.repo(C.reliefRulePublications).insert({ id: active.id, program_key: key, revision: sequence, material: active });
  } else {
    if (!active) throw new AppError(409, 'RULE_NOT_ACTIVE', 'No active publication to revoke');
    revocation = { publication_id: active.id, revision: active.revision, reason: S.Revoke.parse(b).reason, recorded_at: now(req) };
    active = null;
  }
  const data = { program_key: key, publication_sequence: sequence, active, draft, last_revocation: revocation };
  const row = before
    ? await tx.repo(C.reliefRuleHeads).update(before.id, data, before.version)
    : await tx.repo(C.reliefRuleHeads).insert(data);
  await tx.repo(C.reliefRuleHistory).insert({
    program_key: key,
    record_id: row.id,
    record_version: row.version,
    action: kind,
    actor: p.actor,
    actor_label: p.ctx.person.name,
    recorded_at: now(req),
    draft_version: draft?.version ?? null,
    publication_revision: active?.revision ?? null,
  });
  const original = S.RuleOriginal.parse({
    namespace: S.RULES,
    client_uuid: b.client_uuid,
    attempt_id: b.attempt_id,
    kind,
    actor_user_id: p.actor.user_id,
    acting_person_id: p.actor.person_id,
    program_key: key,
    record_id: row.id,
    before_version: before?.version ?? 0,
    record_version: row.version,
    draft_id: draft?.id ?? null,
    draft_version: draft?.version ?? null,
    publication_id: active?.id ?? (kind === 'revoke' ? revocation?.publication_id : null),
    publication_revision: active?.revision ?? (kind === 'revoke' ? revocation?.revision : null),
    material_hash: active?.material_hash ?? (kind === 'revoke' ? before?.active?.material_hash : null),
    recorded_at: now(req),
  });
  await remember(req, tx, S.RULES, kind, key, b, cmd.digest, original);
  return { original, current: await ruleContext(req, tx, key) };
}
/** What a published allowance gives and how, leaving out the operation and the program and item versions it was bound to. */
const policyOf = (m: z.infer<typeof S.Material>) => ({
  ...m,
  cycle_id: '',
  eligibility: { ...m.eligibility, service_version: 0, window_version: 0 },
  items: m.items.map((i) => ({ ...i, unit: { ...i.unit, item_version: 0 } })),
});
/**
 * Sakuna live test S7.11 (25 Dec 2026): move a program's published allowance to another relief operation in one step.
 * The next-round page saved the draft with the new operation and then published it, two calls; leaving between them
 * left the draft unpublished and the program in the old round. Here the program's saved form, with only the operation
 * changed, is saved and published in one unit of work (two history rows, save_draft then publish, as the two calls
 * made; one command and one audit row). It also finishes a move left half done (a draft already naming the operation).
 *
 * Same access and checks as save and publish (program(), the operation not archived and not a draft, a complete
 * preview, exact versions). Refused when the saved form would change anything else than the operation: 409
 * RELIEF_ALLOWANCE_DRAFT_PENDING (open the allowance, publish or undo those changes first). 409 RULE_NOT_ACTIVE when
 * the program gives no relief yet (publish its allowance first). Already giving in that operation with nothing waiting:
 * no change.
 */
export async function moveRule(req: FastifyRequest, tx: RepositoryFactory, key: string, b: z.infer<typeof S.Move>) {
  const p = await program(req, tx, key, 'allowance'),
    cmd = await command(req, tx, b, S.RULES, 'move', key);
  if (cmd.old) return { original: S.RuleOriginal.parse(cmd.old.result), current: await ruleContext(req, tx, key) };
  const before = await head(tx, key);
  conflict(
    b.expected_record_version === (before?.version ?? 0) &&
      b.expected_active_revision === (before?.active?.revision ?? null) &&
      b.expected_draft_version === (before?.draft?.version ?? 0),
  );
  if (!before?.active || !before.draft)
    throw new AppError(409, 'RULE_NOT_ACTIVE', 'This program gives no relief yet. Publish its allowance first.', { program_key: key });
  await assertOperationNotArchived(tx, b.cycle_id);
  if (await draftOperation(tx, b.cycle_id)) throw new AppError(409, 'RELIEF_OPERATION_DRAFT', DRAFT_DETAIL, { cycle_id: b.cycle_id });
  const o = await options(tx, p),
    form = { ...before.draft.form, cycle_id: b.cycle_id },
    review = await currentPreview(req, tx, key, form, o);
  if (!review.material)
    throw new AppError(422, 'RULE_CONFIGURATION_INCOMPLETE', 'Complete the explicit policy settings', { issues: review.issues });
  if (!isDeepStrictEqual(policyOf(review.material), policyOf(before.active.material)))
    throw new AppError(
      409,
      'RELIEF_ALLOWANCE_DRAFT_PENDING',
      `${p.def.name} has allowance changes that were saved but not published. Open its allowance and publish or undo them, then move it.`,
      { program_key: key, label: p.def.name },
    );
  const at = now(req);
  let row = before;
  // Already giving in that operation with nothing waiting: the command is kept (for a resend), nothing else changes.
  const already =
    before.active.material.cycle_id === b.cycle_id && before.draft.form.cycle_id === b.cycle_id && !(await pendingDraft(tx, before));
  if (!already) {
    const steps: Array<'save_draft' | 'publish'> = ['save_draft', 'publish'];
    for (const kind of steps) {
      const draft =
          kind === 'save_draft'
            ? {
                id: row.draft!.id,
                version: row.draft!.version + 1,
                form,
                form_hash: bodyHash(form),
                preview: review,
                updated_at: at,
              }
            : row.draft!,
        sequence = row.publication_sequence + (kind === 'publish' ? 1 : 0),
        active =
          kind === 'publish'
            ? {
                id: req.server.deps.ids.uuid(),
                revision: sequence,
                material: review.material,
                material_hash: review.material_hash!,
                published_at: at,
                actor: p.actor,
              }
            : row.active;
      if (kind === 'publish')
        await tx.repo(C.reliefRulePublications).insert({ id: active!.id, program_key: key, revision: sequence, material: active! });
      row = await tx
        .repo(C.reliefRuleHeads)
        .update(
          row.id,
          { program_key: key, publication_sequence: sequence, active, draft, last_revocation: row.last_revocation },
          row.version,
        );
      await tx.repo(C.reliefRuleHistory).insert({
        program_key: key,
        record_id: row.id,
        record_version: row.version,
        action: kind,
        actor: p.actor,
        actor_label: p.ctx.person.name,
        recorded_at: at,
        draft_version: draft.version,
        publication_revision: active?.revision ?? null,
      });
    }
  }
  const original = S.RuleOriginal.parse({
    namespace: S.RULES,
    client_uuid: b.client_uuid,
    attempt_id: b.attempt_id,
    kind: 'publish',
    actor_user_id: p.actor.user_id,
    acting_person_id: p.actor.person_id,
    program_key: key,
    record_id: row.id,
    before_version: before.version,
    record_version: row.version,
    draft_id: row.draft?.id ?? null,
    draft_version: row.draft?.version ?? null,
    publication_id: row.active?.id ?? null,
    publication_revision: row.active?.revision ?? null,
    material_hash: row.active?.material_hash ?? null,
    recorded_at: at,
  });
  await remember(req, tx, S.RULES, 'move', key, b, cmd.digest, original);
  return { original, current: await ruleContext(req, tx, key) };
}
export async function operational(req: FastifyRequest, tx: RepositoryFactory, id: string, allowLaterRead = false) {
  const op = await tx.repo(C.reliefOperations).findOne({ intake_id: id });
  // Unmapped triage retains legacy original-programme/overall scope. A mapped operation has its
  // own current programme authority; do not widen the legacy queue/detail or citizen record.
  let detail: Pick<Awaited<ReturnType<typeof staffDetail>>, 'program' | 'applicable_assignment'> & { family: { family_name: string } };
  if (!op) detail = await staffDetail(req, tx, id);
  else {
    const p = await program(req, tx, op.mapping.program.key, 'relief', true),
      intake = await tx.repo(C.reliefIntakes).get(id);
    if (!intake || intake.stage === 'draft') throw new AppError(404, 'NOT_FOUND', 'No visible submitted operation');
    const family = await tx.repo(C.families).require(intake.family_id),
      head = await tx.repo(C.individuals).require(family.head_individual_id);
    const original = intake.program_key ? await tx.repo(C.services).findOne({ kind: 'tulong', key: intake.program_key }) : null;
    const def =
      original && original.published_version !== null && original.status !== 'Archived' ? await liveDefinition(tx, original) : null;
    detail = {
      program: intake.program_key
        ? {
            key: intake.program_key,
            label: def?.name ?? intake.program_label ?? intake.program_key,
            label_source: def ? 'current_lookup' : 'recorded_snapshot',
          }
        : null,
      family: { family_name: `${displayName(head)} family` },
      applicable_assignment: p.assignment,
    };
  }
  const row = (await withWaitingDay(tx, [await tx.repo(C.reliefIntakes).require(id)]))[0]!,
    identity = await canonicalFamily(tx, row.family_id);
  if (identity.owner_user_id !== row.owner_user_id || identity.owner_account_id !== row.owner_account_id)
    throw new AppError(409, 'INTAKE_FAMILY_CHANGED', "The intake's owner needs to be checked first. Reload the intake.");
  // R3 (25 Dec 2026): open during an appeal too. A family that corrected its address after a decline had to be matched again
  // before it could be approved, and couldn't be.
  if (!allowLaterRead && !reviewOpen(row, req.server.deps.clock.now()))
    throw new AppError(409, 'ASSESSMENT_STAGE_REQUIRED', 'Start assessment before mapping');
  assertCan(req.staffCtx!.person, 'sakuna', 'Relief & logistics', 'Approve relief');
  assertInScope(req.staffCtx!.person, 'sakuna', (await tx.repo(C.barangays).require(identity.barangay_id)).name);
  return { detail, row, identity };
}
function evaluation(
  id: string,
  version: number,
  opVersion: number,
  mapping: z.infer<typeof S.Mapping> | null,
  identity: string,
  available: boolean,
) {
  const configured = !!mapping && available;
  return S.Evaluation.parse({
    status: configured ? 'needs_verification' : 'needs_configuration',
    intake_id: id,
    intake_version: version,
    operation_version: opVersion,
    mapping_version: mapping?.version ?? 0,
    publication_id: mapping?.publication.id ?? null,
    publication_revision: mapping?.publication.revision ?? null,
    material_hash: mapping?.publication.material_hash ?? null,
    identity_fingerprint: identity,
    coverage_generation: null,
    binding: null,
    reasons: [
      configured
        ? {
            code: 'SHARED_COVERAGE_UNAVAILABLE',
            detail: 'Authoritative shared family and center coverage must be reviewed before eligibility',
          }
        : { code: 'MAPPING_OR_PUBLICATION_CHANGED', detail: 'Select and map a current active publication' },
    ],
    evaluated_at: '',
    valid_until: null,
    manual_approval_recorded: false,
    stock_effect: 'none',
  });
}
export async function operationContext(req: FastifyRequest, tx: RepositoryFactory, id: string) {
  const d = await operational(req, tx, id),
    who = await staff(req, tx),
    op = await tx.repo(C.reliefOperations).findOne({ intake_id: id }),
    all = await tx.repo(C.services).find({ where: { kind: 'tulong' }, limit: 501 }),
    nowIso = now(req);
  bound(all.length);
  const memberKeys = (
    await recipientAliases(
      tx,
      d.identity.member_ids.map((m) => d.identity.member_keys[m]!),
    )
  ).keys;
  const lastIn = (packs: FamilyPack[], cycle: string) => {
    const pack = packs.find((x) => x.cycle_id === cycle);
    return pack ? { ...pack } : null;
  };
  const programs = [];
  for (const svc of all) {
    const h = await head(tx, svc.key);
    if (!h?.active) continue;
    try {
      const p = await program(req, tx, svc.key, 'relief'),
        o = await options(tx, p),
        cycle = o.cycles.find((c) => c.id === h.active!.material.cycle_id && c.active),
        item = o.items.find((i) => i.id === h.active!.material.items[0].item_id && i.active);
      if (!cycle || !item) continue;
      const packs = await familyPacks(tx, { programKey: svc.key, memberKeys, excludeIntakeId: id }),
        earlier = await earlierOperations(tx, p, o, h.active, nowIso),
        any = packs[0];
      programs.push({
        program: p.label,
        publication: h.active,
        cycle,
        items: [item],
        eligibility: o.eligibility[0]!,
        operations: [
          { publication: h.active, cycle, items: [item], latest: true, family_last_pack: lastIn(packs, cycle.id) },
          ...earlier.map((e) => ({
            publication: e.publication,
            cycle: e.cycle,
            items: [e.item],
            latest: false,
            family_last_pack: lastIn(packs, e.cycle.id),
          })),
        ],
        family_last_pack: any
          ? { ...any, operation_label: (await tx.repo(C.reliefCycles).findOne({ id: any.cycle_id }))?.name ?? null }
          : null,
      });
    } catch (e) {
      if (e instanceof AppError && [403, 404].includes(e.statusCode)) continue;
      throw e;
    }
  }
  const m = op?.mapping ?? null,
    match = m
      ? programs.find(
          (p) =>
            p.operations.some(
              (x) =>
                x.publication.id === m.publication.id &&
                x.publication.material_hash === m.publication.material_hash &&
                x.cycle.id === m.cycle.id &&
                x.cycle.version === m.cycle.version &&
                x.items[0]!.id === m.line.item.id &&
                sameUnit(x.items[0]!.unit, m.line.item.unit),
            ) &&
            p.eligibility.service_version === m.eligibility.service_version &&
            p.eligibility.window_version === m.eligibility.window_version &&
            all.some((svc) => svc.key === p.eligibility.key && svc.status === 'Published'),
        )
      : null;
  if (m) await program(req, tx, m.program.key, 'relief', true);
  const refs = m ? [await tx.repo(C.reliefCycles).get(m.cycle.id), await tx.repo(C.reliefItems).get(m.line.item.id)] : [],
    at = req.server.deps.clock.now().getTime();
  const refsCurrent = refs.length === 2 && refs.every((r) => r && Date.parse(r.provenance.checked_at) <= at);
  const ev = evaluation(
    id,
    d.row.version,
    op?.version ?? 0,
    m,
    d.identity.fingerprint,
    !!match && refsCurrent && m?.identity_fingerprint === d.identity.fingerprint,
  );
  ev.evaluated_at = now(req);
  return S.OperationContext.parse({
    contract: S.ASSESS,
    actor: who.actor,
    intake: {
      id,
      version: d.row.version,
      // The page of step 2 takes no other word: an appeal, or a waiting request whose date has come, is under review here.
      stage: 'under_review',
      need: d.row.need,
      original_program: d.detail.program,
      family_label: d.detail.family.family_name,
    },
    operation: { id: op?.id ?? null, version: op?.version ?? 0 },
    applicable_assignment: d.detail.applicable_assignment,
    programs,
    identity: {
      status: d.identity.identity === 'verified_account' ? 'current' : 'needs_verification',
      source_label: 'Canonical resident household',
      fingerprint: d.identity.fingerprint,
      checked_at: now(req),
      reasons:
        d.identity.identity === 'verified_account'
          ? []
          : [{ code: 'IDENTITY_VERIFICATION_REQUIRED', detail: 'Current identity requires verification' }],
    },
    coverage: {
      status: 'unknown',
      complete_family_and_centre: false,
      generation: null,
      checked_at: null,
      reasons: [{ code: 'SHARED_COVERAGE_UNAVAILABLE', detail: 'Complete family and center history authority is not integrated' }],
      entries: [],
    },
    mapping: m,
    evaluation: ev,
    capabilities: { map: cap(programs.length > 0), evaluate: cap(!!m) },
    manual_decision: null,
    stock_effect: 'none',
    server_time: now(req),
  });
}
export async function map(req: FastifyRequest, tx: RepositoryFactory, id: string, b: z.infer<typeof S.MapBody>) {
  const d = await operational(req, tx, id),
    p = await program(req, tx, b.program_key, 'relief'),
    cmd = await command(req, tx, b, S.ASSESS, 'map', id);
  if (cmd.old) return { original: S.MappingOriginal.parse(cmd.old.result), current: await operationContext(req, tx, id) };
  const op = await tx.repo(C.reliefOperations).findOne({ intake_id: id }),
    h = await head(tx, b.program_key),
    o = await options(tx, p),
    active = h?.active;
  conflict(
    b.expected_intake_version === d.row.version &&
      b.expected_operation_version === (op?.version ?? 0) &&
      b.expected_identity_fingerprint === d.identity.fingerprint &&
      b.expected_coverage_generation === null,
  );
  if (!active) throw new AppError(409, 'RULE_PUBLICATION_REQUIRED', 'Publish a complete program rule first');
  // The newest operation (the active rule), or an earlier one still open (Ella, 20 Dec 2026).
  const chosen =
    active.id === b.expected_publication_id
      ? active
      : (await earlierOperations(tx, p, o, active, now(req))).find((e) => e.publication.id === b.expected_publication_id)?.publication;
  conflict(!!chosen && chosen.revision === b.expected_rule_revision && chosen.material_hash === b.expected_material_hash);
  const cycle = o.cycles.find((c) => c.id === b.cycle_id && c.active),
    item = o.items.find((i) => i.id === b.line.item_id && i.active),
    material = chosen!.material,
    line = material.items[0];
  if (!cycle || !item || cycle.office.id !== item.office.id || cycle.id !== material.cycle_id || item.id !== line.item_id)
    throw new AppError(422, 'MAPPING_REFERENCE_REQUIRED', 'Use the publication cycle/item and current scoped references');
  // 26 Dec 2026: past its closing time an operation gives nothing any more, but a request that nobody had matched before can
  // only be declined once it is matched. So it still goes into it: its dates and later changes to the program don't matter.
  const cycleRow = await tx.repo(C.reliefCycles).require(cycle.id),
    ended = operationEnded(cycleRow, now(req));
  if (!ended) {
    referenceChecked(req, cycleRow.provenance);
    referenceChecked(req, (await tx.repo(C.reliefItems).require(item.id)).provenance);
  }
  conflict(
    cycle.version === b.expected_cycle_version &&
      bodyHash(item.unit) === bodyHash(b.line.unit) &&
      sameUnit(line.unit, item.unit) &&
      (ended || programHolds(material, p.svc, p.window)),
  );
  const quantity = positive(atoms(b.line.quantity, item.unit.precision)),
    maximum = atoms(line.quantity_rule.amount, item.unit.precision);
  if (quantity > maximum || (line.quantity_rule.kind === 'exact' && quantity !== maximum))
    throw new AppError(422, 'MAPPING_QUANTITY_RULE', 'Assessed quantity must follow the active published rule');
  const mapping = S.Mapping.parse({
    version: (op?.mapping.version ?? 0) + 1,
    program: p.label,
    publication: { id: chosen!.id, revision: chosen!.revision, material_hash: chosen!.material_hash },
    eligibility: o.eligibility[0],
    cycle,
    line: { item, quantity: b.line.quantity },
    identity_fingerprint: d.identity.fingerprint,
    coverage_generation: null,
    recorded_at: now(req),
    actor: p.actor,
    assignment_id: p.assignment.id,
    assignment_version: p.assignment.version,
  });
  const row = op
    ? await tx.repo(C.reliefOperations).update(op.id, { mapping }, op.version)
    : await tx.repo(C.reliefOperations).insert({ intake_id: id, mapping });
  const original = S.MappingOriginal.parse({
    namespace: S.ASSESS,
    client_uuid: b.client_uuid,
    attempt_id: b.attempt_id,
    kind: 'map',
    actor_user_id: p.actor.user_id,
    acting_person_id: p.actor.person_id,
    intake_id: id,
    intake_version: d.row.version,
    operation_id: row.id,
    before_version: op?.version ?? 0,
    operation_version: row.version,
    mapping_version: mapping.version,
    publication_id: chosen!.id,
    publication_revision: chosen!.revision,
    assignment_id: p.assignment.id,
    assignment_version: p.assignment.version,
    recorded_at: now(req),
  });
  await remember(req, tx, S.ASSESS, 'map', id, b, cmd.digest, original);
  return { original, current: await operationContext(req, tx, id) };
}
export async function recover(req: FastifyRequest, tx: RepositoryFactory, uuid: string, namespace: string) {
  const who = await staff(req, tx),
    cmd = await tx.repo(C.reliefRuleCommands).findOne({ actor_user_id: who.actor.user_id, client_uuid: uuid });
  if (!cmd || cmd.namespace !== namespace || cmd.acting_person_id !== who.actor.person_id)
    throw new AppError(
      404,
      namespace === S.RULES ? 'RULE_COMMAND_UNRESOLVED' : 'MAPPING_COMMAND_UNRESOLVED',
      'No resolved own command; retain pending identity',
    );
  if (namespace === S.RULES) {
    await program(req, tx, cmd.resource_id, 'allowance');
    return { original: S.RuleOriginal.parse(cmd.result), current: await ruleContext(req, tx, cmd.resource_id) };
  }
  const original = S.MappingOriginal.parse(cmd.result),
    op = await tx.repo(C.reliefOperations).require(original.operation_id),
    publication = await tx.repo(C.reliefRulePublications).require(original.publication_id);
  await program(req, tx, publication.program_key, 'relief');
  await program(req, tx, op.mapping.program.key, 'relief');
  return { original, current: await operationContext(req, tx, cmd.resource_id) };
}

/**
 * Relief plan 4.2 (18 Dec 2026): before "Stop giving relief now" (the revoke), staff see how many of the program's
 * requests it affects: approved or reserved and not collected, released and not yet received, under review (an appeal and
 * a make-up pack waiting for its second approval included, as in the request list's To review), and waiting.
 */
export async function revokeImpact(req: FastifyRequest, tx: RepositoryFactory, key: string) {
  await program(req, tx, key, 'read');
  // Approvals are the program's claims (indexed by program); requests in review are found by stage, then by the
  // program staff chose for them (the request itself keeps the resident's choice, usually none).
  const claims = await approvalsByState(tx, key);
  const claimed = (...states: string[]) => states.reduce((n, state) => n + (claims[state] ?? 0), 0);
  let under_review = 0,
    waiting = 0,
    makeUps = 0;
  for (const row of await requestsIn(tx, ['under_review', 'waiting', 'make_up_pending', 'appeal_under_review'])) {
    if ((row.chosen?.program_key ?? row.program_key) !== key) continue;
    if (row.stage === 'waiting') waiting++;
    else under_review++;
    if (row.stage === 'make_up_pending') makeUps++;
  }
  return S.RevokeImpact.parse({
    contract: S.RULES,
    program_key: key,
    // A make-up pack holds an approval from the moment it is asked for; until the second one it is counted in review only.
    approved: Math.max(0, claimed('approved', 'reserved') - makeUps),
    released: claimed('released'),
    under_review,
    waiting,
    server_time: now(req),
  });
}
