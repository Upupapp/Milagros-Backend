import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { ExpectedVersion, ExpectedVersionQuery, NextCursor, PageQuery } from '../../lib/http-schemas.ts';
import { staffGuard } from '../access/service.ts';
import {
  addWalletId,
  myWallet,
  mySignature,
  putSignature,
  removeSignature,
  removeWalletId,
  updateWalletId,
  walletTypeList,
  walletTypeStats,
} from './wallet.ts';
import {
  issueManually,
  getId,
  getTemplate,
  listIds,
  listScans,
  myResidentId,
  putTemplate,
  reissueId,
  setSuspended,
  verifyScan,
} from './service.ts';

const bearer = [{ bearerAuth: [] }];
const Status = z.enum(['Active', 'Suspended', 'Expired']);
const Result = z.enum(['Valid', 'Expired', 'Suspended', 'Replaced', 'Invalid']);
const StaffId = z
  .object({
    id: z.string(),
    number: z.string(),
    holder_name: z.string(),
    account_id: z.string(),
    barangay: z.string(),
    status: Status,
    stored_status: z.enum(['Active', 'Suspended']),
    issued_at: z.string(),
    valid_until: z.string(),
    generation: z.number().int(),
    suspended_reason: z.string().nullable(),
    suspended_at: z.string().nullable(),
    suspended_by: z.string().nullable(),
    history: z.array(z.object({ what: z.string(), by: z.string(), at: z.string() })),
    version: z.number().int(),
  })
  .meta({ id: 'StaffResidentId' });
const Template = z
  .object({ key: z.string(), fields: z.array(z.object({ key: z.string(), label: z.string(), locked: z.boolean(), on: z.boolean() })) })
  .meta({ id: 'IdTemplate' });
const Params = z.object({ id: z.string().min(1) });

