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
import { dispatchDeliveries, WRITE_ATTEMPTS_JOB, writeAttemptsPage, type AttemptsPage } from '../../src/modules/alerts/delivery.ts';
import { publishNoticesPage, type NoticePage } from '../../src/modules/alerts/push.ts';
import type { AlertTransport } from '../../src/ports/alerts.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { alertFixture } from '../alert-fixtures.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller } from '../request-helpers.ts';

/** Counts what each number was sent, and whose messages went in which order. */
class Counting extends LocalSandboxAlertTransport {
  readonly sent = new Map<string, number>();
  readonly order: string[] = [];
  constructor(readonly smsPace?: { calls: number; seconds: number }) {
    super(Buffer.alloc(32, 91));
  }
  override async send(input: Parameters<AlertTransport['send']>[0]): ReturnType<AlertTransport['send']> {
    const who = `${input.channel}:${input.to ?? input.user_id}`;
    this.sent.set(who, (this.sent.get(who) ?? 0) + 1);
    this.order.push(input.advisory_id);
    return super.send(input);
  }
  get calls() {
    return this.order.length;
  }
  /** The most messages one number (or phone) was sent. */
  get most() {
    return Math.max(0, ...this.sent.values());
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
  /** The jobs that write a send's attempts after its first 200, with what each writes. */
  const pages = async () =>
    (await app.deps.store.repo(C.jobs).find({ where: { name: WRITE_ATTEMPTS_JOB } })).map((j) => ({
      id: j.id,
      page: j.payload as unknown as AttemptsPage,
    }));
  /** Lets `n` of the provider's 10-second windows go by, sending in each. */
  const windows = async (n: number) => {
    for (let i = 0; i < n; i++) {
      await app.deps.background.drain();
      clock.advance(10_000);
    }
  };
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
    const queued = r.json().queued_count;
    assert.ok(queued >= 620);
    assert.equal(r.json().over_daily_limit_count, 0, 'the sandbox has no daily limit');
    // It is written 200 at a time, so other saves go in between; the reply names those of the first lot only.
    const attempts = () => app.deps.store.repo(C.alertDeliveries).count({ advisory_id: id });
    assert.equal(await attempts(), 200);
    assert.ok(r.json().deliveries.length > 0 && r.json().deliveries.length <= 200);
    const rest = await pages();
    assert.ok(rest.length >= 3 && rest.every((x) => x.page.planned.length <= 200));
    // The same command again answers the same and queues nothing more.
    const replayed = await send(f.path, f.bundle.advisory.version, ['sms'], key);
    assert.deepEqual(replayed.json(), r.json());
    assert.equal((await pages()).length, rest.length);
    assert.equal(await app.deps.store.repo(C.jobs).count({ name: 'alert.dispatch' }), 1);
    // A reply saved before the counts named every attempt: they are counted when it is given again.
    const commands = app.deps.store.repo(C.alertCommands);
    const saved = (await commands.findOne({ client_uuid: key }))!;
    const { queued_count: _q, over_daily_limit_count: _o, ...before } = saved.result as Record<string, unknown>;
    await commands.update(saved.id, { result: before });
    const old = (await send(f.path, f.bundle.advisory.version, ['sms'], key)).json();
    assert.deepEqual([old.queued_count, old.over_daily_limit_count], [r.json().deliveries.length, 0]);
    // One was interrupted after it was claimed: its outcome is unknown, so it is not texted again.
    const lost = r.json().deliveries[0];
    await app.deps.store.repo(C.alertDeliveries).update(lost.id, { state: 'sending' });
    await Promise.all([dispatchDeliveries(app.deps), dispatchDeliveries(app.deps)]);
    await app.deps.background.drain();
    assert.equal(transport.calls, queued - 1);
    assert.equal(transport.most, 1, 'nobody is texted twice');
    assert.equal((await states(id))['provider_accepted'], queued - 1);
    const all = await attempts();
    for (const x of rest) await writeAttemptsPage(app.deps, x.page, x.id);
    assert.equal(await attempts(), all, 'a lot written again writes nothing');
    // The push goes to those with a phone, though the advisory now has more than 1,000 attempts.
    const push = await send(f.path, r.json().advisory_version, ['push']);
    assert.equal(push.statusCode, 200, push.body);
    assert.ok(push.json().queued_count >= 450);
    await app.deps.background.drain();
    assert.equal(transport.calls, queued - 1 + push.json().queued_count);
    assert.ok((await app.deps.store.repo(C.alertDeliveries).count({ advisory_id: id })) > 1000);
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
    const queued = r.json().queued_count;
    for (const x of await pages()) await writeAttemptsPage(app.deps, x.page, x.id);
    await dispatchDeliveries(app.deps);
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
    const { provider_accepted, cancelled, ...others } = await states(f.bundle.advisory.id);
    assert.deepEqual([provider_accepted, others], [100, {}]);
    assert.ok(cancelled! >= queued - 100);
    // They stay cancelled: the advisory can't be sent again.
    const again = await send(f.path, w.json().advisory.version, ['sms']);
    assert.deepEqual([again.statusCode, again.json().error.code], [409, 'ADVISORY_SEND_NOT_CURRENT']);
  });

  it('a withdrawal before all the attempts are written writes no more of them', async () => {
    await town(450);
    const transport = new Counting();
    app.deps.alertTransport = transport;
    const f = await alertFixture(app, sa, 'Published', true);
    const r = await send(f.path, f.bundle.advisory.version, ['sms']);
    const w = await call('POST', f.path + '/withdraw', sa, {
      client_uuid: randomUUID(),
      expected_version: r.json().advisory_version,
      reason: 'Synthetic withdrawal',
    });
    assert.equal(w.statusCode, 200, w.body);
    await app.deps.background.drain();
    assert.equal(transport.calls, 0);
    assert.deepEqual(await states(f.bundle.advisory.id), { cancelled: 200 });
  });

  it("keeps to the provider's rate, and to the daily cap: what did not go is counted for the sender", async () => {
    await town(60);
    const transport = new Counting({ calls: 17, seconds: 10 });
    app.deps.alertTransport = transport;
    const f = await alertFixture(app, sa, 'Published', true);
    const r = await send(f.path, f.bundle.advisory.version, ['sms']);
    const queued = r.json().queued_count;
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
    assert.ok(notices[0]!.detail.includes(`40 of ${queued} went through. ${queued - 40} stopped at the day's SMS limit`));
  });

  // Second reader, 25 Dec 2026: one limit for all, first come first served, so "evacuate now" waited behind a general warning.
  it('sends a danger-level advisory before the others that wait, and those the oldest first', async () => {
    await town(40);
    const transport = new Counting({ calls: 17, seconds: 10 });
    app.deps.alertTransport = transport;
    const sent: string[] = [];
    const publishAndSend = async (level: 'warning' | 'danger') => {
      const f = await alertFixture(app, sa, 'Published', true, { level });
      const r = await send(f.path, f.bundle.advisory.version, ['sms']);
      assert.equal(r.statusCode, 200, r.body);
      sent.push(f.bundle.advisory.id);
      clock.advance(1_000);
      return r.json().queued_count as number;
    };
    let queued = await publishAndSend('warning');
    await app.deps.background.drain();
    assert.equal(transport.calls, 17);
    queued += await publishAndSend('warning');
    queued += await publishAndSend('danger');
    await windows(12);
    assert.equal(transport.calls, queued);
    const turns = transport.order.filter((id, i, all) => id !== all[i - 1]);
    const [oldest, newer, urgent] = sent;
    assert.deepEqual(turns, [oldest, urgent, oldest, newer]);
  });

  it('a new send takes up the texts cancelled when the first sender lost access, and nobody is texted twice', async () => {
    await town(40);
    const accounts = app.deps.store.repo(C.residentAccounts);
    const [one, two] = [(await accounts.findOne({ resident_no: 'TOWN-3' }))!, (await accounts.findOne({ resident_no: 'TOWN-30' }))!];
    await accounts.update(two.id, { mobile: one.mobile });
    const transport = new Counting({ calls: 17, seconds: 10 });
    app.deps.alertTransport = transport;
    const f = await alertFixture(app, sa, 'Published', true);
    const id = f.bundle.advisory.id;
    const allow = (...actions: string[]) =>
      f.request('PUT', '/staff/users/viewer/grants', {
        scope: 'lgu',
        tabs: { sakuna: { subs: ['advisories-and-alerts'], items: { 'Advisories & alerts': actions } } },
      });
    await allow('View', 'Send advisory');
    await f.request('PUT', '/staff/alert-office-access/viewer', { expected_version: 0, office_ids: [f.office.id] });
    const viewer = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    const first = await call('POST', f.path + '/send', viewer, {
      client_uuid: randomUUID(),
      expected_version: f.bundle.advisory.version,
      channels: ['sms'],
    });
    assert.equal(first.statusCode, 200, first.body);
    const { queued_count: queued, skipped } = first.json();
    const shared = skipped.shared_phone as number;
    assert.ok(shared >= 1);
    await windows(1);
    await allow('View');
    await windows(2);
    assert.equal(transport.calls, 17);
    assert.deepEqual(await states(id), { provider_accepted: 17, cancelled: queued - 17 + shared });

    const again = await send(f.path, first.json().advisory_version, ['sms']);
    assert.equal(again.statusCode, 200, again.body);
    assert.equal(again.json().queued_count, queued - 17);
    assert.deepEqual(again.json().skipped, { ...skipped, already_has_attempt: 17 });
    await windows(6);
    assert.equal(transport.calls, queued);
    assert.equal(transport.most, 1, 'nobody is texted twice');
    assert.deepEqual(await states(id), { provider_accepted: queued, cancelled: shared });
  });

  it("says before and after a send what the day's limit stops, and one send the next day takes all of it up", async () => {
    await town(60);
    const transport = new Counting();
    Object.defineProperty(transport, 'smsPolicy', { value: { maxParts: 3, dailyPartCap: 40 } });
    app.deps.alertTransport = transport;
    const expires_at = new Date(clock.now().getTime() + 3 * 86_400_000).toISOString();
    const f = await alertFixture(app, sa, 'Published', true, { expires_at });
    const needs = async (path = f.path) => {
      const r = await call('GET', path + '/audience', sa);
      assert.equal(r.statusCode, 200, r.body);
      return r.json().sms as { texts_needed: number; texts_left_today: number; daily_limit: number; parts_per_text: number };
    };
    const { texts_needed: town60, ...limits } = await needs();
    assert.ok(town60 > 60 && town60 <= 80, `${town60} texts`);
    assert.deepEqual(limits, { texts_left_today: 40, daily_limit: 40, parts_per_text: 1 });
    // A text of two parts takes two of the day's credits, so half as many go.
    const long = await alertFixture(app, sa, 'Draft', true, { sms_text: 'a'.repeat(200) });
    assert.deepEqual(await needs(long.path), { texts_needed: town60, texts_left_today: 20, daily_limit: 20, parts_per_text: 2 });

    const r = await send(f.path, f.bundle.advisory.version, ['sms']);
    assert.deepEqual([r.json().queued_count, r.json().over_daily_limit_count], [town60, town60 - 40]);
    // What waits is taken off what is left, except for a danger-level advisory, which goes before it.
    assert.deepEqual(await needs(), { texts_needed: 0, texts_left_today: 0, daily_limit: 40, parts_per_text: 1 });
    const urgent = await alertFixture(app, sa, 'Draft', true, { level: 'danger' });
    assert.equal((await needs(urgent.path)).texts_left_today, 40);
    await app.deps.background.drain();
    assert.deepEqual(await states(f.bundle.advisory.id), { provider_accepted: 40, failed: town60 - 40 });
    assert.deepEqual(await needs(), { texts_needed: town60 - 40, texts_left_today: 0, daily_limit: 40, parts_per_text: 1 });

    clock.advance(86_400_000);
    sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
    assert.equal((await needs()).texts_left_today, 40);
    const rest = await send(f.path, r.json().advisory_version, ['sms']);
    assert.equal(rest.statusCode, 200, rest.body);
    assert.deepEqual([rest.json().queued_count, rest.json().over_daily_limit_count], [town60 - 40, 0]);
    await app.deps.background.drain();
    assert.deepEqual(await states(f.bundle.advisory.id), { provider_accepted: town60 });
    assert.equal(transport.most, 1, 'nobody is texted twice');
  });

  it('texts left waiting by a job that failed for good go out within a minute, and one that can not be sent holds up no other', async () => {
    await town(5);
    const transport = new Counting();
    Object.defineProperty(transport, 'smsPolicy', { value: { maxParts: 3, dailyPartCap: 500 } });
    app.deps.alertTransport = transport;
    const broken = await alertFixture(app, sa, 'Published', true, { level: 'danger' });
    const fine = await alertFixture(app, sa, 'Published', true);
    const waiting = (await send(broken.path, broken.bundle.advisory.version, ['sms'])).json().queued_count;
    const queued = (await send(fine.path, fine.bundle.advisory.version, ['sms'])).json().queued_count;
    const { advisory } = broken.bundle;
    await app.deps.store.repo(C.alertAdvisories).update(advisory.id, { content: { ...advisory.content, sms_text: null } } as never);
    const jobs = app.deps.store.repo(C.jobs);
    for (const job of await jobs.find({ where: { name: 'alert.dispatch' } })) await jobs.update(job.id, { status: 'dead' });
    await app.deps.background.drain();
    assert.equal(transport.calls, 0);
    clock.advance(60_000);
    await app.deps.background.drain();
    assert.deepEqual(await states(fine.bundle.advisory.id), { provider_accepted: queued });
    assert.deepEqual(await states(advisory.id), { queued: waiting });
  });
});
