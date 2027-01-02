import { isDeepStrictEqual } from 'node:util';
import { noticeDisasterStarted } from '../disasters/access.ts';
import { noticeOfficeAccess } from '../staff-notices/service.ts';
import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { C, type DamageRow, type StaffProfileRow } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { manilaDate } from '../../lib/time.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { assertCan, assertInScope, requireStaff, staffGuard } from '../access/service.ts';
import {
  OfficeAccessItem,
  OfficeAccessPaging,
  addsOffice,
  assertNoGrantToDisabled,
  assignmentTarget,
  listOfficeAccess,
  officeAccessList,
  officeAccessReadGuard,
} from '../access/office-access.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { assertEventOpen, assertNotSender, filters, guard, permissions, scoped } from './access.ts';
import { Assessment, Bundle, Category, Command, Create, Event, Hazard, History, Level, Save } from './schemas.ts';
import {
  assertNeedOwners,
  bundle,
  EARLIEST_START,
  fileBytes,
  hash,
  history,
  identity,
  noticeDecided,
  noticeNeedsLeftBehind,
  noticeSent,
  startsTooEarly,
  validateContent,
} from './service.ts';
import { evidenceBundle } from './service.ts';
import type { ContentType } from './schemas.ts';
import { fullName } from '../../lib/format-name.ts';
import { OPEN_HOMES } from '../residents/households.ts';

const params = z.object({ id: z.uuid() });
const paging = { limit: z.coerce.number().int().min(1).max(100).default(50), cursor: z.string().optional() };
const bearer = [{ bearerAuth: [] }];
const errors = errorResponses(400, 401, 403, 404, 409);
const Access = z.object({ person_id: z.string(), office_ids: z.array(z.uuid()), version: z.number().int() });
const EventWrite = z
  .object({
    client_uuid: z.uuid(),
    name: z.string().trim().min(1).max(200),
    started_on: z.iso.date(),
    source: z.string().trim().max(1000).nullable().optional(),
    /** Sakuna review (23 Dec 2026): the type and signal level chosen on the Relief and Damage pages; left out, "other" and none. */
    hazard: Hazard.optional(),
    level: Level.optional(),
  })
  .strict();
const Sum = z.object({ known_sum: z.number().nullable(), unknown_record_count: z.number().int() });
const Aggregate = z.object({
  event_id: z.uuid(),
  cutoff: z.string(),
  sources: z.array(z.object({ id: z.uuid(), version: z.number(), content_revision: z.number() })),
  excluded_count: z.number(),
  families: Sum,
  people: Sum,
  houses_total: Sum,
  houses_partial: Sum,
  unique_identified_families: z.number(),
  unique_identified_people: z.number(),
  deduplicated_totals_complete: z.boolean(),
  category_estimates: z.array(z.object({ kind: Category, known_sum_php: z.string().nullable(), unknown_record_count: z.number() })),
  economic_loss_total: z.null(),
  needs: z.array(
    z.object({
      assessment_id: z.uuid(),
      description: z.string(),
      quantity: z.string().nullable(),
      unit: z.string(),
      owner_person_id: z.string(),
      proposed_resource_ref: z.string().nullable(),
      verified: z.literal(false),
    }),
  ),
});
const sum = (rows: DamageRow[], key: 'families' | 'people' | 'houses_total' | 'houses_partial') => {
  const values = rows.map((r) => r.data[key]);
  return {
    known_sum: values.every((v) => v === null) ? null : values.reduce<number>((a, v) => a + (v ?? 0), 0),
    unknown_record_count: values.filter((v) => v === null).length,
  };
};
const cents = (v: string) => {
  const [a, b = ''] = v.split('.');
  return BigInt(a!) * 100n + BigInt(b.padEnd(2, '0'));
};
const money = (v: bigint) => `${v / 100n}.${String(v % 100n).padStart(2, '0')}`;
const normalized = (data: ContentType): ContentType => ({
  ...data,
  observed_at: data.observed_at ? new Date(data.observed_at).toISOString() : null,
});

