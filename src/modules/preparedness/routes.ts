import { isDeepStrictEqual } from 'node:util';
import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { C, type AssessmentRow, type BarangayRow } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { manilaDate } from '../../lib/time.ts';
import { pageAfterId } from '../../lib/pagination.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { requireCitizen } from '../../plugins/auth.ts';
import { can, canOpenSub, inScope } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import { assertCan, assertInScope, assertSub, requireStaff, scopeIn, staffGuard, type StaffContext } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { tellNext, type Waits } from '../next-person/people.ts';
import {
  Action,
  AssessmentWrite,
  ChecklistWrite,
  CitizenBundle,
  Domain,
  Group,
  History,
  PlanningItem,
  PublishWrite,
  Risk,
  StaffBundle,
} from './schemas.ts';
import { assessmentGroup, ensureAssessment, ensureChecklist, freshness, publicRisk, recordHistory, staffBundle } from './service.ts';

const item = 'Barangay preparedness';
const guard = { tab: 'sakuna', sub: item, item, action: 'View' };
const bearer = [{ bearerAuth: [] }];
const params = z.object({ id: z.string().min(1) });
const paging = { limit: z.coerce.number().int().min(1).max(100).default(50), cursor: z.string().optional() };
const description =
  'Dedicated Sakuna / Barangay preparedness sub-function + View. PATCH requires Edit; validation/publication additionally requires Publish. Planning checks never assert operational resource availability.';

async function scoped(req: FastifyRequest, tx: RepositoryFactory, id: string, edit = false) {
  const ctx = await requireStaff(req);
  if (edit) assertCan(ctx.person, 'sakuna', item, 'Edit');
  const barangay = await tx.repo(C.barangays).get(id);
  if (!barangay) throw new AppError(404, 'NOT_FOUND', 'No such registered barangay');
  assertInScope(ctx.person, 'sakuna', barangay.name);
  return barangay;
}
const complete = (a: AssessmentRow, today: string) =>
  !!a.hazard && !!a.source && !!a.method && a.risk !== 'unassessed' && freshness(a, today) === 'current';
function assertEvidence(a: AssessmentRow, today: string) {
  if (!complete(a, today))
    throw new AppError(
      409,
      'ASSESSMENT_EVIDENCE_REQUIRED',
      'Recorded hazard/category, source, assessment date, method and current explicit expiry are required',
    );
}

/**
 * E2E 10 Dec 2026: validation is an independent review, as the incident closure review is (command/cases.ts): someone other
 * than the person who recorded the current evidence validates it, and viewing as someone else does not count. The recorder
 * is `recorded_by_user_id`; an assessment last changed before that field existed is read from its history (the latest edit
 * that changed a field). An assessment nobody recorded leaves nobody to exclude.
 */
async function assertIndependentValidator(tx: RepositoryFactory, row: AssessmentRow, ctx: StaffContext) {
  if (ctx.viewingAs)
    throw new AppError(
      403,
      'INDEPENDENT_VALIDATION_REQUIRED',
      'Validating needs your own account. Return to your own account, then validate the assessment.',
    );
  if ((await recorderOf(tx, row)) === ctx.user.id)
    throw new AppError(
      403,
      'INDEPENDENT_VALIDATION_REQUIRED',
      'You recorded this assessment, so someone else must validate it. Ask another staff member who can validate barangay preparedness.',
    );
}
/** The account that recorded the current evidence, or null. */
async function recorderOf(tx: RepositoryFactory, row: AssessmentRow): Promise<string | null> {
  if (row.recorded_by_user_id !== undefined) return row.recorded_by_user_id;
  const history = await tx
    .repo(C.preparednessHistory)
    .find({ where: { entity: 'assessment', entity_id: row.id }, order: 'desc', limit: HISTORY_LOOKBACK });
  return history.find((h) => /^edit:[^:]/.test(h.reason))?.actor_user_id ?? null;
}
/** How far back an older assessment's history is read for its recorder; the latest evidence edit is a few rows back. */
const HISTORY_LOOKBACK = 200;
/**
 * One notice a day for each barangay, because the evidence is often saved in several steps. But once somebody validated it or sent
 * it back, the next change waits for them again: they hear about that one on the same day too.
 */
