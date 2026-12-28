import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { C, type FilePurpose, type FileRow } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { requireUser } from '../../plugins/auth.ts';
import { registerMultipartBody } from '../../plugins/openapi.ts';
import { canonicalPurpose, FILE_PURPOSES, limitText, MAX_UPLOAD_BYTES, maxBytesOfPurpose, UPLOAD_PURPOSES } from './purposes.ts';
import { assertCanRead, fileDto, removeStoredObjects, signedFileUrl, storeUpload, tooLarge } from './service.ts';
import { checkFileSignature } from './signing.ts';
import { permissions } from '../damage/access.ts';
import { isCommandPurpose, uploadAccess, protectedFile } from '../command/access.ts';
import { canSubmit } from '../barangay-updates/access.ts';
import { requireStaff } from '../access/service.ts';
import { markPersonalRead } from '../audit/personal.ts';
import { PERSONAL_FILE_PURPOSES } from '../audit/policy.ts';

/**
 * The name a file downloads under: a file the server made for people (a staff export, a resident's data copy) keeps the
 * name it was made with, `milagros-<what>[-<barangay>]-<YYYY-MM-DD>.<ext>` (standards batch 4); an upload is its id.
 */
const MADE_HERE = new Set<FilePurpose>(['staff_export', 'privacy_export']);
const downloadName = (file: FileRow) =>
  MADE_HERE.has(file.purpose) && file.original_name ? file.original_name : `${file.id}.${file.key.split('.').pop()}`;

const bearer = [{ bearerAuth: [] }];
const tags = ['files'];
const Purpose = z.enum(FILE_PURPOSES as [FilePurpose, ...FilePurpose[]]);
/** v1.1.4: what POST /files accepts (adds the `welcome` alias of `welcome_screen`). */
const UploadPurpose = z.enum(UPLOAD_PURPOSES);
const FileDto = z
  .object({
    id: z.string(),
    purpose: Purpose,
    mime: z.string().meta({ example: 'image/jpeg' }),
    size: z.number().int(),
    sha256: z.string(),
    width: z.number().int().nullable(),
    height: z.number().int().nullable(),
    original_name: z.string().nullable(),
    scan_status: z.enum(['skipped', 'clean', 'infected', 'pending']),
    attached: z.boolean(),
    created_at: z.string(),
  })
  .meta({ id: 'File' });
const IdParams = z.object({ id: z.uuid() });

registerMultipartBody('uploadFile', {
  type: 'object',
  required: ['file'],
  properties: {
    purpose: {
      type: 'string',
      enum: UPLOAD_PURPOSES,
      description:
        'Required here or as ?purpose= (send it before the file part). v1.1.4: `welcome` is an alias of `welcome_screen` (stored and returned as `welcome_screen`).',
    },
    file: { type: 'string', format: 'binary', description: 'One file; type is sniffed from the bytes' },
  },
});

