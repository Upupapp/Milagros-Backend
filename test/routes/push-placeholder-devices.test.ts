import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { MockChannel } from '../../src/adapters/notify/mock.ts';
import { C } from '../../src/data/collections.ts';
import { isPlaceholderPushToken } from '../../src/modules/identity/devices.ts';
import { alertFixture } from '../alert-fixtures.ts';
import { PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, verifiedCitizen, type H } from '../request-helpers.ts';

/**
 * Final-QA F-4: every fresh web sign-in registered a new `placeholder-<uuid>` device (the app's stand-in where it has
 * no push token) and nothing removed them, so a broadcast to 2 residents showed "47 sent to a phone".
 * A placeholder is no phone: it is never sent to or counted, and an account keeps only its latest one.
 */
describe('Final-QA F-4: placeholder push devices', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  const placeholder = () => `placeholder-${randomUUID()}`;
  const devicesOf = (userId: string) => app.deps.store.repo(C.devices).all({ user_id: userId });
  const register = (h: H, push_token: string, platform = 'web') => call('POST', '/devices', h, { push_token, platform });
  /** A device row as an older backend left it: registered with an earlier session, never cleaned up. */
  const leftover = (userId: string, push_token = placeholder()) =>
    app.deps.store.repo(C.devices).insert({
      user_id: userId,
      push_token,
      platform: 'web',
      app_version: null,
      last_seen_at: app.deps.clock.now().toISOString(),
      session_id: `jti:${randomUUID()}`,
    });
  /** Two synthetic residents alone in Bonbon (the demo seed has nobody there), like the QA's 2-resident broadcast. */
  async function twoResidents() {
    const a = await verifiedCitizen(app, { first: 'Synthetic', last: 'Webonly', mobile: '09170004101', barangay: 'Bonbon' });
    const b = await verifiedCitizen(app, { first: 'Synthetic', last: 'Withphone', mobile: '09170004102', barangay: 'Bonbon' });
    return { a, b };
  }

  beforeEach(async () => {
    app = await buildDemoApp();
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
  });
  afterEach(() => app.close());

  it('recognises only the app placeholder prefix', () => {
    assert.equal(isPlaceholderPushToken('placeholder-0b4c3f1e-8f7a-4c2d-9b1e-2a3b4c5d6e7f'), true);
    for (const t of ['SAMPLE-TEST-PUSH-TOKEN-perlita', 'fcm-token-1', 'tok-placeholder-1', 'Placeholder-x1234567'])
      assert.equal(isPlaceholderPushToken(t), false, t);
  });

  it('a fresh web sign-in replaces the account placeholder instead of adding one; real tokens are kept', async () => {
    const { a } = await twoResidents();
    let last = '';
    for (let i = 0; i < 5; i++) {
      // Each loop is a new browser with empty storage: a new session and a new placeholder token.
      const h = bearer(await signIn(app, a.email, 'Sample-Pass1'));
      last = placeholder();
      const r = await register(h, last);
      assert.equal(r.statusCode, 201, r.body);
    }
    assert.deepEqual(
      (await devicesOf(a.userId)).map((d) => d.push_token),
      [last],
    );
    // The same installation signing in again (same token) updates its row, as before.
    const again = await register(a.h, last);
    assert.equal(again.statusCode, 200, again.body);
    assert.equal((await devicesOf(a.userId)).length, 1);
    // A real token from the phone app is added, and the placeholder (no phone) goes.
    const real = `synthetic-fcm-${randomUUID()}`;
    assert.equal((await register(a.h, real, 'android')).statusCode, 201);
    assert.deepEqual(
      (await devicesOf(a.userId)).map((d) => d.push_token),
      [real],
    );
    // A later web sign-in never removes the real phone.
    const web = placeholder();
    assert.equal((await register(bearer(await signIn(app, a.email, 'Sample-Pass1')), web)).statusCode, 201);
    assert.deepEqual((await devicesOf(a.userId)).map((d) => d.push_token).sort(), [real, web].sort());
    // Older leftovers collapse on the next registration too.
    for (let i = 0; i < 3; i++) await leftover(a.userId);
    assert.equal((await devicesOf(a.userId)).length, 5);
    assert.equal((await register(a.h, web)).statusCode, 200);
    assert.deepEqual((await devicesOf(a.userId)).map((d) => d.push_token).sort(), [real, web].sort());
  });

  it('a broadcast to 2 residents counts residents, and only real phones as "sent", whatever placeholder rows exist', async () => {
    const { a, b } = await twoResidents();
    for (let i = 0; i < 45; i++) await leftover(a.userId);
    const real = `synthetic-fcm-${randomUUID()}`;
    assert.equal((await register(b.h, real, 'android')).statusCode, 201);
    await leftover(b.userId);
    await leftover(b.userId);
    assert.equal((await app.deps.store.repo(C.devices).all({})).filter((d) => [a.userId, b.userId].includes(d.user_id)).length, 48);

    // As the intended sender: a Bonbon-scoped staff member given Broadcasts Send and the Delivery log (not the Super Admin).
    const cur = (await call('GET', '/staff/users/mswdo2/grants', sa)).json();
    const g = await call('PUT', '/staff/users/mswdo2/grants', sa, {
      scope: ['Bonbon'],
      tabs: {
        ...cur.tabs,
        notifications: { subs: ['broadcasts', 'delivery-log'], items: { Broadcasts: ['View', 'Send'], 'Delivery log': ['View'] } },
      },
    });
    assert.equal(g.statusCode, 200, g.body);
    const sender = bearer(await signIn(app, staff('mswdo2')));
    const created = await call('POST', '/staff/broadcasts', sender, {
      title: 'Synthetic water notice',
      body: 'Synthetic test broadcast for Bonbon only.',
      audience_barangays: ['Bonbon'],
    });
    assert.equal(created.statusCode, 201, created.body);
    await app.deps.background.drain();

    const got = await call('GET', `/staff/broadcasts/${created.json().id}`, sender);
    assert.equal(got.statusCode, 200, got.body);
    const bc = got.json();
    assert.equal(bc.status, 'Sent');
    assert.deepEqual(
      { total: bc.progress.total, sent: bc.progress.sent, skipped: bc.progress.skipped, failed: bc.progress.failed },
      { total: 2, sent: 2, skipped: 0, failed: 0 },
    );
    assert.equal(bc.recipients, 2);
    assert.deepEqual(bc.delivery, { sent: 1, failed: 0, no_device: 1, muted: 0, paused: 0 });
    const log = await call('GET', `/staff/delivery-log?broadcast_id=${bc.id}`, sender);
    assert.equal(log.statusCode, 200, log.body);
    assert.deepEqual(log.json().summary, bc.delivery);
    assert.deepEqual(
      log
        .json()
        .items.map((l: { status: string }) => l.status)
        .sort(),
      ['no_device', 'sent'],
    );
    const rows = await app.deps.store.repo(C.deliveryLog).all({ broadcast_id: bc.id });
    assert.deepEqual(Object.fromEntries(rows.map((l) => [l.user_id, [l.status, l.to]])), {
      [a.userId]: ['no_device', null],
      [b.userId]: ['sent', real],
    });
    const pushed = (app.deps.channel as MockChannel).sent
      .filter((m) => m.transport === 'push' && m.message.data['broadcast_id'] === bc.id)
      .map((m) => m.to);
    assert.deepEqual(pushed, [real]);
  });

  it('audience previews do not count placeholders as devices (Sakuna audience-count, S04 coverage)', async () => {
    const { a, b } = await twoResidents();
    for (let i = 0; i < 3; i++) await leftover(a.userId);
    assert.equal((await register(b.h, `synthetic-fcm-${randomUUID()}`, 'android')).statusCode, 201);
    await leftover(b.userId);
    const count = await call('GET', '/staff/advisories/audience-count?level=info&barangays=Bonbon', sa);
    assert.equal(count.statusCode, 200, count.body);
    assert.deepEqual(
      { residents: count.json().residents, push_recipients: count.json().push_recipients, devices: count.json().devices },
      { residents: 2, push_recipients: 2, devices: 1 },
    );

    // S04: Perlita is the fixture community's only member; a placeholder alone leaves her without a device.
    const f = await alertFixture(app, sa);
    const perlita = bearer(await signIn(app, PERLITA));
    const coverage = async () =>
      (await call('GET', `${'/staff/alert-advisories/' + f.bundle.advisory.id}/audience`, sa)).json().communities[0];
    assert.equal((await coverage()).missing_device, 1);
    assert.equal((await register(perlita, placeholder())).statusCode, 201);
    assert.equal((await coverage()).missing_device, 1, 'a placeholder is not a phone');
    assert.equal((await register(perlita, `synthetic-fcm-${randomUUID()}`, 'android')).statusCode, 201);
    assert.equal((await coverage()).missing_device, 0);
  });
});
