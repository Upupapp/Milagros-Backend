import { OperationalFields } from './overview-schemas.ts';
import { noticeOfficeAccess } from '../staff-notices/service.ts';
import { operationalOverview } from './overview.ts';
import { admissionContext, admissionSources, confirmAdmission, ownAdmission } from './admission.ts';
import { AdmissionContext, AdmissionQuery, AdmissionSources, ConfirmAdmission } from './admission-schemas.ts';
import { isDeepStrictEqual } from 'node:util';
import type { FastifyInstance } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { C, type CommandCaseRow, type CommandResourceRow, type IncidentRow } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { UniqueViolationError } from '../../ports/repository.ts';
import { requireCapability } from '../../plugins/auth.ts';
import { assertCan, assertInScope, assertSub, requireStaff, staffGuard, scopeIn } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { access, assertEvidenceAccess, filters, guard, officeAllowed, own, scoped, protectedFile } from './access.ts';
import { createCase, mutate } from './cases.ts';
import { acknowledgeHandoff, handoffView, requestHandoff } from './handoffs.ts';
import { DisasterStatus, disasterStatus } from '../damage/schemas.ts';
import { adopt } from './legacy.ts';
import { bytes, evidence, EVIDENCE_TOTAL_BYTES, staffBundle } from './media.ts';
import { VIDEO_MAX_BYTES } from '../files/purposes.ts';
import { incidentQueue } from './queue.ts';
import {
  allocatedElsewhere,
  canonicalPerson,
  effectiveReady,
  resourceScoped,
  responderChoices,
  withIncidents,
  writeResource,
} from './resources.ts';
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
import {
  Assignment,
  Bundle,
  Case,
  CaseHistory,
  Citizen,
  Create,
  Dispatch,
  Edit,
  LinkDisaster,
  Handoff,
  HandoffView,
  HandoffAck,
  HandoffRequest,
  Key,
  Phase,
  ProposeClosure,
  Resource,
  ResourceCheck,
  ResourceCreate,
  ResourceEdit,
  Response,
  Review,
  StaffCreate,
  Verify,
} from './schemas.ts';

const bearer = [{ bearerAuth: [] }],
  tags = ['sakuna'];