export const residentIdRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/id-keys',
    {
      schema: {
        tags: ['digital-id'],
        operationId: 'getIdKeys',
        summary: 'Public keys that verify Resident ID QR codes (JWKS)',
        description:
          'The QR is a compact JWS (EdDSA/Ed25519, typ `milagros-id+jws`) over `{v, n, g, exp, iat}`. A signature check proves it was issued by Milagros; only POST /staff/id-scans/verify knows about suspensions and replacements.',
        response: { 200: z.object({ keys: z.array(z.record(z.string(), z.string())) }) },
      },
    },
    async (req) => ({ keys: [req.server.deps.idSigner.publicJwk()] }),
  );

  app.get(
    '/citizen/resident-id',
    {
      schema: {
        tags: ['digital-id'],
        operationId: 'getMyResidentId',
        summary: 'My Resident ID with its signed QR',
        description:
          'Issued when the resident is verified (409 NOT_ISSUED before). `qr` is null unless the card is Active. Until the LGU approves the signed QR, show `qr_notice` ("DEMO ONLY").',
        security: bearer,
        response: {
          200: z
            .object({
              number: z.string(),
              holder_name: z.string(),
              barangay: z.string(),
              status: Status,
              issued_at: z.string(),
              valid_until: z.string(),
              suspended_reason: z.string().nullable(),
              qr: z.string().nullable(),
              qr_notice: z.string().nullable(),
              shown_fields: z.array(z.string()),
            })
            .meta({ id: 'MyResidentId' }),
          ...errorResponses(401, 403, 409),
        },
      },
    },
    async (req) => myResidentId(req),
  );

  app.get(
    '/staff/resident-ids',
    {
      preHandler: staffGuard({ tab: 'digital-id', sub: 'Resident IDs' }),
      schema: {
        tags: ['digital-id'],
        operationId: 'listResidentIds',
        summary: 'Resident IDs in my barangays',
        security: bearer,
        querystring: z.object({
          status: Status.optional(),
          barangay: z.string().optional(),
          q: z.string().max(100).optional(),
          ...PageQuery,
        }),
        response: {
          200: z.object({
            items: z.array(StaffId),
            counts: z.object({ Active: z.number().int(), Suspended: z.number().int(), Expired: z.number().int() }),
            next_cursor: NextCursor,
          }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => listIds(req, req.query),
  );

  app.get(
    '/staff/resident-ids/:id',
    {
      preHandler: staffGuard({ tab: 'digital-id', sub: 'Resident IDs' }),
      schema: {
        tags: ['digital-id'],
        operationId: 'getResidentId',
        summary: 'One Resident ID (id or number)',
        security: bearer,
        params: Params,
        response: { 200: StaffId, ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => getId(req, req.params.id),
  );

  app.post(
    '/staff/resident-ids/issue',
    {
      schema: {
        tags: ['digital-id'],
        operationId: 'issueResidentId',
        summary: 'Issue a Resident ID by hand (Issue; verification normally issues it)',
        security: bearer,
        body: z.object({ resident_id: z.string().min(1) }),
        response: { 201: StaffId, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req, reply) => reply.code(201).send(await issueManually(req, req.body.resident_id)),
  );

  app.post(
    '/staff/resident-ids/:id/reissue',
    {
      schema: {
        tags: ['digital-id'],
        operationId: 'reissueResidentId',
        summary: 'Issue the Resident ID again for 1, 3 or 5 years (Issue)',
        description: 'The old QR stops working at once ("Replaced"). A suspended ID is refused: reinstate it first.',
        security: bearer,
        params: Params,
        body: z.object({
          years: z.union([z.literal(1), z.literal(3), z.literal(5)]),
          reason: z.string().min(1).max(200),
          expected_version: ExpectedVersion,
        }),
        response: { 200: StaffId, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => reissueId(req, req.params.id, req.body),
  );

  app.post(
    '/staff/resident-ids/:id/suspend',
    {
      schema: {
        tags: ['digital-id'],
        operationId: 'suspendResidentId',
        summary: 'Suspend a Resident ID (Suspend)',
        security: bearer,
        params: Params,
        body: z.object({ reason: z.string().max(500), expected_version: ExpectedVersion }),
        response: { 200: StaffId, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => setSuspended(req, req.params.id, true, req.body.reason, req.body.expected_version),
  );

  app.post(
    '/staff/resident-ids/:id/reinstate',
    {
      schema: {
        tags: ['digital-id'],
        operationId: 'reinstateResidentId',
        summary: 'Reinstate a suspended Resident ID (Suspend)',
        security: bearer,
        params: Params,
        querystring: ExpectedVersionQuery,
        response: { 200: StaffId, ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req) => setSuspended(req, req.params.id, false, undefined, req.query.expected_version),
  );

  app.post(
    '/staff/id-scans/verify',
    {
      schema: {
        tags: ['digital-id'],
        operationId: 'verifyIdScan',
        summary: 'Check a scanned Resident ID QR (logged)',
        security: bearer,
        body: z.object({ qr: z.string().min(1).max(2000), location: z.string().trim().min(2).max(120) }),
        response: {
          200: z.object({
            result: Result,
            reason: z.string().nullable(),
            scan_id: z.string(),
            holder: z.object({ number: z.string(), name: z.string(), barangay: z.string(), valid_until: z.string() }).nullable(),
          }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => verifyScan(req, req.body),
  );

  app.get(
    '/staff/id-scans',
    {
      preHandler: staffGuard({ tab: 'digital-id', sub: 'QR scan log' }),
      schema: {
        tags: ['digital-id'],
        operationId: 'listIdScans',
        summary: 'QR scan log (scoped; invalid scans: LGU-wide staff only)',
        security: bearer,
        querystring: z.object({ result: Result.optional(), number: z.string().optional() }),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.string(),
                number: z.string().nullable(),
                name: z.string().nullable(),
                barangay: z.string().nullable(),
                result: Result,
                reason: z.string().nullable(),
                location: z.string(),
                by: z.string(),
                at: z.string(),
              }),
            ),
          }),
          ...errorResponses(401, 403),
        },
      },
    },
    async (req) => listScans(req, req.query),
  );

  const Wallet = z
    .object({
      id: z.string(),
      typeKey: z.string(),
      idNumber: z.string(),
      nameOnId: z.string(),
      expiresOn: z.string().nullable(),
      frontPhoto: z.null(),
      backPhoto: z.null(),
      addedAt: z.string(),
      primary: z.boolean(),
      holder: z.record(z.string(), z.string().nullable()),
      extra: z.record(z.string(), z.string()),
      label: z.string(),
      last4: z.string(),
      front_file_id: z.string().nullable(),
      back_file_id: z.string().nullable(),
      verified: z.literal(false),
    })
    .meta({
      id: 'WalletId',
      description: 'The mobile WalletId JSON. Photos: fetch /files/{front_file_id}. Self-added, never verified by the agency.',
    });
  const WalletBody = {
    id_number: z.string().max(40),
    name_on_id: z.string().trim().min(1).max(200),
    expires_on: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable()
      .optional(),
    front_file_id: z.uuid().nullable().optional(),
    back_file_id: z.uuid().nullable().optional(),
    primary: z.boolean().optional(),
    holder: z.record(z.string(), z.string().max(200).nullable()).optional(),
    extra: z.record(z.string(), z.string().max(200)).optional(),
  };
  const Signature = z
    .object({
      strokes: z.array(z.array(z.array(z.number()))).nullable(),
      file_id: z.string().nullable(),
      updated_at: z.string().nullable(),
    })
    .meta({ id: 'Signature' });

  app.get(
    '/citizen/wallet',
    {
      schema: {
        tags: ['digital-id'],
        operationId: 'getMyWallet',
        summary: 'My government ID wallet (primary first)',
        security: bearer,
        response: { 200: z.object({ items: z.array(Wallet) }), ...errorResponses(401, 403) },
      },
    },
    async (req) => myWallet(req),
  );
  app.post(
    '/citizen/wallet',
    {
      schema: {
        tags: ['digital-id'],
        operationId: 'addWalletId',
        summary: 'Add a government ID (one per type; the first is primary)',
        security: bearer,
        body: z.object({ type_key: z.string().min(1).max(40), ...WalletBody }),
        response: { 201: Wallet, ...errorResponses(400, 401, 403, 409) },
      },
    },
    async (req, reply) => reply.code(201).send(await addWalletId(req, req.body)),
  );
  app.patch(
    '/citizen/wallet/:id',
    {
      schema: {
        tags: ['digital-id'],
        operationId: 'updateWalletId',
        summary: 'Edit a wallet ID (replaced photos are deleted)',
        security: bearer,
        params: Params,
        body: z.object({ ...WalletBody, id_number: WalletBody.id_number.optional(), name_on_id: WalletBody.name_on_id.optional() }),
        response: { 200: Wallet, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => updateWalletId(req, req.params.id, req.body),
  );
  app.delete(
    '/citizen/wallet/:id',
    {
      schema: {
        tags: ['digital-id'],
        operationId: 'removeWalletId',
        summary: 'Remove a wallet ID and delete its photos',
        security: bearer,
        params: Params,
        response: {
          200: z.object({ id: z.string(), deleted: z.literal(true), files_deleted: z.number().int() }),
          ...errorResponses(401, 403, 404),
        },
      },
    },
    async (req) => removeWalletId(req, req.params.id),
  );
  app.get(
    '/citizen/signature',
    {
      schema: {
        tags: ['digital-id'],
        operationId: 'getMySignature',
        summary: 'My signature',
        security: bearer,
        response: { 200: Signature, ...errorResponses(401, 403) },
      },
    },
    async (req) => mySignature(req),
  );
  app.put(
    '/citizen/signature',
    {
      schema: {
        tags: ['digital-id'],
        operationId: 'putMySignature',
        summary: 'Save my signature (normalised strokes, or an uploaded PNG)',
        security: bearer,
        body: z.object({
          strokes: z
            .array(z.array(z.array(z.number()).max(2)).max(2000))
            .max(100)
            .optional(),
          file_id: z.uuid().optional(),
        }),
        response: { 200: Signature, ...errorResponses(400, 401, 403) },
      },
    },
    async (req) => putSignature(req, req.body),
  );
  app.delete(
    '/citizen/signature',
    {
      schema: {
        tags: ['digital-id'],
        operationId: 'removeMySignature',
        summary: 'Delete my signature',
        security: bearer,
        response: { 200: z.object({ deleted: z.literal(true) }), ...errorResponses(401, 403) },
      },
    },
    async (req) => removeSignature(req),
  );

  app.get(
    '/staff/wallet-types',
    {
      preHandler: staffGuard({ tab: 'digital-id', sub: 'Government ID wallet' }),
      schema: {
        tags: ['digital-id'],
        operationId: 'listWalletTypes',
        summary: 'Wallet ID types I may view, with counts (scoped)',
        security: bearer,
        response: {
          200: z.object({
            items: z.array(z.object({ type_key: z.string(), label: z.string(), item: z.string(), count: z.number().int() })),
          }),
          ...errorResponses(401, 403),
        },
      },
    },
    async (req) => walletTypeList(req),
  );
  app.get(
    '/staff/wallet-types/:key',
    {
      preHandler: staffGuard({ tab: 'digital-id', sub: 'Government ID wallet' }),
      schema: {
        tags: ['digital-id'],
        operationId: 'getWalletTypeStats',
        summary: 'One wallet type: counts and holders with masked numbers (scoped; View on the type)',
        security: bearer,
        params: z.object({ key: z.string().min(1) }),
        response: {
          200: z.object({
            type_key: z.string(),
            label: z.string(),
            item: z.string(),
            count: z.number().int(),
            expired: z.number().int(),
            expiring_soon: z.number().int(),
            by_barangay: z.array(z.object({ barangay: z.string(), count: z.number().int() })),
            holders: z.array(
              z.object({
                resident_no: z.string().nullable(),
                name: z.string().nullable(),
                barangay: z.string(),
                number: z.string(),
                expires_on: z.string().nullable(),
                primary: z.boolean(),
                has_photos: z.boolean(),
              }),
            ),
          }),
          ...errorResponses(401, 403, 404),
        },
      },
    },
    async (req) => walletTypeStats(req, req.params.key),
  );

  app.get(
    '/staff/id-templates',
    {
      preHandler: staffGuard({ tab: 'digital-id', sub: 'ID card templates' }),
      schema: {
        tags: ['digital-id'],
        operationId: 'getIdTemplate',
        summary: 'Which details the Resident ID shows',
        security: bearer,
        response: { 200: Template, ...errorResponses(401, 403) },
      },
    },
    async (req) => getTemplate(req),
  );

  app.put(
    '/staff/id-templates',
    {
      schema: {
        tags: ['digital-id'],
        operationId: 'putIdTemplate',
        summary: 'Turn card details on or off (Issue; locked ones always shown)',
        security: bearer,
        body: z.object({ fields: z.record(z.string(), z.boolean()) }),
        response: { 200: Template, ...errorResponses(400, 401, 403) },
      },
    },
    async (req) => putTemplate(req, req.body.fields),
  );
};
