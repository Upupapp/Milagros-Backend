import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { registerMultipartBody } from '../../plugins/openapi.ts';
import { EXT, sniffMime } from '../files/purposes.ts';
import { scanUpload } from '../files/scan.ts';
import { Receipt } from '../centre-config/schemas.ts';
import { access, actions } from '../centre-config/service.ts';
import { can } from '../access/engine.ts';
import { Reserve, IntentView, LinkBody, UnlinkBody, FileView, OriginalsView, MAX_BYTES, Limits, limits } from './schemas.ts';
import { inspectOriginal } from './validate.ts';
import { reserve, getIntent, cancel, claim, checkPublish, publish, metadata, link, bundle, download, downloadIntent } from './service.ts';
const active = new WeakSet<object>(),
  params = z.object({ id: z.uuid(), evidence_id: z.uuid() }),
  intentParams = params.extend({ uuid: z.uuid() }),
  errors = errorResponses(400, 401, 403, 404, 409, 413, 422, 503);
registerMultipartBody('transferCentreOriginal', {
  type: 'object',
  required: ['file'],
  properties: { file: { type: 'string', format: 'binary', description: 'Exactly one original, <=10 MiB; no fields or extra parts' } },
});
export const centreOriginalRoutes: FastifyPluginAsyncZod = async (app) => {
  const store = app.deps.store,
    root = '/staff/centre-configurations/:id/evidence/:evidence_id/originals',
    base = { tags: ['Centre originals'], security: [{ bearerAuth: [] }] };
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('cache-control', 'private, no-store').header('x-content-type-options', 'nosniff');
    return payload;
  });
  app.get(
    '/staff/centre-original-context',
    {
      schema: {
        ...base,
        operationId: 'getCentreOriginalContext',
        summary: 'Actual scoped configuration actions and tested local original limits, no malware or OS sandbox assurance',
        response: { 200: z.object({ person_id: z.string(), actions: z.array(z.string()), limits: Limits }), ...errors },
      },
    },
    (req) =>
      store.read(async (tx) => {
        const ctx = await access(req, tx, 'View', true);
        return {
          person_id: ctx.person.id,
          actions: actions.filter((action) => can(ctx.person, 'sakuna', 'Centre configuration', action)),
          limits: { ...limits, scan_status: app.deps.scanner.kind === 'none' ? ('skipped' as const) : app.deps.scanner.kind },
        };
      }),
  );
  app.post(
    root + '/intents',
    {
      schema: {
        ...base,
        operationId: 'reserveCentreOriginal',
        summary: 'Reserve target-bound original intent; no evidence revision or byte publication',
        params,
        body: Reserve,
        response: { 200: IntentView, ...errors },
      },
    },
    (req) => store.run((tx) => reserve(req, tx, req.params.id, req.params.evidence_id, req.body)),
  );
  app.get(
    root + '/intents/:uuid',
    {
      schema: {
        ...base,
        operationId: 'getOwnCentreOriginalIntent',
        summary: 'Minimal actual-owner UUID state; unknown404 is never definite absence',
        params: intentParams,
        response: { 200: IntentView, ...errors },
      },
    },
    (req) => store.run((tx) => getIntent(req, tx, req.params.id, req.params.evidence_id, req.params.uuid)),
  );
  app.post(
    root + '/intents/:uuid/cancel',
    {
      schema: {
        ...base,
        operationId: 'fenceCentreOriginalIntent',
        summary: 'Serialize terminal no-publication fence, or return committed identity if commit won; never physical purge',
        params: intentParams,
        body: z.object({}).strict(),
        response: { 200: IntentView, ...errors },
      },
    },
    (req) => store.run((tx) => cancel(req, tx, req.params.id, req.params.evidence_id, req.params.uuid)),
  );
  app.post(
    root + '/intents/:uuid/transfer',
    {
      schema: {
        ...base,
        operationId: 'transferCentreOriginal',
        summary: 'Single claimed multipart transfer; original bytes, bounded isolated parser, no implicit retry',
        params: intentParams,
        response: { 200: IntentView, ...errors },
      },
    },
    async (req) => {
      await store.run((tx) => getIntent(req, tx, req.params.id, req.params.evidence_id, req.params.uuid));
      if (Number(req.headers['content-length'] ?? 0) > MAX_BYTES + 128 * 1024)
        throw new AppError(413, 'ORIGINAL_ENVELOPE_LIMIT', 'Multipart envelope exceeds file limit plus 128 KiB');
      if (active.has(app.deps)) throw new AppError(503, 'ORIGINAL_BUSY', 'Only one original transfer/parser per local service');
      active.add(app.deps);
      try {
        const row = await store.run((tx) => claim(req, tx, req.params.id, req.params.evidence_id, req.params.uuid));
        if (!req.isMultipart()) throw new AppError(400, 'NOT_MULTIPART', 'Send exactly one file part');
        let bytes: Buffer | undefined,
          count = 0,
          total = 0;
        const countBytes = (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_BYTES + 128 * 1024) req.raw.destroy(new AppError(413, 'ORIGINAL_ENVELOPE_LIMIT', 'Multipart envelope exceeded'));
        };
        req.raw.on('data', countBytes);
        const parts = req.parts({ limits: { fileSize: MAX_BYTES, files: 1, fields: 0, parts: 1 } });
        let timer: ReturnType<typeof setTimeout> | undefined;
        const collect = (async () => {
          for await (const part of parts) {
            if (part.type !== 'file' || part.fieldname !== 'file' || ++count !== 1)
              throw new AppError(400, 'ORIGINAL_PARTS', 'Exactly one file and no fields');
            bytes = await part.toBuffer();
          }
        })();
        try {
          await Promise.race([
            collect,
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => {
                req.raw.destroy();
                reject(new AppError(413, 'ORIGINAL_TRANSFER_TIMEOUT', 'Transfer exceeded 60 seconds; reconcile/cancel intent'));
              }, 60000);
            }),
          ]);
        } catch (error) {
          const code = (error as { code?: string }).code;
          if (code === 'FST_REQ_FILE_TOO_LARGE')
            throw new AppError(413, 'FILE_TOO_LARGE', 'Original exceeds 10 MiB', { max_bytes: MAX_BYTES });
          if (code?.startsWith('FST_PARTS_LIMIT') || code === 'FST_FILES_LIMIT' || code === 'FST_FIELDS_LIMIT')
            throw new AppError(400, 'ORIGINAL_PARTS', 'Exactly one file and no fields');
          throw error;
        } finally {
          clearTimeout(timer);
          req.raw.off('data', countBytes);
        }
        if (!bytes) throw new AppError(400, 'FILE_MISSING', 'Original file required');
        if (bytes.length !== row.declaration!.size || createHash('sha256').update(bytes).digest('hex') !== row.declaration!.sha256)
          throw new AppError(422, 'ORIGINAL_DECLARATION_MISMATCH', 'Actual bytes differ from reserved declaration');
        const scan_status = await scanUpload(app.deps, bytes, EXT[sniffMime(bytes) ?? ''] ?? 'bin');
        const info = { ...(await inspectOriginal(bytes)), scan_status };
        // The bytes are stored between two units of work, never inside one (a slow store would hold the write lock): the
        // first checks that the intent may still publish, the second rechecks and records it. The object's durable intent
        // key protects it from the orphan sweep even when the record fails.
        await store.run((tx) => checkPublish(req, tx, req.params.id, req.params.evidence_id, req.params.uuid, row, bytes!));
        await app.deps.storage.put(row.object_key, bytes!);
        return await store.run((tx) => publish(req, tx, req.params.id, req.params.evidence_id, req.params.uuid, row, bytes!, info));
      } finally {
        active.delete(app.deps);
      }
    },
  );
  app.get(
    root + '/intents/:uuid/file',
    {
      schema: {
        ...base,
        operationId: 'getOwnCentreOriginalMetadata',
        summary: 'Current private metadata/byte availability after committed upload; separate from original intent receipt',
        params: intentParams,
        response: { 200: FileView, ...errors },
      },
    },
    (req) => store.run((tx) => metadata(req, tx, req.params.id, req.params.evidence_id, req.params.uuid)),
  );
  app.get(
    root + '/intents/:uuid/download',
    {
      schema: {
        ...base,
        operationId: 'downloadOwnCentreOriginal',
        summary: 'Actual-uploader target-bound authenticated download before attachment; history permission after unlink',
        params: intentParams,
        response: { 200: z.any(), ...errors },
      },
    },
    async (req, reply) => {
      const result = await store.run((tx) => downloadIntent(req, tx, req.params.id, req.params.evidence_id, req.params.uuid));
      return reply
        .header('content-type', result.file.mime)
        .header('content-length', result.bytes.length)
        .header('content-disposition', `attachment; filename="${result.file.id}.${EXT[result.file.mime]}"`)
        .send(result.bytes);
    },
  );
  app.post(
    root + '/attach',
    {
      schema: {
        ...base,
        operationId: 'attachCentreOriginal',
        summary: 'Separate UUID/versioned attachment to saved evidence; invalidates proposal, no official authority',
        params,
        body: LinkBody,
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => link(req, tx, req.params.id, req.params.evidence_id, req.body, 'attach')),
  );
  app.post(
    root + '/unlink',
    {
      schema: {
        ...base,
        operationId: 'unlinkCentreOriginal',
        summary: 'Versioned administrative unlink with reason/actor/time; historical original retained, no purge/reuse',
        params,
        body: UnlinkBody,
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => link(req, tx, req.params.id, req.params.evidence_id, req.body, 'unlink')),
  );
  app.get(
    root,
    {
      schema: {
        ...base,
        operationId: 'getCentreOriginals',
        summary: 'Current link and immutable private attachment/unlink events; freshly redacted under current access',
        params,
        response: { 200: OriginalsView, ...errors },
      },
    },
    (req) => store.run((tx) => bundle(req, tx, req.params.id, req.params.evidence_id)),
  );
  app.get(
    root + '/files/:file_id/download',
    {
      schema: {
        ...base,
        operationId: 'downloadCentreOriginal',
        summary: 'Authenticated download of exact current or retained historical original; no signed URL or inline PDF',
        params: params.extend({ file_id: z.uuid() }),
        response: { 200: z.any(), ...errors },
      },
    },
    async (req, reply) => {
      const result = await store.run((tx) => download(req, tx, req.params.id, req.params.evidence_id, req.params.file_id));
      return reply
        .header('content-type', result.file.mime)
        .header('content-length', result.bytes.length)
        .header('content-disposition', `attachment; filename="${result.file.id}.${EXT[result.file.mime]}"`)
        .send(result.bytes);
    },
  );
};
