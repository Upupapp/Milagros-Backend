import { generateKeyPairSync } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { migrate } from '../src/adapters/data/postgres/migrations.ts';
import { buildApp } from '../src/app.ts';
import { parseConfig, type ConfigInput } from '../src/config/env.ts';
import type { DepOverrides } from '../src/container.ts';
import { C } from '../src/data/collections.ts';

const TEST_SECRET = 'synthetic-test-zqDHNHwLIPaFShQdQmE6Vs4glQQnjV54';
/** Distinct per key: with NODE_ENV=production the config refuses reused or missing keys. Synthetic test values. */
const TEST_WALLET_KEY = 'synthetic-wallet-8xe6Pv0tsr3eTXd-9LgxT6SsECHCx5db';
const TEST_WEBHOOK_SECRET = 'synthetic-webhook-Rq4vN8yT2kW7mZ5bX1cJ9hL3dF6g';
let testSigningKey: string | undefined;
const ed25519TestKey = () =>
  (testSigningKey ??= Buffer.from(generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()).toString(
    'base64',
  ));

function testConfig(overrides: ConfigInput = {}) {
  // A production app needs every signing key set (no generated fallback) and https origins; tests that pass their own keep them.
  const production =
    overrides.NODE_ENV === 'production'
      ? {
          CORS_ORIGINS: 'https://portal.example.test',
          WALLET_ENC_KEY: TEST_WALLET_KEY,
          PAYMENTS_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
          ID_SIGNING_KEY: ed25519TestKey(),
        }
      : {};
  return parseConfig({
    NODE_ENV: 'test',
    DATA_ADAPTER: 'memory',
    LOG_LEVEL: 'silent',
    AUTH_MOCK_SECRET: TEST_SECRET,
    STORAGE: 'memory',
    FILES_URL_SECRET: TEST_SECRET,
    SEED_DEMO_REQUESTS: 'false',
    SEED_DEMO_CENTRES: 'false',
    ...production,
    ...overrides,
  });
}

/**
 * Opt-in: run the route suite on Postgres (`npm run test:pg-routes`, which sets MILAGROS_TEST_DATA_ADAPTER=postgres and
 * MILAGROS_TEST_PG_RUN). Every app that would get the default in-memory store gets a fresh schema instead
 * (`routes_pg_<run>_<pid>_<n>`), dropped when the app closes; the runner drops any left over. The schema is migrated
 * first, as in a deployment (MILAGROS_TEST_PG_MIGRATIONS=off skips that), and the app runs with DATABASE_MIGRATIONS=off
 * so the one test-only collection (evacuation-fixtures.ts) still gets its table on first write (`check` for an app
 * built with NODE_ENV=production, which refuses `off`). Tests that choose an
 * adapter (file persistence tests) or pass their own store keep it.
 */
const PG_ROUTES = process.env['MILAGROS_TEST_DATA_ADAPTER'] === 'postgres' ? process.env['MILAGROS_PG_TEST_URL'] : undefined;
if (process.env['MILAGROS_TEST_DATA_ADAPTER'] === 'postgres' && !PG_ROUTES)
  throw new Error('MILAGROS_TEST_DATA_ADAPTER=postgres needs MILAGROS_PG_TEST_URL');
let pgSchemas = 0;

function postgresOverrides(production: boolean): { overrides: ConfigInput; schema: string } {
  const run = process.env['MILAGROS_TEST_PG_RUN'] ?? 'adhoc';
  const schema = `routes_pg_${run}_${process.pid}_${++pgSchemas}`;
  // Postgres refuses generated keys (they would change per restart): fixed per test process, like the file adapter's.
  return {
    schema,
    overrides: {
      DATA_ADAPTER: 'postgres',
      DATABASE_URL: PG_ROUTES,
      DATABASE_SCHEMA: schema,
      DATABASE_POOL_MAX: 4,
      DATABASE_MIGRATIONS: production ? 'check' : 'off',
      WALLET_ENC_KEY: TEST_WALLET_KEY,
      PAYMENTS_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
      ID_SIGNING_KEY: ed25519TestKey(),
    },
  };
}

async function dropTestSchema(schema: string): Promise<void> {
  const client = new pg.Client({ connectionString: PG_ROUTES });
  await client.connect();
  try {
    await client.query('SET client_min_messages = warning');
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  } finally {
    await client.end();
  }
}