async function execute(
  req: FastifyRequest,
  tx: RepositoryFactory,
  id: string,
  action: string,
  b: z.infer<typeof Save> | z.infer<typeof Command>,
) {
  const required = action === 'save' ? 'Edit assessment' : action === 'submit' ? 'Submit assessment' : 'Validate assessment';
  const { ctx, row } = await scoped(req, tx, id, required, action !== 'save' && action !== 'submit');
  const requestHash = hash({ id, action, b, acting_person_id: ctx.person.id });
  const prior = await tx.repo(C.damageCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: b.client_uuid });
  if (prior) {
    if (prior.request_hash !== requestHash)
      throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already sent with different details. Start again from the page.');
    markNoChange(req);
    return bundle(req, tx, prior.result);
  }
  assertVersion('damage_assessments', row, b.expected_version);
  if (action !== 'validate') await assertEventOpen(tx, row.event_id);
  if (action === 'validate' || (action === 'correction' && row.status === 'submitted')) await assertNotSender(tx, row, ctx);
  const next = structuredClone(row);
  const source = 'source' in b ? b.source : '';
  if (action === 'save') {
    if (row.status !== 'draft' && row.status !== 'correction')
      throw new AppError(409, 'ASSESSMENT_LOCKED', 'Request correction before changing submitted or validated content');
    next.data = normalized((b as z.infer<typeof Save>).data);
    if (!isDeepStrictEqual(row.data, next.data)) {
      next.content_revision++;
      next.validated_revision = null;
    }
    await assertNeedOwners(tx, next);
    await validateContent(req, tx, next);
  } else if (action === 'submit') {
    if (row.status !== 'draft' && row.status !== 'correction')
      throw new AppError(409, 'INVALID_TRANSITION', 'Only drafts/corrections may be submitted');
    await assertNeedOwners(tx, row);
    const checked = await validateContent(req, tx, row, true);
    next.identity_fingerprint = checked.fingerprint;
    next.canonical_person_keys = checked.keys;
    next.status = 'submitted';
    next.submitted_revision = row.content_revision;
    next.validated_revision = null;
    next.review_source = source;
    next.correction_reason = '';
  } else if (action === 'validate') {
    if (row.status !== 'submitted' || row.submitted_revision !== row.content_revision)
      throw new AppError(409, 'INVALID_TRANSITION', 'Submit the current content before validation');
    const checked = await validateContent(req, tx, row, true);
    const command = b as z.infer<typeof Command>;
    if (!command.evidence_attested || command.evidence_digest !== checked.evidence_digest)
      throw new AppError(
        409,
        'EVIDENCE_REVIEW_REQUIRED',
        'Open every original file attached and confirm the current evidence before you continue.',
      );
    if (checked.fingerprint !== row.identity_fingerprint)
      throw new AppError(409, 'IDENTITY_SOURCE_CHANGED', 'The coverage changed. Ask for a correction, then send it again.');
    next.status = 'validated';
    next.validated_revision = row.content_revision;
    next.review_source = source;
  } else {
    if (row.status !== 'submitted' && row.status !== 'validated')
      throw new AppError(409, 'INVALID_TRANSITION', 'Only submitted or validated assessments may be reopened');
    const reason = (b as z.infer<typeof Command>).reason?.trim();
    if (!reason) throw new AppError(400, 'CORRECTION_REASON_REQUIRED', 'An actionable correction reason is required');
    next.status = 'correction';
    next.validated_revision = null;
    next.correction_reason = reason;
    next.review_source = source;
    next.content_revision++;
  }
  let saved = row;
  if (isDeepStrictEqual(next, row)) markNoChange(req);
  else {
    const { id: _id, version: _v, created_at: _c, updated_at: _u, ...patch } = next;
    saved = await tx.repo(C.damageAssessments).update(id, patch, row.version);
    await history(req, tx, saved, action, source || saved.data.source);
    await appendAudit(tx, req, { action: `damage.${action}`, entity: 'damage_assessment', entity_id: id, before: row, after: saved });
    if (action === 'validate') await noticeNeedsLeftBehind(tx, saved);
    if (action === 'submit') await noticeSent(tx, saved, ctx);
    if (action === 'validate' || action === 'correction') await noticeDecided(tx, saved, action, ctx);
  }
  await tx
    .repo(C.damageCommands)
    .insert({ actor_user_id: ctx.user.id, client_uuid: b.client_uuid, request_hash: requestHash, result: saved });
  return bundle(req, tx, saved);
}

