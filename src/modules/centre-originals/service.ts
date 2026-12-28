import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { C } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { AppError } from '../../lib/errors.ts';
import { objectIntact, readObject } from '../../lib/unit-objects.ts';
import { assertCan } from '../access/service.ts';
import { can } from '../access/engine.ts';
import { scoped, originalChange } from '../centre-config/service.ts';
import { digest } from '../centres/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { markNoChange, assertVersion } from '../audit/no-change.ts';
import type { Reserve, LinkBody, UnlinkBody } from './schemas.ts';
type OriginalIntent = Awaited<ReturnType<typeof intentRow>>;
const now = (req: FastifyRequest) => req.server.deps.clock.now().toISOString();
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const conflict = (message: string) => new AppError(409, 'ORIGINAL_CONFLICT', message);
async function target(req: FastifyRequest, tx: RepositoryFactory, id: string, evidence: string, write = false) {
  const a = await scoped(req, tx, id, write ? 'Record configuration evidence' : 'View', true);
  assertCan(a.ctx.person, 'sakuna', 'Centre configuration', 'View private configuration evidence');
  const e = a.row.evidence.find((x) => x.id === evidence);
  if (!e) throw new AppError(404, 'ORIGINAL_PARENT_REQUIRED', 'Existing saved evidence required');
  return { ...a, e };
}
async function intentRow(tx: RepositoryFactory, user: string, uuid: string) {
  return tx.repo(C.centreOriginalIntents).findOne({ actor_user_id: user, client_uuid: uuid });
}
function owner(row: NonNullable<OriginalIntent>, a: Awaited<ReturnType<typeof target>>, evidence: string) {
  if (row.configuration_id !== a.row.id || row.evidence_id !== evidence || row.acting_person_id !== a.ctx.person.id)
    throw conflict('UUID bound to another actual person or target');
}
function receipt(row: NonNullable<OriginalIntent>) {
  return {
    client_uuid: row.client_uuid,
    intent_version: row.version,
    configuration_id: row.configuration_id,
    evidence_id: row.evidence_id,
    state: row.state,
    file_id: row.state === 'committed' ? row.file_id : null,
    committed_at: row.committed_at,
    closed_at: row.closed_at,
    definitive_no_publication: row.state === 'closed_without_commit',
    purge_available: false as const,
  };
}
async function namespace(tx: RepositoryFactory, user: string, uuid: string) {
  for (const spec of [C.centreCommands, C.centreImportRows, C.centreConfigCommands, C.reviewCommands])
    if (await tx.repo(spec as typeof C.centreCommands).findOne({ actor_user_id: user, client_uuid: uuid }))
      throw conflict('UUID belongs to another command namespace');
}
async function insertIntent(
  req: FastifyRequest,
  tx: RepositoryFactory,
  a: Awaited<ReturnType<typeof target>>,
  uuid: string,
  body: z.infer<typeof Reserve> | null,
) {
  if (
    (await tx.repo(C.centreOriginalIntents).count({ configuration_id: a.row.id })) >= 128 ||
    (await tx.repo(C.centreOriginalIntents).count()) >= 1024
  )
    throw new AppError(503, 'ORIGINAL_QUOTA', 'Local intent limit; no automatic purge');
  const file = req.server.deps.ids.uuid(),
    clock = req.server.deps.clock.now();
  return tx.repo(C.centreOriginalIntents).insert({
    actor_user_id: a.ctx.user.id,
    acting_person_id: a.ctx.person.id,
    session_key: req.auth?.session?.key ?? null,
    client_uuid: uuid,
    configuration_id: a.row.id,
    evidence_id: a.e.id,
    centre_id: a.row.centre_id,
    has_declaration: !!body,
    digest: body ? digest(body) : null,
    declaration: body?.declaration ?? null,
    expected_version: body?.expected_version ?? null,
    expected_configuration_version: body?.expected_configuration_version ?? null,
    profile_revision: body?.profile_revision ?? null,
    state: body ? 'reserved' : 'closed_without_commit',
    object_key: `${clock.getUTCFullYear()}/${String(clock.getUTCMonth() + 1).padStart(2, '0')}/${file}.bin`,
    file_id: file,
    closed_at: body ? null : now(req),
    committed_at: null,
  });
}
function versions(
  a: Awaited<ReturnType<typeof target>>,
  body: { expected_version: number; expected_configuration_version: number; profile_revision: number },
) {
  assertVersion('centre_configuration_evidence', a.e, body.expected_version);
  assertVersion('centre_configuration', a.row, body.expected_configuration_version);
  if (a.profile.content_revision !== body.profile_revision || a.row.profile_revision !== body.profile_revision)
    throw conflict('Profile source changed; explicit comparison/rebind required');
}
async function audit(req: FastifyRequest, tx: RepositoryFactory, id: string, action: string, after?: Record<string, unknown>) {
  await appendAudit(tx, req, { action: 'centre_original.' + action, entity: 'centre_original_intent', entity_id: id, after });
}
/** The transfer is stopped after 60 seconds (routes.ts), so an upload nothing has touched for this long was cut off. */
const CUT_OFF_AFTER_MS = 5 * 60_000;
/**
 * A person uploads one file at a time. An upload cut off by a lost line or a closed page used to stay open for good, and
 * kept that person from uploading any evidence file, at every center. Their next start now closes it the way a
 * cancellation does, so a late one still can't be published. One that may still be running is left alone and holds the
 * new one back, as before. Returns the ids it closed, for the new start's audit row.
 */
