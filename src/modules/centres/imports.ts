import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { C } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { NotFoundError, VersionConflictError, type RepositoryFactory } from '../../ports/repository.ts';
import { assertCan, assertInScope } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { markNoChange } from '../audit/no-change.ts';
import { ProfileWrite } from './schemas.ts';
import { access, item, scoped, create, edit, digest } from './service.ts';
import { parseCsv, type CsvFields } from './csv.ts';
import { Ticket, type ImportTicket, type ImportResult, type PreviewInput, type Commit } from './import-schemas.ts';
import { assertWithin } from '../../lib/row-limits.ts';
const PREVIEW_MS = 15 * 60000,
  RESULT_MS = 7 * 86400000;
/** Imports QA (24 Nov 2026): the template's column names as staff see them, for a row that needs fixing. */
const COLUMN: Record<string, string> = {
  name: 'name (the center’s name, up to 120 characters)',
  address: 'address',
  manager: 'manager',
  contact: 'contact',
  reported_capacity: 'capacity (a whole number of people; blank if unknown)',
  reported_status: 'status (Standby, Open, Full or Closed)',
  latitude: 'latitude (−90 to 90)',
  longitude: 'longitude (−180 to 180; fill in both coordinates or neither)',
  location_source: 'location_source (needed when the row has coordinates)',
};
const OUT_OF_REACH = 'You can’t import this row: its barangay or center is outside your access, or the center can’t be found.';
async function authority(req: FastifyRequest, tx: RepositoryFactory) {
  const ctx = await access(req, tx, 'Import centre profiles');
  assertCan(ctx.person, 'sakuna', item, 'Edit centre profiles');
  assertCan(ctx.person, 'sakuna', item, 'View centre private');
  if (ctx.viewingAs)
    throw new AppError(
      403,
      'CENTRE_ACTUAL_ACTOR_REQUIRED',
      'Sign in as yourself to import centers. You can’t import while viewing as someone else.',
    );
  return ctx;
}
type Context = Awaited<ReturnType<typeof authority>>;
function sign(req: FastifyRequest, payload: string) {
  return createHmac('sha256', req.server.deps.secrets.filesUrl)
    .update('S05-A2-row:' + payload)
    .digest('base64url');
}
function encode(req: FastifyRequest, ticket: ImportTicket) {
  const payload = Buffer.from(JSON.stringify(ticket)).toString('base64url');
  return payload + '.' + sign(req, payload);
}
function decode(req: FastifyRequest, token: string) {
  const parts = token.split('.');
  if (parts.length !== 2) throw new AppError(400, 'CENTRE_IMPORT_TOKEN', 'This row can’t be imported any more. Start a new preview.');
  const expected = Buffer.from(sign(req, parts[0]!)),
    actual = Buffer.from(parts[1]!);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
    throw new AppError(400, 'CENTRE_IMPORT_TOKEN', 'This row can’t be imported any more. Start a new preview.');
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8'));
  } catch {
    throw new AppError(400, 'CENTRE_IMPORT_TOKEN', 'This row can’t be imported any more. Start a new preview.');
  }
  const parsed = Ticket.safeParse(json);
  if (!parsed.success) throw new AppError(400, 'CENTRE_IMPORT_TOKEN', 'This row can’t be imported any more. Start a new preview.');
  return parsed.data;
}
function owner(ctx: Context, t: ImportTicket) {
  if (ctx.user.id !== t.actor_user_id || ctx.person.id !== t.acting_person_id)
    throw new AppError(403, 'CENTRE_IMPORT_OWNER', 'This import was started by someone else.');
}
async function ticketScope(req: FastifyRequest, tx: RepositoryFactory, ctx: Context, t: ImportTicket) {
  const bar = await tx.repo(C.barangays).require(t.profile.barangay_id);
  assertInScope(ctx.person, 'sakuna', bar.name);
  if (t.centre_id) await scoped(req, tx, t.centre_id, 'Edit centre profiles');
}
async function jobScope(req: FastifyRequest, tx: RepositoryFactory, ctx: Context, id: string) {
  const job = await tx.repo(C.centreImportJobs).get(id);
  if (!job) return null;
  if (job.actor_user_id !== ctx.user.id || job.acting_person_id !== ctx.person.id)
    throw new AppError(403, 'CENTRE_IMPORT_OWNER', 'This import was started by someone else.');
  if (Date.parse(job.result_expires_at) <= req.server.deps.clock.now().getTime())
    throw new AppError(
      409,
      'CENTRE_IMPORT_RESULT_EXPIRED',
      'The import result is no longer available. Check the center list, then start a new preview.',
    );
  const rows = await tx.repo(C.centreImportRows).find({ where: { job_id: id }, limit: 201 });
  if (rows.length > 200) throw new AppError(503, 'CENTRE_IMPORT_LIMIT', 'This import has too many results to show. Check the center list.');
  for (const row of rows) {
    await ticketScope(req, tx, ctx, row.ticket);
    if (row.result.receipt) await scoped(req, tx, row.result.receipt.entity_id, 'Edit centre profiles');
  }
  return job;
}
async function profile(tx: RepositoryFactory, fields: CsvFields) {
  if (Object.values(fields).some((v) => v.length > 1000))
    throw new AppError(400, 'CENTRE_IMPORT_FIELDS', 'Each cell can have at most 1,000 characters.');
  const bar = await tx.repo(C.barangays).findOne({ name: fields.barangay });
  if (!bar) throw new AppError(400, 'CENTRE_IMPORT_FIELDS', 'Use a barangay name exactly as it appears in the barangay list.');
  const integer = (v: string) => (v === '' ? null : /^\d+$/.test(v) && Number.isSafeInteger(Number(v)) ? Number(v) : NaN);
  const number = (v: string) => (v === '' ? null : /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(v) ? Number(v) : NaN);
  const parsed = ProfileWrite.safeParse({
    name: fields.name,
    barangay_id: bar.id,
    address: fields.address,
    manager: fields.manager,
    contact: fields.contact,
    reported_capacity: integer(fields.capacity),
    reported_status: fields.status,
    latitude: number(fields.latitude),
    longitude: number(fields.longitude),
    location_source: fields.location_source,
    source_evidence: 'Administrator supplied CSV; original source digest is recorded privately with the import row',
  });
  if (!parsed.success)
    throw new AppError(
      400,
      'CENTRE_IMPORT_FIELDS',
      'Check these columns in this row: ' +
        [...new Set(parsed.error.issues.map((i) => COLUMN[String(i.path[0])] ?? String(i.path[0])))].join('; ') +
        '.',
    );
  const id = fields.centre_id || null;
  if (id && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
    throw new AppError(400, 'CENTRE_IMPORT_FIELDS', 'To update a center, the row must name an existing center.');
  const version = integer(fields.expected_version);
  if (id && (!version || !Number.isFinite(version)))
    throw new AppError(400, 'CENTRE_IMPORT_FIELDS', 'To update a center, the row must include the version you last saw.');
  if (!id && fields.expected_version)
    throw new AppError(400, 'CENTRE_IMPORT_FIELDS', 'A new center can’t have a version. Leave the version blank.');
  return { data: parsed.data, id, version: id ? version : null };
}
export async function preview(req: FastifyRequest, tx: RepositoryFactory, body: z.infer<typeof PreviewInput>) {
  const ctx = await authority(req, tx);
  const parsed = parseCsv(body.csv),
    source = digest(body.csv),
    expires = new Date(req.server.deps.clock.now().getTime() + PREVIEW_MS).toISOString();
  const rows = [];
  for (const row of parsed) {
    const errors: string[] = [];
    let token: string | null = null;
    const duplicated =
      parsed.filter((r) =>
        row.fields.centre_id
          ? r.fields.centre_id === row.fields.centre_id
          : !r.fields.centre_id &&
            r.fields.name.trim().toLowerCase() === row.fields.name.trim().toLowerCase() &&
            r.fields.barangay === row.fields.barangay,
      ).length > 1;
    if (duplicated) errors.push('This center is in the file more than once. Keep one row for it.');
    try {
      const p = await profile(tx, row.fields);
      const t: ImportTicket = {
        schema: 'S05-A2-1',
        job_id: body.job_id,
        actor_user_id: ctx.user.id,
        acting_person_id: ctx.person.id,
        source_digest: source,
        expires_at: expires,
        key: row.key,
        line: row.line,
        profile: p.data,
        centre_id: p.id,
        expected_version: p.version,
      };
      await ticketScope(req, tx, ctx, t);
      if (p.id && (await tx.repo(C.evacuationCentres).require(p.id)).version !== p.version)
        errors.push(
          'Someone changed this center after the version in the file. Open the center, check it, and put its current version in the file.',
        );
      if (!p.id) {
        const exact = await tx.repo(C.evacuationCentres).findOne({ name: p.data.name });
        const bar = await tx.repo(C.barangays).require(p.data.barangay_id);
        const candidates = await tx.repo(C.evacuationCentres).find({ where: { barangay: bar.name }, limit: 501 });
        assertWithin(candidates.length, 500, 'evacuation center records', {
          message: 'There are too many centers to check at once. Import fewer rows.',
        });
        if (exact || candidates.some((r) => r.name.trim().toLowerCase() === p.data.name.toLowerCase()))
          errors.push(
            `A center named “${p.data.name}” is already in the center list. To change it, fill in its centre_id and expected_version instead.`,
          );
      }
      if (!errors.length) token = encode(req, t);
    } catch (e) {
      if (e instanceof AppError && [400, 403, 404].includes(e.statusCode)) errors.push(e.statusCode === 400 ? e.message : OUT_OF_REACH);
      else if (e instanceof NotFoundError) errors.push(OUT_OF_REACH);
      else throw e;
    }
    rows.push({
      key: row.key,
      line: row.line,
      errors,
      row_token: token,
      suggested_decision: row.fields.centre_id ? ('Update' as const) : ('Create' as const),
    });
  }
  markNoChange(req);
  return { job_id: body.job_id, source_digest: source, expires_at: expires, rows, writes: 'none' as const };
}
async function ensureJob(req: FastifyRequest, tx: RepositoryFactory, ctx: Context, t: ImportTicket) {
  let job = await jobScope(req, tx, ctx, t.job_id);
  if (job && job.source_digest !== t.source_digest)
    throw new AppError(409, 'CENTRE_IMPORT_JOB_CONFLICT', 'This import job already belongs to another preview. Start a new import.');
  if (!job)
    job = await tx.repo(C.centreImportJobs).insert({
      id: t.job_id,
      actor_user_id: ctx.user.id,
      acting_person_id: ctx.person.id,
      source_digest: t.source_digest,
      result_expires_at: new Date(req.server.deps.clock.now().getTime() + RESULT_MS).toISOString(),
    });
  return job;
}
async function prior(req: FastifyRequest, tx: RepositoryFactory, ctx: Context, t: ImportTicket, body: z.infer<typeof Commit>) {
  const hash = digest(body);
  const row = await tx.repo(C.centreImportRows).findOne({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid });
  if (row) {
    if (row.digest !== hash || row.job_id !== t.job_id || row.row_key !== t.key)
      throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This import row was already used for another decision. Start a new preview.');
    await jobScope(req, tx, ctx, t.job_id);
    markNoChange(req);
    return row.result;
  }
  if (
    (await tx.repo(C.reviewCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid })) ||
    (await tx.repo(C.centreOriginalIntents).findOne({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid })) ||
    (await tx.repo(C.centreConfigCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid })) ||
    (await tx.repo(C.centreCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid }))
  )
    throw new AppError(
      409,
      'IDEMPOTENCY_CONFLICT',
      'This request was already used for a different center action. Start again from the page.',
    );
  const existing = await tx.repo(C.centreImportRows).findOne({ job_id: t.job_id, row_key: t.key });
  if (existing)
    throw new AppError(
      409,
      'CENTRE_IMPORT_ROW_FINAL',
      'This row already has a result. Fix rows that failed in a new file and preview it again.',
    );
  return null;
}
async function saveResult(
  req: FastifyRequest,
  tx: RepositoryFactory,
  ctx: Context,
  t: ImportTicket,
  body: z.infer<typeof Commit>,
  status: ImportResult['status'],
  receipt: ImportResult['receipt'],
  error: string | null,
) {
  const result: ImportResult = {
    job_id: t.job_id,
    row_key: t.key,
    line: t.line,
    client_uuid: body.client_uuid,
    decision: body.decision,
    status,
    receipt,
    error_code: error,
    recorded_at: req.server.deps.clock.now().toISOString(),
  };
  await tx.repo(C.centreImportRows).insert({
    job_id: t.job_id,
    row_key: t.key,
    actor_user_id: ctx.user.id,
    client_uuid: body.client_uuid,
    digest: digest(body),
    ticket: t,
    result,
  });
  return result;
}
const failures = new Set(['VERSION_CONFLICT', 'CENTRE_DUPLICATE', 'CENTRE_IMPORT_DECISION', 'CENTRE_IMPORT_CONFIRM_UPDATE']);
export async function commit(req: FastifyRequest, jobId: string, key: string, body: z.infer<typeof Commit>) {
  const t = decode(req, body.row_token);
  if (t.job_id !== jobId || t.key !== key)
    throw new AppError(409, 'CENTRE_IMPORT_BINDING', 'This row belongs to a different import. Start a new preview.');
  const { store } = req.server.deps;
  const audited = req.auditCount ?? 0;
  try {
    return await store.run(async (tx) => {
      const ctx = await authority(req, tx);
      owner(ctx, t);
      await ticketScope(req, tx, ctx, t);
      const replay = await prior(req, tx, ctx, t, body);
      if (replay) return replay;
      if (Date.parse(t.expires_at) <= req.server.deps.clock.now().getTime())
        throw new AppError(
          409,
          'CENTRE_IMPORT_PREVIEW_EXPIRED',
          'This preview has expired. Check which centers were saved, then preview the file again.',
        );
      await ensureJob(req, tx, ctx, t);
      if (body.decision === 'Skip') {
        await appendAudit(tx, req, {
          action: 'centre_import.skip',
          entity: 'centre_import',
          entity_id: t.job_id,
          after: { row_key: t.key, outcome: 'Skipped' },
        });
        return saveResult(req, tx, ctx, t, body, 'Skipped', null, null);
      }
      if ((body.decision === 'Update') !== !!t.centre_id)
        throw new AppError(409, 'CENTRE_IMPORT_DECISION', 'This decision does not match the center you reviewed. Review the row again.');
      if (t.centre_id && !body.confirmed_update)
        throw new AppError(409, 'CENTRE_IMPORT_CONFIRM_UPDATE', 'Confirm that you want to update this center.');
      const receipt = t.centre_id
        ? await edit(req, tx, t.centre_id, { client_uuid: body.client_uuid, expected_version: t.expected_version!, profile: t.profile })
        : await create(req, tx, { client_uuid: body.client_uuid, profile: t.profile });
      return saveResult(req, tx, ctx, t, body, 'Saved', receipt, null);
    });
  } catch (e) {
    const code = e instanceof VersionConflictError ? 'VERSION_CONFLICT' : e instanceof AppError ? e.code : null;
    if (!code || !failures.has(code) || (req.auditCount ?? 0) !== audited) throw e;
    // The failed canonical unit has rolled back. A separate metadata-only unit durably records a known failure.
    return store.run(async (tx) => {
      const ctx = await authority(req, tx);
      owner(ctx, t);
      await ticketScope(req, tx, ctx, t);
      const replay = await prior(req, tx, ctx, t, body);
      if (replay) return replay;
      await ensureJob(req, tx, ctx, t);
      await appendAudit(tx, req, {
        action: 'centre_import.failed',
        entity: 'centre_import',
        entity_id: t.job_id,
        after: { row_key: t.key, outcome: 'Failed', code },
      });
      return saveResult(req, tx, ctx, t, body, 'Failed', null, code);
    });
  }
}
/** Most rows one batch request commits (POST /staff/centre-imports/{id}/rows). */
export const MAX_BATCH = 50;
/**
 * Imports QA (24 Nov 2026): several rows in one request, so a 200-row file is a few writes, not 200 (the per-user write
 * limit stopped it after about 150). Each row is still its own unit with its own ticket, UUID, result and audit, exactly
 * as the one-row route: a row already recorded answers with its result again, so a batch sent twice saves nothing twice.
 * A row the server refuses (an expired preview, a row with a result already, a wrong ticket) gets an error item and the
 * rest go on; losing access, or an unexpected error, stops the request (the rows before it stay saved).
 */
