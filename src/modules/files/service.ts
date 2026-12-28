import { createHash } from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import type { FastifyRequest } from 'fastify';
import { C, type FilePurpose, type FileRow, type ResidentAccountRow, type UserRow } from '../../data/collections.ts';
import type { Deps } from '../../container.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { StorageUnavailableError } from '../../ports/storage.ts';
import { canOpenTab, inScope } from '../access/engine.ts';
import { requireStaff } from '../access/service.ts';
import { processImage } from './image.ts';
import { scanUpload } from './scan.ts';
import { publicOrigin } from '../../lib/public-url.ts';
import { signFileUrl } from './signing.ts';
import { checkAspect, EXT, maxBytesFor, maxBytesOfPurpose, MIME, PURPOSES, sniffMime } from './purposes.ts';
import { isPubliclyVisible } from './visibility.ts';
import { assertEvidenceAccess } from '../damage/access.ts';
import {
  assertEvidenceAccess as assertCommandEvidenceAccess,
  isCommandPurpose,
  protectedFile,
  scoped as scopedIncident,
} from '../command/access.ts';
import { assertProofAccess } from '../barangay-updates/access.ts';
import { requestForStaff } from '../requests/staff.ts';

/**
 * v1.1.3: app content pictures are public only once live; until then (a draft or hidden item) only app-content staff
 * and the uploader read them. v1.1.4: the same for Balita post media and event images (`post_media`): until the post or
 * event is Published (or while unattached), only Balita staff and the uploader can open them.
 */
const LIVE_ONLY_PUBLIC: readonly FilePurpose[] = ['banner', 'poster', 'welcome_screen', 'post_media'];

interface Uploader {
  user: UserRow;
  account: ResidentAccountRow | null;
}

