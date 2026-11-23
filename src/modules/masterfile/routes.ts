import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { addToMasterFile, myMasterFile, removeFromMasterFile } from './service.ts';

const bearer = [{ bearerAuth: [] }];
const MasterFileDocument = z
  .object({
    id: z.string(),
    documentType: z.string(),
    label: z.string(),
    uploadedAt: z.string(),
    origin: z.string(),
    serviceName: z.string().nullable(),
    attachment: z.object({
      id: z.string(),
      fileName: z.string(),
      category: z.string(),
      sizeBytes: z.number().int(),
      localPath: z.null(),
      remoteUrl: z.null(),
      addedAt: z.string(),
      documentTypeLabel: z.string(),
    }),
  })
  .meta({
    id: 'MasterFileDocument',
    description: 'The mobile MasterFileDocument JSON. Reuse `attachment.id` as `file_id` with `reuse: true` when filing a request.',
  });

export const masterFileRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/citizen/master-file',
    {
      schema: {
        tags: ['residents'],
        operationId: 'getMasterFile',
        summary: 'My reusable documents (one current copy per document type)',
        description: 'Filled automatically from the uploads on my requests, and by POST. Fetch the bytes through /files/{id}.',
        security: bearer,
        response: { 200: z.object({ items: z.array(MasterFileDocument) }), ...errorResponses(401, 403) },
      },
    },
    async (req) => myMasterFile(req),
  );

  app.post(
    '/citizen/master-file',
    {
      schema: {
        tags: ['residents'],
        operationId: 'addMasterFileDocument',
        summary: 'Save a document to my master file (replaces my copy of that type)',
        description: "Upload with purpose `requirement` first. `document_type` defaults to the app's documentTypeFor(label).",
        security: bearer,
        body: z.object({
          file_id: z.uuid(),
          label: z.string().trim().min(1).max(200),
          document_type: z
            .string()
            .regex(/^[a-z0-9_]{1,80}$/)
            .optional(),
          origin: z.enum(['Dokyu', 'Tulong', 'Personal Information', 'Manual']).optional(),
          service_name: z.string().trim().max(200).nullable().optional(),
        }),
        response: { 200: MasterFileDocument, ...errorResponses(400, 401, 403) },
      },
    },
    async (req) => addToMasterFile(req, req.body),
  );

  app.delete(
    '/citizen/master-file/:id',
    {
      schema: {
        tags: ['residents'],
        operationId: 'removeMasterFileDocument',
        summary: 'Remove a document from my master file (requests keep their copy)',
        security: bearer,
        params: z.object({ id: z.string().min(1) }),
        response: { 200: z.object({ id: z.string(), deleted: z.literal(true) }), ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => removeFromMasterFile(req, req.params.id),
  );
};
