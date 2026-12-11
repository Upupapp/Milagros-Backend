/**
 * BE-23: a resident's verified mobile number reaches the server (POST /citizen/profile/mobile/verified), staff can set a
 * walk-in's number (source `staff`), and advisory SMS uses the stored number. Mock auth only: the phone proof is the
 * access token of a code sign-in (`phone_number` claim). Synthetic residents and numbers only.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { SemaphoreSmsTransport, type SemaphoreFetch } from '../../src/adapters/alerts/semaphore.ts';
import { FirebaseAuthProvider, type FirebaseGateway } from '../../src/adapters/auth/firebase/provider.ts';
import { MemoryEngine } from '../../src/adapters/data/memory/engine.ts';
import { SequentialIdGen } from '../../src/ports/idgen.ts';
import { bearer, buildDemoApp, NICANOR, PERLITA, signIn } from '../helpers.ts';
import { caller, staff } from '../request-helpers.ts';
import { alertFixture } from '../alert-fixtures.ts';

const NEW_NUMBER = '09190009077';

describe('BE-23 verified mobile numbers', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let clock: ManualClock;
  beforeEach(async () => {
    clock = new ManualClock('2026-11-18T00:00:00.000Z');
    app = await buildDemoApp({}, { clock });
    call = caller(app);
  });
  afterEach(() => app.close());

  /** The mock stand-in for a Firebase phone sign-in: code sign-in → a token carrying `phone_number`. */
  async function phoneToken(phone: string) {
    const start = await call('POST', '/auth/otp/start', {}, { phone });
    assert.equal(start.statusCode, 200, start.body);
    const signed = await call(
      'POST',
      '/auth/sign-in',
      {},
      { method: 'otp', challenge_id: start.json().challenge_id, code: start.json().dev_code },
    );
    assert.equal(signed.statusCode, 200, signed.body);
    return signed.json().token as string;
  }
  const save = (h: Record<string, string>, token: string) => call('POST', '/citizen/profile/mobile/verified', h, { phone_token: token });

  it('stores the number from the token as verified; profile, /auth/me and the staff record show it', async () => {
    const h = bearer(await signIn(app, PERLITA));
    const before = (await call('GET', '/citizen/profile', h)).json();
    assert.equal(before.mobile.verified, false);
    const r = await save(h, await phoneToken('+63 919 000 9077'));
    assert.equal(r.statusCode, 200, r.body);
    const body = r.json();
    assert.deepEqual(
      { ...body.mobile, verified_at: typeof body.mobile.verified_at },
      { number: NEW_NUMBER, verified: true, source: 'verified', verified_at: 'string' },
    );
    assert.equal(body.profile.personal.mobile, NEW_NUMBER);
    assert.equal(body.version, before.version + 1);
    const me = (await call('GET', '/auth/me', h)).json();
    assert.equal(me.account.mobile, NEW_NUMBER);
    assert.equal(me.account.mobile_verified, true);
    const sa = bearer(await signIn(app, staff('sa')));
    const rec = (await call('GET', `/staff/residents/${body.account.id}`, sa)).json();
    assert.equal(rec.mobile, NEW_NUMBER);
    assert.equal(rec.mobileSource, 'verified');
    const hist = rec.history as { field: string }[];
    assert.ok(hist.some((x) => x.field === 'mobile'));
    assert.ok(!hist.some((x) => x.field === 'mobile_source' || x.field === 'mobile_verified_at'), 'bookkeeping is not history');
  });

  it('refuses a token with no verified number, a bad or old token, and a number another account holds verified', async () => {
    const perlita = bearer(await signIn(app, PERLITA));
    let r = await save(
      perlita,
      (await call('POST', '/auth/sign-in', {}, { method: 'password', identifier: PERLITA, password: 'demo' })).json().token,
    );
    assert.equal(r.statusCode, 400, r.body);
    assert.equal(r.json().error.code, 'MOBILE_NOT_IN_TOKEN');
    r = await save(perlita, 'not-a-real-token-at-all');
    assert.equal(r.statusCode, 400, r.body);
    assert.equal(r.json().error.code, 'PHONE_TOKEN_INVALID');
    const stale = await phoneToken(NEW_NUMBER);
    clock.advance(11 * 60 * 1000);
    r = await save(perlita, stale);
    assert.equal(r.statusCode, 400, r.body);
    assert.equal(r.json().error.code, 'PHONE_TOKEN_INVALID');
    assert.equal((await save(perlita, await phoneToken(NEW_NUMBER))).statusCode, 200);
    const nicanor = bearer(await signIn(app, NICANOR));
    r = await save(nicanor, await phoneToken(NEW_NUMBER));
    assert.equal(r.statusCode, 409, r.body);
    assert.equal(r.json().error.code, 'MOBILE_IN_USE');
    assert.equal(JSON.stringify(r.json()).includes('Perlita'), false, 'no detail about who holds it');
    assert.equal(JSON.stringify(r.json().error.details ?? {}).includes('MM-RES'), false);
    // Re-verifying one's own number is fine.
    assert.equal((await save(perlita, await phoneToken(NEW_NUMBER))).statusCode, 200);
    // Validation and auth.
    assert.equal((await call('POST', '/citizen/profile/mobile/verified', perlita, {})).statusCode, 400);
    assert.equal((await save({}, 'x'.repeat(40))).statusCode, 401);
    assert.equal((await save(bearer(await signIn(app, staff('sa'))), 'x'.repeat(40))).json().error.code, 'CITIZEN_ONLY');
  });

  it('staff set a walk-in number (source staff); clearing it clears the source', async () => {
    const sa = bearer(await signIn(app, staff('sa')));
    const account = (await app.deps.store.repo(C.residentAccounts).findOne({ email: NICANOR }))!;
    let r = await call('PATCH', `/staff/residents/${account.id}`, sa, { mobile: '0919 000 9088' });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().mobile, '09190009088');
    assert.equal(r.json().mobileSource, 'staff');
    const me = (await call('GET', '/auth/me', bearer(await signIn(app, NICANOR)))).json();
    assert.equal(me.account.mobile_verified, false);
    r = await call('PATCH', `/staff/residents/${account.id}`, sa, { mobile: 'abc' });
    assert.equal(r.statusCode, 400);
    assert.equal(r.json().error.code, 'VALIDATION_FAILED');
    r = await call('PATCH', `/staff/residents/${account.id}`, sa, { mobile: null });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().mobile, '');
    assert.equal(r.json().mobileSource, null);
  });

  it('staff saving the same verified number keeps it verified', async () => {
    const h = bearer(await signIn(app, PERLITA));
    const id = (await save(h, await phoneToken(NEW_NUMBER))).json().account.id;
    const sa = bearer(await signIn(app, staff('sa')));
    const r = await call('PATCH', `/staff/residents/${id}`, sa, { mobile: NEW_NUMBER, occupation: 'Farmer' });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().mobileSource, 'verified');
  });

  it('advisory SMS goes to the verified number (Semaphore over a fake client)', async () => {
    const numbers: string[] = [];
    const fetch: SemaphoreFetch = async (_url, init) => {
      numbers.push(new URLSearchParams(init.body).get('number')!);
      return { status: 200, text: async () => JSON.stringify([{ message_id: 1, recipient: '', status: 'Queued', network: 'Smart' }]) };
    };
    app.deps.alertTransport = new SemaphoreSmsTransport({
      apiKey: 'synthetic-semaphore-key-0000',
      senderName: 'MILAGROS',
      dailyPartCap: 500,
      fetch,
    });
    const h = bearer(await signIn(app, PERLITA));
    assert.equal((await save(h, await phoneToken(NEW_NUMBER))).statusCode, 200);
    const sa = bearer(await signIn(app, staff('sa')));
    const f = await alertFixture(app, sa, 'Published');
    const r = await call('POST', f.path + '/send', sa, {
      client_uuid: randomUUID(),
      expected_version: f.bundle.advisory.version,
      channels: ['sms'],
    });
    assert.equal(r.statusCode, 200, r.body);
    await app.deps.background.drain();
    assert.deepEqual(numbers, ['639190009077']);
  });
});

describe('BE-23 Firebase phone proof (injected gateway; no cloud)', () => {
  const provider = (proof: { phone: string | null; authTime: number } | Error, nowS = 1_000_000) => {
    const clock = new ManualClock(new Date(nowS * 1000).toISOString()),
      ids = new SequentialIdGen();
    const gateway: FirebaseGateway = {
      async signIn() {
        throw new Error('unused');
      },
      async current() {
        throw new Error('unused');
      },
      async phoneToken() {
        if (proof instanceof Error) throw proof;
        return proof;
      },
    };
    return new FirebaseAuthProvider(gateway, new MemoryEngine(clock, ids), clock, ids, 60, 3600);
  };
  it('gives the phone_number of a fresh token, refuses an old one, passes a missing number as null', async () => {
    assert.deepEqual(await provider({ phone: '+639190009077', authTime: 1_000_000 - 30 }).verifyPhoneProof('t'), {
      phone: '+639190009077',
    });
    assert.deepEqual(await provider({ phone: null, authTime: 1_000_000 }).verifyPhoneProof('t'), { phone: null });
    await assert.rejects(provider({ phone: '+639190009077', authTime: 1_000_000 - 601 }).verifyPhoneProof('t'), { code: 'TOKEN_EXPIRED' });
  });
});