async function closeCutOff(req: FastifyRequest, tx: RepositoryFactory, user: string) {
  const intents = tx.repo(C.centreOriginalIntents),
    open = await intents.find({ where: { actor_user_id: user }, in: { state: ['reserved', 'receiving'] } }),
    cutOff = req.server.deps.clock.now().getTime() - CUT_OFF_AFTER_MS;
  if (open.some((row) => Date.parse(row.updated_at) > cutOff))
    throw conflict('Another upload of yours is still open. Wait 5 minutes or close that one first, then try again.');
  for (const row of open) await intents.update(row.id, { state: 'closed_without_commit', closed_at: now(req) }, row.version);
  return open.map((row) => row.id);
}
export async function reserve(req: FastifyRequest, tx: RepositoryFactory, id: string, evidence: string, body: z.infer<typeof Reserve>) {
  const a = await target(req, tx, id, evidence, true);
  await namespace(tx, a.ctx.user.id, body.client_uuid);
  const existing = await intentRow(tx, a.ctx.user.id, body.client_uuid);
  if (existing) {
    owner(existing, a, evidence);
    if (existing.digest !== digest(body)) throw conflict('Intent declaration or expected versions differ');
    markNoChange(req);
    return receipt(existing);
  }
  versions(a, body);
  if (await tx.repo(C.centreOriginalLinks).count({ configuration_id: id, evidence_id: evidence, active: true }))
    throw conflict('Unlink current original explicitly before reserving another');
  const cutOff = await closeCutOff(req, tx, a.ctx.user.id);
  if (
    (await tx.repo(C.centreOriginalIntents).count({ configuration_id: id, has_declaration: true })) >= 64 ||
    (await tx.repo(C.centreOriginalIntents).count({ has_declaration: true })) >= 512
  )
    throw new AppError(503, 'ORIGINAL_QUOTA', 'Retained/journal byte quota, including cancelled attempts; no purge available');
  const row = await insertIntent(req, tx, a, body.client_uuid, body);
  await audit(req, tx, row.id, 'reserve', cutOff.length ? { closed_unfinished_uploads: cutOff } : undefined);
  return receipt(row);
}
export async function getIntent(req: FastifyRequest, tx: RepositoryFactory, id: string, evidence: string, uuid: string) {
  const a = await target(req, tx, id, evidence, true),
    row = await intentRow(tx, a.ctx.user.id, uuid);
  if (!row) throw new AppError(404, 'ORIGINAL_INTENT_UNKNOWN', 'Unknown intent is not proof no upload can commit');
  owner(row, a, evidence);
  return receipt(row);
}
export async function cancel(req: FastifyRequest, tx: RepositoryFactory, id: string, evidence: string, uuid: string) {
  const a = await target(req, tx, id, evidence, true);
  await namespace(tx, a.ctx.user.id, uuid);
  const row = await intentRow(tx, a.ctx.user.id, uuid);
  if (!row) {
    const closed = await insertIntent(req, tx, a, uuid, null);
    await audit(req, tx, closed.id, 'cancel_fence');
    return receipt(closed);
  }
  owner(row, a, evidence);
  if (row.state === 'committed' || row.state === 'closed_without_commit') {
    markNoChange(req);
    return receipt(row);
  }
  const closed = await tx
    .repo(C.centreOriginalIntents)
    .update(row.id, { state: 'closed_without_commit', closed_at: now(req) }, row.version);
  await audit(req, tx, row.id, 'cancel_fence');
  return receipt(closed);
}
export async function claim(req: FastifyRequest, tx: RepositoryFactory, id: string, evidence: string, uuid: string) {
  const a = await target(req, tx, id, evidence, true),
    row = await intentRow(tx, a.ctx.user.id, uuid);
  if (!row) throw new AppError(404, 'ORIGINAL_INTENT_UNKNOWN', 'Reserve first; unknown is not absence');
  owner(row, a, evidence);
  if (row.state !== 'reserved') throw conflict('Transfer may be claimed only once; reconcile or cancel');
  if (row.session_key !== (req.auth?.session?.key ?? null))
    throw new AppError(403, 'ORIGINAL_SESSION_CHANGED', 'Close and reconcile intent under a current session; no transfer retry');
  versions(a, {
    expected_version: row.expected_version!,
    expected_configuration_version: row.expected_configuration_version!,
    profile_revision: row.profile_revision!,
  });
  return tx.repo(C.centreOriginalIntents).update(row.id, { state: 'receiving' }, row.version);
}
/** Whether the claimed intent may still publish these bytes (no fence, versions and declaration unchanged). */
export async function checkPublish(
  req: FastifyRequest,
  tx: RepositoryFactory,
  id: string,
  evidence: string,
  uuid: string,
  claimed: NonNullable<OriginalIntent>,
  bytes: Buffer,
) {
  const a = await target(req, tx, id, evidence, true),
    row = await intentRow(tx, a.ctx.user.id, uuid);
  if (!row) throw conflict('Intent unavailable');
  owner(row, a, evidence);
  if (row.state !== 'receiving' || row.version !== claimed.version)
    throw conflict('Cancellation or another fence won; publication forbidden');
  versions(a, {
    expected_version: row.expected_version!,
    expected_configuration_version: row.expected_configuration_version!,
    profile_revision: row.profile_revision!,
  });
  if (bytes.length !== row.declaration!.size || sha(bytes) !== row.declaration!.sha256)
    throw new AppError(
      422,
      'ORIGINAL_DECLARATION_MISMATCH',
      'The uploaded file does not match the file that was declared. Upload the original file again.',
    );
  return { a, row };
}
/** Records the published original. The route stores the bytes at the intent's object key first, outside any unit of work. */
export async function publish(
  req: FastifyRequest,
  tx: RepositoryFactory,
  id: string,
  evidence: string,
  uuid: string,
  claimed: NonNullable<OriginalIntent>,
  bytes: Buffer,
  info: { mime: string; width: number | null; height: number | null; scan_status: 'clean' | 'skipped' },
) {
  const { a, row } = await checkPublish(req, tx, id, evidence, uuid, claimed, bytes);
  await tx.repo(C.files).insert({
    id: row.file_id,
    owner_user_id: a.ctx.user.id,
    subject_user_id: null,
    barangay: a.centre.barangay,
    barangay_id: a.profile.profile.barangay_id,
    purpose: 'centre_configuration_evidence',
    key: row.object_key,
    mime: info.mime,
    size: bytes.length,
    sha256: sha(bytes),
    width: info.width,
    height: info.height,
    original_name: row.declaration!.original_name,
    scan_status: info.scan_status,
    attached_to: null,
    retention_until: null,
    deleted_at: null,
  });
  const saved = await tx.repo(C.centreOriginalIntents).update(row.id, { state: 'committed', committed_at: now(req) }, row.version);
  await audit(req, tx, row.id, 'commit');
  return receipt(saved);
}
async function fileView(req: FastifyRequest, tx: RepositoryFactory, fileId: string) {
  const f = await tx.repo(C.files).get(fileId);
  if (!f || f.purpose !== 'centre_configuration_evidence') return null;
  const available = !f.deleted_at && (await objectIntact(req.server.deps.storage, f));
  return {
    id: f.id,
    purpose: 'centre_configuration_evidence' as const,
    mime: f.mime,
    size: f.size,
    sha256: f.sha256,
    original_name: f.original_name,
    uploaded_at: f.created_at,
    uploaded_by: f.owner_user_id,
    scan_status: f.scan_status,
    available,
    retention_policy: 'unknown_no_purge' as const,
  };
}
export async function metadata(req: FastifyRequest, tx: RepositoryFactory, id: string, evidence: string, uuid: string) {
  const a = await target(req, tx, id, evidence, true),
    intent = await intentRow(tx, a.ctx.user.id, uuid);
  if (!intent) throw new AppError(404, 'ORIGINAL_INTENT_UNKNOWN', 'No own intent');
  owner(intent, a, evidence);
  if (intent.state !== 'committed') throw conflict('Upload is not committed');
  const ref = await tx.repo(C.centreOriginalLinks).findOne({ file_id: intent.file_id });
  if (ref && !ref.active) assertCan(a.ctx.person, 'sakuna', 'Centre configuration', 'View configuration history');
  const f = await fileView(req, tx, intent.file_id);
  if (!f) throw new AppError(503, 'ORIGINAL_UNAVAILABLE', 'Original metadata unavailable');
  return f;
}
export async function downloadIntent(req: FastifyRequest, tx: RepositoryFactory, id: string, evidence: string, uuid: string) {
  const meta = await metadata(req, tx, id, evidence, uuid),
    file = await tx.repo(C.files).require(meta.id),
    bytes = await readObject(req.server.deps.storage, file.key);
  if (!meta.available || !bytes || bytes.length !== file.size || sha(bytes) !== file.sha256)
    throw new AppError(503, 'ORIGINAL_UNAVAILABLE', 'Exact original bytes unavailable');
  return { file, bytes };
}
export async function link(
  req: FastifyRequest,
  tx: RepositoryFactory,
  id: string,
  evidence: string,
  body: z.infer<typeof LinkBody> | z.infer<typeof UnlinkBody>,
  kind: 'attach' | 'unlink',
) {
  return originalChange(
    req,
    tx,
    id,
    { ...body, evidence_id: evidence },
    kind,
    async (configurationVersion, evidenceVersion, dependency) => {
      const a = await target(req, tx, id, evidence, true),
        f = await tx.repo(C.files).get(body.file_id),
        intent = await tx.repo(C.centreOriginalIntents).findOne({ file_id: body.file_id });
      if (
        !f ||
        !intent ||
        intent.state !== 'committed' ||
        intent.configuration_id !== id ||
        intent.evidence_id !== evidence ||
        f.purpose !== 'centre_configuration_evidence' ||
        f.deleted_at
      )
        throw conflict('Committed target-bound original required');
      const current = await tx.repo(C.centreOriginalLinks).findOne({ configuration_id: id, evidence_id: evidence, active: true });
      if (kind === 'attach') {
        if (f.owner_user_id !== a.ctx.user.id || intent.acting_person_id !== a.ctx.person.id)
          throw new AppError(403, 'ORIGINAL_NOT_OWNED', 'Only the person who uploaded this file can attach it here.');
        if (current || f.attached_to || (await tx.repo(C.centreOriginalLinks).findOne({ file_id: f.id })))
          throw conflict('Original already linked or retained; reuse forbidden');
        if (!(await fileView(req, tx, f.id))?.available)
          throw new AppError(503, 'ORIGINAL_UNAVAILABLE', 'Exact original bytes unavailable');
        await tx.repo(C.centreOriginalLinks).insert({ configuration_id: id, evidence_id: evidence, file_id: f.id, active: true });
        await tx.repo(C.files).update(f.id, { attached_to: { entity: 'centre_configuration_evidence', entity_id: evidence } });
      } else {
        if (!current || current.file_id !== f.id) throw conflict('Current original changed');
        await tx.repo(C.centreOriginalLinks).update(current.id, { active: false }, current.version);
      }
      await tx.repo(C.centreOriginalEvents).insert({
        configuration_id: id,
        evidence_id: evidence,
        file_id: f.id,
        action: kind,
        reason: 'reason' in body ? body.reason : null,
        actor_user_id: a.ctx.user.id,
        recorded_at: now(req),
        configuration_version: configurationVersion,
        evidence_version: evidenceVersion,
        dependency_revision: dependency,
      });
    },
  );
}
export async function bundle(req: FastifyRequest, tx: RepositoryFactory, id: string, evidence: string) {
  const a = await scoped(req, tx, id, 'View', true),
    e = a.row.evidence.find((v) => v.id === evidence);
  if (!e) throw new AppError(404, 'ORIGINAL_PARENT_REQUIRED', 'Existing evidence required');
  const included = can(a.ctx.person, 'sakuna', 'Centre configuration', 'View private configuration evidence'),
    historyAllowed = included && can(a.ctx.person, 'sakuna', 'Centre configuration', 'View configuration history');
  const base = {
    configuration_id: id,
    evidence_id: evidence,
    configuration_version: a.row.version,
    evidence_version: e.version,
    purge_available: false as const,
  };
  if (!included) return { ...base, private_fields: 'withheld' as const, history_fields: 'withheld' as const, current: null, history: [] };
  const current = await tx.repo(C.centreOriginalLinks).findOne({ configuration_id: id, evidence_id: evidence, active: true });
  const events = historyAllowed
    ? await tx.repo(C.centreOriginalEvents).find({ where: { configuration_id: id, evidence_id: evidence }, limit: 129 })
    : [];
  if (events.length > 128) throw new AppError(503, 'ORIGINAL_QUOTA', 'Narrow original history');
  const cache = new Map<string, Awaited<ReturnType<typeof fileView>>>();
  async function file(id: string) {
    if (!cache.has(id)) cache.set(id, await fileView(req, tx, id));
    return cache.get(id)!;
  }
  const history = [];
  for (const v of events)
    history.push({
      configuration_id: v.configuration_id,
      evidence_id: v.evidence_id,
      file_id: v.file_id,
      action: v.action,
      reason: v.reason,
      actor_user_id: v.actor_user_id,
      recorded_at: v.recorded_at,
      configuration_version: v.configuration_version,
      evidence_version: v.evidence_version,
      dependency_revision: v.dependency_revision,
      file: await file(v.file_id),
    });
  return {
    ...base,
    private_fields: 'included' as const,
    history_fields: historyAllowed ? ('included' as const) : ('withheld' as const),
    current: current ? await file(current.file_id) : null,
    history,
  };
}
export async function download(req: FastifyRequest, tx: RepositoryFactory, id: string, evidence: string, file: string) {
  const a = await target(req, tx, id, evidence);
  const ref = await tx.repo(C.centreOriginalLinks).findOne({ file_id: file });
  if (!ref || ref.configuration_id !== id || ref.evidence_id !== evidence)
    throw new AppError(404, 'ORIGINAL_UNAVAILABLE', 'No recorded original linkage');
  if (!ref.active) assertCan(a.ctx.person, 'sakuna', 'Centre configuration', 'View configuration history');
  const f = await tx.repo(C.files).require(file),
    b = f.deleted_at ? null : await readObject(req.server.deps.storage, f.key);
  if (
    f.purpose !== 'centre_configuration_evidence' ||
    f.attached_to?.entity !== 'centre_configuration_evidence' ||
    f.attached_to.entity_id !== evidence ||
    !b ||
    b.length !== f.size ||
    sha(b) !== f.sha256
  )
    throw new AppError(503, 'ORIGINAL_UNAVAILABLE', 'Recorded exact original bytes unavailable');
  return { file: f, bytes: b };
}
