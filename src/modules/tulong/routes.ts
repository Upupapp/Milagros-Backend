import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { staffGuard } from '../access/service.ts';
import { getProgramWindow, listPayouts, listPrograms, putProgramWindow, recordPayout } from './service.ts';

const bearer = [{ bearerAuth: [] }];
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const WindowSpec = z.object({ mode: z.enum(['always', 'dates']), from: z.union([Day, z.literal('')]), to: z.union([Day, z.literal('')]), slots: z.number().int().min(0).max(1_000_000).nullable() });
const EligibilitySpec = z.object({
  minAge: z.number().int().min(0).max(150).nullable(), maxAge: z.number().int().min(0).max(150).nullable(),
  barangays: z.array(z.string().min(1)).max(50), oncePer: z.enum(['none', 'year', 'ever']),
});
const Program = z.object({
  key: z.string(), name: z.string(), item: z.string(), service_status: z.string(), window: WindowSpec, eligibility: EligibilitySpec,
  slots_taken: z.number().int(), slots_remaining: z.number().int().nullable(), window_status: z.enum(['Open', 'Closed', 'Opening soon', 'Full']),
  closed_reason: z.string().nullable(), overridden: z.boolean(), closed_by_staff: z.boolean(), auto_closed_at: z.string().nullable(),
  assistance: z.object({ form: z.enum(['Cash', 'Goods', 'Service']), amount: z.string() }), version: z.number().int(),
}).meta({ id: 'ProgramWindow', description: 'A Tulong program\'s window, slots and eligibility as residents see them now.' });
const Payout = z.object({
  id: z.string(), request_id: z.string(), request_reference: z.string(), service_key: z.string(), item: z.string(), barangay: z.string(),
  form: z.enum(['Cash', 'Goods', 'Service']), amount_centavos: z.number().int().nullable(), amount: z.string().nullable(), description: z.string().nullable(),
  released_to: z.string(), method: z.enum(['claim_code', 'id_checked']).nullable(), by: z.string(), paid_at: z.string(),
}).meta({ id: 'TulongPayout' });

export const tulongRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get('/staff/programs', {
    preHandler: staffGuard({ tab: 'tulong', sub: 'Windows & eligibility' }),
    schema: { tags: ['tulong'], operationId: 'listPrograms', summary: 'Tulong programs with their windows, slots and eligibility', security: bearer, response: { 200: z.object({ items: z.array(Program) }), ...errorResponses(401, 403) } },
  }, async (req) => listPrograms(req));

  app.get('/staff/programs/:key/window', {
    preHandler: staffGuard({ tab: 'tulong', sub: 'Windows & eligibility' }),
    schema: { tags: ['tulong'], operationId: 'getProgramWindow', summary: 'One program\'s window', security: bearer, params: z.object({ key: z.string().min(1) }), response: { 200: Program, ...errorResponses(401, 403, 404) } },
  }, async (req) => getProgramWindow(req, req.params.key));

  app.put('/staff/programs/:key/window', {
    schema: {
      tags: ['tulong'], operationId: 'putProgramWindow', summary: 'Edit a program\'s window/eligibility, or close/reopen it (Approve on the program)',
      description: 'Applies to the live version without a new version (forms stay pinned). `open: false` needs a `reason`; `open: true` or a new window clears an auto-close. `reset: true` drops the overrides.',
      security: bearer, params: z.object({ key: z.string().min(1) }),
      body: z.object({ window: WindowSpec.optional(), eligibility: EligibilitySpec.optional(), open: z.boolean().optional(), reason: z.string().trim().max(300).optional(), reset: z.boolean().optional(), version: z.number().int().optional() }),
      response: { 200: Program, ...errorResponses(400, 401, 403, 404, 409) },
    },
  }, async (req) => putProgramWindow(req, req.params.key, req.body));

  app.get('/staff/payouts', {
    preHandler: staffGuard({ tab: 'tulong', sub: 'Payouts' }),
    schema: {
      tags: ['tulong'], operationId: 'listPayouts', summary: 'Approved, marked and released Tulong applications with their payouts (scoped)', security: bearer,
      querystring: z.object({ status: z.enum(['Approved', 'Mark to Release', 'Released']).optional(), item: z.string().optional() }),
      response: {
        200: z.object({ items: z.array(z.object({ request_id: z.string(), reference_no: z.string(), applicant_name: z.string(), item: z.string(), barangay: z.string(), status: z.string(), payout: Payout.nullable() })) }),
        ...errorResponses(401, 403),
      },
    },
  }, async (req) => listPayouts(req, req.query));

  app.post('/staff/payouts', {
    schema: {
      tags: ['tulong'], operationId: 'recordPayout', summary: 'Record a payout: releases the application to the named person (claim code or ID check)',
      description: 'Needs Release on the program. Cash needs `amount_centavos`; Goods/Service take a `description`. Same release checks as the transition to Released.',
      security: bearer,
      body: z.object({
        request_id: z.string().min(1), released_to: z.string().trim().min(3).max(200), claim_code: z.string().max(20).optional(), id_checked: z.boolean().optional(), remarks: z.string().max(500).optional(),
        form: z.enum(['Cash', 'Goods', 'Service']).optional(), amount_centavos: z.number().int().positive().max(100_000_000).optional(), description: z.string().trim().max(500).optional(),
      }),
      response: { 201: z.object({ payout: Payout, request: z.record(z.string(), z.unknown()) }), ...errorResponses(400, 401, 403, 404, 409, 422) },
    },
  }, async (req, reply) => reply.code(201).send(await recordPayout(req, req.body)));
};
