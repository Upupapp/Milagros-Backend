import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

const Live = z.object({ status: z.literal('ok'), uptime_s: z.number() }).meta({ id: 'HealthLive' });
const Ready = z
  .object({
    status: z.enum(['ok', 'degraded']),
    checks: z.record(z.string(), z.enum(['ok', 'fail'])),
    adapters: z.object({ data: z.string(), auth: z.string(), storage: z.string(), notify: z.string(), payments: z.string() }),
  })
  .meta({ id: 'HealthReady' });

export type ReadinessCheck = () => Promise<boolean> | boolean;

export const healthRoutes: FastifyPluginAsyncZod<{ checks?: Record<string, ReadinessCheck> }> = async (app, opts) => {
  app.get(
    '/health/live',
    {
      schema: {
        tags: ['health'],
        operationId: 'healthLive',
        summary: 'Liveness probe',
        description: 'Returns 200 while the process is up.',
        response: { 200: Live.meta({ example: { status: 'ok', uptime_s: 12.3 } }) },
      },
    },
    async () => ({ status: 'ok' as const, uptime_s: Math.round(process.uptime() * 10) / 10 }),
  );

  app.get(
    '/health/ready',
    {
      schema: {
        tags: ['health'],
        operationId: 'healthReady',
        summary: 'Readiness probe',
        description: 'Runs each adapter readiness check. 503 when any check fails.',
        response: { 200: Ready, 503: Ready },
      },
    },
    async (_req, reply) => {
      const checks: Record<string, 'ok' | 'fail'> = {};
      for (const [name, check] of Object.entries(opts.checks ?? {})) {
        try {
          checks[name] = (await check()) ? 'ok' : 'fail';
        } catch {
          checks[name] = 'fail';
        }
      }
      const ok = Object.values(checks).every((c) => c === 'ok');
      const c = app.config;
      return reply.code(ok ? 200 : 503).send({
        status: ok ? 'ok' : 'degraded',
        checks,
        adapters: { data: c.DATA_ADAPTER, auth: c.AUTH_PROVIDER, storage: c.STORAGE, notify: c.NOTIFY, payments: c.PAYMENTS },
      });
    },
  );
};
