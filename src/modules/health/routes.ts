import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

const Build = z
  .object({
    commit: z.string().nullable().meta({ description: 'Git commit the server was built from (BUILD_COMMIT); null = unknown' }),
    built_at: z.string().nullable().meta({ description: 'When it was built (BUILT_AT); null = unknown' }),
  })
  .meta({ id: 'HealthBuild' });
const Live = z.object({ status: z.literal('ok'), uptime_s: z.number(), build: Build }).meta({ id: 'HealthLive' });
const Ready = z
  .object({
    status: z.enum(['ok', 'degraded']),
    checks: z.record(z.string(), z.enum(['ok', 'fail'])),
    adapters: z.object({ data: z.string(), auth: z.string(), storage: z.string(), notify: z.string(), payments: z.string() }),
  })
  .meta({ id: 'HealthReady' });

type ReadinessCheck = () => Promise<boolean> | boolean;

export const healthRoutes: FastifyPluginAsyncZod<{
  checks?: Record<string, ReadinessCheck>;
  build?: { commit?: string | undefined; built_at?: string | undefined };
}> = async (app, opts) => {
  const build = { commit: opts.build?.commit ?? null, built_at: opts.build?.built_at ?? null };
  app.get(
    '/health/live',
    {
      schema: {
        tags: ['health'],
        operationId: 'healthLive',
        summary: 'Liveness probe',
        description:
          'Returns 200 while the process is up. v1.18 BE-07: `build` names the commit and build time when the deployment set BUILD_COMMIT and BUILT_AT (null = unknown).',
        response: {
          200: Live.meta({ example: { status: 'ok', uptime_s: 12.3, build: { commit: '5caece7', built_at: '2026-11-12T05:00:00Z' } } }),
        },
      },
    },
    async () => ({ status: 'ok' as const, uptime_s: Math.round(process.uptime() * 10) / 10, build }),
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
