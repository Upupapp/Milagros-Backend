/**
 * An advisory reaches everyone it is addressed to, whatever the size of the town. Every read of an advisory used to be
 * refused past 5,000 registered accounts, and a send past 500 messages (or 1,000 in the advisory's life). The residents
 * are inserted straight into the store, just past each old limit.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { LocalSandboxAlertTransport } from '../../src/adapters/alerts/local-sandbox.ts';
import { C } from '../../src/data/collections.ts';
import { dispatchDeliveries } from '../../src/modules/alerts/delivery.ts';
import { publishNoticesPage, type NoticePage } from '../../src/modules/alerts/push.ts';
import type { AlertTransport } from '../../src/ports/alerts.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { alertFixture } from '../alert-fixtures.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller } from '../request-helpers.ts';

/** Counts what each number was sent, and does `during` before each answer. */
class Counting extends LocalSandboxAlertTransport {
  readonly sent = new Map<string, number>();
  during: () => Promise<void> = async () => {};
  constructor(readonly smsPace?: { calls: number; seconds: number }) {
    super(Buffer.alloc(32, 91));
  }
  override async send(input: Parameters<AlertTransport['send']>[0]): ReturnType<AlertTransport['send']> {
    const who = `${input.channel}:${input.to ?? input.user_id}`;
    this.sent.set(who, (this.sent.get(who) ?? 0) + 1);
    await this.during();
    return super.send(input);
  }
  get calls() {
    return [...this.sent.values()].reduce((n, x) => n + x, 0);
  }
}

