import { isDeepStrictEqual } from 'node:util';
import { noticeOfficeAccess } from '../staff-notices/service.ts';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { C } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { findWithin } from '../../lib/row-limits.ts';
import { exportFileName } from '../../lib/file-names.ts';
import { assertCan, requireStaff, staffGuard } from '../access/service.ts';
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
import { hash } from '../damage/service.ts';
import { scoped as damageScoped } from '../damage/access.ts';
import { DisasterStatus, disasterStatus } from '../damage/schemas.ts';
import { access, guard, reportAccess, reportDto, scope, scopeKey } from './access.ts';
import { namedHistory, writeImprovement } from './improvements.ts';
import { Close, Generate, Improvement, ImprovementCreate, ImprovementHistory, ImprovementSave, Report } from './schemas.ts';
import { compare, exportBytes, makeManifest, normalize, validPeriod } from './service.ts';
import { makeCurrentManifest } from './current.ts';

const params = z.object({ id: z.uuid() });
const paging = { limit: z.coerce.number().int().min(1).max(50).default(25), cursor: z.string().optional() };
const commaIds = z
  .string()
  .min(1)
  .transform((v) => v.split(','))
  .pipe(
    z
      .array(z.uuid())
      .min(1)
      .max(27)
      .refine((v) => new Set(v).size === v.length),
  );
const responseErrors = errorResponses(400, 401, 403, 404, 409);
const base = { tags: ['reports'], security: [{ bearerAuth: [] }] };
const delta = z.object({
  compatible: z.boolean(),
  reason: z.string(),
  rows: z.array(
    z.object({
      metric: z.string(),
      unit: z.string(),
      validation: z.string(),
      current: z.string().nullable(),
      previous: z.string().nullable(),
      delta: z.string().nullable(),
    }),
  ),
});