/** The same rule assertNeedOwners() applies when the assessment is saved. */
const eligibleOwner = (s: StaffProfileRow, offices: string[] | undefined, office: string, barangay: string) =>
  (s.super_admin || !!offices?.includes(office)) && (s.scope === 'lgu' || s.scope.includes(barangay));

export const damageRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store, clock } = app.deps;
  const base = { tags: ['sakuna'], security: bearer };
  /** The office and barangay a need's owner is chosen for, when the caller may use both. */
  const ownerScope = async (req: FastifyRequest, q: { office_id: string; barangay_id: string }) => {
    const ctx = await permissions(req, store);
    const barangay = await store.repo(C.barangays).require(q.barangay_id);
    assertInScope(ctx.person, 'sakuna', barangay.name);
    await store.repo(C.offices).require(q.office_id);
    if (ctx.offices && !ctx.offices.includes(q.office_id))
      throw new AppError(403, 'OFFICE_OUT_OF_SCOPE', 'This office is outside your assignment');
    return barangay;
  };
  app.get(
    '/staff/damage-context',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'getDamageContext',
        summary: 'Allowed offices and canonical disaster assessment references',
        response: {
          200: z.object({
            person_id: z.string(),
            office_ids: z.array(z.uuid()),
            offices: z.array(z.object({ id: z.uuid(), name: z.string() })),
            barangays: z.array(z.object({ id: z.uuid(), name: z.string() })),
            photo_optional_by_phone: z.boolean().meta({
              description:
                'True from the version on that takes a report given by phone or radio without a photo (S14, 26 Dec 2026). An older server leaves it out',
            }),
            server_time: z.string().meta({
              description:
                'The time now, as the server has it. A new report starts from it: a time later than this is refused, and a computer’s clock can run fast (25 Dec 2026)',
            }),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const ctx = await permissions(req, store);
      const all = await store.repo(C.offices).find(ctx.offices ? { in: { id: ctx.offices } } : {});
      // A barangay's own report goes to the MDRRMO, which checks it: there is nothing to choose.
      const mdrrmo = !ctx.offices && !ctx.person.superAdmin ? all.filter((o) => o.key === 'mdrrmo') : [];
      const offices = mdrrmo.length ? mdrrmo : all;
      const barangays = await store.repo(C.barangays).find(ctx.person.scope === 'lgu' ? {} : { in: { name: ctx.person.scope } });
      return {
        person_id: ctx.person.id,
        office_ids: offices.map((o) => o.id),
        offices: offices.map((o) => ({ id: o.id, name: o.name })),
        barangays: barangays.map((b) => ({ id: b.id, name: b.name })),
        photo_optional_by_phone: true,
        server_time: clock.now().toISOString(),
      };
    },
  );
  app.get(
    '/staff/damage-barangays/:id/families',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listDamageCanonicalFamilies',
        summary: 'Scoped canonical families and deduplicable head/member references',
        params,
        querystring: z.object({ ...paging, office_id: z.uuid() }),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.uuid(),
                name: z.string(),
                version: z.number(),
                people: z.array(z.object({ id: z.uuid(), name: z.string(), canonical_key: z.string() })),
              }),
            ),
            next_cursor: z.string().nullable(),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const ctx = await permissions(req, store);
      const barangay = await store.repo(C.barangays).require(req.params.id);
      assertInScope(ctx.person, 'sakuna', barangay.name);
      await store.repo(C.offices).require(req.query.office_id);
      if (ctx.offices && !ctx.offices.includes(req.query.office_id))
        throw new AppError(403, 'OFFICE_OUT_OF_SCOPE', 'This office is outside your assignment');
      const page = await store.repo(C.families).list({ ...req.query, where: { barangay_id: barangay.id }, in: OPEN_HOMES });
      const items = [];
      for (const family of page.items) {
        const head = await store.repo(C.individuals).get(family.head_individual_id);
        const members = await store.repo(C.familyMembers).find({ where: { family_id: family.id } });
        const people = members.map((m) => ({
          id: m.id,
          name: m.full_name,
          canonical_key: m.linked_account_id ? `account:${m.linked_account_id}` : `member:${m.id}`,
        }));
        if (head)
          people.unshift({
            id: head.id,
            name: fullName(head),
            canonical_key: `account:${head.account_id}`,
          });
        items.push({ id: family.id, name: family.family_name, version: family.version, people });
      }
      return { items, next_cursor: page.next_cursor };
    },
  );
  // E2E review (16 Dec 2026): the form picks who follows up a need from a list of names, not a typed staff ID.
  app.get(
    '/staff/damage-owners',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listDamageNeedOwners',
        summary: 'Staff who can be named as accountable for a need in an allowed office and barangay, by name',
        querystring: z.object({ office_id: z.uuid(), barangay_id: z.uuid() }),
        response: { 200: z.object({ items: z.array(z.object({ person_id: z.string(), name: z.string() })) }), ...errors },
      },
    },
    async (req) => {
      const barangay = await ownerScope(req, req.query);
      const staff = await store.repo(C.staffProfiles).find({});
      const offices = new Map((await store.repo(C.damageAccess).find({})).map((a) => [a.person_id, a.office_ids]));
      const eligible = staff.filter((s) => eligibleOwner(s, offices.get(s.person_id), req.query.office_id, barangay.name));
      const users = await store.repo(C.users).find({ in: { id: eligible.map((s) => s.user_id) } });
      const on = new Set(users.filter((u) => !u.disabled_at).map((u) => u.id));
      return {
        items: eligible
          .filter((s) => on.has(s.user_id))
          .map((s) => ({ person_id: s.person_id, name: s.display_name }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      };
    },
  );
  app.get(
    '/staff/damage-owners/:personId',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'getDamageNeedOwner',
        summary: 'Resolve a canonical accountable owner within an allowed office and barangay',
        params: z.object({ personId: z.string().min(1) }),
        querystring: z.object({ office_id: z.uuid(), barangay_id: z.uuid() }),
        response: { 200: z.object({ person_id: z.string(), name: z.string() }), ...errors },
      },
    },
    async (req) => {
      const barangay = await ownerScope(req, req.query);
      const owner = await store.repo(C.staffProfiles).findOne({ person_id: req.params.personId });
      const acl = owner ? await store.repo(C.damageAccess).findOne({ person_id: owner.person_id }) : null;
      if (!owner || !eligibleOwner(owner, acl?.office_ids, req.query.office_id, barangay.name))
        throw new AppError(404, 'NOT_FOUND', 'No eligible accountable staff owner');
      return { person_id: owner.person_id, name: owner.display_name };
    },
  );
  app.get(
    '/staff/damage-office-access',
    {
      preHandler: staffGuard(officeAccessReadGuard),
      schema: {
        ...base,
        operationId: 'listDamageOfficeAccess',
        summary: 'Current explicit assessment office assignments with versions, and the office catalog; never grants actions',
        querystring: OfficeAccessPaging,
        response: { 200: officeAccessList(OfficeAccessItem), ...errors },
      },
    },
    async (req) => listOfficeAccess(store, C.damageAccess, req.query, () => ({})),
  );
  app.put(
    '/staff/damage-office-access/:personId',
    {
      preHandler: staffGuard({ tab: 'access', sub: 'Permissions', item: 'Permissions', action: 'Grant' }),
      schema: {
        ...base,
        operationId: 'putDamageOfficeAccess',
        summary: 'Explicit versioned assessment office assignment',
        params: z.object({ personId: z.string().min(1) }),
        body: z.object({ expected_version: z.number().int().min(0), office_ids: z.array(z.uuid()).max(100) }).strict(),
        response: { 200: Access, ...errors },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const ctx = await requireStaff(req);
        assertCan(ctx.person, 'access', 'Permissions', 'Revoke');
        const t = await assignmentTarget(tx, ctx, req.params.personId),
          staff = t.profile;
        const ids = [...new Set(req.body.office_ids)].sort();
        for (const id of ids) await tx.repo(C.offices).require(id);
        const old = await tx.repo(C.damageAccess).findOne({ person_id: staff.person_id });
        assertVersion('damage_office_access', old ?? { id: staff.person_id, version: 0 }, req.body.expected_version);
        assertNoGrantToDisabled(t, addsOffice(old?.office_ids ?? [], ids));
        if (old && isDeepStrictEqual(ids, old.office_ids)) {
          markNoChange(req);
          return old;
        }
        const saved = old
          ? await tx.repo(C.damageAccess).update(old.id, { office_ids: ids }, old.version)
          : await tx.repo(C.damageAccess).insert({ person_id: staff.person_id, office_ids: ids });
        await appendAudit(tx, req, {
          action: 'damage.office_access',
          entity: 'damage_office_access',
          entity_id: saved.id,
          before: old,
          after: saved,
        });
        await noticeOfficeAccess(tx, {
          user_id: t.user.id,
          by: { user_id: ctx.user.id, role: ctx.actor.role },
          area: 'Damage & needs',
          before: old?.office_ids ?? [],
          after: ids,
          key: `damage-offices:${saved.id}:${saved.version}`,
        });
        return saved;
      }),
  );
  app.get(
    '/staff/damage-events',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listDamageEvents',
        summary: 'Canonical disaster events, distinct from public calendar events',
        querystring: z.object(paging),
        response: { 200: z.object({ items: z.array(Event), next_cursor: z.string().nullable() }), ...errors },
      },
    },
    async (req) => {
      await permissions(req, store);
      return store.repo(C.damageEvents).list(req.query);
    },
  );
  app.post(
    '/staff/damage-events',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'createDamageEvent',
        summary: 'Register an immutable canonical disaster event. A start before 2000 is 400 DISASTER_START_TOO_EARLY',
        body: EventWrite,
        response: { 201: Event, ...errors },
      },
    },
    async (req, reply) => {
      const result = await store.run(async (tx) => {
        const ctx = await permissions(req, tx, 'Consolidate assessments', true);
        if (ctx.offices && !ctx.offices.length) throw new AppError(403, 'OFFICE_OUT_OF_SCOPE', 'An assigned office is required');
        const b = req.body;
        const digest = hash({ ...b, acting_person_id: ctx.person.id });
        const old = await tx.repo(C.damageEvents).findOne({ client_uuid: b.client_uuid });
        if (old) {
          if (old.request_hash !== digest)
            throw new AppError(
              409,
              'IDEMPOTENCY_CONFLICT',
              'This event was already sent with different details. Start again from the page.',
            );
          markNoChange(req);
          return old;
        }
        if (b.started_on > manilaDate(clock.now()))
          throw new AppError(400, 'INVALID_EVENT_DATE', 'Disaster start cannot be future dated', {
            field: 'started_on',
            reason: 'IN_FUTURE',
          });
        if (b.started_on < EARLIEST_START) throw startsTooEarly();
        const key = `${b.name.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ')}:${b.started_on}`;
        if (await tx.repo(C.damageEvents).findOne({ key }))
          throw new AppError(409, 'EVENT_ALREADY_EXISTS', 'An event with this name and day already exists. Use that event.');
        const saved = await tx.repo(C.damageEvents).insert({ ...b, source: b.source || null, key, request_hash: digest });
        await appendAudit(tx, req, { action: 'damage.event_create', entity: 'damage_event', entity_id: saved.id, after: saved });
        await noticeDisasterStarted(tx, saved, { user_id: ctx.user.id, role: ctx.actor.role });
        return saved;
      });
      return reply.code(201).send(result);
    },
  );
  app.get(
    '/staff/damage-assessments',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listDamageAssessments',
        summary: 'Office and barangay scoped current assessment summaries',
        querystring: z.object({ ...paging, event_id: z.uuid().optional() }),
        response: { 200: z.object({ items: z.array(Assessment), next_cursor: z.string().nullable() }), ...errors },
      },
    },
    async (req) =>
      store
        .repo(C.damageAssessments)
        .list({ ...req.query, where: req.query.event_id ? { event_id: req.query.event_id } : {}, in: await filters(req, store) }),
  );
  app.post(
    '/staff/damage-assessments',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'createDamageAssessment',
        summary: 'Idempotent draft for one canonical event and barangay',
        body: Create,
        response: { 201: Bundle, ...errors },
      },
    },
    async (req, reply) => {
      const result = await store.run(async (tx) => {
        const ctx = await permissions(req, tx, 'Edit assessment');
        const b = { ...req.body, data: normalized(req.body.data) };
        const barangay = await tx.repo(C.barangays).require(b.barangay_id);
        await tx.repo(C.damageEvents).require(b.event_id);
        await tx.repo(C.offices).require(b.office_id);
        assertInScope(ctx.person, 'sakuna', barangay.name);
        if (ctx.offices && !ctx.offices.includes(b.office_id))
          throw new AppError(403, 'OFFICE_OUT_OF_SCOPE', 'This office is outside your assignment');
        const digest = hash({ ...b, actor_user_id: ctx.user.id, acting_person_id: ctx.person.id });
        const reused = await tx.repo(C.damageAssessments).findOne({ client_uuid: b.client_uuid });
        if (reused && (reused.event_id !== b.event_id || reused.barangay_id !== b.barangay_id))
          throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for another assessment. Start a new assessment.');
        const old = await tx.repo(C.damageAssessments).findOne({ event_id: b.event_id, barangay_id: b.barangay_id });
        if (old) {
          if (ctx.offices && !ctx.offices.includes(old.office_id))
            throw new AppError(403, 'OFFICE_OUT_OF_SCOPE', 'Existing assessment is outside your office');
          if (old.client_uuid !== b.client_uuid)
            throw new AppError(409, 'ASSESSMENT_ALREADY_EXISTS', 'Use the existing current assessment', { assessment_id: old.id });
          if (old.request_hash !== digest)
            throw new AppError(
              409,
              'IDEMPOTENCY_CONFLICT',
              'This assessment was already sent with different details. Start a new assessment.',
            );
          markNoChange(req);
          return bundle(req, tx, old);
        }
        await assertEventOpen(tx, b.event_id);
        const row = await tx.repo(C.damageAssessments).insert({
          ...b,
          barangay: barangay.name,
          request_hash: digest,
          content_revision: 1,
          status: 'draft',
          submitted_revision: null,
          validated_revision: null,
          identity_fingerprint: null,
          canonical_person_keys: [],
          review_source: '',
          correction_reason: '',
        });
        await assertNeedOwners(tx, row);
        await validateContent(req, tx, row);
        await history(req, tx, row, 'create', b.data.source);
        await appendAudit(tx, req, { action: 'damage.create', entity: 'damage_assessment', entity_id: row.id, after: row });
        return bundle(req, tx, row);
      });
      return reply.code(201).send(result);
    },
  );
  app.get(
    '/staff/damage-assessments/:id',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'getDamageAssessment',
        summary: 'Current scoped assessment and original evidence availability',
        params,
        response: { 200: Bundle, ...errors },
      },
    },
    async (req) => bundle(req, store, (await scoped(req, store, req.params.id)).row),
  );
  app.patch(
    '/staff/damage-assessments/:id',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'saveDamageAssessment',
        summary: 'Replace draft content with optimistic concurrency and command UUID',
        params,
        body: Save,
        response: { 200: Bundle, ...errors },
      },
    },
    (req) => store.run((tx) => execute(req, tx, req.params.id, 'save', req.body)),
  );
  for (const action of ['submit', 'validate', 'correction'] as const)
    app.post(
      `/staff/damage-assessments/:id/${action}`,
      {
        preHandler: staffGuard(guard),
        schema: {
          ...base,
          operationId: `${action}DamageAssessment`,
          summary: `Explicit assessment ${action} with immutable history`,
          params,
          body: Command,
          response: { 200: Bundle, ...errors },
        },
      },
      (req) => store.run((tx) => execute(req, tx, req.params.id, action, req.body)),
    );
  app.get(
    '/staff/damage-assessments/:id/history',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listDamageAssessmentHistory',
        summary: 'Immutable scoped content snapshots and actor timestamps',
        params,
        querystring: z.object(paging),
        response: { 200: z.object({ items: z.array(History), next_cursor: z.string().nullable() }), ...errors },
      },
    },
    async (req) => {
      await scoped(req, store, req.params.id);
      return store.repo(C.damageHistory).list({ ...req.query, where: { assessment_id: req.params.id } });
    },
  );
  app.get(
    '/staff/damage-assessments/:id/evidence/:fileId/raw',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'readDamageEvidence',
        summary: 'Authenticated original evidence bytes, including retained history references',
        params: params.extend({ fileId: z.uuid() }),
        response: { 200: z.any(), ...errors },
      },
    },
    async (req, reply) => {
      await scoped(req, store, req.params.id);
      const file = await store.repo(C.files).get(req.params.fileId);
      if (file?.attached_to?.entity !== 'damage_assessment' || file.attached_to.entity_id !== req.params.id)
        throw new AppError(404, 'NOT_FOUND', 'Evidence is not attached to this assessment');
      const bytes = await fileBytes(req, file);
      if (!bytes) throw new AppError(404, 'EVIDENCE_UNAVAILABLE', 'Original bytes are unavailable');
      return reply
        .header('content-type', file.mime)
        .header('content-length', bytes.length)
        .header('cache-control', 'private, no-store')
        .header('x-content-type-options', 'nosniff')
        .header('content-disposition', `attachment; filename="${file.id}.${file.key.split('.').pop()}"`)
        .send(bytes);
    },
  );
  app.get(
    '/staff/damage-events/:id/consolidation',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'consolidateDamageAssessments',
        summary: 'Current validated same-event assessment sources and deduplicated identified coverage',
        params,
        response: { 200: Aggregate, ...errors },
      },
    },
    (req) =>
      store.read(async (tx) => {
        await permissions(req, tx, 'Consolidate assessments', true);
        await tx.repo(C.damageEvents).require(req.params.id);
        const rows = await tx.repo(C.damageAssessments).find({ where: { event_id: req.params.id }, in: await filters(req, tx) });
        const included: DamageRow[] = [];
        for (const r of rows) {
          if (r.status !== 'validated' || r.validated_revision !== r.content_revision) continue;
          let current;
          try {
            current = await identity(tx, r.data, r.barangay_id);
          } catch (error) {
            if (error instanceof AppError && error.code === 'INVALID_DAMAGE_CONTENT') continue;
            throw error;
          }
          if (current.fingerprint !== r.identity_fingerprint) continue;
          if ((await evidenceBundle(req, tx, r)).evidence.some((f) => !f.available)) continue;
          included.push(r);
        }
        return {
          event_id: req.params.id,
          cutoff: clock.now().toISOString(),
          sources: included.map((r) => ({ id: r.id, version: r.version, content_revision: r.content_revision })),
          excluded_count: rows.length - included.length,
          families: sum(included, 'families'),
          people: sum(included, 'people'),
          houses_total: sum(included, 'houses_total'),
          houses_partial: sum(included, 'houses_partial'),
          unique_identified_families: new Set(included.flatMap((r) => r.data.family_ids)).size,
          unique_identified_people: new Set(included.flatMap((r) => r.canonical_person_keys)).size,
          deduplicated_totals_complete: included.length > 0 && included.every((r) => r.data.complete_coverage),
          category_estimates: Category.options.map((kind) => {
            const values = included.map((r) => r.data.categories.find((c) => c.kind === kind)!.estimate_php);
            return {
              kind,
              known_sum_php: values.every((v) => v === null) ? null : money(values.reduce((a, v) => a + (v === null ? 0n : cents(v)), 0n)),
              unknown_record_count: values.filter((v) => v === null).length,
            };
          }),
          economic_loss_total: null,
          needs: included.flatMap((r) => r.data.needs.map((n) => ({ ...n, assessment_id: r.id, verified: false as const }))),
        };
      }),
  );
};