/**
 * Drops the app's schema once `app.close()` has finished. Not an onClose hook: Fastify runs onClose hooks last-registered
 * first, so a hook added here would drop the schema before the app's own hook stops the background loop (whose running
 * job still records its outcome) and closes the store (QA D4: "relation ...jobs does not exist").
 */
function dropSchemaAfterClose(app: FastifyInstance, schema: string): void {
  const close = app.close.bind(app) as () => Promise<undefined>;
  let closed: Promise<undefined> | undefined;
  const closeThenDrop = () =>
    (closed ??= close().then(async () => {
      await dropTestSchema(schema);
      return undefined;
    }));
  app.close = ((listener?: () => void) => {
    const done = closeThenDrop();
    if (!listener) return done;
    done.then(
      () => listener(),
      () => listener(),
    );
    return app;
  }) as typeof app.close;
}

export async function buildTestApp(
  overrides: ConfigInput = {},
  deps: DepOverrides = {},
  extend?: (app: FastifyInstance) => void | Promise<void>,
) {
  const onPostgres =
    PG_ROUTES && overrides.DATA_ADAPTER === undefined && !deps.store ? postgresOverrides(overrides.NODE_ENV === 'production') : null;
  const config = testConfig(onPostgres ? { ...onPostgres.overrides, ...overrides } : overrides);
  if (onPostgres && process.env['MILAGROS_TEST_PG_MIGRATIONS'] !== 'off') {
    const pool = new pg.Pool({ connectionString: PG_ROUTES, max: 1 });
    try {
      await migrate(pool, onPostgres.schema);
    } finally {
      await pool.end();
    }
  }
  const app = await buildApp({ config, logger: false, deps });
  if (onPostgres) dropSchemaAfterClose(app, onPostgres.schema);
  if (extend) await extend(app);
  await app.ready();
  return app;
}

/**
 * DOKYU-TWO-SERVICES.md: only two Dokyu services start in the app; the other seeded ones start switched off (Archived).
 * Tests of the request mechanics (barangay documents, fees, walk-ins, payments) switch the ones they file under back on,
 * as a Super Admin restore would (that is a real state: the allow-list is the stored status). Written directly, so no
 * audit row is added to the tests' counts. The Dokyu rules themselves are tested in test/routes/dokyu-two.test.ts.
 */
export async function reopenDokyu(app: FastifyInstance, keys?: string[]): Promise<void> {
  const store = app.deps.store;
  for (const svc of await store.repo(C.services).all({ kind: 'dokyu' })) {
    if (svc.status !== 'Archived' || svc.published_version === null || (keys && !keys.includes(svc.key))) continue;
    const v = await store.repo(C.serviceVersions).findOne({ service_key: svc.key, number: svc.published_version });
    if (v) await store.repo(C.serviceVersions).update(v.id, { definition: { ...v.definition, status: 'Published' } });
    await store.repo(C.services).update(svc.id, { status: 'Published' });
  }
}

/** App with the demo citizens and staff loaded. */
export function buildDemoApp(
  overrides: ConfigInput = {},
  deps: DepOverrides = {},
  extend?: (app: FastifyInstance) => void | Promise<void>,
) {
  return buildTestApp({ SEED_DEMO_ON_BOOT: 'true', ...overrides }, deps, extend);
}

export async function signIn(app: FastifyInstance, identifier: string, password = 'demo'): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/v1/dev/auth/sign-in', payload: { identifier, password } });
  if (res.statusCode !== 200) throw new Error(`sign-in ${identifier} → ${res.statusCode} ${res.body}`);
  return res.json().token as string;
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

export const PERLITA = 'perlita.quiambao@example.com'; // verified demo citizen
export const NICANOR = 'nicanor.sarmiento@example.com'; // pending (unverified) demo citizen

/** Builds a multipart/form-data body for app.inject (fields first, then one file part). */
export function multipart(
  fields: Record<string, string>,
  file?: { data: Buffer; filename?: string; contentType?: string; field?: string },
) {
  const boundary = '----milagros' + Math.random().toString(16).slice(2);
  const chunks: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  if (file) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${file.field ?? 'file'}"; filename="${file.filename ?? 'upload.bin'}"\r\nContent-Type: ${file.contentType ?? 'application/octet-stream'}\r\n\r\n`,
      ),
    );
    chunks.push(file.data, Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