async function toValidateKey(tx: RepositoryFactory, row: AssessmentRow, today: string): Promise<string> {
  const last = (
    await tx
      .repo(C.preparednessHistory)
      .find({ where: { entity: 'assessment', entity_id: row.id }, order: 'desc', limit: HISTORY_LOOKBACK })
  ).find((h) => h.reason.startsWith('validate:'));
  return `preparedness:${row.id}:to-validate:${today}${last ? `:${last.id}` : ''}`;
}
/** Who validates this assessment: "Edit" and "Publish" for its barangay, never the one who recorded what it says now. */
async function validationWaits(tx: RepositoryFactory, row: AssessmentRow): Promise<Waits> {
  const recorder = await recorderOf(tx, row);
  return {
    waiting: row.validation.state === 'pending',
    needs: { item, action: 'Publish' },
    may: (p) =>
      canOpenSub(p, 'sakuna', subSlug(item)) &&
      ['View', 'Edit', 'Publish'].every((action) => can(p, 'sakuna', item, action)) &&
      inScope(p, 'sakuna', row.barangay),
    did: (m) => m.user_id === recorder,
  };
}
/** The same for a barangay's page, asked by whoever may open it. */
export async function barangayWaits(req: FastifyRequest, tx: RepositoryFactory, barangayId: string): Promise<Waits> {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'sakuna', item);
  assertCan(ctx.person, 'sakuna', item, 'View');
  return validationWaits(tx, await ensureAssessment(tx, await scoped(req, tx, barangayId)));
}

/** History cursor: `<created_at>|<id>` of the last row sent. */
const historyCursor = (h: { created_at: string; id: string }) => Buffer.from(`${h.created_at}|${h.id}`, 'utf8').toString('base64url');
function afterCursor(cursor: string): { at: string; id: string } {
  const raw = Buffer.from(cursor, 'base64url').toString('utf8');
  const i = raw.lastIndexOf('|');
  if (i < 1 || i === raw.length - 1)
    throw new AppError(400, 'INVALID_CURSOR', 'The list changed since it was loaded. Reload it and try again.', { field: 'cursor' });
  return { at: raw.slice(0, i), id: raw.slice(i + 1) };
}
/**
 * E2E 10 Dec 2026: an assessment's history newest first by (created_at, id), `limit` rows after `cursor` (keyset, so rows
 * added meanwhile never shift a page). Reads limit + 21 rows at a time, more only when many rows share the cursor's time.
 */
async function historyPage(tx: RepositoryFactory, assessmentId: string, limit: number, cursor: string | undefined) {
  const after = cursor ? afterCursor(cursor) : null;
  // created_at <= after.at (ISO timestamps are fixed width, so "< at + \u0000" is "<= at"); the ties already sent are dropped.
  const range = after ? { range: { field: 'created_at' as const, lt: `${after.at}\u0000` } } : {};
  for (let fetch = limit + 1 + 20; ; fetch *= 2) {
    const raw = await tx
      .repo(C.preparednessHistory)
      .find({ where: { entity: 'assessment', entity_id: assessmentId }, ...range, order: 'desc', limit: fetch });
    const rows = after ? raw.filter((h) => h.created_at < after.at || (h.created_at === after.at && h.id < after.id)) : raw;
    if (rows.length > limit || raw.length < fetch)
      return { items: rows.slice(0, limit), next_cursor: rows.length > limit ? historyCursor(rows[limit - 1]!) : null };
  }
}

