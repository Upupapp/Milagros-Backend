import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { staffGuard } from '../access/service.ts';
import { getId, getTemplate, listIds, listScans, myResidentId, putTemplate, reissueId, setSuspended, verifyScan } from './service.ts';

const bearer = [{ bearerAuth: [] }];
const Status = z.enum(['Active', 'Suspended', 'Expired']);
const Result = z.enum(['Valid', 'Expired', 'Suspended', 'Replaced', 'Invalid']);
const StaffId = z.object({
  id: z.string(), number: z.string(), holder_name: z.string(), account_id: z.string(), barangay: z.string(), status: Status, stored_status: z.enum(['Active', 'Suspended']),
  issued_at: z.string(), valid_until: z.string(), generation: z.number().int(), suspended_reason: z.string().nullable(), suspended_at: z.string().nullable(),
  suspended_by: z.string().nullable(), history: z.array(z.object({ what: z.string(), by: z.string(), at: z.string() })), version: z.number().int(),
}).meta({ id: 'StaffResidentId' });
const Template = z.object({ key: z.string(), fields: z.array(z.object({ key: z.string(), label: z.string(), locked: z.boolean(), on: z.boolean() })) }).meta({ id: 'IdTemplate' });
const Params = z.object({ id: z.string().min(1) });

export const residentIdRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get('/id-keys', {
    schema: {
      tags: ['digital-id'], operationId: 'getIdKeys', summary: 'Public keys that verify Resident ID QR codes (JWKS)',
      description: 'The QR is a compact JWS (EdDSA/Ed25519, typ `milagros-id+jws`) over `{v, n, g, exp, iat}`. A signature check proves it was issued by Milagros; only POST /staff/id-scans/verify knows about suspensions and replacements.',
      response: { 200: z.object({ keys: z.array(z.record(z.string(), z.string())) }) },
    },
  }, async (req) => ({ keys: [req.server.deps.idSigner.publicJwk()] }));

  app.get('/citizen/resident-id', {
    schema: {
      tags: ['digital-id'], operationId: 'getMyResidentId', summary: 'My Resident ID with its signed QR',
      description: 'Issued when the resident is verified (409 NOT_ISSUED before). `qr` is null unless the card is Active. Until the LGU approves the signed QR, show `qr_notice` ("DEMO ONLY").',
      security: bearer,
      response: {
        200: z.object({
          number: z.string(), holder_name: z.string(), barangay: z.string(), status: Status, issued_at: z.string(), valid_until: z.string(), suspended_reason: z.string().nullable(),
          qr: z.string().nullable(), qr_notice: z.string().nullable(), shown_fields: z.array(z.string()),
        }).meta({ id: 'MyResidentId' }),
        ...errorResponses(401, 403, 409),
      },
    },
  }, async (req) => myResidentId(req));

  app.get('/staff/resident-ids', {
    preHandler: staffGuard({ tab: 'digital-id', sub: 'Resident IDs' }),
    schema: {
      tags: ['digital-id'], operationId: 'listResidentIds', summary: 'Resident IDs in my barangays', security: bearer,
      querystring: z.object({ status: Status.optional(), barangay: z.string().optional(), q: z.string().max(100).optional() }),
      response: { 200: z.object({ items: z.array(StaffId), counts: z.object({ Active: z.number().int(), Suspended: z.number().int(), Expired: z.number().int() }) }), ...errorResponses(401, 403) },
    },
  }, async (req) => listIds(req, req.query));

  app.get('/staff/resident-ids/:id', {
    preHandler: staffGuard({ tab: 'digital-id', sub: 'Resident IDs' }),
    schema: { tags: ['digital-id'], operationId: 'getResidentId', summary: 'One Resident ID (id or number)', security: bearer, params: Params, response: { 200: StaffId, ...errorResponses(401, 403, 404) } },
  }, async (req) => getId(req, req.params.id));

  app.post('/staff/resident-ids/:id/reissue', {
    schema: {
      tags: ['digital-id'], operationId: 'reissueResidentId', summary: 'Issue the Resident ID again for 1, 3 or 5 years (Issue)',
      description: 'The old QR stops working at once ("Replaced"). A suspended ID is refused: reinstate it first.',
      security: bearer, params: Params, body: z.object({ years: z.union([z.literal(1), z.literal(3), z.literal(5)]), reason: z.string().min(1).max(200) }),
      response: { 200: StaffId, ...errorResponses(400, 401, 403, 404, 409) },
    },
  }, async (req) => reissueId(req, req.params.id, req.body));

  app.post('/staff/resident-ids/:id/suspend', {
    schema: {
      tags: ['digital-id'], operationId: 'suspendResidentId', summary: 'Suspend a Resident ID (Suspend)', security: bearer, params: Params,
      body: z.object({ reason: z.string().max(500) }), response: { 200: StaffId, ...errorResponses(400, 401, 403, 404, 409) },
    },
  }, async (req) => setSuspended(req, req.params.id, true, req.body.reason));

  app.post('/staff/resident-ids/:id/reinstate', {
    schema: { tags: ['digital-id'], operationId: 'reinstateResidentId', summary: 'Reinstate a suspended Resident ID (Suspend)', security: bearer, params: Params, response: { 200: StaffId, ...errorResponses(401, 403, 404, 409) } },
  }, async (req) => setSuspended(req, req.params.id, false));

  app.post('/staff/id-scans/verify', {
    schema: {
      tags: ['digital-id'], operationId: 'verifyIdScan', summary: 'Check a scanned Resident ID QR (logged)',
      security: bearer, body: z.object({ qr: z.string().min(1).max(2000), location: z.string().trim().min(2).max(120) }),
      response: {
        200: z.object({ result: Result, reason: z.string().nullable(), scan_id: z.string(), holder: z.object({ number: z.string(), name: z.string(), barangay: z.string(), valid_until: z.string() }).nullable() }),
        ...errorResponses(400, 401, 403),
      },
    },
  }, async (req) => verifyScan(req, req.body));

  app.get('/staff/id-scans', {
    preHandler: staffGuard({ tab: 'digital-id', sub: 'QR scan log' }),
    schema: {
      tags: ['digital-id'], operationId: 'listIdScans', summary: 'QR scan log (scoped; invalid scans: LGU-wide staff only)', security: bearer,
      querystring: z.object({ result: Result.optional(), number: z.string().optional() }),
      response: {
        200: z.object({ items: z.array(z.object({ id: z.string(), number: z.string().nullable(), name: z.string().nullable(), barangay: z.string().nullable(), result: Result, reason: z.string().nullable(), location: z.string(), by: z.string(), at: z.string() })) }),
        ...errorResponses(401, 403),
      },
    },
  }, async (req) => listScans(req, req.query));

  app.get('/staff/id-templates', {
    preHandler: staffGuard({ tab: 'digital-id', sub: 'ID card templates' }),
    schema: { tags: ['digital-id'], operationId: 'getIdTemplate', summary: 'Which details the Resident ID shows', security: bearer, response: { 200: Template, ...errorResponses(401, 403) } },
  }, async (req) => getTemplate(req));

  app.put('/staff/id-templates', {
    schema: {
      tags: ['digital-id'], operationId: 'putIdTemplate', summary: 'Turn card details on or off (Issue; locked ones always shown)', security: bearer,
      body: z.object({ fields: z.record(z.string(), z.boolean()) }), response: { 200: Template, ...errorResponses(400, 401, 403) },
    },
  }, async (req) => putTemplate(req, req.body.fields));
};