describe('an advisory for the whole town', () => {
  let app: FastifyInstance;
  let sa: Record<string, string>;
  let clock: ManualClock;
  let call: ReturnType<typeof caller>;
  beforeEach(async () => {
    clock = new ManualClock('2026-12-24T12:00:00.000Z');
    app = await buildDemoApp({}, { clock });
    sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
    call = caller(app);
  });
  afterEach(() => app.close());

  /** `n` more synthetic residents, each with an account and a phone number of their own; `phones` of them have the app's push. */
  async function town(n: number, phones = 0) {
    const barangays = await app.deps.store.repo(C.barangays).find({});
    await app.deps.store.run(async (tx) => {
      const users = await tx.repo(C.users).insertMany(
        Array.from({ length: n }, (_, i) => ({
          auth_uid: `town-${i}`,
          kind: 'citizen' as const,
          email: null,
          mobile: null,
          display_name: `Synthetic resident ${i}`,
          person_id: null,
          disabled_at: null,
          token_version: 0,
          demo: true,
        })),
      );
      await tx.repo(C.residentAccounts).insertMany(
        users.map((u, i) => ({
          user_id: u.id,
          resident_no: `TOWN-${i}`,
          first_name: 'Synthetic',
          middle_name: null,
          last_name: `Resident ${i}`,
          suffix: null,
          birthdate: null,
          sex: null,
          email: null,
          mobile: '0999' + String(i).padStart(7, '0'),
          barangay: barangays[i % barangays.length]!.name,
          barangay_id: barangays[i % barangays.length]!.id,
          purok: null,
          address: null,
          civil_status: null,
          occupation: null,
          status: 'Unverified',
          profile_completeness: 0,
          blocked: false,
          terms_accepted_at: null,
          demo_scenario: null,
        })),
      );
      await tx.repo(C.devices).insertMany(
        users.slice(0, phones).map(
          (u, i) =>
            ({
              user_id: u.id,
              push_token: `town-phone-${i}`,
              platform: 'android',
              app_version: null,
            }) as never,
        ),
      );
    });
  }
  const send = (path: string, version: number, channels: string[], client_uuid = randomUUID()) =>
    call('POST', path + '/send', sa, { client_uuid, expected_version: version, channels });
  const states = (id: string) => app.deps.store.repo(C.alertDeliveries).countBy('state', { where: { advisory_id: id } });

  it('is published past 5,000 accounts: everyone gets one notice, and a page that runs again writes nothing twice', async () => {
    await town(5001);
    const f = await alertFixture(app, sa, 'Published', true);
    const { advisory, audience } = f.bundle;
    const reached = audience.known_registered_eligible;
    assert.ok(reached > 5001, 'the synthetic residents and the demo ones');
    assert.equal(advisory.publication.recipient_count, reached);
    assert.equal(await app.deps.store.repo(C.alertRecipients).count({ advisory_id: advisory.id }), reached);
    const notices = () => app.deps.store.repo(C.notifications).find({ where: { dedupe_key: `alert:${advisory.id}:1` } });
    assert.equal((await notices()).length, 200, 'the first ones with the publication, the rest queued');
    await app.deps.background.drain();
    const told = await notices();
    assert.equal(told.length, reached);
    assert.equal(new Set(told.map((n) => n.user_id)).size, reached);
    const pages = await app.deps.store.repo(C.jobs).find({ where: { name: 'alert.notices.publish' } });
    assert.equal(pages.length, Math.ceil(reached / 200) - 1);
    await publishNoticesPage(app.deps, pages[0]!.payload as unknown as NoticePage);
    assert.equal((await notices()).length, reached);
    // Reading it, as every resident's app does, does not depend on how many people are registered.
    const guest = await call('GET', `/public/alert-advisories/${advisory.id}`);
    assert.equal(guest.statusCode, 200, guest.body);
    assert.equal(guest.json().state, 'current');
    const staff = await call('GET', f.path, sa);
    assert.equal(staff.json().approval_current, true);
  });

  it('stops telling people when it is withdrawn before everyone was told', async () => {
    await town(500);
    const f = await alertFixture(app, sa, 'Published', true);
    const r = await call('POST', f.path + '/withdraw', sa, {
      client_uuid: randomUUID(),
      expected_version: f.bundle.advisory.version,
      reason: 'Synthetic withdrawal',
    });
    assert.equal(r.statusCode, 200, r.body);
    await app.deps.background.drain();
    const rows = await app.deps.store.repo(C.notifications).find({ where: { dedupe_key: `alert:${f.bundle.advisory.id}:1` } });
    assert.equal(rows.length, 200);
    assert.ok(rows.every((n) => n.title.startsWith('Withdrawn: ')));
  });

  it('texts everyone once, past 500 messages and past 1,000 in its life, whoever else runs the job', async () => {
    await town(620, 450);
    const transport = new Counting();
    app.deps.alertTransport = transport;
    const f = await alertFixture(app, sa, 'Published', true);
    const id = f.bundle.advisory.id;
    const key = randomUUID();
    const r = await send(f.path, f.bundle.advisory.version, ['sms'], key);
    assert.equal(r.statusCode, 200, r.body);
    const queued = r.json().deliveries.length;
    assert.ok(queued >= 620);
    assert.equal(new Set(r.json().deliveries.map((d: { user_id: string }) => d.user_id)).size, queued);
    // The same command again answers the same and queues nothing more.
    const replayed = await send(f.path, f.bundle.advisory.version, ['sms'], key);
    assert.equal(replayed.json().deliveries.length, queued);
    assert.equal(await app.deps.store.repo(C.jobs).count({ name: 'alert.dispatch' }), 1);
    // One was interrupted after it was claimed: its outcome is unknown, so it is not texted again.
    const lost = r.json().deliveries[0];
    await app.deps.store.repo(C.alertDeliveries).update(lost.id, { state: 'sending' });
    await Promise.all([dispatchDeliveries(app.deps, id), dispatchDeliveries(app.deps, id)]);
    await app.deps.background.drain();
    const numbers = [...transport.sent].filter(([who]) => who.startsWith('sms:0999'));
    assert.equal(transport.calls, queued - 1);
    assert.ok(
      numbers.every(([, n]) => n === 1),
      'nobody is texted twice',
    );
    const accepted = (await states(id))['provider_accepted'];
    assert.equal(accepted, queued - 1);
    // The push goes to those with a phone, though the advisory now has more than 1,000 attempts.
    const push = await send(f.path, r.json().advisory_version, ['push']);
    assert.equal(push.statusCode, 200, push.body);
    assert.ok(push.json().deliveries.length >= 450);
    assert.ok((await app.deps.store.repo(C.alertDeliveries).count({ advisory_id: id })) > 1000);
    await app.deps.background.drain();
    assert.equal(transport.calls, queued - 1 + push.json().deliveries.length);
    // A send after that finds everyone already sent.
    const again = await send(f.path, push.json().advisory_version, ['sms', 'push']);
    assert.equal(again.statusCode, 409, again.body);
    assert.equal(again.json().error.code, 'ADVISORY_NO_NEW_ELIGIBLE_ATTEMPTS');
  });

  it('a withdrawal while it is being sent stops the rest, however many were waiting', async () => {
    await town(650);
    const transport = new Counting();
    app.deps.alertTransport = transport;
    const f = await alertFixture(app, sa, 'Published', true);
    const r = await send(f.path, f.bundle.advisory.version, ['sms']);
    const queued = r.json().deliveries.length;
    await dispatchDeliveries(app.deps, f.bundle.advisory.id);
    assert.equal(transport.calls, 100);
    const w = await call('POST', f.path + '/withdraw', sa, {
      client_uuid: randomUUID(),
      expected_version: r.json().advisory_version,
      reason: 'Synthetic withdrawal',
    });
    assert.equal(w.statusCode, 200, w.body);
    assert.equal((await states(f.bundle.advisory.id))['cancelled'], 500, 'the first ones with the withdrawal');
    await app.deps.background.drain();
    assert.equal(transport.calls, 100);
    assert.deepEqual(await states(f.bundle.advisory.id), { provider_accepted: 100, cancelled: queued - 100 });
  });

  it("keeps to the provider's rate, and to the daily cap: what did not go is counted for the sender", async () => {
    await town(60);
    const transport = new Counting({ calls: 17, seconds: 10 });
    app.deps.alertTransport = transport;
    const f = await alertFixture(app, sa, 'Published', true);
    const r = await send(f.path, f.bundle.advisory.version, ['sms']);
    const queued = r.json().deliveries.length;
    await app.deps.background.drain();
    assert.equal(transport.calls, 17);
    clock.advance(9_000);
    await app.deps.background.drain();
    assert.equal(transport.calls, 17, 'the window is still open');
    clock.advance(1_000);
    await app.deps.background.drain();
    assert.equal(transport.calls, 34);
    // The day's credits run out at 40: the others fail, can be retried, and take no place in the window.
    Object.defineProperty(transport, 'smsPolicy', { value: { maxParts: 3, dailyPartCap: 6 } });
    clock.advance(10_000);
    await app.deps.background.drain();
    assert.equal(transport.calls, 40);
    assert.deepEqual(await states(f.bundle.advisory.id), { provider_accepted: 40, failed: queued - 40 });
    const notices = (await app.deps.store.repo(C.staffNotices).find({ where: { category: 'advisories' } })).filter((n) =>
      n.title.includes('could not be delivered'),
    );
    assert.equal(notices.length, 1);
    assert.equal(notices[0]!.title, `${queued - 40} messages could not be delivered`);
    assert.ok(notices[0]!.detail.includes(`40 of ${queued} went through`));
  });
});
