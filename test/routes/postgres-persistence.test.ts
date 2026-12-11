/**
 * The API on Postgres across a restart and with two instances on one schema, over HTTP. Runs when MILAGROS_PG_TEST_URL
 * is set (in `npm test` and `npm run test:pg-routes`); each test uses its own throwaway schema, migrated like a
 * deployment (DATABASE_MIGRATIONS=apply first, check after).
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { after, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { ManualClock } from '../../src/ports/clock.ts';
import { C } from '../../src/data/collections.ts';
import { bearer, buildDemoApp, buildTestApp, PERLITA, signIn } from '../helpers.ts';
import { commandFixture } from '../command-fixtures.ts';
import { caller, staff } from '../request-helpers.ts';
import { dropSchemas, PG_SKIP, PG_URL, schemaName } from '../pg-schemas.ts';

const SECRET = 'pg-persist-secret-pg-persist-secret-0123';
const SIGNING = Buffer.from(generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()).toString(
  'base64',
);

describe('API on Postgres: restart and two instances', { skip: PG_SKIP }, () => {
  const schemas: string[] = [];
  const apps: FastifyInstance[] = [];
  after(async () => {
    await Promise.all(apps.map((a) => a.close()));
    await dropSchemas(...schemas);
  });
  const config = (schema: string, migrations: 'apply' | 'check') => ({
    DATA_ADAPTER: 'postgres',
    DATABASE_URL: PG_URL,
    DATABASE_SCHEMA: schema,
    DATABASE_MIGRATIONS: migrations,
    DATABASE_POOL_MAX: 4,
    AUTH_MOCK_SECRET: SECRET,
    FILES_URL_SECRET: SECRET,
    WALLET_ENC_KEY: SECRET,
    PAYMENTS_WEBHOOK_SECRET: SECRET,
    ID_SIGNING_KEY: SIGNING,
  });
  const open = async (schema: string, migrations: 'apply' | 'check', demo: boolean) => {
    const app = demo
      ? await buildDemoApp(config(schema, migrations), { clock: new ManualClock('2026-11-09T01:00:00.000Z') })
      : await buildTestApp(config(schema, migrations), { clock: new ManualClock('2026-11-09T02:00:00.000Z') });
    apps.push(app);
    return app;
  };
  const close = async (app: FastifyInstance) => {
    apps.splice(apps.indexOf(app), 1);
    await app.close();
  };

  it('everything written over HTTP survives closing the app and starting a new one on the same schema', async () => {
    const schema = schemaName('routes_pg_persist');
    schemas.push(schema);
    const first = await open(schema, 'apply', true);
    const sa = bearer(await signIn(first, staff('sa')));
    const f = await commandFixture(first, sa, 'validated');
    const citizen = bearer(await signIn(first, PERLITA));
    const profile = (await caller(first)('GET', '/citizen/profile', citizen)).json();
    const before = await first.deps.store.repo(C.commandCases).require(f.own.id);
    await close(first);

    // A new process would see the same: Postgres keeps no state in the app. Migrations are now checked, not run.
    const second = await open(schema, 'check', false);
    const call = caller(second);
    assert.deepEqual(await second.deps.store.repo(C.commandCases).require(f.own.id), before);
    const sa2 = bearer(await signIn(second, staff('sa')));
    const r = await call('GET', `/staff/command-incidents/${f.own.id}`, sa2);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().incident.phase, 'validated');
    assert.equal(r.json().incident.version, f.bundle.incident.version);
    const again = await call('GET', '/citizen/profile', bearer(await signIn(second, PERLITA)));
    assert.deepEqual(again.json(), profile);
    // The old session token is still valid: the signing secret is fixed and the session rows persisted.
    assert.equal((await call('GET', '/citizen/profile', citizen)).statusCode, 200);
  });

  it('two instances on one schema: one wins a version race, references stay unique, writes are visible to both', async () => {
    const schema = schemaName('routes_pg_two');
    schemas.push(schema);
    const a = await open(schema, 'apply', true);
    const b = await open(schema, 'check', false);
    const sa = bearer(await signIn(a, staff('sa')));
    const saB = bearer(await signIn(b, staff('sa')));
    const f = await commandFixture(a, sa);
    // The same triage sent through both instances with the same expected_version: exactly one applies.
    const verify = (app: FastifyInstance, h: Record<string, string>) =>
      caller(app)('POST', `${f.path}/verify`, h, {
        client_uuid: randomUUID(),
        expected_version: f.bundle.incident.version,
        triage: f.triage,
      });
    const results = await Promise.all([verify(a, sa), verify(b, saB)]);
    assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 409], results.map((r) => r.body).join('\n'));
    // Citizen reports submitted concurrently through both instances get distinct references.
    const citizenA = bearer(await signIn(a, PERLITA));
    const citizenB = bearer(await signIn(b, PERLITA));
    const reports = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        caller(i % 2 ? b : a)('POST', '/citizen/command-reports', i % 2 ? citizenB : citizenA, { ...f.body, client_uuid: randomUUID() }),
      ),
    );
    for (const r of reports) assert.ok(r.statusCode < 300, r.body);
    const refs = reports.map((r) => r.json().ref as string);
    assert.equal(new Set(refs).size, refs.length, refs.join());
    const seen = await caller(b)('GET', `/staff/command-incidents/${reports[0]!.json().id}`, saB);
    assert.equal(seen.statusCode, 200, seen.body);
  });

  it('text with U+0000 is a 400 VALIDATION_FAILED on Postgres, not a 500', async () => {
    const schema = schemaName('routes_pg_nul');
    schemas.push(schema);
    const app = await open(schema, 'apply', true);
    const r = await caller(app)('PATCH', '/citizen/profile', bearer(await signIn(app, PERLITA)), {
      emergency_contact: { name: `Synthetic${String.fromCharCode(0)}contact`, relationship: 'Relative', number: '09190009004' },
    });
    assert.equal(r.statusCode, 400, r.body);
    assert.equal(r.json().error.code, 'VALIDATION_FAILED');
  });
});