export const executiveRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store, clock } = app.deps;
  app.get(
    '/staff/disaster-report-context',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'getDisasterReportContext',
        summary: 'Reporting scope and canonical role/office/event references',
        response: {
          200: z.object({
            person_id: z.string(),
            offices: z.array(z.object({ id: z.uuid(), name: z.string() })),
            barangays: z.array(z.object({ id: z.uuid(), name: z.string() })),
            roles: z.array(z.object({ id: z.uuid(), title: z.string(), office: z.string() })),
            events: z.array(z.object({ id: z.uuid(), name: z.string(), started_on: z.string(), ...DisasterStatus.shape })),
            server_time: z.string().meta({
              description:
                'The time now, as the server has it. A report’s period ends by it: a time later than this is refused, and a computer’s clock can run fast (25 Dec 2026)',
            }),
          }),
          ...responseErrors,
        },
      },
    },
    async (req) => {
      const ctx = await access(req, store);
      const offices = await store.repo(C.offices).find(ctx.office_ids ? { in: { id: ctx.office_ids } } : {});
      const barangays = await store.repo(C.barangays).find(ctx.person.scope === 'lgu' ? {} : { in: { name: ctx.person.scope } });
      // Canonical role/event reference catalogs, complete (round 2 item 8: they were cut at 500 roles and the latest 100
      // disasters without a word; past these bounds the answer is 409 TOO_MANY_RECORDS). Private grants are never projected.
      const roles = await findWithin(store.repo(C.roles), {}, 2000, 'roles');
      const events = await findWithin(store.repo(C.damageEvents), { order: 'desc' }, 5000, 'disasters');
      return {
        person_id: ctx.person.id,
        offices: offices.map((o) => ({ id: o.id, name: o.name })),
        barangays: barangays.map((b) => ({ id: b.id, name: b.name })),
        // A deleted built-in role is kept to be put back; nobody can be put in charge under it meanwhile.
        roles: roles.filter((r) => !r.deleted_at).map((r) => ({ id: r.id, title: r.title, office: r.office })),
        events: events.map((e) => ({ id: e.id, name: e.name, started_on: e.started_on, ...disasterStatus(e) })),
        server_time: clock.now().toISOString(),
      };
    },
  );
  app.get(
    '/staff/report-office-access',
    {
      preHandler: staffGuard(officeAccessReadGuard),
      schema: {
        ...base,
        operationId: 'listReportOfficeAccess',
        summary: 'Current explicit report office assignments with versions, and the office catalog; never grants actions',
        querystring: OfficeAccessPaging,
        response: { 200: officeAccessList(OfficeAccessItem), ...responseErrors },
      },
    },
    async (req) => listOfficeAccess(store, C.reportAccess, req.query, () => ({})),
  );
  app.put(
    '/staff/report-office-access/:personId',
    {
      preHandler: staffGuard({ tab: 'access', sub: 'Permissions', item: 'Permissions', action: 'Grant' }),
      schema: {
        ...base,
        operationId: 'putReportOfficeAccess',
        summary: 'Explicit versioned report office assignment',
        params: z.object({ personId: z.string().min(1) }),
        body: z.object({ expected_version: z.number().int().min(0), office_ids: z.array(z.uuid()).max(100) }).strict(),
        response: { 200: z.object({ person_id: z.string(), office_ids: z.array(z.uuid()), version: z.number() }), ...responseErrors },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const ctx = await requireStaff(req);
        assertCan(ctx.person, 'access', 'Permissions', 'Revoke');
        const t = await assignmentTarget(tx, ctx, req.params.personId),
          profile = t.profile;
        const ids = [...new Set(req.body.office_ids)].sort();
        for (const id of ids) await tx.repo(C.offices).require(id);
        const before = await tx.repo(C.reportAccess).findOne({ person_id: profile.person_id });
        assertVersion('report_office_access', before ?? { id: profile.person_id, version: 0 }, req.body.expected_version);
        assertNoGrantToDisabled(t, addsOffice(before?.office_ids ?? [], ids));
        if (before && isDeepStrictEqual(ids, before.office_ids)) {
          markNoChange(req);
          return before;
        }
        const after = before
          ? await tx.repo(C.reportAccess).update(before.id, { office_ids: ids }, before.version)
          : await tx.repo(C.reportAccess).insert({ person_id: profile.person_id, office_ids: ids });
        await appendAudit(tx, req, { action: 'report.office_access', entity: 'report_office_access', entity_id: after.id, before, after });
        await noticeOfficeAccess(tx, {
          user_id: t.user.id,
          by: { user_id: ctx.user.id, role: ctx.actor.role },
          area: 'Reports',
          before: before?.office_ids ?? [],
          after: ids,
          key: `report-offices:${after.id}:${after.version}`,
        });
        return after;
      }),
  );
  app.post(
    '/staff/disaster-reports',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'generateDisasterReport',
        summary: 'Freeze allowlisted canonical report values and known-at provenance',
        body: Generate,
        response: { 201: Report, ...responseErrors },
      },
    },
    async (req, reply) => {
      const result = await store.run(async (tx) => {
        const p = normalize(req.body);
        const ctx = await scope(req, tx, p.office_ids, p.barangay_ids, 'Generate reports');
        const digest = hash({ params: p, acting_person_id: ctx.person.id });
        const prior = await tx.repo(C.disasterReports).findOne({ actor_user_id: ctx.user.id, client_uuid: req.body.client_uuid });
        if (prior) {
          if (prior.request_hash !== digest)
            throw new AppError(
              409,
              'IDEMPOTENCY_CONFLICT',
              'This report request was already sent with different settings. Start a new report.',
            );
          await reportAccess(req, tx, prior.id);
          markNoChange(req);
          return reportDto(prior);
        }
        validPeriod(req, p);
        const built =
          'source_basis' in p
            ? await makeCurrentManifest(req, tx, p, scopeKey(p.office_ids, p.barangay_ids))
            : await makeManifest(req, tx, p);
        if (Buffer.byteLength(JSON.stringify(built.manifest)) > 1024 * 1024)
          throw new AppError(409, 'REPORT_SIZE_LIMIT', 'This report would be too large to save. Choose fewer offices, barangays or days.');
        const saved = await tx.repo(C.disasterReports).insert({
          actor_user_id: ctx.user.id,
          acting_person_id: ctx.person.id,
          client_uuid: req.body.client_uuid,
          request_hash: digest,
          scope_key: scopeKey(p.office_ids, p.barangay_ids),
          event_id: p.event_id,
          office_ids: p.office_ids,
          barangay_ids: p.barangay_ids,
          source_damage: built.sourceDamage,
          manifest: built.manifest,
          manifest_sha256: hash(built.manifest),
          source_links: built.sourceLinks,
          ...('bindings' in built ? { current_source_bindings: built.bindings } : {}),
        });
        await appendAudit(tx, req, {
          action: 'report.generate',
          entity: 'disaster_report',
          entity_id: saved.id,
          after: { manifest_sha256: saved.manifest_sha256, params: p },
        });
        return reportDto(saved);
      });
      return reply.code(201).send(result);
    },
  );
  app.get(
    '/staff/disaster-reports',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listDisasterReports',
        summary: 'Library paginated within exact authorized scope and event',
        querystring: z.object({ ...paging, event_id: z.uuid(), office_ids: commaIds, barangay_ids: commaIds }),
        response: { 200: z.object({ items: z.array(Report), next_cursor: z.string().nullable() }), ...responseErrors },
      },
    },
    async (req) => {
      await scope(req, store, req.query.office_ids, req.query.barangay_ids);
      const page = await store
        .repo(C.disasterReports)
        .list({ ...req.query, where: { event_id: req.query.event_id, scope_key: scopeKey(req.query.office_ids, req.query.barangay_ids) } });
      for (const r of page.items) await reportAccess(req, store, r.id);
      return { items: page.items.map(reportDto), next_cursor: page.next_cursor };
    },
  );
  app.get(
    '/staff/disaster-reports/:id',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'getDisasterReport',
        summary: 'Immutable saved report with current permission recheck',
        params,
        response: { 200: Report, ...responseErrors },
      },
    },
    async (req) => reportDto((await reportAccess(req, store, req.params.id)).report),
  );
  app.get(
    '/staff/disaster-reports/:id/export',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'exportDisasterReport',
        summary: 'Authenticated immutable allowlisted JSON or formula-safe CSV bytes',
        params,
        querystring: z.object({ format: z.enum(['json', 'csv', 'xlsx']) }),
        response: { 200: z.any(), ...responseErrors },
      },
    },
    async (req, reply) => {
      const bytes = await store.run(async (tx) => {
        const { report } = await reportAccess(req, tx, req.params.id, 'Export reports');
        const { office_ids, barangay_ids } = report.manifest.params;
        const named = (rows: { id: string; name: string }[]) => new Map(rows.map((v) => [v.id, v.name]));
        const bytes = exportBytes(report, req.query.format, {
          offices: named(await tx.repo(C.offices).find({ in: { id: office_ids } })),
          barangays: named(await tx.repo(C.barangays).find({ in: { id: barangay_ids } })),
        });
        await appendAudit(tx, req, {
          action: 'report.export',
          entity: 'disaster_report',
          entity_id: report.id,
          after: { format: req.query.format, manifest_sha256: report.manifest_sha256, bytes: bytes.length },
        });
        return bytes;
      });
      return reply
        .header(
          'content-type',
          req.query.format === 'json'
            ? 'application/json; charset=utf-8'
            : req.query.format === 'xlsx'
              ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
              : 'text/csv; charset=utf-8',
        )
        .header(
          'content-disposition',
          `attachment; filename="${exportFileName('disaster-report', req.query.format, { date: req.server.deps.clock.now() })}"`,
        )
        .header('cache-control', 'no-store')
        .header('x-content-type-options', 'nosniff')
        .send(bytes);
    },
  );
  app.get(
    '/staff/disaster-reports/:id/compare/:otherId',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'compareDisasterReports',
        summary: 'Compatible frozen comparison, with unknown/incompatible deltas withheld',
        params: params.extend({ otherId: z.uuid() }),
        response: { 200: delta, ...responseErrors },
      },
    },
    async (req) => {
      const a = await reportAccess(req, store, req.params.id);
      const b = await reportAccess(req, store, req.params.otherId);
      return compare(a.report, b.report);
    },
  );
  app.get(
    '/staff/disaster-reports/:id/provenance/:ref',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'getDisasterReportProvenance',
        summary: 'Currently authorized source link for an opaque report provenance reference',
        params: params.extend({ ref: z.string().regex(/^[a-f0-9]{64}$/) }),
        response: { 200: z.object({ assessment_id: z.uuid(), history_id: z.uuid().nullable(), route: z.string() }), ...responseErrors },
      },
    },
    async (req) => {
      const { report } = await reportAccess(req, store, req.params.id);
      const link = report.source_links.find((s) => s.ref === req.params.ref);
      if (!link) throw new AppError(404, 'NOT_FOUND', 'No such frozen source');
      await damageScoped(req, store, link.assessment_id);
      return {
        assessment_id: link.assessment_id,
        history_id: link.history_id,
        route: `/staff/damage-assessments/${link.assessment_id}${link.history_id ? '/history' : ''}`,
      };
    },
  );
  app.post(
    '/staff/report-improvements',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'createReportImprovement',
        summary: 'Create an accountable evidenced finding tied to an authorized report scope',
        body: ImprovementCreate,
        response: { 201: Improvement, ...responseErrors },
      },
    },
    async (req, reply) => reply.code(201).send(await store.run((tx) => writeImprovement(req, tx, 'create', null, req.body))),
  );
  app.patch(
    '/staff/report-improvements/:id',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'saveReportImprovement',
        summary: 'Versioned plan save; material edits reopen completion',
        params,
        body: ImprovementSave,
        response: { 200: Improvement, ...responseErrors },
      },
    },
    (req) => store.run((tx) => writeImprovement(req, tx, 'save', req.params.id, req.body)),
  );
  app.post(
    '/staff/report-improvements/:id/close',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'closeReportImprovement',
        summary: 'Separate explicit evidenced completion with current authority',
        params,
        body: Close,
        response: { 200: Improvement, ...responseErrors },
      },
    },
    (req) => store.run((tx) => writeImprovement(req, tx, 'close', req.params.id, req.body)),
  );
  app.get(
    '/staff/disaster-reports/:id/improvements',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listReportImprovements',
        summary: 'Scoped current working plans, separate from frozen minimal manifests',
        params,
        querystring: z.object(paging),
        response: { 200: z.object({ items: z.array(Improvement), next_cursor: z.string().nullable() }), ...responseErrors },
      },
    },
    async (req) => {
      await reportAccess(req, store, req.params.id);
      return store.repo(C.improvements).list({ ...req.query, where: { report_id: req.params.id } });
    },
  );
  app.get(
    '/staff/report-improvements/:id/history',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listReportImprovementHistory',
        summary: 'Every change to an improvement and who made it; private notes never included in report exports',
        params,
        querystring: z.object(paging),
        response: { 200: z.object({ items: z.array(ImprovementHistory), next_cursor: z.string().nullable() }), ...responseErrors },
      },
    },
    async (req) => {
      const row = await store.repo(C.improvements).require(req.params.id);
      await reportAccess(req, store, row.report_id);
      const page = await store.repo(C.improvementHistory).list({ ...req.query, where: { improvement_id: row.id } });
      return { ...page, items: await namedHistory(store, page.items) };
    },
  );
  app.get(
    '/staff/report-improvements/:id',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'getReportImprovement',
        summary: 'Current authorized working plan for explicit conflict recovery',
        params,
        response: { 200: Improvement, ...responseErrors },
      },
    },
    async (req) => {
      const row = await store.repo(C.improvements).require(req.params.id);
      await reportAccess(req, store, row.report_id);
      return row;
    },
  );
};