async function editAssessment(req: FastifyRequest, tx: RepositoryFactory, barangay: BarangayRow, b: z.infer<typeof AssessmentWrite>) {
  const ctx = await requireStaff(req);
  if (b.validation) assertCan(ctx.person, 'sakuna', item, 'Publish');
  const row = await ensureAssessment(tx, barangay);
  assertVersion('preparedness_assessments', row, b.expected_version);
  const today = manilaDate(req.server.deps.clock.now());
  const now = req.server.deps.clock.now().toISOString();
  const fields = b.fields ?? {};
  const changed = Object.keys(fields).filter(
    (k) => !isDeepStrictEqual((fields as Record<string, unknown>)[k], (row as unknown as Record<string, unknown>)[k]),
  );
  const next: AssessmentRow = { ...row, ...fields, actions: structuredClone(row.actions) };
  if ((next.assessed_on && next.assessed_on > today) || (next.assessed_on && next.expires_on && next.expires_on < next.assessed_on))
    throw new AppError(400, 'INVALID_ASSESSMENT_DATES', 'Assessment cannot be future dated; expiry cannot precede assessment');
  if (fields.household_refs) {
    if (new Set(fields.household_refs).size !== fields.household_refs.length)
      throw new AppError(400, 'INVALID_HOUSEHOLD_REFERENCE', 'Repeated household reference');
    for (const id of fields.household_refs) {
      const h = await tx.repo(C.households).get(id);
      if (!h || h.barangay_id !== barangay.id)
        throw new AppError(400, 'INVALID_HOUSEHOLD_REFERENCE', 'Household references must belong to this barangay');
    }
  }
  const affected = new Set<z.infer<typeof Domain>>();
  if (changed.length) {
    next.validation = { state: 'pending', source: '', actor_user_id: null, at: null };
    next.publication = null;
    next.recorded_by_user_id = ctx.user.id;
    const common = changed.some((k) => ['hazard', 'risk', 'source', 'assessed_on', 'method', 'expires_on', 'gaps'].includes(k));
    if (common) for (const domain of Domain.options) affected.add(domain);
    if (changed.some((k) => ['exposed_households', 'vulnerable_groups', 'household_refs'].includes(k))) affected.add('assistance');
    if (changed.some((k) => ['assets', 'assets_source'].includes(k))) affected.add('response');
    if (changed.some((k) => ['capacity', 'capacity_source'].includes(k))) affected.add('centres');
  }
  if (
    b.actions &&
    (new Set(b.actions.map((a) => a.id)).size !== b.actions.length || b.actions.some((a) => !row.actions.some((old) => old.id === a.id)))
  )
    throw new AppError(400, 'INVALID_READINESS_CHECK', 'Checks must be unique IDs from this assessment');
  next.actions = next.actions.map((action) => {
    const incoming = b.actions?.find((a) => a.id === action.id);
    const proposed = { ...action, ...incoming };
    const edited = action.owner !== proposed.owner || action.evidence !== proposed.evidence;
    if (affected.has(action.domain) || (action.status === 'complete' && edited)) {
      if (proposed.status === 'complete') proposed.status = 'open';
      proposed.confirmed = null;
    }
    if (proposed.status === 'complete') {
      if (!proposed.owner || !proposed.evidence)
        throw new AppError(400, 'READINESS_EVIDENCE_REQUIRED', 'Planning completion requires an owner and evidence');
      proposed.confirmed = action.confirmed ?? { actor_user_id: ctx.user.id, at: now };
    } else proposed.confirmed = null;
    return proposed;
  });
  if (b.validation) {
    if (b.validation.state === 'validated') {
      if (changed.length) throw new AppError(409, 'REVALIDATION_REQUIRED', 'Save changed evidence and reload before explicit validation');
      assertEvidence(next, today);
      await assertIndependentValidator(tx, row, ctx);
    }
    next.validation = { ...b.validation, actor_user_id: ctx.user.id, at: now };
    if (b.validation.state !== 'validated') next.publication = null;
  }
  if (isDeepStrictEqual(next, row)) {
    markNoChange(req);
    return staffBundle(row, today);
  }
  const { id: _id, version: _version, created_at: _created, updated_at: _updated, ...patch } = next;
  const saved = await tx.repo(C.preparednessAssessments).update(row.id, patch, row.version);
  // E2E 10 Dec 2026: a validation change with no evidence edit says so (`validate:<state>`); it read `edit::reopened:`
  // like a planning-check save. An evidence edit stays `edit:<fields>:…`, which is how an older assessment's recorder is found.
  const validated = !changed.length && !!b.validation && !isDeepStrictEqual(next.validation, row.validation);
  const reason = validated ? `validate:${next.validation.state}` : `edit:${changed.join(',')}:reopened:${[...affected].join(',')}`;
  await recordHistory(tx, 'assessment', row, saved, reason, req);
  await appendAudit(tx, req, {
    action: 'preparedness.update',
    entity: 'preparedness_assessment',
    entity_id: row.id,
    before: row,
    after: saved,
  });
  // Only once it can be validated.
  if (changed.length && complete(saved, today))
    await tellNext(
      tx,
      await validationWaits(tx, saved),
      { user_id: ctx.user.id },
      {
        category: 'sakuna',
        level: 'info',
        title: `The preparedness check of ${barangay.name} waits for your approval`,
        detail: 'Somebody else recorded it. Read it, then validate it.',
        link: `/sakuna/barangay-preparedness/profile/${barangay.id}`,
        link_label: 'Open the check',
        key: await toValidateKey(tx, row, today),
      },
    );
  return staffBundle(saved, today);
}