export async function commitMany(req: FastifyRequest, jobId: string, rows: Array<z.infer<typeof Commit> & { key: string }>) {
  const keys = new Set<string>();
  for (const r of rows) {
    if (keys.has(r.key))
      throw new AppError(400, 'VALIDATION_FAILED', `Row ${r.key} is sent twice.`, [{ path: '/rows', message: 'Each key once' }]);
    keys.add(r.key);
  }
  const items: Array<{ row_key: string; result: ImportResult | null; error: { code: string; message: string } | null }> = [];
  let units = 0;
  for (const { key, ...body } of rows) {
    const before = req.auditCount ?? 0;
    try {
      const result = await commit(req, jobId, key, body);
      const left = (req.auditCount ?? 0) - before;
      if (left > 1) throw new Error(`center import row ${key} left ${left} audit rows (expected 1)`);
      units += left;
      items.push({ row_key: key, result, error: null });
    } catch (e) {
      // The row's unit rolled back, with any audit row it appended.
      req.auditCount = before;
      if (e instanceof AppError && [400, 404, 409, 422].includes(e.statusCode))
        items.push({ row_key: key, result: null, error: { code: e.code, message: e.message } });
      else if (e instanceof NotFoundError) items.push({ row_key: key, result: null, error: { code: 'NOT_FOUND', message: OUT_OF_REACH } });
      else throw e;
    }
  }
  req.auditUnits = units;
  return { job_id: jobId, items };
}
export async function results(req: FastifyRequest, tx: RepositoryFactory, id: string, q: { limit: number; cursor?: string }) {
  const ctx = await authority(req, tx),
    job = await jobScope(req, tx, ctx, id);
  if (!job) throw new AppError(404, 'NOT_FOUND', 'This import can’t be found.');
  const page = await tx.repo(C.centreImportRows).list({ where: { job_id: id }, ...q });
  await appendAudit(tx, req, { action: 'centre_import.results_read', entity: 'centre_import', entity_id: id });
  return {
    job_id: id,
    source_digest: job.source_digest,
    result_expires_at: job.result_expires_at,
    items: page.items.map((r) => r.result),
    next_cursor: page.next_cursor,
  };
}
