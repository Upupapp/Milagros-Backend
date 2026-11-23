import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { requireCapability } from '../../src/plugins/auth.ts';
import { NICANOR, PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';

const body = (over: Record<string, unknown> = {}) => ({
  first_name: 'Juana',
  last_name: 'Dela Prueba',
  birthdate: '1995-03-12',
  sex: 'Female',
  mobile: '0917 555 0101',
  email: 'juana.prueba@example.com',
  barangay: 'Tawad',
  purok: 'Purok 3',
  address: 'Purok 3, Tawad, Milagros, Masbate',
  password: 'correct-horse',
  terms_accepted: true,
  ...over,
});

describe('POST /citizen/register', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00Z');
  before(async () => {
    app = await buildDemoApp({}, { clock });
  });
  after(() => app.close());

  it('creates an Unverified account with a server-assigned MM-RES number and returns a token', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/citizen/register', payload: body() });
    assert.equal(res.statusCode, 201, res.body);
    const r = res.json();
    assert.equal(r.token_type, 'Bearer');
    assert.ok(r.token);
    assert.equal(r.me.status, 'Unverified');
    assert.equal(r.me.access_level, 'Unverified');
    assert.deepEqual(r.me.capabilities, {
      dokyu: false,
      tulong: false,
      sakuna_incident: true,
      satisfaction_survey: true,
      community_post: true,
    });
    assert.equal(r.me.account.resident_no, 'MM-RES-2026-0001');
    assert.equal(r.me.account.mobile, '09175550101', 'mobile normalised');
    assert.equal(r.me.account.barangay, 'Tawad');
    assert.equal(r.me.account.full_name, 'Juana Dela Prueba');

    const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: bearer(r.token) });
    assert.equal(me.json().account.resident_no, 'MM-RES-2026-0001');
    // and the new identity can sign in by mobile with its password
    const t = await signIn(app, '09175550101', 'correct-horse');
    assert.equal((await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: bearer(t) })).statusCode, 200);
  });

  it('accepts a barangay code or alternate name and stores the canonical name', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/citizen/register',
      payload: body({ mobile: '09175550102', email: 'b2@example.com', barangay: 'Taisan' }),
    });
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(res.json().me.account.barangay, 'Calumpang');
    assert.equal(res.json().me.account.resident_no, 'MM-RES-2026-0002');
  });

  it('duplicate mobile or email → 409 ACCOUNT_EXISTS, and nothing is left behind (no orphan identity, no burnt number)', async () => {
    const identitiesBefore = await app.deps.store.repo(C.mockIdentities).count();
    const dupMobile = await app.inject({
      method: 'POST',
      url: '/api/v1/citizen/register',
      payload: body({ email: 'new1@example.com', mobile: '0919 000 9002' }),
    });
    assert.equal(dupMobile.statusCode, 409);
    assert.equal(dupMobile.json().error.code, 'ACCOUNT_EXISTS');
    const dupEmail = await app.inject({
      method: 'POST',
      url: '/api/v1/citizen/register',
      payload: body({ email: PERLITA.toUpperCase(), mobile: '09175550199' }),
    });
    assert.equal(dupEmail.statusCode, 409);
    assert.equal(await app.deps.store.repo(C.mockIdentities).count(), identitiesBefore);
    const next = await app.inject({
      method: 'POST',
      url: '/api/v1/citizen/register',
      payload: body({ email: 'b3@example.com', mobile: '09175550103' }),
    });
    assert.equal(next.json().me.account.resident_no, 'MM-RES-2026-0003', 'failed attempts did not consume numbers');
  });

  it('validation: bad mobile, unknown barangay, terms not accepted, bad date, missing password → 400', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ mobile: '12345678901' }, 'mobile'],
      [{ barangay: 'Atlantis' }, 'barangay'],
      [{ terms_accepted: false }, 'terms'],
      [{ birthdate: '12 Apr 1992' }, 'birthdate'],
      [{ sex: 'Other' }, 'sex'],
      [{ password: undefined }, 'password'],
      [{ password: 'short' }, 'short password'],
    ];
    for (const [over, label] of cases) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/citizen/register',
        payload: body({ mobile: '09175550150', email: 'v@example.com', ...over }),
      });
      assert.equal(res.statusCode, 400, `${label}: ${res.body}`);
      assert.equal(res.json().error.code, 'VALIDATION_FAILED', label);
    }
  });

  it('Firebase-style: an identity with a token but no account registers without a password (token: null)', async () => {
    const identity = await app.deps.auth.createIdentity({
      email: 'ext@example.com',
      phone: '09175550160',
      password: 'whatever-123',
      displayName: 'Ext',
    });
    const { token } = await app.deps.auth.issueToken(identity, 0);
    const pre = (await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: bearer(token) })).json();
    assert.equal(pre.registered, false);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/citizen/register',
      headers: bearer(token),
      payload: body({ email: 'ext@example.com', mobile: '09175550160', password: undefined }),
    });
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(res.json().token, null);
    assert.equal(res.json().me.registered, true);
    const again = await app.inject({
      method: 'POST',
      url: '/api/v1/citizen/register',
      headers: bearer(token),
      payload: body({ email: 'ext2@example.com', mobile: '09175550161', password: undefined }),
    });
    assert.equal(again.statusCode, 409);
    assert.equal(again.json().error.code, 'ALREADY_REGISTERED');
  });
});

