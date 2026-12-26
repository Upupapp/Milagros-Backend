// The test payment page on staging: Firebase sign-in, mock gateway. "Open GCash/Maya" in the app led to a 404 there, because
// the page was served only with demo sign-in (26 Dec 2026). Synthetic resident only.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { MemoryEngine } from '../../src/adapters/data/memory/engine.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { SequentialIdGen } from '../../src/ports/idgen.ts';
import { bearer, buildDemoApp, buildTestApp, reopenDokyu, signIn } from '../helpers.ts';
import { caller, staff, verifiedCitizen, withRequiredFiles } from '../request-helpers.ts';

it('opens, says it is a test payment only, and records the payment; the other dev routes stay off', async () => {
  const clock = new ManualClock();
  const ids = new SequentialIdGen();
  const store = new MemoryEngine(clock, ids);
  const demo = await buildDemoApp({ PAYMENT_CONFIRM_ON_SUBMIT: 'false' }, { store, clock, ids });
  await reopenDokyu(demo);
  const call = caller(demo);
  const sa = bearer(await signIn(demo, staff('sa')));
  const ben = await verifiedCitizen(demo, { first: 'Sample', last: 'Resident', mobile: '09171239901', barangay: 'Tawad' });
  const r = (
    await call(
      'POST',
      '/citizen/requests',
      ben.h,
      await withRequiredFiles(demo, ben.h, { client_uuid: randomUUID(), service_key: 'dokyu_cedula', payment_method: 'Maya' }),
    )
  ).json();
  assert.equal((await call('POST', `/staff/requests/${r.id}/fee`, sa, { amount: 120 })).statusCode, 200);
  const intent = await call('POST', `/citizen/payments/${r.id}/intent`, ben.h, { method: 'Maya' });
  assert.equal(intent.statusCode, 201, intent.body);
  const { id: paymentId, checkout_url } = intent.json().payment;
  const path = new URL(checkout_url).pathname;

  const staging = await buildTestApp(
    { AUTH_PROVIDER: 'firebase', FIREBASE_PROJECT_ID: 'demo-milagros-payments', FIREBASE_WEB_API_KEY: 'local' },
    { store, clock, ids, auth: demo.deps.auth },
  );
  try {
    const page = await staging.inject({ method: 'GET', url: path, headers: { accept: 'text/html' } });
    assert.equal(page.statusCode, 200, page.body);
    assert.match(page.body, /TEST PAYMENT ONLY/);
    // Its one style block is the only thing its policy lets in; every other answer keeps the closed policy.
    const style = /<style>([\s\S]*?)<\/style>/.exec(page.body)![1]!;
    const policy = String(page.headers['content-security-policy']);
    assert.ok(policy.includes(`style-src 'sha256-${createHash('sha256').update(style).digest('base64')}'`));
    assert.match(policy, /default-src 'none'/);
    assert.doesNotMatch(policy, /unsafe|script-src/);
    const other = await staging.inject({ method: 'GET', url: '/api/v1/auth/methods' });
    assert.doesNotMatch(String(other.headers['content-security-policy']), /style-src/);
    assert.match(page.body, /No real money is charged/);
    assert.match(page.body, /Pay ₱120\.00 \(test only\)/);
    assert.equal((await staging.inject({ method: 'GET', url: path.replace(/mock_.*/, 'mock_unknown') })).statusCode, 404);
    const simulate = { method: 'POST' as const, url: `/api/v1/dev/payments/${paymentId}/simulate`, payload: { outcome: 'paid' } };
    assert.equal((await staging.inject(simulate)).statusCode, 404);
    assert.equal((await staging.inject({ method: 'GET', url: '/api/v1/dev/users' })).statusCode, 404);
    const done = await staging.inject({
      method: 'POST',
      url: `${path}/complete`,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'outcome=paid',
    });
    assert.equal(done.statusCode, 200, done.body);
    assert.match(done.body, /No real money was charged/);
    assert.equal((await store.repo(C.payments).require(paymentId)).status, 'paid');
  } finally {
    await staging.close();
    await demo.close();
    await store.close();
  }
});