const base = { tags, security: bearer };
const params = z.object({ id: z.uuid() });
const paging = { limit: z.coerce.number().int().min(1).max(50).default(25), cursor: z.string().optional() };
const errors = errorResponses(400, 401, 403, 404, 409);
const ResourceBundle = z.object({
  resource: Resource,
  readiness_current: z.boolean(),
  reason: z
    .string()
    .nullable()
    .meta({
      description:
        'Why the resource cannot be sent now. `allocated_to_incident` when it, or one of its responders, is ' +
        'deployed on an incident listed in `allocated_to` (readiness cannot be checked again until it is released). ' +
        'Otherwise a readiness reason such as `readiness_missing_or_expired`, or null.',
    }),
  available_quantity: z
    .number()
    .int()
    .meta({ description: 'Units that can be sent now; 0 while a responder this unit needs is deployed elsewhere.' }),
  allocated_to: z
    .array(
      z.object({
        incident_id: z.uuid(),
        reference: z.string().nullable(),
        unit_reserved: z.boolean(),
        responder_person_ids: z.array(z.string()),
      }),
    )
    .meta({
      description:
        'Incidents this resource is deployed on now (`unit_reserved`), or that hold one of its responders ' +
        '(`responder_person_ids`). Empty when it is free.',
    }),
});
const policy = {
  citizen: {
    count: 3,
    per_file_bytes: 10 * 1024 * 1024,
    total_bytes: EVIDENCE_TOTAL_BYTES.citizen,
    mimes: ['image/jpeg', 'image/png', 'image/webp', 'video/mp4'],
  },
  staff: {
    count: 5,
    per_file_bytes: 10 * 1024 * 1024,
    total_bytes: EVIDENCE_TOTAL_BYTES.staff,
    mimes: ['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'application/pdf'],
  },
  video: {
    per_file_bytes: VIDEO_MAX_BYTES,
    max_seconds: 30,
    max_pixels: 1920 * 1080,
    codec: 'H264/AAC',
    decoder: 'local_full_decode_required',
  },
  originals: 'private_retained',
};
const Policy = z.object({
  citizen: z.object({ count: z.number(), per_file_bytes: z.number(), total_bytes: z.number(), mimes: z.array(z.string()) }),
  staff: z.object({ count: z.number(), per_file_bytes: z.number(), total_bytes: z.number(), mimes: z.array(z.string()) }),
  video: z.object({ per_file_bytes: z.number(), max_seconds: z.number(), max_pixels: z.number(), codec: z.string(), decoder: z.string() }),
  originals: z.string(),
  malware_scan: z.string(),
});
const resourceDto = async (req: Parameters<typeof access>[0], r: CommandResourceRow) => {
  const current = await effectiveReady(req.server.deps.store, r, req.server.deps.clock.now().toISOString());
  const allocated_to = await allocatedElsewhere(req.server.deps.store, r);
  // A team whose responder (or a vehicle whose driver) is out on an incident cannot be sent: dispatch
  // would refuse it with RESPONDER_ALREADY_ALLOCATED, so none of it is free.
  const crewOut = allocated_to.some((a) => a.responder_person_ids.length > 0);
  const available_quantity = current.available && !crewOut ? r.quantity - r.reserved_quantity : 0;
  return {
    resource: r,
    readiness_current: current.current,
    reason: allocated_to.length && available_quantity < 1 ? 'allocated_to_incident' : current.reason,
    available_quantity,
    allocated_to,
  };
};

export const commandRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store } = app.deps;
  app.get(
    '/citizen/command-context',
    {
      schema: {
        ...base,
        operationId: 'getCitizenCommandContext',
        summary: 'Canonical reporting location and evidence policy; no operational availability claim',
        response: {
          200: z.object({
            barangays: z.array(z.object({ id: z.uuid(), name: z.string() })),
            default_barangay_id: z.uuid(),
            server_time: z.string(),
            media: Policy,
            notice: z.string(),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const who = await requireCapability(req, 'sakuna_incident');
      const bs = await store.repo(C.barangays).find({});
      return {
        barangays: bs.map((b) => ({ id: b.id, name: b.name })),
        default_barangay_id: who.account.barangay_id,
        server_time: app.deps.clock.now().toISOString(),
        media: { ...policy, malware_scan: app.deps.scanner.kind === 'none' ? 'skipped' : app.deps.scanner.kind },
        notice: 'Server submission is distinct from dispatch. No offline delivery or native GPS confirmation is implied.',
      };
    },
  );
  app.post(
    '/citizen/command-reports',
    {
      schema: {
        ...base,
        operationId: 'submitCitizenCommandReport',
        summary: 'Idempotent account-owned canonical incident intake',
        body: Create,
        response: { 201: Citizen, ...errors },
      },
    },
    async (req, reply) => reply.code(201).send(await store.run((tx) => createCase(req, tx, req.body))),
  );
  app.get(
    '/citizen/command-reports',
    {
      schema: {
        ...base,
        operationId: 'listOwnCommandReports',
        summary: 'Only my server-received reports, oldest-first cursor pagination',
        querystring: z.object(paging),
        response: { 200: z.object({ items: z.array(Citizen), next_cursor: z.string().nullable() }), ...errors },
      },
    },
    async (req) => {
      const who = await requireCapability(req, 'sakuna_incident');
      const page = await store.repo(C.commandCases).list({ ...req.query, where: { owner_user_id: who.user.id } });
      return { items: await Promise.all(page.items.map((row) => ownAdmission(req, store, row))), next_cursor: page.next_cursor };
    },
  );
  app.get(
    '/citizen/command-reports/:id',
    {
      schema: {
        ...base,
        operationId: 'getOwnCommandReport',
        summary: 'Public-safe tracking for my own report, excluding private triage/resources/closure notes',
        params,
        response: { 200: Citizen, ...errors },
      },
    },
    (req) => store.read(async (tx) => ownAdmission(req, tx, (await own(req, tx, req.params.id)).incident)),
  );
  app.get(
    '/citizen/command-reports/:id/evidence',
    {
      schema: {
        ...base,
        operationId: 'listOwnCommandEvidence',
        summary: 'Only my immutable intake evidence metadata and actual availability',
        params,
        response: {
          200: z.object({
            evidence: z.array(
              z.object({
                id: z.uuid(),
                mime: z.string(),
                size: z.number(),
                sha256: z.string(),
                available: z.boolean(),
                original_name: z.string().nullable(),
                representation: z.string(),
              }),
            ),
            evidence_digest: z.string(),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const { incident } = await own(req, store, req.params.id);
      return evidence(req, store, incident, incident.intake.evidence_ids);
    },
  );
  app.get(
    '/command-evidence/:id/raw',
    {
      schema: {
        ...base,
        operationId: 'readPreparedCommandOriginal',
        summary: 'Authenticated uploader preparation or currently authorized attached incident original',
        params,
        response: { 200: z.any(), ...errors },
      },
    },
    async (req, reply) => {
      const file = await store.repo(C.files).get(req.params.id);
      if (!file || !(await protectedFile(req, file))) throw new AppError(404, 'EVIDENCE_UNAVAILABLE', 'No command evidence upload');
      await assertEvidenceAccess(req, file);
      const data = await bytes(req, file);
      if (!data) throw new AppError(404, 'EVIDENCE_UNAVAILABLE', 'Original bytes unavailable');
      return reply
        .header('content-type', file.mime)
        .header('content-length', data.length)
        .header('cache-control', 'no-store')
        .header('x-content-type-options', 'nosniff')
        .header('content-disposition', `attachment; filename="${file.id}.${file.key.split('.').pop()}"`)
        .send(data);
    },
  );
  app.get(
    '/staff/command-context',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'getStaffCommandContext',
        summary: 'Canonical authorized office/barangay/event references and media policy',
        response: {
          200: z.object({
            person_id: z.string(),
            offices: z.array(z.object({ id: z.uuid(), name: z.string() })),
            barangays: z.array(z.object({ id: z.uuid(), name: z.string() })),
            event_ids: z.array(z.uuid()).nullable(),
            server_time: z.string(),
            media: Policy,
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const ctx = await access(req, store);
      const offices = await store.repo(C.offices).find(ctx.offices ? { in: { id: ctx.offices } } : {});
      const bs = await store.repo(C.barangays).find(ctx.person.scope === 'lgu' ? {} : { in: { name: ctx.person.scope } });
      return {
        person_id: ctx.person.id,
        offices: offices.map((o) => ({ id: o.id, name: o.name })),
        barangays: bs.map((b) => ({ id: b.id, name: b.name })),
        event_ids: ctx.events,
        server_time: app.deps.clock.now().toISOString(),
        media: { ...policy, malware_scan: app.deps.scanner.kind === 'none' ? 'skipped' : app.deps.scanner.kind },
      };
    },
  );
  // BE-01 (UI/UX review, 3 Dec 2026): the portal asks whether a command whose reply it never got was saved. A command
  // row is written in the same transaction as its change, so a refused or failed command has none.
  app.get(
    '/staff/command-commands/:client_uuid',
    {
      schema: {
        ...base,
        operationId: 'getOwnCommandCommand',
        summary: 'Whether my own command with this client_uuid was saved (found: false when not, never 404)',
        description:
          'Any signed-in staff person; no Command & response grant is needed. Reads only the commands the signed-in person ' +
          'sent (while viewing as someone, still the signed-in person’s), so another person’s `client_uuid` answers ' +
          '`found: false` like an unknown one. A command is saved in the same transaction as its change: a refused or ' +
          'failed command is never found. `found: false` means nothing is saved now; resend the same `client_uuid` to retry ' +
          'safely. `incident_id` is null for a resource command.',
        params: z.object({ client_uuid: z.uuid() }),
        response: {
          200: z
            .discriminatedUnion('found', [
              z.object({
                found: z.literal(true),
                result_kind: z.enum(['case', 'resource']),
                result_id: z.uuid(),
                incident_id: z.uuid().nullable(),
                created_at: z.string(),
              }),
              z.object({ found: z.literal(false) }),
            ])
            .meta({ id: 'OwnCommandLookup' }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => {
      const ctx = await requireStaff(req);
      const cmd = await store.repo(C.commandCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: req.params.client_uuid });
      if (!cmd) return { found: false as const };
      return {
        found: true as const,
        result_kind: cmd.result_kind,
        result_id: cmd.result.id,
        incident_id: cmd.result_kind === 'case' ? (cmd.result as CommandCaseRow).incident_id : null,
        created_at: cmd.created_at,
      };
    },
  );
  app.get(
    '/staff/command-office-access',
    {
      preHandler: staffGuard(officeAccessReadGuard),
      schema: {
        ...base,
        operationId: 'listCommandOfficeAccess',
        summary: 'Current explicit office/event assignments with versions, and the office catalog; never grants actions',
        querystring: OfficeAccessPaging,
        response: { 200: officeAccessList(OfficeAccessItem.extend({ event_ids: z.array(z.uuid()).nullable() })), ...errors },
      },
    },
    async (req) =>
      listOfficeAccess(store, C.commandAccess, req.query, (r) => ({ event_ids: r.event_ids ? [...r.event_ids].sort() : null })),
  );
  app.put(
    '/staff/command-office-access/:personId',
    {
      preHandler: staffGuard({ tab: 'access', sub: 'Permissions', item: 'Permissions', action: 'Grant' }),
      schema: {
        ...base,
        operationId: 'putCommandOfficeAccess',
        summary: 'Explicit versioned office/event assignment; omitted event setting preserves existing scope',
        params: z.object({ personId: z.string().min(1) }),
        body: z
          .object({
            expected_version: z.number().int().min(0),
            office_ids: z.array(z.uuid()).max(100),
            event_ids: z.array(z.uuid()).max(100).nullable().optional(),
          })
          .strict(),
        response: {
          200: z.object({
            person_id: z.string(),
            office_ids: z.array(z.uuid()),
            event_ids: z.array(z.uuid()).nullable(),
            version: z.number().int(),
          }),
          ...errors,
        },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const ctx = await requireStaff(req);
        assertCan(ctx.person, 'access', 'Permissions', 'Revoke');
        const t = await assignmentTarget(tx, ctx, req.params.personId),
          p = t.profile;
        const ids = [...new Set(req.body.office_ids)].sort();
        for (const id of ids) await tx.repo(C.offices).require(id);
        const old = await tx.repo(C.commandAccess).findOne({ person_id: p.person_id });
        assertVersion('command_office_access', old ?? { id: p.person_id, version: 0 }, req.body.expected_version);
        const events =
          req.body.event_ids === undefined
            ? (old?.event_ids ?? null)
            : req.body.event_ids === null
              ? null
              : [...new Set(req.body.event_ids)].sort();
        for (const id of events ?? []) await tx.repo(C.damageEvents).require(id);
        // A turned-off account can still have offices and events taken away, never given (more offices, or wider events).
        const before = old?.event_ids ?? null;
        assertNoGrantToDisabled(
          t,
          addsOffice(old?.office_ids ?? [], ids) || (events === null ? before !== null : before !== null && addsOffice(before, events)),
        );
        if (old && isDeepStrictEqual(old.office_ids, ids) && isDeepStrictEqual(old.event_ids ?? null, events)) {
          markNoChange(req);
          return { ...old, event_ids: old.event_ids ?? null };
        }
        const saved = old
          ? await tx.repo(C.commandAccess).update(old.id, { office_ids: ids, event_ids: events }, old.version)
          : await tx.repo(C.commandAccess).insert({ person_id: p.person_id, office_ids: ids, event_ids: events });
        await appendAudit(tx, req, {
          action: 'command.office_access',
          entity: 'command_office_access',
          entity_id: saved.id,
          before: old,
          after: saved,
        });
        // Staff notices (owner, 27 Nov 2026): the person whose assignment someone else changed hears about it.
        await noticeOfficeAccess(tx, {
          user_id: t.user.id,
          by: { user_id: ctx.user.id, role: ctx.actor.role },
          area: 'Incident reports',
          before: old?.office_ids ?? [],
          after: ids,
          ...(isDeepStrictEqual(old?.event_ids ?? null, events)
            ? {}
            : { also: events === null ? 'Disasters: all.' : `Disasters: ${events.length} chosen.` }),
          key: `command-offices:${saved.id}:${saved.version}`,
        });
        return { ...saved, event_ids: saved.event_ids ?? null };
      }),
  );
  app.get(
    '/staff/command-events',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listCommandEvents',
        summary: 'Canonical event references filtered by current command event assignment',
        querystring: z.object(paging),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.uuid(),
                version: z.number().int(),
                name: z.string(),
                started_on: z.string(),
                ...DisasterStatus.shape,
              }),
            ),
            next_cursor: z.string().nullable(),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const ctx = await access(req, store);
      const page = await store.repo(C.damageEvents).list({ ...req.query, ...(ctx.events ? { in: { id: ctx.events } } : {}) });
      return { items: page.items.map((e) => ({ ...e, ...disasterStatus(e) })), next_cursor: page.next_cursor };
    },
  );
  app.get(
    '/staff/command-people',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listCommandResponders',
        summary: 'Active responders for one authorized office, by name, for a team’s people picker',
        description:
          'Owner 17 Dec 2026: exactly the people GET /staff/command-people/{personId} resolves for this office: an enabled staff account with the office assigned for command, or a Super Admin. Sorted by name. Office assignments are read within 2,000 rows; past that, 409 TOO_MANY_RECORDS.',
        querystring: z.object({ office_id: z.uuid() }),
        response: {
          200: z.object({ items: z.array(z.object({ person_id: z.string(), name: z.string(), role: z.string().nullable() })) }),
          ...errors,
        },
      },
    },
    async (req) => {
      const ctx = await access(req, store);
      officeAllowed(ctx.offices, req.query.office_id);
      await store.repo(C.offices).require(req.query.office_id);
      return responderChoices(store, req.query.office_id);
    },
  );
  app.get(
    '/staff/command-people/:personId',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'resolveCommandResponder',
        summary: 'Resolve an active canonical responder for one authorized office',
        params: z.object({ personId: z.string().min(1) }),
        querystring: z.object({ office_id: z.uuid() }),
        response: { 200: z.object({ person_id: z.string(), name: z.string() }), ...errors },
      },
    },
    async (req) => {
      const ctx = await access(req, store);
      officeAllowed(ctx.offices, req.query.office_id);
      await store.repo(C.offices).require(req.query.office_id);
      const p = await canonicalPerson(store, req.params.personId);
      const acl = await store.repo(C.commandAccess).findOne({ person_id: p.person_id });
      if (!p.super_admin && !acl?.office_ids.includes(req.query.office_id))
        throw new AppError(404, 'NOT_FOUND', 'No responder is assigned to this case.');
      return { person_id: p.person_id, name: p.display_name };
    },
  );
  app.get(
    '/staff/command-incidents',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listCommandIncidents',
        summary: 'Office/barangay scoped command queue, filters before pagination',
        querystring: z.object({
          ...paging,
          phase: Phase.optional(),
          event_id: z
            .union([z.uuid(), z.literal('none')])
            .optional()
            .meta({ description: 'A disaster id, or "none" for reports not linked to a disaster (Sakuna step 6)' }),
          open_only: z.enum(['true']).optional().meta({
            description:
              'Live test S2.33 (25 Dec 2026): leave out closed reports (closed, or closed before adoption). Combines with phase.',
          }),
          order: z
            .enum(['received', 'open_first'])
            .optional()
            .meta({
              description:
                'Live test S2.33 (25 Dec 2026): `received` (the default) lists reports as they were received, oldest first. `open_first` ' +
                'lists every open report before the closed ones, each part oldest first. A cursor belongs to the order it came ' +
                'from; the other order answers it with 400 INVALID_CURSOR. A report that closes between two pages can come ' +
                'again in the closed part, so match rows by id; one reopened between two pages can be in neither, so read the ' +
                'first page again after the last one.',
            }),
        }),
        response: { 200: z.object({ items: z.array(Case), next_cursor: z.string().nullable() }), ...errors },
      },
    },
    (req) => store.read(async (tx) => incidentQueue(tx, req.query, await filters(req, tx))),
  );
  app.post(
    '/staff/command-incidents',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'createStaffCommandIncident',
        summary: 'Canonical staff intake with separate reporter attribution',
        body: StaffCreate,
        response: { 201: Bundle, ...errors },
      },
    },
    async (req, reply) => reply.code(201).send(await store.run((tx) => createCase(req, tx, req.body, true))),
  );
  app.get(
    '/staff/command-incidents/:id',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'getCommandIncident',
        summary: 'Scoped current command incident and immutable original availability',
        params,
        response: { 200: Bundle, ...errors },
      },
    },
    async (req) => {
      const { ctx, incident } = await scoped(req, store, req.params.id);
      // Improvements (14 Dec 2026): the first time actual staff open a report that is still Submitted, note when, so the
      // resident's app can say it has been seen. Viewing as someone else, or opening it later, notes nothing.
      if (incident.phase === 'received' && !ctx.viewingAs) await markSeen(store, incident, req.server.deps.clock.now().toISOString());
      return staffBundle(req, store, incident);
    },
  );
  app.get(
    '/staff/command-incidents/:id/admission',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'getCommandAdmission',
        summary: 'Scoped safe admission link or own-recorder completed-source preview; no occupancy write',
        params,
        querystring: AdmissionQuery,
        response: { 200: AdmissionContext, ...errors, ...errorResponses(503) },
      },
    },
    (req, reply) => {
      reply.header('cache-control', 'private, no-store');
      return store.read((tx) => admissionContext(req, tx, req.params.id, req.query));
    },
  );
  // Sakuna live test S3.18 (25 Dec 2026): the closure page lists the arrivals it can link, instead of a pasted reference.
  app.get(
    '/staff/command-incidents/:id/admission/sources',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listCommandAdmissionSources',
        summary:
          "Own completed arrivals and destination receipts recorded since this incident's transport, to pick one for the source preview; decides and writes nothing",
        description:
          'Respond on Command & response and the incident in scope, signed in as yourself (403 ADMISSION_ACTUAL_RECORDER_REQUIRED when viewing as someone else). ' +
          'Only the person who recorded an arrival can link it, so only their own are listed, for families in their barangays, newest first, at most 50 of each kind. ' +
          'Choose one, read GET /staff/command-incidents/{id}/admission with mode=source_preview, then confirm with POST; both recheck everything as before.',
        params,
        response: { 200: AdmissionSources, ...errors, ...errorResponses(503) },
      },
    },
    (req, reply) => {
      reply.header('cache-control', 'private, no-store');
      return store.read((tx) => admissionSources(req, tx, req.params.id));
    },
  );
  app.post(
    '/staff/command-incidents/:id/admission',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'confirmCommandAdmission',
        summary: 'Actual S06 recorder confirms one immutable transported manifest; append-only and no occupancy change',
        params,
        body: ConfirmAdmission,
        response: { 200: Bundle, ...errors, ...errorResponses(503) },
      },
    },
    (req) => store.run((tx) => confirmAdmission(req, tx, req.params.id, req.body)),
  );
  app.patch(
    '/staff/command-incidents/:id',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'editCommandIncident',
        summary: 'Versioned reviewed-content correction; never silently restores validation',
        params,
        body: Edit,
        response: { 200: Bundle, ...errors },
      },
    },
    (req) => store.run((tx) => mutate(req, tx, req.params.id, 'edit', req.body)),
  );
  // Sakuna step 6 (Kim, 20 Nov 2026): link a report to a disaster (or unlink it) without resetting its phase.
  app.post(
    '/staff/command-incidents/:id/disaster',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'linkCommandIncidentDisaster',
        summary: 'Link a report to a disaster, or unlink it, at any phase; triage, response and closure stay',
        params,
        body: LinkDisaster,
        response: { 200: Bundle, ...errors },
      },
    },
    (req) => store.run((tx) => mutate(req, tx, req.params.id, 'link', req.body)),
  );
  app.post(
    '/staff/command-incidents/:id/verify',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'verifyCommandIncident',
        summary: 'Explicit staff triage, reported urgency remains separate',
        params,
        body: Verify,
        response: { 200: Bundle, ...errors },
      },
    },
    (req) => store.run((tx) => mutate(req, tx, req.params.id, 'verify', req.body)),
  );
  app.post(
    '/staff/command-incidents/:id/dispatch',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'dispatchCommandIncident',
        summary: 'Atomic case/resource/person allocation with expected versions and unit capability checks',
        params,
        body: Dispatch,
        response: { 200: Bundle, ...errors },
      },
    },
    (req) => store.run((tx) => mutate(req, tx, req.params.id, 'dispatch', req.body)),
  );
  app.post(
    '/staff/command-incidents/:id/cancel',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'cancelCommandDispatch',
        summary: 'Cancel unstarted dispatch and invalidate released readiness',
        params,
        body: Key.extend({
          reason: z.string().trim().min(1).max(1000),
          resource_versions: z.record(z.string(), z.number().int().min(1)),
        }).strict(),
        response: { 200: Bundle, ...errors },
      },
    },
    (req) => store.run((tx) => mutate(req, tx, req.params.id, 'cancel', req.body)),
  );
  app.post(
    '/staff/command-incidents/:id/response',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'recordCommandResponse',
        summary: 'Timestamped private response and deliberate public-safe tracking update',
        params,
        body: Response,
        response: { 200: Bundle, ...errors },
      },
    },
    (req) => store.run((tx) => mutate(req, tx, req.params.id, 'response', req.body)),
  );
  app.post(
    '/staff/command-incidents/:id/closure',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'proposeCommandClosure',
        summary: 'Evidence/exception proposal; receiving/admission dependencies are explicit',
        params,
        body: ProposeClosure,
        response: { 200: Bundle, ...errors },
      },
    },
    (req) => store.run((tx) => mutate(req, tx, req.params.id, 'closure', req.body)),
  );
  app.post(
    '/staff/command-incidents/:id/review',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'reviewCommandClosure',
        summary: 'Separate real reviewer approves/returns/reopens with fresh dependency/evidence review',
        params,
        body: Review,
        response: { 200: Bundle, ...errors },
      },
    },
    (req) => store.run((tx) => mutate(req, tx, req.params.id, 'review', req.body)),
  );
  app.get(
    '/staff/command-incidents/:id/history',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listCommandHistory',
        summary: 'Immutable private command snapshots with occurred and recorded instants',
        params,
        querystring: z.object(paging),
        response: { 200: z.object({ items: z.array(CaseHistory), next_cursor: z.string().nullable() }), ...errors },
      },
    },
    async (req) => {
      await scoped(req, store, req.params.id);
      return store.repo(C.commandHistory).list({ ...req.query, where: { incident_id: req.params.id } });
    },
  );
  app.get(
    '/staff/command-incidents/:id/assignments',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listCommandAssignments',
        summary: 'Scoped allocation history, including resource-office authorization',
        params,
        querystring: z.object(paging),
        response: { 200: z.object({ items: z.array(Assignment), next_cursor: z.string().nullable() }), ...errors },
      },
    },
    async (req) => {
      await scoped(req, store, req.params.id);
      const page = await store.repo(C.commandAssignments).list({ ...req.query, where: { incident_id: req.params.id } });
      for (const a of page.items) for (const r of a.resources) await resourceScoped(req, store, r.resource_id);
      return page;
    },
  );
  app.get(
    '/staff/command-incidents/:id/relation',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'resolveCommandReportedRelation',
        summary: 'Separate authorized canonical household/family lookup; never infers S01 verification',
        params,
        response: {
          200: z.object({
            state: z.enum(['none', 'unavailable', 'scope_mismatch', 'resolved']),
            canonical_id: z.string().nullable(),
            verification: z.literal('not_established'),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const { ctx, incident } = await scoped(req, store, req.params.id);
      assertSub(ctx.person, 'residents', 'Households');
      assertCan(ctx.person, 'residents', 'Households', 'View');
      const r = incident.assessment.relation;
      const empty = { canonical_id: null, verification: 'not_established' as const };
      if (r.kind === 'none') return { state: 'none' as const, ...empty };
      const target =
        r.kind === 'family' ? await store.repo(C.families).get(r.reported_id) : await store.repo(C.households).get(r.reported_id);
      if (!target) return { state: 'unavailable' as const, ...empty };
      assertInScope(ctx.person, 'residents', target.barangay);
      if (target.barangay_id !== incident.barangay_id) return { state: 'scope_mismatch' as const, ...empty };
      return { state: 'resolved' as const, canonical_id: target.id, verification: 'not_established' as const };
    },
  );
  for (const audience of ['citizen', 'staff'] as const)
    app.get(
      `/${audience}/command-${audience === 'citizen' ? 'reports' : 'incidents'}/:id/evidence/:fileId/raw`,
      {
        ...(audience === 'staff' ? { preHandler: staffGuard(guard) } : {}),
        schema: {
          ...base,
          operationId: `read${audience === 'citizen' ? 'Own' : 'Staff'}CommandOriginal`,
          summary: 'Authenticated object-scoped original bytes; no signed public URL',
          params: params.extend({ fileId: z.uuid() }),
          response: { 200: z.any(), ...errors },
        },
      },
      async (req, reply) => {
        const row =
          audience === 'staff' ? (await scoped(req, store, req.params.id)).incident : (await own(req, store, req.params.id)).incident;
        const ids = audience === 'staff' ? row.retained_evidence_ids : row.intake.evidence_ids;
        if (!ids.includes(req.params.fileId))
          throw new AppError(403, 'EVIDENCE_OUT_OF_SCOPE', 'This evidence is not part of what you can open for this case.');
        const file = await store.repo(C.files).get(req.params.fileId);
        if (!file) throw new AppError(404, 'EVIDENCE_UNAVAILABLE', 'Evidence metadata unavailable');
        await assertEvidenceAccess(req, file);
        const data = await bytes(req, file);
        if (!data) throw new AppError(404, 'EVIDENCE_UNAVAILABLE', 'Original/legacy copy bytes unavailable');
        return reply
          .header('content-type', file.mime)
          .header('content-length', data.length)
          .header('cache-control', 'no-store')
          .header('x-content-type-options', 'nosniff')
          .header('content-disposition', `attachment; filename="${file.id}.${file.key.split('.').pop()}"`)
          .send(data);
      },
    );
  app.get(
    '/staff/command-resources',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listCommandResources',
        summary: 'Resource service-area and office filters before pagination',
        description:
          'area=serving (default): the units that serve the barangay. area=other (Sakuna live test S2.39, 25 Dec 2026): the units in your offices that do not, ' +
          'which a dispatch can still send with an outside_area_reason; for staff with some barangays, only units that serve one of theirs. ' +
          'Pages are taken before the serving units are left out, so a page of other units can hold fewer than limit; follow next_cursor.',
        querystring: z.object({ ...paging, barangay_id: z.uuid(), area: z.enum(['serving', 'other']).optional() }),
        response: { 200: z.object({ items: z.array(ResourceBundle), next_cursor: z.string().nullable() }), ...errors },
      },
    },
    async (req) => {
      const ctx = await access(req, store);
      const b = await store.repo(C.barangays).require(req.query.barangay_id);
      assertInScope(ctx.person, 'sakuna', b.name);
      if (req.query.area === 'other') {
        const { area: _area, barangay_id: _b, ...pageQuery } = req.query;
        const mine =
          ctx.person.scope === 'lgu' ? null : (await store.repo(C.barangays).find({ in: { name: ctx.person.scope } })).map((x) => x.id);
        const page = await store
          .repo(C.commandResources)
          .list({ ...pageQuery, ...(ctx.offices ? { in: { office_id: ctx.offices } } : {}) });
        const items = [];
        for (const r of page.items) {
          if (r.barangay_ids.includes(b.id) || (mine && !r.barangay_ids.some((id) => mine.includes(id)))) continue;
          items.push(await resourceDto(req, r));
        }
        return { items, next_cursor: page.next_cursor };
      }
      const page = await store
        .repo(C.commandResourceAreas)
        .list({ ...req.query, where: { barangay_id: b.id }, ...(ctx.offices ? { in: { office_id: ctx.offices } } : {}) });
      const items = [];
      for (const a of page.items) items.push(await resourceDto(req, (await resourceScoped(req, store, a.resource_id)).resource));
      return { items, next_cursor: page.next_cursor };
    },
  );
  app.get(
    '/staff/command-resources/:id',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'getCommandResource',
        summary: 'Resource readiness is separate from current effective eligibility',
        params,
        response: { 200: ResourceBundle, ...errors },
      },
    },
    async (req) => resourceDto(req, (await resourceScoped(req, store, req.params.id)).resource),
  );
  app.post(
    '/staff/command-resources',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'createCommandResource',
        summary: 'Create a canonical municipal resource; initial readiness remains unknown',
        body: ResourceCreate,
        response: { 201: Resource, ...errors },
      },
    },
    async (req, reply) => reply.code(201).send(await store.run((tx) => writeResource(req, tx, 'create', null, req.body))),
  );
  app.patch(
    '/staff/command-resources/:id',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'editCommandResource',
        summary: 'Material resource edits/reverts clear readiness',
        params,
        body: ResourceEdit,
        response: { 200: Resource, ...errors },
      },
    },
    (req) => store.run((tx) => writeResource(req, tx, 'save', req.params.id, req.body)),
  );
  app.post(
    '/staff/command-resources/:id/readiness',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'checkCommandResourceReadiness',
        summary: 'Explicit scoped roster/equipment/comms inspection with bounded expiry',
        params,
        body: ResourceCheck,
        response: { 200: Resource, ...errors },
      },
    },
    (req) => store.run((tx) => writeResource(req, tx, 'check', req.params.id, req.body)),
  );
  app.get(
    '/staff/command-resources/:id/history',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listCommandResourceHistory',
        summary: 'Immutable resource inspection/edit history',
        params,
        querystring: z.object(paging),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.uuid(),
                version: z.number(),
                created_at: z.string(),
                updated_at: z.string(),
                resource_id: z.uuid(),
                actor_user_id: z.string(),
                acting_person_id: z.string(),
                recorded_at: z.string(),
                action: z.string(),
                snapshot: Resource,
                incident_id: z.uuid().nullable().optional().meta({
                  description:
                    'E2E 10 Dec 2026: on `allocated:<assignment id>` and `released:<assignment id>` rows, the incident the resource was sent to (GET /staff/command-incidents/{id}); null when that assignment can no longer be read. Absent on other rows.',
                }),
                incident_ref: z.string().nullable().optional().meta({
                  description:
                    'E2E 10 Dec 2026: that incident\'s reference (IR-YYYY-####), so the history can say "Sent to IR-2026-0018"; null when it can no longer be read. Absent on other rows.',
                }),
              }),
            ),
            next_cursor: z.string().nullable(),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      await resourceScoped(req, store, req.params.id);
      const page = await store.repo(C.commandResourceHistory).list({ ...req.query, where: { resource_id: req.params.id } });
      return { ...page, items: await withIncidents(store, page.items) };
    },
  );
  app.post(
    '/staff/command-incidents/:id/handoff',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'requestCommandHandoff',
        summary: 'Request a canonical internal-office receiver; not center admission',
        params,
        body: HandoffRequest,
        response: { 200: Bundle, ...errors },
      },
    },
    (req) => store.run((tx) => requestHandoff(req, tx, req.params.id, req.body)),
  );
  app.get(
    '/staff/command-incidents/:id/handoff',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'getCommandCurrentHandoff',
        summary: 'Current receiving acknowledgment and response-revision binding',
        params,
        response: { 200: z.object({ handoff: HandoffView.nullable(), current: z.boolean() }), ...errors },
      },
    },
    async (req) => {
      const { incident } = await scoped(req, store, req.params.id);
      const h = incident.current_handoff_id ? await store.repo(C.commandHandoffs).get(incident.current_handoff_id) : null;
      return { handoff: h ? await handoffView(store, h) : null, current: !!h && h.response_revision === incident.response_revision };
    },
  );
  app.get(
    '/staff/command-receiving',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listOwnCommandReceivingRequests',
        summary: 'Actual receiver inbox with destination-office and barangay scope',
        querystring: z.object(paging),
        response: {
          200: z.object({
            items: z.array(HandoffView.extend({ incident_version: z.number(), incident_ref: z.string(), current: z.boolean() })),
            next_cursor: z.string().nullable(),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const ctx = await access(req, store, 'Respond');
      if (ctx.viewingAs)
        throw new AppError(403, 'ACTUAL_RECEIVER_REQUIRED', 'View-as cannot acknowledge or inspect another receiving identity');
      const bs = await store.repo(C.barangays).find(ctx.person.scope === 'lgu' ? {} : { in: { name: ctx.person.scope } });
      const page = await store.repo(C.commandHandoffs).list({
        ...req.query,
        where: { receiver_user_id: ctx.user.id },
        in: {
          barangay_id: bs.map((b) => b.id),
          ...(ctx.offices ? { destination_office_id: ctx.offices } : {}),
          ...(ctx.events ? { event_id: [null, ...ctx.events] } : {}),
        },
      });
      const items = [];
      for (const h of page.items) {
        const c = await store.repo(C.commandCases).require(h.incident_id);
        items.push({
          ...(await handoffView(store, h)),
          incident_version: c.version,
          incident_ref: c.ref,
          current: c.current_handoff_id === h.id && c.response_revision === h.response_revision && c.phase === 'responding',
        });
      }
      return { items, next_cursor: page.next_cursor };
    },
  );
  app.post(
    '/staff/command-receiving/:id/acknowledge',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'acknowledgeCommandHandoff',
        summary: 'Real registered receiver acknowledgment, not free-text or view-as confirmation',
        params,
        body: HandoffAck,
        response: { 200: z.object({ handoff: Handoff, incident_version: z.number() }), ...errors },
      },
    },
    (req) => store.run((tx) => acknowledgeHandoff(req, tx, req.params.id, req.body)),
  );
  app.get(
    '/staff/command-legacy-incidents',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listCommandLegacyIntake',
        summary: 'Explicit unadopted legacy MDRRMO inbox; no validated/dispatch/closure inference',
        querystring: z.object(paging),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.uuid(),
                ref: z.string(),
                version: z.number(),
                status: z.string(),
                barangay: z.string(),
                title: z.string(),
                command_review: z.literal('not_established'),
              }),
            ),
            next_cursor: z.string().nullable(),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const ctx = await access(req, store);
      const office = await store.repo(C.offices).findOne({ key: 'mdrrmo' });
      if (!office)
        throw new AppError(
          409,
          'COMMAND_INTAKE_OFFICE_UNAVAILABLE',
          'The MDRRMO office is not set up yet. Ask an administrator to set it up.',
        );
      officeAllowed(ctx.offices, office.id);
      const page = await store
        .repo(C.incidents)
        .list({ ...req.query, in: { ...scopeIn<IncidentRow>(ctx.person, 'sakuna'), command_managed: [false, undefined] } });
      return {
        items: page.items.map((i) => ({
          id: i.id,
          ref: i.ref,
          version: i.version,
          status: i.status,
          barangay: i.barangay,
          title: i.title,
          command_review: 'not_established' as const,
        })),
        next_cursor: page.next_cursor,
      };
    },
  );
  app.post(
    '/staff/command-legacy-incidents/:id/adopt',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'adoptLegacyCommandIncident',
        summary: 'Explicit canonical legacy adoption; normalized photos are labeled copies',
        params,
        body: Key.extend({ office_id: z.uuid(), event_id: z.uuid().nullable(), reason: z.string().trim().min(1).max(1000) }).strict(),
        response: { 200: Bundle, ...errors },
      },
    },
    (req) => store.run((tx) => adopt(req, tx, req.params.id, req.body)),
  );
  app.get(
    '/staff/command-overview',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'getCommandOverview',
        summary: 'Scoped command counts and independently authorized operational source summaries',
        response: {
          200: z.object({
            phases: z.record(z.string(), z.number()),
            scope: z.object({
              office_ids: z.array(z.uuid()).nullable(),
              barangay_ids: z.array(z.uuid()),
              event_ids: z.array(z.uuid()).nullable(),
            }),
            resources: z
              .record(
                z.string(),
                z.object({
                  records: z.number(),
                  total_units: z.number(),
                  allocated_units: z.number(),
                  available_units: z.number(),
                  unavailable_units: z.number(),
                  unknown_units: z.number(),
                }),
              )
              .nullable(),
            ...OperationalFields,
            dependencies: z.array(z.string()),
          }),
          ...errors,
        },
      },
    },
    (req, reply) => {
      reply.header('cache-control', 'private, no-store');
      return store.read(async (tx) => {
        const at = app.deps.clock.now().toISOString();
        const ctx = await access(req, tx);
        const bs = await tx.repo(C.barangays).find(ctx.person.scope === 'lgu' ? {} : { in: { name: ctx.person.scope } });
        const phases = await tx.repo(C.commandCases).countBy('phase', { in: await filters(req, tx) });
        const dependencies: string[] = [];
        const areas = await tx
          .repo(C.commandResourceAreas)
          .find({ in: { barangay_id: bs.map((b) => b.id), ...(ctx.offices ? { office_id: ctx.offices } : {}) }, limit: 13501 });
        const ids = [...new Set(areas.map((a) => a.resource_id))];
        let resources: Record<
          string,
          {
            records: number;
            total_units: number;
            allocated_units: number;
            available_units: number;
            unavailable_units: number;
            unknown_units: number;
          }
        > | null = null;
        if ((ctx.offices && !ctx.offices.length) || areas.length > 13500 || ids.length > 500)
          dependencies.push('Resource aggregate unavailable: empty office scope or local500-resource/13500-area limit');
        else {
          resources = Object.fromEntries(
            ['team', 'vehicle', 'equipment'].map((k) => [
              k,
              { records: 0, total_units: 0, allocated_units: 0, available_units: 0, unavailable_units: 0, unknown_units: 0 },
            ]),
          );
          for (const id of ids) {
            const r = await tx.repo(C.commandResources).require(id);
            const status = await effectiveReady(tx, r, at);
            const c = resources[r.kind]!;
            const free = r.quantity - r.reserved_quantity;
            c.records++;
            c.total_units += r.quantity;
            c.allocated_units += r.reserved_quantity;
            if (status.available) c.available_units += free;
            else if (status.current) c.unavailable_units += free;
            else c.unknown_units += free;
          }
        }
        return {
          phases,
          scope: { office_ids: ctx.offices, barangay_ids: bs.map((b) => b.id), event_ids: ctx.events },
          resources,
          ...(await operationalOverview(req, tx, at)),
          dependencies,
        };
      });
    },
  );
};

/** Improvements (14 Dec 2026): note, once, when staff first opened a report that was still Submitted (`CommandSeenRow`). */
async function markSeen(store: FastifyInstance['deps']['store'], incident: CommandCaseRow, now: string) {
  if (await store.read((tx) => tx.repo(C.commandSeen).findOne({ incident_id: incident.id }))) return;
  try {
    await store.run((tx) => tx.repo(C.commandSeen).insert({ incident_id: incident.id, office_id: incident.office_id, seen_at: now }));
  } catch (e) {
    // Two staff opening it at the same moment: the first one's time stands.
    if (!(e instanceof UniqueViolationError)) throw e;
  }
}
