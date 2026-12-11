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
  password: 'Correct-Horse1',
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
    const t = await signIn(app, '09175550101', 'Correct-Horse1');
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

describe('citizen password rule (owner, 26 Nov 2026)', () => {
  let app: FastifyInstance;
  let n = 0;
  before(async () => {
    app = await buildDemoApp();
  });
  after(() => app.close());
  // A fresh mobile and email each time, so a passing case never collides with an earlier one.
  const register = (password: unknown) => {
    n += 1;
    const mobile = `091755502${String(n).padStart(2, '0')}`;
    return app.inject({
      method: 'POST',
      url: '/api/v1/citizen/register',
      payload: body({ mobile, email: `rule${n}@example.com`, password }),
    });
  };
  const refused = async (password: string, missing: string[]) => {
    const res = await register(password);
    assert.equal(res.statusCode, 400, `${JSON.stringify(password)}: ${res.body}`);
    const e = res.json().error;
    assert.equal(e.code, 'VALIDATION_FAILED');
    assert.deepEqual(
      e.details.map((d: { path: string }) => d.path),
      ['/password'],
    );
    assert.match(e.message, /^Password needs /);
    for (const m of missing) assert.ok(e.message.includes(m), `${JSON.stringify(password)}: "${e.message}" names ${m}`);
    assert.equal(e.details[0].message, e.message);
    return e.message as string;
  };

  it('each of the five rules failing alone → 400 VALIDATION_FAILED at /password, naming only what is missing', async () => {
    const cases: [string, string][] = [
      ['Sa-Pas1', 'at least 8 characters'],
      ['sample-pass1', 'an uppercase letter'],
      ['SAMPLE-PASS1', 'a lowercase letter'],
      ['Sample-Passx', 'a number'],
      ['SamplePass12', 'a special character'],
    ];
    for (const [password, missing] of cases) {
      const message = await refused(password, [missing]);
      for (const [, other] of cases) if (other !== missing) assert.ok(!message.includes(other), `${password}: "${message}"`);
    }
    assert.equal(
      await refused('short', []),
      'Password needs at least 8 characters, an uppercase letter, a number and a special character such as ! or - (a space does not count)',
    );
  });

  it('a space is not a special character', async () => {
    await refused('Sample Pass1', ['a special character']);
    await refused('Sample\tPass1', ['a special character']);
    assert.equal((await register('Sample Pass1!')).statusCode, 201, 'a space is allowed alongside a special character');
  });

  it('letters and numbers from any alphabet count, and are letters, not special characters', async () => {
    await refused('Ñandú-clave', ['a number']);
    await refused('ÑANDÚ-CLAVE7', ['a lowercase letter']);
    await refused('Ñandúclave7', ['a special character']);
    await refused('名前パスワード-7', ['an uppercase letter', 'a lowercase letter']);
    assert.equal((await register('Ñandú-clave7')).statusCode, 201);
    assert.equal((await register('Éco·lier٣a')).statusCode, 201, 'a middle dot is special; an Arabic-Indic digit is a number');
  });

  it('a good password registers, and the new account signs in with it', async () => {
    const res = await register('Sample-Pass1');
    assert.equal(res.statusCode, 201, res.body);
    const signIn = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/sign-in',
      payload: { method: 'password', identifier: `rule${n}@example.com`, password: 'Sample-Pass1' },
    });
    assert.equal(signIn.statusCode, 200, signIn.body);
  });

  it('the length bounds still hold: 128 characters pass, 129 do not', async () => {
    assert.equal((await register(`Aa1-${'x'.repeat(124)}`)).statusCode, 201);
    const long = await register(`Aa1-${'x'.repeat(125)}`);
    assert.equal(long.statusCode, 400);
    assert.equal(long.json().error.details[0].path, '/password');
  });

  it('sign-in does not apply the rule: an account made before it, and a demo account, still sign in', async () => {
    // An identity whose password predates the rule (the port takes any password; only registration checks it).
    await app.deps.auth.createIdentity({ email: 'before-rule@example.com', phone: '09175550299', password: 'old', displayName: 'Before' });
    for (const [identifier, password] of [
      ['before-rule@example.com', 'old'],
      [PERLITA, 'demo'],
    ]) {
      const r = await app.inject({ method: 'POST', url: '/api/v1/auth/sign-in', payload: { method: 'password', identifier, password } });
      assert.equal(r.statusCode, 200, `${identifier}: ${r.body}`);
    }
    const dev = await app.inject({
      method: 'POST',
      url: '/api/v1/dev/auth/sign-in',
      payload: { identifier: 'before-rule@example.com', password: 'old' },
    });
    assert.equal(dev.statusCode, 200, dev.body);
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