export const preparednessRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store, clock } = app.deps;
  const today = () => manilaDate(clock.now());
  app.get(
    '/staff/barangays/:id/preparedness',
    {
      preHandler: staffGuard(guard),
      schema: {
        tags: ['sakuna'],
        operationId: 'getBarangayPreparedness',
        summary: 'Scoped assessment and five planning checks',
        description,
        security: bearer,
        params,
        response: { 200: StaffBundle, ...errorResponses(401, 403, 404) },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const a = await ensureAssessment(tx, await scoped(req, tx, req.params.id));
        await appendAudit(tx, req, { action: 'preparedness.read', entity: 'preparedness_assessment', entity_id: a.id });
        return staffBundle(a, today());
      }),
  );
  app.patch(
    '/staff/barangays/:id/preparedness',
    {
      preHandler: staffGuard(guard),
      schema: {
        tags: ['sakuna'],
        operationId: 'patchBarangayPreparedness',
        summary: 'Versioned assessment, independent planning and validation update',
        description,
        security: bearer,
        params,
        body: AssessmentWrite,
        response: { 200: StaffBundle, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    (req) => store.run(async (tx) => editAssessment(req, tx, await scoped(req, tx, req.params.id, true), req.body)),
  );
  app.patch(
    '/staff/barangays/:id/preparedness/publication',
    {
      preHandler: staffGuard(guard),
      schema: {
        tags: ['sakuna'],
        operationId: 'publishBarangayPreparedness',
        summary: 'Explicitly publish or withdraw validated current public risk',
        description,
        security: bearer,
        params,
        body: PublishWrite,
        response: { 200: StaffBundle, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const barangay = await scoped(req, tx, req.params.id, true);
        const ctx = await requireStaff(req);
        assertCan(ctx.person, 'sakuna', item, 'Publish');
        const row = await ensureAssessment(tx, barangay);
        assertVersion('preparedness_assessments', row, req.body.expected_version);
        if (req.body.published) {
          assertEvidence(row, today());
          if (row.validation.state !== 'validated')
            throw new AppError(409, 'VALIDATION_REQUIRED', 'Validate the current evidence before publication');
        }
        if (!!row.publication === req.body.published) {
          markNoChange(req);
          return staffBundle(row, today());
        }
        const publication = req.body.published
          ? { actor_user_id: ctx.user.id, at: clock.now().toISOString(), revision: row.version + 1 }
          : null;
        const saved = await tx.repo(C.preparednessAssessments).update(row.id, { publication }, row.version);
        await recordHistory(tx, 'assessment', row, saved, publication ? 'publish' : 'withdraw', req);
        await appendAudit(tx, req, {
          action: 'preparedness.publish',
          entity: 'preparedness_assessment',
          entity_id: row.id,
          before: row,
          after: saved,
        });
        return staffBundle(saved, today());
      }),
  );
  app.get(
    '/staff/barangays/:id/preparedness/history',
    {
      preHandler: staffGuard(guard),
      schema: {
        tags: ['sakuna'],
        operationId: 'getBarangayPreparednessHistory',
        summary: 'Scoped assessment evidence and invalidation history, newest first',
        description: `${description} E2E 10 Dec 2026: newest first by (created_at, id), with a keyset cursor (a cursor from before reads as 400 INVALID_CURSOR: reload the history); each row names the staff person who acted and their role then (actor_name, actor_role).`,
        security: bearer,
        params,
        querystring: z.object(paging),
        response: { 200: z.object({ items: z.array(History), next_cursor: z.string().nullable() }), ...errorResponses(400, 401, 403, 404) },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const a = await ensureAssessment(tx, await scoped(req, tx, req.params.id));
        await appendAudit(tx, req, { action: 'preparedness.history_read', entity: 'preparedness_assessment', entity_id: a.id });
        const page = await historyPage(tx, a.id, req.query.limit, req.query.cursor);
        return {
          ...page,
          items: page.items.map((h) => ({
            ...h,
            actor_name: h.actor_name?.trim() ? h.actor_name : null,
            actor_role: h.actor_role?.trim() ? h.actor_role : null,
          })),
        };
      }),
  );
  app.get(
    '/staff/barangay-preparedness',
    {
      preHandler: staffGuard(guard),
      schema: {
        tags: ['sakuna'],
        operationId: 'listBarangayPreparedness',
        summary: 'Scoped recorded-category priority and provenance groups',
        description,
        security: bearer,
        querystring: z.object({
          ...paging,
          q: z.string().trim().max(200).optional(),
          risk: Risk.optional(),
          validation: z.enum(['draft', 'pending', 'validated']).optional(),
          group: Group.optional(),
        }),
        response: {
          200: z.object({
            items: z.array(StaffBundle),
            next_cursor: z.string().nullable(),
            total: z.number().int(),
            groups: z.record(z.string(), z.number().int()),
          }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const ctx = await requireStaff(req);
        const cutoff = today();
        // Reference data is bounded (27 barangays); scope is applied before initialization, filters or aggregates.
        const barangays = await tx.repo(C.barangays).find({ in: scopeIn(ctx.person, 'sakuna', { barangay: 'name' }) });
        const records = [];
        for (const barangay of barangays) records.push(await ensureAssessment(tx, barangay));
        const filtered = records.filter(
          (a) =>
            (!req.query.q || a.barangay.toLowerCase().includes(req.query.q.toLowerCase())) &&
            (!req.query.risk || a.risk === req.query.risk) &&
            (!req.query.validation || a.validation.state === req.query.validation) &&
            (!req.query.group || assessmentGroup(a, cutoff) === req.query.group),
        );
        const groups = { validated: 0, pending: 1, stale: 2, unassessed: 3 };
        const risks = { high: 0, moderate: 1, low: 2, unassessed: 3 };
        filtered.sort(
          (a, b) =>
            groups[assessmentGroup(a, cutoff)] - groups[assessmentGroup(b, cutoff)] ||
            risks[a.risk] - risks[b.risk] ||
            a.barangay.localeCompare(b.barangay) ||
            a.id.localeCompare(b.id),
        );
        const page = pageAfterId(filtered, req.query.cursor, req.query.limit);
        const counts = { validated: 0, pending: 0, stale: 0, unassessed: 0 };
        for (const a of filtered) counts[assessmentGroup(a, cutoff)]++;
        return {
          items: page.items.map((a) => staffBundle(a, cutoff)),
          next_cursor: page.next_cursor,
          total: filtered.length,
          groups: counts,
        };
      }),
  );

  async function citizen(req: FastifyRequest, tx: RepositoryFactory) {
    const principal = await requireCitizen(req);
    const account = await tx.repo(C.residentAccounts).require(principal.account.id);
    return { account, checklist: await ensureChecklist(tx, account, today(), req) };
  }
  app.get(
    '/staff/preparedness-actions',
    {
      preHandler: staffGuard(guard),
      schema: {
        tags: ['sakuna'],
        operationId: 'listPreparednessPlanningActions',
        summary: 'Scoped independent planning checks with filters before pagination',
        description,
        security: bearer,
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(100).default(8),
          cursor: z.string().optional(),
          domain: Domain.optional(),
          status: Action.shape.status.optional(),
          unresolved: z.enum(['true', 'false']).optional(),
          q: z.string().trim().max(200).optional(),
        }),
        response: {
          200: z.object({ items: z.array(PlanningItem), total: z.number().int(), next_cursor: z.string().nullable() }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const ctx = await requireStaff(req);
        const barangays = await tx.repo(C.barangays).find({ in: scopeIn(ctx.person, 'sakuna', { barangay: 'name' }) });
        const actions = [];
        for (const barangay of barangays.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))) {
          const a = await ensureAssessment(tx, barangay);
          for (const action of a.actions)
            actions.push({
              ...action,
              barangay_id: barangay.id,
              barangay: barangay.name,
              assessment_version: a.version,
              planning_only: true as const,
            });
        }
        const filtered = actions.filter(
          (a) =>
            (!req.query.domain || a.domain === req.query.domain) &&
            (!req.query.status || a.status === req.query.status) &&
            (req.query.unresolved !== 'true' || a.status !== 'complete') &&
            (!req.query.q || `${a.barangay} ${a.owner} ${a.evidence}`.toLowerCase().includes(req.query.q.toLowerCase())),
        );
        return { ...pageAfterId(filtered, req.query.cursor, req.query.limit), total: filtered.length };
      }),
  );
  app.get(
    '/citizen/preparedness',
    {
      schema: {
        tags: ['sakuna'],
        operationId: 'getCitizenPreparedness',
        summary: 'Own self-checks and approved registered-barangay public risk only',
        security: bearer,
        response: { 200: CitizenBundle, ...errorResponses(401, 403) },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const { account, checklist } = await citizen(req, tx);
        return { checklist, public_risk: await publicRisk(tx, account, today()) };
      }),
  );
  app.patch(
    '/citizen/preparedness/checklist',
    {
      schema: {
        tags: ['sakuna'],
        operationId: 'patchCitizenPreparednessChecklist',
        summary: 'Explicit own-account self-check save, separate from municipal planning',
        security: bearer,
        body: ChecklistWrite,
        response: { 200: CitizenBundle, ...errorResponses(400, 401, 403, 409) },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const { account, checklist } = await citizen(req, tx);
        assertVersion('preparedness_checklists', checklist, req.body.expected_version);
        const tasks = { ...checklist.tasks, ...req.body.tasks };
        if (isDeepStrictEqual(tasks, checklist.tasks)) return { checklist, public_risk: await publicRisk(tx, account, today()) };
        const saved = await tx.repo(C.preparednessChecklists).update(checklist.id, { tasks }, checklist.version);
        await recordHistory(tx, 'checklist', checklist, saved, 'citizen:explicit_save', req);
        return { checklist: saved, public_risk: await publicRisk(tx, account, today()) };
      }),
  );
};
