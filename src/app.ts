import { createRequire } from 'node:module';
import { qrRoutes } from './modules/relief-qr/routes.ts';
import { centreImportRoutes } from './modules/centres/import-routes.ts';
import { coordinationRoutes } from './modules/coordination/routes.ts';
import { centreReviewRoutes } from './modules/centre-review/routes.ts';
import { syntheticArrivalRoutes } from './modules/synthetic-arrivals/routes.ts';
import { syntheticCheckoutRoutes } from './modules/synthetic-checkouts/routes.ts';
import { planningRoutes } from './modules/evacuation-planning/routes.ts';
import { randomUUID } from 'node:crypto';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { serializerCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { snakeInputValidatorCompiler } from './plugins/input-keys.ts';
import type { Config } from './config/env.ts';
import { createDeps, type DepOverrides, type Deps } from './container.ts';
import { referenceRoutes } from './modules/reference/routes.ts';
import { seedReference } from './seed/reference.ts';
import { accessRoutes } from './modules/access/routes.ts';
import { accessAdminRoutes } from './modules/access/admin-routes.ts';
import { registerAuditInvariant } from './modules/audit/audit.ts';
import { registerPersonalDataAudit } from './modules/audit/personal.ts';
import { devRoutes } from './modules/dev/routes.ts';
import { healthRoutes } from './modules/health/routes.ts';
import { identityRoutes } from './modules/identity/routes.ts';
import { sessionRoutes } from './modules/identity/session-routes.ts';
import { passwordResetRoutes } from './modules/identity/password-reset-routes.ts';
import { fileRoutes } from './modules/files/routes.ts';
import { residentRoutes } from './modules/residents/routes.ts';
import { householdRoutes } from './modules/residents/household-routes.ts';
import { vulnerabilityRoutes } from './modules/residents/vulnerability-routes.ts';
import { vulnerabilityRequest } from './wiring/vulnerability-store.ts';
import { registerSectionPermissions } from './modules/access/section-permissions.ts';
import { preparednessRoutes } from './modules/preparedness/routes.ts';
import { riskProfileRoutes } from './modules/preparedness/risk-profiles.ts';
import { damageRoutes } from './modules/damage/routes.ts';
import { disasterRoutes } from './modules/disasters/routes.ts';
import { casualtyRoutes } from './modules/disasters/casualties.ts';
import { reliefListRoutes } from './modules/relief-lists/routes.ts';
import { evacueeRecordRoutes } from './modules/disasters/evacuee-records.ts';
import { sitrepRoutes } from './modules/disasters/sitrep.ts';
import { teamRoutes } from './modules/disasters/teams.ts';
import { affectedRoutes } from './modules/disasters/affected.ts';
import { disasterSitrepRoutes } from './modules/disasters/disaster-sitreps.ts';
import { barangayUpdateRoutes } from './modules/barangay-updates/routes.ts';
import { importRoutes } from './modules/imports/routes.ts';
import { executiveRoutes } from './modules/executive/routes.ts';
import { commandRoutes } from './modules/command/routes.ts';
import { alertRoutes, alertWebhookRoutes } from './modules/alerts/routes.ts';
import { evacuationRoutes } from './modules/evacuees/routes.ts';
import { centreProfileRoutes } from './modules/centres/routes.ts';
import { seedDemoCentres } from './modules/centres/demo.ts';
import { centreConfigurationRoutes } from './modules/centre-config/routes.ts';
import { centreOriginalRoutes } from './modules/centre-originals/routes.ts';
import { centreReadinessRoutes } from './modules/centre-readiness/routes.ts';
import { normalArrivalRoutes } from './modules/normal-arrival/routes.ts';
import { normalCheckoutRoutes } from './modules/normal-checkout/routes.ts';
import { normalTransferRoutes } from './modules/normal-transfer/routes.ts';
import { reliefRoutes } from './modules/relief/routes.ts';
import { intakeRoutes } from './modules/relief-intake/routes.ts';
import { ruleRoutes } from './modules/relief-rules/routes.ts';
import { physicalRoutes } from './modules/relief-physical/routes.ts';
import { coverageRoutes } from './modules/relief-coverage/routes.ts';
import { duplicateRoutes } from './modules/duplicates/routes.ts';
import { masterFileRoutes } from './modules/masterfile/routes.ts';
import { tulongRoutes } from './modules/tulong/routes.ts';
import { residentIdRoutes } from './modules/residentid/routes.ts';
import { backfillResidentIds } from './modules/residentid/service.ts';
import { sakunaRoutes } from './modules/sakuna/routes.ts';
import { sakunaInsightRoutes } from './modules/sakuna-insights/routes.ts';
import { sakunaAnalyticsRoutes } from './modules/sakuna-insights/analytics-routes.ts';
import { sakunaExportRoutes } from './modules/sakuna-insights/exports-routes.ts';
import { evacueeProfilingRoutes } from './modules/evacuee-profiling/routes.ts';
import { contentRoutes } from './modules/content/routes.ts';
import { appContentRoutes } from './modules/appcontent/routes.ts';
import { directoryRoutes } from './modules/directory/routes.ts';
import { notificationRoutes } from './modules/notifications/routes.ts';
import { nextPersonRoutes } from './modules/next-person/routes.ts';
import { staffNoticeRoutes } from './modules/staff-notices/routes.ts';
import { supportRoutes } from './modules/support/routes.ts';
import { reportRoutes } from './modules/reports/routes.ts';
import { overviewRoutes } from './modules/overview/routes.ts';
import { registryRoutes } from './modules/registry/routes.ts';
import { ensureRecordingSince } from './modules/overview/resident-analytics.ts';
import { registerSecurity } from './plugins/security.ts';
import { seedFaq } from './modules/support/service.ts';
import { seedTemplates } from './modules/notifications/service.ts';
import { seedDirectory } from './modules/directory/service.ts';
import { seedAppContent } from './modules/appcontent/service.ts';
import { seedContent } from './modules/content/service.ts';
import { seedSakuna } from './modules/sakuna/service.ts';
import { seedLguHotlines } from './modules/coordination/seed.ts';
import { paymentDevRoutes, testCheckoutRoutes, paymentRoutes, paymentWebhookRoutes } from './modules/payments/routes.ts';
import { verificationRoutes } from './modules/verification/routes.ts';
import { catalogRoutes } from './modules/catalog/routes.ts';
import { seedCatalog } from './modules/catalog/service.ts';
import { applyDokyuTwoServices, fillAppDescriptions, markTemplateSamples } from './modules/catalog/dokyu-offer.ts';
import { requestRoutes } from './modules/requests/routes.ts';
import { releaseStrandedClaims } from './modules/requests/staff.ts';
import { staffRequestRoutes } from './modules/requests/staff-routes.ts';
import { requestChatRoutes } from './modules/request-chat/routes.ts';
import { MAX_UPLOAD_BYTES } from './modules/files/purposes.ts';
import { registerAuth } from './plugins/auth.ts';
import { seedDemoUsers } from './seed/demo.ts';
import { followRoleTitles } from './modules/access/admin.ts';
import { applyRoleRulings } from './modules/access/role-rulings.ts';
import { normaliseRetiredSubs } from './modules/access/retired-subs.ts';
import { applyCaseNoticeRulings } from './modules/notifications/case-notice-rulings.ts';
import { recordEarlierPublications } from './modules/alerts/publication-backfill.ts';
import { seedDemoRequests } from './seed/demo-requests.ts';
import { seedDemoChats, seedDemoIncidentChat } from './seed/demo-chats.ts';
import { seedDemoHouseholds } from './seed/demo-households.ts';
import { scanAll } from './modules/duplicates/matcher.ts';
import { registerDomainHandlers } from './wiring/domain-handlers.ts';
import { registerErrorHandling } from './plugins/errors.ts';
import { API_PREFIX, registerOpenApi } from './plugins/openapi.ts';
import { LOG_REDACT_PATHS, serializeRequest } from './lib/log-redaction.ts';

declare module 'fastify' {
  interface FastifyInstance {
    config: Config;
    deps: Deps;
  }
}

interface BuildAppOptions {
  config: Config;
  logger?: FastifyServerOptions['logger'];
  /** Swap ports (tests pass a ManualClock, SequentialIdGen or a pre-built store). */
  deps?: DepOverrides;
}

const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{1,64}$/;

export async function buildApp(opts: BuildAppOptions): Promise<FastifyInstance> {
  registerSectionPermissions();
  const { config } = opts;
  const app = Fastify({
    logger: opts.logger ?? defaultLogger(config),
    // Honour a well-formed incoming X-Request-Id (e.g. from the admin portal); otherwise mint one.
    requestIdHeader: false,
    genReqId: (req) => {
      const h = req.headers['x-request-id'];
      return typeof h === 'string' && SAFE_REQUEST_ID.test(h) ? h : randomUUID();
    },
    bodyLimit: 1024 * 1024,
    // Behind a proxy, read the client IP from X-Forwarded-For (TRUST_PROXY); never trust it when directly exposed.
    trustProxy: trustProxyOption(config.TRUST_PROXY),
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(snakeInputValidatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorate('config', config);
  const { deps, owned } = createDeps(config, opts.deps, {
    // The mock "SMS": the code goes to the server log (dev only; a real provider never exposes it).
    onOtp: (phone, code) => app.log.info({ phone: phone.slice(0, 4) + '***' + phone.slice(-2) }, `mock OTP code ${code}`),
    log: { error: (o, m) => app.log.error(o, m) },
  });
  registerDomainHandlers(deps, config);
  app.decorate('deps', deps);
  app.addHook('onRequest', (req, _reply, done) => vulnerabilityRequest.run(req, done));
  // One hook, in order: Fastify runs onClose hooks in reverse registration order, and the store must outlive the
  // background loop (a job finishing during shutdown still writes its outcome). The HTTP server has already stopped
  // accepting connections and drained in-flight requests when onClose hooks run.
  app.addHook('onClose', async () => {
    await deps.background.stop();
    if (owned.store) await deps.store.close();
    if (owned.storage) deps.storage.close?.();
  });
  // After a response the change has committed: nudge the outbox (only when the dev server started the background loop).
  app.addHook('onResponse', async () => deps.background.nudge());
  // Reference data is idempotent and needed everywhere (barangays, statuses, offices, settings).
  if (!config.RECOVERY_EXISTING_STORE) {
    await seedReference(deps.store);
    // A role that got another name: the people who hold it are called by it too (system audit when it changes somebody).
    await followRoleTitles(deps.store);
    // Owner, 7 Dec 2026: stored grants that name a retired sub function (Dokyu's Requirements & forms) are rewritten as
    // the page it merged into (Services catalogue); every read maps them already. Idempotent (system audit when it changes).
    await normaliseRetiredSubs(deps.store);
    // BE-12: once per environment, existing holders of a role an owner ruling extends get its access (system audit).
    await applyRoleRulings(deps.store, deps.clock);
    // Requests in the name of somebody who left, or can't work on them any more, go back to the list (system audit).
    await releaseStrandedClaims(deps.store);
    // BE-15: once per environment, the resident case notices an owner ruling turns on (additive; system audit).
    await applyCaseNoticeRulings(deps.store, deps.clock);
    await seedCatalog(deps.store);
    // DOKYU-TWO-SERVICES.md: once per environment, switch off the Dokyu services other than the two offered (system audit).
    await applyDokyuTwoServices(deps.store, deps.clock);
    await markTemplateSamples(deps.store, deps.clock);
    // T30: once per environment, services nobody described get the text the app already showed (system audit).
    await fillAppDescriptions(deps.store, deps.clock);
    await seedSakuna(deps.store);
    // BE-24: advisories published before the recipient snapshot get one, so none reads "unverified" after an audience change.
    await recordEarlierPublications(deps.store, deps.clock);
    await seedContent(deps.store, { samples: false });
    await seedAppContent(deps.store);
    await seedDirectory(deps.store);
    await seedTemplates(deps.store);
    await seedFaq(deps.store);
    // Q-53: the date the Residents overview starts recording ID claims and the staff registration channel (kept once set).
    await ensureRecordingSince(deps.store, deps.clock);
  }
  const devEnabled = !config.RECOVERY_EXISTING_STORE && config.AUTH_PROVIDER === 'mock' && config.NODE_ENV !== 'production';
  if (devEnabled && (config.SEED_DEMO_ON_BOOT ?? config.NODE_ENV === 'development')) {
    await seedDemoUsers(deps.store, deps.auth);
    await seedDemoHouseholds(deps.store);
    // BE-06: the LGU's published hotlines as verified, published public contacts (demo builds only).
    await seedLguHotlines(deps.store);
    await seedContent(deps.store, { samples: true, now: deps.clock.now() });
    await scanAll(deps.store, deps.clock);
    await deps.store.run((tx) => backfillResidentIds(tx, deps.clock, config.RESIDENT_ID_YEARS));
    if (config.SEED_DEMO_REQUESTS) {
      await seedDemoRequests(deps.store, deps.clock, deps.events);
      // BE-10: a short sample conversation on two of the seeded requests (staff by role title).
      await seedDemoChats(deps.store, deps.clock);
      // Owner, 23 Nov 2026: and a sample incident report of the demo resident with a short MDRRMO chat.
      await seedDemoIncidentChat(deps.store, deps.clock);
    }
    // BE-09b: sample centre profiles residents see on GET /centre-profiles (the staff sample centres stay as they are).
    if (config.SEED_DEMO_CENTRES) await seedDemoCentres(app);
  }

  app.addHook('onSend', async (req, reply) => {
    reply.header('x-request-id', req.id);
  });

  registerErrorHandling(app, { maxUploadBytes: MAX_UPLOAD_BYTES });
  // v1.1: the portal sends X-View-As (view-as) and reads the rate-limit and retry headers; Sakuna v2 exports add X-Export-*.
  // `date` (26 Dec 2026): the portal offers today by this clock where a computer's own clock is wrong.
  await app.register(cors, {
    origin: config.CORS_ORIGINS,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    credentials: false,
    allowedHeaders: ['authorization', 'content-type', 'if-none-match', 'x-view-as', 'x-request-id'],
    exposedHeaders: [
      'date',
      'etag',
      'retry-after',
      'ratelimit-limit',
      'ratelimit-remaining',
      'ratelimit-reset',
      'x-request-id',
      'content-disposition',
      'x-export-rows',
      'x-export-families',
      'x-export-partial',
    ],
  });
  await registerOpenApi(app);
  await app.register(multipart, { limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 5, parts: 6, fieldSize: 1024 } });
  registerAuth(app);
  registerSecurity(app, config, deps.clock);
  registerAuditInvariant(app, API_PREFIX);
  registerPersonalDataAudit(app, API_PREFIX);

  await app.register(
    async (api) => {
      await api.register(healthRoutes, {
        checks: { config: () => true, data: () => deps.store.ready() },
        build: { commit: config.BUILD_COMMIT, built_at: config.BUILT_AT },
      });
      await api.register(referenceRoutes);
      await api.register(identityRoutes);
      await api.register(sessionRoutes);
      await api.register(passwordResetRoutes);
      await api.register(accessRoutes);
      await api.register(accessAdminRoutes);
      await api.register(fileRoutes);
      await api.register(residentRoutes);
      await api.register(householdRoutes);
      await api.register(vulnerabilityRoutes);
      await api.register(barangayUpdateRoutes);
      await api.register(importRoutes);
      await api.register(preparednessRoutes);
      await api.register(riskProfileRoutes);
      await api.register(damageRoutes);
      await api.register(disasterRoutes);
      await api.register(sitrepRoutes);
      await api.register(teamRoutes);
      await api.register(affectedRoutes);
      await api.register(disasterSitrepRoutes);
      await api.register(evacueeRecordRoutes);
      await api.register(casualtyRoutes);
      await api.register(reliefListRoutes);
      await api.register(executiveRoutes);
      await api.register(commandRoutes);
      await api.register(alertRoutes);
      await api.register(evacuationRoutes);
      await api.register(planningRoutes);
      await api.register(syntheticCheckoutRoutes);
      await api.register(syntheticArrivalRoutes);
      await api.register(centreReviewRoutes);
      await api.register(coordinationRoutes);
      await api.register(centreImportRoutes);
      await api.register(centreProfileRoutes);
      await api.register(centreConfigurationRoutes);
      await api.register(centreOriginalRoutes);
      await api.register(centreReadinessRoutes);
      await api.register(normalArrivalRoutes);
      await api.register(normalCheckoutRoutes);
      await api.register(normalTransferRoutes);
      await api.register(reliefRoutes);
      await api.register(intakeRoutes);
      await api.register(ruleRoutes);
      await api.register(coverageRoutes);
      await api.register(physicalRoutes);
      await api.register(qrRoutes);
      await api.register(alertWebhookRoutes);
      await api.register(duplicateRoutes);
      await api.register(masterFileRoutes);
      await api.register(verificationRoutes);
      await api.register(catalogRoutes);
      await api.register(requestRoutes);
      await api.register(staffRequestRoutes);
      await api.register(requestChatRoutes);
      await api.register(paymentRoutes);
      await api.register(tulongRoutes);
      await api.register(residentIdRoutes);
      await api.register(sakunaRoutes);
      await api.register(sakunaInsightRoutes);
      await api.register(sakunaAnalyticsRoutes);
      await api.register(sakunaExportRoutes);
      await api.register(evacueeProfilingRoutes);
      await api.register(contentRoutes);
      await api.register(appContentRoutes);
      await api.register(directoryRoutes);
      await api.register(notificationRoutes);
      await api.register(staffNoticeRoutes);
      await api.register(nextPersonRoutes);
      await api.register(supportRoutes);
      await api.register(reportRoutes);
      await api.register(overviewRoutes);
      await api.register(registryRoutes);
      await api.register(paymentWebhookRoutes);
      if (devEnabled) await api.register(devRoutes);
      // Online payments are tests while the gateway is the mock: its page opens wherever the app can start one (staging too).
      if (
        devEnabled ||
        (!config.RECOVERY_EXISTING_STORE &&
          config.PAYMENTS === 'mock' &&
          config.AUTH_PROVIDER === 'firebase' &&
          config.NODE_ENV !== 'production')
      )
        await api.register(testCheckoutRoutes);
      if (devEnabled) await api.register(paymentDevRoutes);
    },
    { prefix: API_PREFIX },
  );

  return app;
}

/**
 * The logger settings every environment uses. Request logs carry the method, path and client, never headers; query
 * values are redacted unless listed as safe (signed link signatures, search terms and identifiers stay out of the
 * logs). See src/lib/log-redaction.ts.
 */
export function baseLoggerOptions(config: Config) {
  return { level: config.LOG_LEVEL, redact: LOG_REDACT_PATHS, serializers: { req: serializeRequest } };
}

function defaultLogger(config: Config): FastifyServerOptions['logger'] {
  if (config.NODE_ENV === 'test') return false;
  const base = baseLoggerOptions(config);
  // pino-pretty is a dev dependency: an image built with `npm ci --omit=dev` logs plain JSON even on a terminal.
  if (config.NODE_ENV === 'development' && process.stdout.isTTY && canResolve('pino-pretty')) {
    return { ...base, transport: { target: 'pino-pretty', options: { translateTime: 'SYS:HH:MM:ss', ignore: 'pid,hostname' } } };
  }
  return base;
}

/** TRUST_PROXY as Fastify takes it: a hop count becomes "trust the nearest n proxies". */
function trustProxyOption(v: boolean | number | string[]): boolean | string[] | ((addr: string, hop: number) => boolean) {
  return typeof v === 'number' ? (_addr: string, hop: number) => hop < v : v;
}

/** Whether an optional package is installed (dev-only tools are absent from production images). */
function canResolve(name: string): boolean {
  try {
    createRequire(import.meta.url).resolve(name);
    return true;
  } catch (err) {
    if ((err as { code?: string }).code === 'MODULE_NOT_FOUND') return false;
    throw err;
  }
}