export const fileRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store, storage, secrets, clock } = app.deps;

  app.post(
    '/files',
    {
      schema: {
        tags,
        operationId: 'uploadFile',
        summary: 'Upload one file (multipart) → file id',
        description:
          'Per-purpose allowlist: ' +
          FILE_PURPOSES.map(limitText).join(', ') +
          '. ' +
          'With a malware scanner set up (FILE_SCAN) every file is scanned first: 422 FILE_INFECTED or FILE_NOT_CHECKED, or 503 FILE_SCAN_UNAVAILABLE while it gives no answer; nothing is stored then. ' +
          'Center configuration originals are denied on all generic file paths; use dedicated target-bound intent/metadata/download/link APIs. The type is sniffed from the bytes; a type not allowed for the purpose → 422 FILE_TYPE_NOT_ALLOWED; a file over the purpose limit (or over the multipart limit) → 413 FILE_TOO_LARGE with `details.max_bytes` (v1.1.1; was 422). Images are ' +
          'downscaled to fit 1200 px and stripped of EXIF, except private `damage_evidence`, which preserves original bytes/metadata and requires dedicated assessment Edit and office access. Use authenticated assessment evidence routes; signed URLs are forbidden for that purpose. v1.1.4: `banner` must be 16:9, `poster` 3:4 and `welcome_screen` (alias `welcome`) 9:19.5 (width:height, measured after ' +
          'normalization, within ±IMAGE_ASPECT_TOLERANCE, default 3%) → otherwise 422 IMAGE_ASPECT_RATIO with `details.expected`, `expected_ratio`, `actual_ratio`, `width`, `height`, `tolerance`. The file stays an orphan until a record uses it and is removed after FILES_ORPHAN_HOURS.',
        security: bearer,
        querystring: z.object({ purpose: UploadPurpose.optional() }),
        response: { 201: FileDto, ...errorResponses(400, 401, 403, 413, 422, 503) },
      },
    },
    async (req, reply) => {
      const user = requireUser(req);
      const account = user.kind === 'citizen' ? await store.repo(C.residentAccounts).findOne({ user_id: user.id }) : null;
      if (!req.isMultipart()) throw new AppError(400, 'NOT_MULTIPART', 'Send multipart/form-data with a "file" part');
      const queryPurpose = req.query.purpose ? canonicalPurpose(req.query.purpose) : undefined;
      if (queryPurpose === 'centre_configuration_evidence')
        throw new AppError(
          403,
          'CENTRE_ORIGINAL_ROUTE_REQUIRED',
          "Original files for this record are uploaded and opened from the record's own page.",
        );
      const limit = queryPurpose ? maxBytesOfPurpose(queryPurpose) : MAX_UPLOAD_BYTES;
      let part;
      try {
        part = await req.file({ limits: { fileSize: limit } });
      } catch (err) {
        if ((err as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') throw tooLarge(queryPurpose ?? null, limit);
        throw err;
      }
      if (!part) throw new AppError(400, 'FILE_MISSING', 'No "file" part');
      const fieldPurpose = (part.fields['purpose'] as { value?: unknown } | undefined)?.value;
      const parsed = Purpose.safeParse(queryPurpose ?? (typeof fieldPurpose === 'string' ? canonicalPurpose(fieldPurpose) : fieldPurpose));
      if (!parsed.success) {
        part.file.resume();
        throw new AppError(400, 'UNKNOWN_PURPOSE', `purpose must be one of ${UPLOAD_PURPOSES.join(', ')}`);
      }
      if (parsed.data === 'centre_configuration_evidence') {
        part.file.resume();
        throw new AppError(
          403,
          'CENTRE_ORIGINAL_ROUTE_REQUIRED',
          "Original files for this record are uploaded and opened from the record's own page.",
        );
      }
      let buf: Buffer;
      try {
        buf = await part.toBuffer();
      } catch (err) {
        if ((err as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') throw tooLarge(parsed.data, maxBytesOfPurpose(parsed.data));
        throw err;
      }
      if (parsed.data === 'damage_evidence') {
        const ctx = await permissions(req, store, 'Edit assessment');
        if (ctx.offices && !ctx.offices.length) throw new AppError(403, 'OFFICE_OUT_OF_SCOPE', 'An assigned office is required');
      }
      if (isCommandPurpose(parsed.data)) await uploadAccess(req);
      // Sakuna step 7: proof for a barangay update, from staff who may send one.
      if (parsed.data === 'barangay_update_proof' && !canSubmit((await requireStaff(req)).person))
        throw new AppError(403, 'PURPOSE_NOT_ALLOWED', 'Proof for a barangay update needs the Submit barangay updates action');
      const row = await storeUpload(app.deps, { user, account }, parsed.data, buf, part.filename || null, {
        aspectTolerance: app.config.IMAGE_ASPECT_TOLERANCE,
      });
      return reply.code(201).send(fileDto(row));
    },
  );

  app.get(
    '/files/:id',
    {
      schema: {
        tags,
        operationId: 'getFile',
        summary: 'File metadata',
        security: bearer,
        params: IdParams,
        response: { 200: FileDto, ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => {
      const file = await store.repo(C.files).get(req.params.id);
      if (!file) throw new AppError(404, 'NOT_FOUND', 'File not found');
      await assertCanRead(req, file);
      return fileDto(file);
    },
  );

  app.get(
    '/files/:id/url',
    {
      schema: {
        tags,
        operationId: 'getFileUrl',
        summary: 'Short-lived signed URL for the file bytes',
        description: `The URL works without a token until \`expires_at\` (FILES_URL_TTL_S, default 300 s). Expired or tampered → 403.`,
        security: bearer,
        params: IdParams,
        response: { 200: z.object({ url: z.string(), path: z.string(), expires_at: z.string() }), ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => {
      const file = await store.repo(C.files).get(req.params.id);
      if (!file) throw new AppError(404, 'NOT_FOUND', 'File not found');
      await assertCanRead(req, file);
      if (file.purpose === 'centre_configuration_evidence' || file.purpose === 'damage_evidence' || (await protectedFile(req, file)))
        throw new AppError(403, 'SCOPED_EVIDENCE_ROUTE_REQUIRED', 'Use the authenticated assessment/incident evidence route');
      if (file.purpose === 'barangay_update_proof')
        throw new AppError(403, 'SCOPED_EVIDENCE_ROUTE_REQUIRED', 'Open this file from its barangay update');
      // Item 16 (RA 10173): staff opening a resident's ID scan, selfie, signature or other personal file is audited.
      if (req.auth?.user?.kind === 'staff' && PERSONAL_FILE_PURPOSES.has(file.purpose)) {
        markPersonalRead(req, {
          action: 'file.url_issue',
          entity: 'file',
          entity_id: file.id,
          after: {
            route: 'GET /files/:id/url',
            purpose: file.purpose,
            attached_to: file.attached_to ? { entity: file.attached_to.entity, entity_id: file.attached_to.entity_id } : null,
          },
        });
      }
      return signedFileUrl(req, file.id);
    },
  );

  app.get(
    '/files/:id/raw',
    {
      schema: {
        tags,
        operationId: 'getFileRaw',
        summary: 'File bytes via a signed URL (no token)',
        params: IdParams,
        querystring: z.object({ exp: z.coerce.number().int(), sig: z.string().min(1).max(100) }),
        response: { 200: z.any().meta({ description: 'The file bytes' }), ...errorResponses(400, 403, 404) },
      },
    },
    async (req, reply) => {
      const check = checkFileSignature(
        secrets.filesUrl,
        req.params.id,
        req.query.exp,
        req.query.sig,
        Math.floor(clock.now().getTime() / 1000),
      );
      if (check === 'bad_signature') throw new AppError(403, 'BAD_SIGNATURE', 'The link is not valid');
      if (check === 'expired') throw new AppError(403, 'URL_EXPIRED', 'The link has expired; ask for a new one');
      const file = await store.repo(C.files).get(req.params.id);
      if (!file || file.deleted_at) throw new AppError(404, 'NOT_FOUND', 'File not found');
      if (file.purpose === 'centre_configuration_evidence' || file.purpose === 'damage_evidence' || (await protectedFile(req, file)))
        throw new AppError(403, 'SCOPED_EVIDENCE_ROUTE_REQUIRED', 'Use the authenticated assessment/incident evidence route');
      if (file.purpose === 'barangay_update_proof')
        throw new AppError(403, 'SCOPED_EVIDENCE_ROUTE_REQUIRED', 'Open this file from its barangay update');
      const data = await storage.get(file.key);
      if (!data) throw new AppError(404, 'NOT_FOUND', 'File content missing');
      return reply
        .header('content-type', file.mime)
        .header('content-length', data.length)
        .header('cache-control', 'private, max-age=60')
        .header('x-content-type-options', 'nosniff')
        .header('content-disposition', `inline; filename="${downloadName(file)}"`)
        .send(data);
    },
  );

  app.delete(
    '/files/:id',
    {
      schema: {
        tags,
        operationId: 'deleteFile',
        summary: 'Delete my unattached upload',
        security: bearer,
        params: IdParams,
        response: { 204: z.null(), ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req, reply) => {
      const user = requireUser(req);
      const file = await store.repo(C.files).get(req.params.id);
      if (!file || file.deleted_at) throw new AppError(404, 'NOT_FOUND', 'File not found');
      if (file.owner_user_id !== user.id) throw new AppError(403, 'FILE_FORBIDDEN', 'Only the uploader can delete this file');
      if (
        file.purpose === 'centre_configuration_evidence' ||
        file.purpose === 'damage_evidence' ||
        file.purpose === 'barangay_update_proof' ||
        (await protectedFile(req, file))
      )
        await assertCanRead(req, file);
      if (file.attached_to) throw new AppError(409, 'FILE_IN_USE', 'The file is part of a record and cannot be deleted');
      await store.repo(C.files).update(file.id, { deleted_at: clock.now().toISOString() });
      await removeStoredObjects(req, [file.key]);
      return reply.code(204).send(null);
    },
  );
};