describe('devices', () => {
  let app: FastifyInstance;
  let perlita: string;
  let nicanor: string;
  before(async () => {
    app = await buildDemoApp();
    perlita = await signIn(app, PERLITA);
    nicanor = await signIn(app, NICANOR);
  });
  after(() => app.close());

  it('POST /devices creates (201), re-posting the same token updates (200)', async () => {
    const payload = { push_token: 'tok-perlita-phone-1', platform: 'android', app_version: '1.0.0' };
    const a = await app.inject({ method: 'POST', url: '/api/v1/devices', headers: bearer(perlita), payload });
    assert.equal(a.statusCode, 201);
    const b = await app.inject({
      method: 'POST',
      url: '/api/v1/devices',
      headers: bearer(perlita),
      payload: { ...payload, app_version: '1.0.1' },
    });
    assert.equal(b.statusCode, 200);
    assert.equal(b.json().id, a.json().id);
    assert.equal(b.json().app_version, '1.0.1');
  });

  it('a token moves with the phone when someone else signs in on it', async () => {
    const payload = { push_token: 'tok-shared-phone', platform: 'ios' };
    const a = await app.inject({ method: 'POST', url: '/api/v1/devices', headers: bearer(perlita), payload });
    await app.inject({ method: 'POST', url: '/api/v1/devices', headers: bearer(nicanor), payload });
    const row = await app.deps.store.repo(C.devices).require(a.json().id);
    const nic = await app.deps.store.repo(C.users).findOne({ email: NICANOR });
    assert.equal(row.user_id, nic!.id);
  });

  it('DELETE /devices/:id: own → 204, someone else’s → 404', async () => {
    const mine = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/devices',
        headers: bearer(perlita),
        payload: { push_token: 'tok-to-delete', platform: 'web' },
      })
    ).json();
    const other = await app.inject({ method: 'DELETE', url: `/api/v1/devices/${mine.id}`, headers: bearer(nicanor) });
    assert.equal(other.statusCode, 404);
    const own = await app.inject({ method: 'DELETE', url: `/api/v1/devices/${mine.id}`, headers: bearer(perlita) });
    assert.equal(own.statusCode, 204);
  });

  it('requires auth and validates input', async () => {
    assert.equal(
      (await app.inject({ method: 'POST', url: '/api/v1/devices', payload: { push_token: 'tok-anon-123', platform: 'android' } }))
        .statusCode,
      401,
    );
    const bad = await app.inject({
      method: 'POST',
      url: '/api/v1/devices',
      headers: bearer(perlita),
      payload: { push_token: 'x', platform: 'symbian' },
    });
    assert.equal(bad.statusCode, 400);
  });
});

describe('capability guard (used by Dokyu/Tulong/Sakuna routes from Sprint 13)', () => {
  let app: FastifyInstance;
  before(async () => {
    app = await buildDemoApp({}, {}, (a) => {
      a.get('/test/dokyu', async (req) => ({ ok: (await requireCapability(req, 'dokyu')).account.resident_no }));
      a.get('/test/sakuna', async (req) => ({ ok: (await requireCapability(req, 'sakuna_incident')).account.resident_no }));
    });
  });
  after(() => app.close());

  it('Unverified → 403 ACCOUNT_NOT_VERIFIED on Dokyu, allowed on Sakuna; Verified allowed on both; staff refused', async () => {
    const nic = bearer(await signIn(app, NICANOR));
    const per = bearer(await signIn(app, PERLITA));
    const staff = bearer(await signIn(app, 'sa@milagros-admin.test'));
    const denied = await app.inject({ method: 'GET', url: '/test/dokyu', headers: nic });
    assert.equal(denied.statusCode, 403);
    assert.equal(denied.json().error.code, 'ACCOUNT_NOT_VERIFIED');
    assert.equal((await app.inject({ method: 'GET', url: '/test/sakuna', headers: nic })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/test/dokyu', headers: per })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/test/dokyu', headers: staff })).json().error.code, 'CITIZEN_ONLY');
    assert.equal((await app.inject({ method: 'GET', url: '/test/dokyu' })).statusCode, 401);
  });
});