/** Validates (purpose, sniffed type, size), normalises images, hashes and stores an upload. Wrong type / too big → 422. */
export async function storeUpload(
  deps: Deps,
  who: Uploader,
  purpose: FilePurpose,
  input: Buffer,
  originalName: string | null,
  opts: { aspectTolerance?: number } = {},
): Promise<FileRow> {
  if (purpose === 'centre_configuration_evidence')
    throw new AppError(
      403,
      'CENTRE_ORIGINAL_ROUTE_REQUIRED',
      "Original files for this record are uploaded and opened from the record's own page.",
    );
  const rule = PURPOSES[purpose];
  if (!rule.uploaders.includes(who.user.kind))
    throw new AppError(403, 'PURPOSE_NOT_ALLOWED', `${who.user.kind === 'staff' ? 'Staff' : 'Residents'} cannot upload ${purpose} files`);
  if (input.length === 0) throw new AppError(400, 'FILE_MISSING', 'The file is empty');
  const most = maxBytesOfPurpose(purpose);
  if (input.length > most) throw tooLarge(purpose, most);
  const mime = sniffMime(input);
  if (!mime || !rule.mimes.includes(mime)) {
    throw new AppError(422, 'FILE_TYPE_NOT_ALLOWED', `A ${purpose} file must be ${rule.mimes.map((m) => EXT[m]).join(', ')}`, {
      purpose,
      detected: mime,
      allowed: rule.mimes,
    });
  }
  const max = maxBytesFor(purpose, mime);
  if (input.length > max) throw tooLarge(purpose, max, mime === MIME.mp4 ? 'video' : 'file');
  // The bytes as they were sent, before anything opens them.
  const scan_status = await scanUpload(deps, input, EXT[mime]!);
  let data = input;
  let width: number | null = null;
  let height: number | null = null;
  if (mime === MIME.jpeg || mime === MIME.png || mime === MIME.webp)
    ({ data, width, height } = await processImage(input, mime, purpose === 'damage_evidence' || isCommandPurpose(purpose)));
  if (purpose === 'damage_evidence' || isCommandPurpose(purpose)) {
    data = input;
    if (mime === MIME.pdf) {
      try {
        await PDFDocument.load(input);
      } catch {
        throw new AppError(422, 'INVALID_PDF', 'Evidence PDF must be readable and unencrypted');
      }
    }
  }
  if (isCommandPurpose(purpose) && mime === MIME.mp4) ({ width, height } = await deps.media.inspectMp4(input));
  // v1.1.4: aspect ratio per purpose, on the normalised image (downscaling keeps the ratio).
  if (rule.aspect) checkAspect(rule.aspect, width, height, opts.aspectTolerance ?? 0.03, { purpose });
  const id = deps.ids.uuid();
  const now = deps.clock.now();
  const key = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${id}.${EXT[mime]}`;
  return storeThenRecord(deps, key, data, (tx) =>
    tx.repo(C.files).insert({
      id,
      owner_user_id: who.user.id,
      subject_user_id: who.user.kind === 'citizen' ? who.user.id : null,
      barangay: who.account?.barangay ?? null,
      barangay_id: who.account?.barangay_id ?? null,
      purpose,
      key,
      mime,
      size: data.length,
      sha256: createHash('sha256').update(data).digest('hex'),
      width,
      height,
      original_name: originalName ? originalName.slice(0, 200) : null,
      scan_status,
      attached_to: null,
      retention_until: null,
      deleted_at: null,
    }),
  );
}

/**
 * Stores an object, then records it: `record` is the unit of work that writes the row pointing at `key`. The object is
 * written first, outside any unit of work, so a slow or unreachable bucket never holds the Postgres write lock (other
 * writers would wait for it); a storage failure is a 503 STORAGE_UNAVAILABLE and nothing is recorded. If the unit of
 * work fails, the object is removed again (best effort). An object that stays behind without a row (that removal also
 * failed, or the process stopped in between) is removed by the orphan sweep, which leaves objects younger than an hour
 * alone, so it never races the few seconds between the two steps.
 */
export async function storeThenRecord<R>(
  deps: Pick<Deps, 'store' | 'storage'>,
  key: string,
  data: Buffer,
  record: (tx: RepositoryFactory) => Promise<R>,
): Promise<R> {
  await deps.storage.put(key, data);
  try {
    return await deps.store.run(record);
  } catch (err) {
    await discardUnrecorded(deps, key);
    throw err;
  }
}

/** Removes an object no row points to (best effort: with storage down, the orphan sweep removes it later). */
export async function discardUnrecorded(deps: Pick<Deps, 'storage'>, key: string): Promise<void> {
  try {
    await deps.storage.delete(key);
  } catch (err) {
    if (!(err instanceof StorageUnavailableError)) throw err;
  }
}

/** v1.1.1 fix: an oversize file is 413 (it was 422; a wrong type stays 422 FILE_TYPE_NOT_ALLOWED). */
/** A short-lived signed URL for the file bytes (FILES_URL_TTL_S). Callers check access first. */
export function signedFileUrl(req: FastifyRequest, fileId: string): { url: string; path: string; expires_at: string } {
  const exp = Math.floor(req.server.deps.clock.now().getTime() / 1000) + req.server.config.FILES_URL_TTL_S;
  const path = `/api/v1/files/${fileId}/raw?exp=${exp}&sig=${signFileUrl(req.server.deps.secrets.filesUrl, fileId, exp)}`;
  return { url: `${publicOrigin(req)}${path}`, path, expires_at: new Date(exp * 1000).toISOString() };
}

export function tooLarge(purpose: string | null, max: number, what: 'file' | 'video' = 'file') {
  if (!purpose)
    return new AppError(413, 'FILE_TOO_LARGE', `A file can be at most ${Math.round(max / 1024 / 1024)} MB`, {
      purpose: null,
      max_bytes: max,
    });
  return new AppError(413, 'FILE_TOO_LARGE', `A ${purpose} ${what} can be at most ${Math.round(max / 1024 / 1024)} MB`, {
    purpose,
    max_bytes: max,
  });
}

/**
 * Read access: the owner or the resident it is about; staff who can open one of the purpose's tabs and whose
 * barangay scope covers the file's barangay; any signed-in user for public app content (app content pictures only once
 * live, v1.1.3). Others → 403.
 */
export async function assertCanRead(req: FastifyRequest, file: FileRow): Promise<void> {
  if (file.purpose === 'centre_configuration_evidence')
    throw new AppError(
      403,
      'CENTRE_ORIGINAL_ROUTE_REQUIRED',
      "Original files for this record are uploaded and opened from the record's own page.",
    );
  if (file.deleted_at) throw new AppError(404, 'NOT_FOUND', 'File not found');
  const user = req.auth?.user;
  if (!user) throw new AppError(401, 'UNAUTHORIZED', 'Sign in required');
  if (await protectedFile(req, file)) return assertCommandEvidenceAccess(req, file);
  if (file.purpose === 'damage_evidence') return assertEvidenceAccess(req, file);
  if (file.purpose === 'barangay_update_proof') return assertProofAccess(req, file);
  if (file.owner_user_id === user.id || file.subject_user_id === user.id) return;
  // Chat photos (BE-10; owner, 23 Nov 2026): besides the sender and the resident, only staff who can open that chat's
  // request (its queue or pickup list, View on its item, its barangay) or incident report (Command & response). Holding
  // the Dokyu or Tulong tab is not enough: it opened every chat photo in the person's barangays, whatever the kind or item.
  if (file.purpose === 'chat_photo') {
    const at = file.attached_to;
    if (user.kind !== 'staff' || (at?.entity !== 'request_chat' && at?.entity !== 'incident_chat'))
      throw new AppError(403, 'FILE_FORBIDDEN', 'You cannot open this file');
    if (at.entity === 'incident_chat') await scopedIncident(req, req.server.deps.store, at.entity_id);
    else await requestForStaff(req.server.deps.store, (await requireStaff(req)).person, at.entity_id);
    return;
  }
  const rule = PURPOSES[file.purpose];
  if (rule.public && (!LIVE_ONLY_PUBLIC.includes(file.purpose) || (await isPubliclyVisible(req.server.deps.store, file)))) return;
  if (user.kind === 'staff') {
    const { person } = await requireStaff(req);
    const ok = rule.staffTabs.some((tab) => canOpenTab(person, tab) && (file.barangay === null || inScope(person, tab, file.barangay)));
    if (ok) return;
  }
  throw new AppError(403, 'FILE_FORBIDDEN', 'You cannot open this file');
}

/**
 * Links an upload to the record that uses it (later sprints: verification, requests, posts…). The file must be
 * live, unattached (or already on this record), of an allowed purpose and, when given, owned by `ownerUserId`.
 */
export async function attachFile(
  tx: RepositoryFactory,
  fileId: string,
  to: { entity: string; entity_id: string },
  opts: { purposes: FilePurpose[]; ownerUserId?: string; field?: string },
): Promise<FileRow> {
  const field = opts.field ?? 'file_id';
  const file = await tx.repo(C.files).get(fileId);
  if (file?.purpose === 'centre_configuration_evidence')
    throw new AppError(403, 'CENTRE_ORIGINAL_ROUTE_REQUIRED', 'Use the versioned center original attachment route');
  if (!file || file.deleted_at) throw new AppError(400, 'FILE_INVALID', `Unknown file ${fileId}`, { field });
  if (opts.ownerUserId && file.owner_user_id !== opts.ownerUserId)
    throw new AppError(400, 'FILE_INVALID', 'That file is not yours', { field });
  if (!opts.purposes.includes(file.purpose))
    throw new AppError(400, 'FILE_INVALID', `Expected a ${opts.purposes.join(' or ')} file, got ${file.purpose}`, { field });
  if (file.attached_to && (file.attached_to.entity !== to.entity || file.attached_to.entity_id !== to.entity_id)) {
    throw new AppError(409, 'FILE_IN_USE', 'That file is already attached to another record', { field });
  }
  if (file.attached_to) return file;
  return tx.repo(C.files).update(file.id, { attached_to: to });
}

/**
 * Removes the objects of file rows already marked deleted, after their unit of work committed. If storage is down the
 * change still stands (the response does not fail): the object has no live row any more, so the orphan sweep removes
 * it once storage is back.
 */
export async function removeStoredObjects(req: FastifyRequest, keys: string[]): Promise<void> {
  for (const key of keys) {
    try {
      await req.server.deps.storage.delete(key);
    } catch (err) {
      if (!(err instanceof StorageUnavailableError)) throw err;
      req.log.warn({ err, key }, 'stored object not deleted (storage unavailable); the orphan sweep removes it later');
    }
  }
}

/**
 * Orphan cleanup: uploads never attached within FILES_ORPHAN_HOURS are deleted (row marked, object removed), and
 * stored objects no live row points to are removed once they are an hour old (so an in-flight upload is not raced).
 */
export async function cleanupOrphans(deps: Deps, orphanHours: number): Promise<{ orphans: number; strays: number }> {
  const now = deps.clock.now();
  const cutoff = new Date(now.getTime() - orphanHours * 3600_000).toISOString();
  let orphans = 0;
  for (const f of await deps.store.repo(C.files).all({ attached_to: null, deleted_at: null })) {
    if (f.purpose === 'centre_configuration_evidence' || f.created_at >= cutoff) continue;
    await deps.store.repo(C.files).update(f.id, { deleted_at: now.toISOString() });
    await deps.storage.delete(f.key);
    orphans++;
  }
  const live = new Set((await deps.store.repo(C.files).all({ deleted_at: null })).map((f) => f.key));
  for (const intent of await deps.store.repo(C.centreOriginalIntents).all()) live.add(intent.object_key);
  let strays = 0;
  for (const o of await deps.storage.list()) {
    if (live.has(o.key) || now.getTime() - o.modifiedAt.getTime() < 3600_000) continue;
    await deps.storage.delete(o.key);
    strays++;
  }
  return { orphans, strays };
}

export function fileDto(f: FileRow) {
  return {
    id: f.id,
    purpose: f.purpose,
    mime: f.mime,
    size: f.size,
    sha256: f.sha256,
    width: f.width,
    height: f.height,
    original_name: f.original_name,
    scan_status: f.scan_status,
    attached: f.attached_to !== null,
    created_at: f.created_at,
  };
}
