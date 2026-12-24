// P1-MDR-03 (IG-41): S04 advisory publish goes through the Notifier only when the advisory_push switch is on.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C, type AlertRow, type NotificationRow } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { MockChannel } from '../../src/adapters/notify/mock.ts';
import type { OutboundMessage, SendResult } from '../../src/ports/notify.ts';
import { PUSH_BODY_BYTES, pushBody } from '../../src/modules/notifications/notifier.ts';
import { RETIRE_NOTICES_JOB, queueRetireNotices, retiredNotice } from '../../src/modules/alerts/push.ts';
import { FANOUT_CHUNK } from '../../src/modules/notifications/service.ts';
import {
  ADVISORY_PUSH_SETTING,
  advisoryPushEnabled,
  advisoryRoute,
  dangerAdvisoryRoute,
  noticePublished,
  setAdvisoryPush,
} from '../../src/modules/alerts/push.ts';
import { spawnSync } from 'node:child_process';
import { bearer, buildDemoApp, NICANOR, PERLITA, signIn } from '../helpers.ts';
import { alertFixture } from '../alert-fixtures.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';

/** Fails the first send to each listed token once (a provider hiccup), then behaves like MockChannel. */
class FlakyChannel extends MockChannel {
  readonly flaky = new Set<string>();
  override async send(msg: OutboundMessage): Promise<SendResult> {
    if (this.flaky.delete(msg.to)) throw new Error('synthetic provider hiccup');
    return super.send(msg);
  }
}

/** The row S04 publish wrote before P1-MDR-03 (service.ts:98 at 86006ba), field for field. */
function preChangeRow(
  a: Pick<AlertRow, 'id' | 'content_revision'> & { content: { level: 'info' | 'warning' | 'danger'; title: string; body: string } },
  userId: string,
) {
  const key = `alert:${a.id}:${a.content_revision}`;
  return {
    user_id: userId,
    category: 'advisories',
    kind: 'alert.published',
    level: a.content.level === 'danger' ? 'urgent' : a.content.level,
    title: a.content.title,
    body: a.content.body,
    deep_link: `milagros://advisories/${a.id}`,
    data: { advisory_id: a.id, content_revision: String(a.content_revision), contract: 'S04-1' },
    event_id: null,
    dedupe_key: key,
    read_at: null,
  };
}
const BASE = ['id', 'version', 'created_at', 'updated_at'];
function stripped(row: NotificationRow) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) if (!BASE.includes(k)) out[k] = v;
  return out;
}

describe('P1-MDR-03 S04 advisory push through the Notifier', () => {
  let app: FastifyInstance;
  let sa: Record<string, string>;
  let clock: ManualClock;
  let channel: FlakyChannel;
  let notifyCalls: number;
  // 2026-10-15T00:00Z is 08:00 in Manila.
  beforeEach(async () => {
    clock = new ManualClock('2026-10-15T00:00:00.000Z');
    channel = new FlakyChannel();
    app = await buildDemoApp({}, { clock, channel });
    sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
    notifyCalls = 0;
    const original = app.deps.notifier.notify.bind(app.deps.notifier);
    app.deps.notifier.notify = async (tx, input, pushes) => {
      notifyCalls++;
      return original(tx, input, pushes);
    };
  });
  afterEach(() => app.close());

  const notices = async (id: string) =>
    (await app.deps.store.repo(C.notifications).all({ kind: 'alert.published' })).filter((n) => n.data['advisory_id'] === id);
  const pushJobs = async () => (await app.deps.store.repo(C.jobs).all({})).filter((j) => j.name === 'notify.push');
  const logFor = async (ids: string[]) =>
    (await app.deps.store.repo(C.deliveryLog).all({})).filter((d) => d.notification_id !== null && ids.includes(d.notification_id));
  async function resident(email: string, setup: { token?: string; prefs?: unknown } = {}) {
    const h = bearer(await signIn(app, email));
    const account = (await app.deps.store.repo(C.residentAccounts).findOne({ email }))!;
    if (setup.token) {
      const r = await app.inject({
        method: 'POST',
        url: '/api/v1/devices',
        headers: h,
        payload: { push_token: setup.token, platform: 'web' },
      });
      assert.equal(r.statusCode, 201, r.body);
    }
    if (setup.prefs) {
      const r = await app.inject({
        method: 'PUT',
        url: '/api/v1/citizen/notification-preferences',
        headers: h,
        payload: setup.prefs as object,
      });
      assert.equal(r.statusCode, 200, r.body);
    }
    return { h, userId: account.user_id! };
  }
  async function publish(f: Awaited<ReturnType<typeof alertFixture>>, uuid = randomUUID()) {
    const body = { client_uuid: uuid, expected_version: f.bundle.advisory.version, reason: 'Synthetic explicitly published exercise' };
    const r = await app.inject({ method: 'POST', url: '/api/v1' + f.path + '/publish', headers: sa, payload: body });
    assert.equal(r.statusCode, 200, r.body);
    return { bundle: r.json(), body };
  }

  it('is off by default: publish writes the pre-change inbox row and nothing reaches the Notifier or a device', async () => {
    assert.equal(await app.deps.store.run((tx) => advisoryPushEnabled(tx)), false);
    assert.equal(await app.deps.store.repo(C.systemSettings).findOne({ key: ADVISORY_PUSH_SETTING }), null);
    const perlita = await resident(PERLITA, { token: 'synthetic-off-' + randomUUID() });
    const f = await alertFixture(app, sa, 'Approved', true);
    const jobsBefore = (await pushJobs()).length;
    const { bundle } = await publish(f);
    assert.equal(bundle.advisory.state, 'Published');
    const rows = await notices(bundle.advisory.id);
    assert.ok(rows.length >= 1);
    const mine = rows.find((n) => n.user_id === perlita.userId)!;
    assert.deepEqual(stripped(mine), preChangeRow(bundle.advisory, perlita.userId));
    for (const n of rows) assert.deepEqual(stripped(n), preChangeRow(bundle.advisory, n.user_id));
    assert.equal(notifyCalls, 0);
    assert.equal((await pushJobs()).length, jobsBefore);
    await app.deps.jobs.runDue();
    assert.equal(channel.sent.length, 0);
    assert.equal((await logFor(rows.map((n) => n.id))).length, 0);
    // The app still opens it (IG-12 contract) and the feed still lists it.
    const opened = await app.inject({ method: 'GET', url: '/api/v1/citizen/alert-notifications/' + mine.id, headers: perlita.h });
    assert.equal(opened.statusCode, 200, opened.body);
    assert.equal(opened.json().state, 'current');
  });

  it('pushes once per eligible resident device when on, and applies the advisories channel, mutes and quiet hours', async () => {
    await app.deps.store.run((tx) => setAdvisoryPush(tx, true));
    const perlitaToken = 'synthetic-perlita-' + randomUUID(),
      nicanorToken = 'synthetic-nicanor-' + randomUUID(),
      lizaToken = 'synthetic-liza-' + randomUUID();
    const perlita = await resident(PERLITA, { token: perlitaToken });
    const nicanor = await resident(NICANOR, { token: nicanorToken, prefs: { channels: { general_advisories: false } } });
    const liza = await resident('liza.manalo@example.com', {
      token: lizaToken,
      prefs: { quiet_hours: { enabled: true, start: '07:00', end: '09:00' } },
    });
    const f = await alertFixture(app, sa, 'Approved', true);
    const { bundle } = await publish(f);
    const rows = await notices(bundle.advisory.id);
    // The inbox row is unchanged by the switch, for every eligible resident, muted or not.
    for (const n of rows) assert.deepEqual(stripped(n), preChangeRow(bundle.advisory, n.user_id));
    assert.equal(notifyCalls, rows.length);
    // One job pushes to them all (second reader, 25 Dec 2026: there was one for each resident).
    const jobs = await pushJobs();
    assert.deepEqual(
      jobs.map((j) => (j.payload['pushes'] as { notification_id: string }[]).map((p) => p.notification_id).sort()),
      [rows.map((n) => n.id).sort()],
    );
    await app.deps.jobs.runDue();
    const sentTo = channel.sent.map((m) => m.to).sort();
    assert.deepEqual(sentTo, [lizaToken, perlitaToken].sort());
    const log = await logFor(rows.map((n) => n.id));
    const byUser = (u: string) => log.filter((d) => d.user_id === u).map((d) => d.status);
    assert.deepEqual(byUser(perlita.userId), ['sent']);
    assert.deepEqual(byUser(nicanor.userId), ['muted']);
    assert.deepEqual(byUser(liza.userId), ['sent']);
    for (const n of rows)
      if (![perlita.userId, nicanor.userId, liza.userId].includes(n.user_id)) assert.deepEqual(byUser(n.user_id), ['no_device']);
    const loud = channel.sent.find((m) => m.to === perlitaToken)!,
      quiet = channel.sent.find((m) => m.to === lizaToken)!;
    assert.ok(loud.transport === 'push' && quiet.transport === 'push');
    // General advisories channel (warning level), not the emergency one; quiet hours deliver silently.
    assert.equal(loud.message.android.notification.channel_id, 'advisories');
    assert.equal(loud.message.data['contract'], 'S04-1');
    assert.equal(loud.message.data['kind'], 'alert.published');
    assert.equal(loud.message.apns.payload.aps.sound, 'default');
    assert.equal(loud.message.apns.payload.aps['interruption-level'], undefined);
    // BE-04: the push carries the advisory's own title and body.
    assert.equal(loud.message.notification.title, bundle.advisory.content.title);
    assert.equal(loud.message.notification.body, bundle.advisory.content.body);
    assert.equal(quiet.message.data['quiet'], 'true');
    assert.equal(quiet.message.apns.payload.aps.sound, undefined);
    assert.equal(quiet.message.android.notification.default_sound, false);
    // The tap target is the same S04 notice the app already opens.
    const mine = rows.find((n) => n.user_id === perlita.userId)!;
    assert.equal(loud.message.data['notification_id'], mine.id);
    const opened = await app.inject({ method: 'GET', url: '/api/v1/citizen/alert-notifications/' + mine.id, headers: perlita.h });
    assert.equal(opened.statusCode, 200, opened.body);
  });

  it('pushes danger advisories as Emergency (Q-06 owner ruling, 12 Nov 2026), and a paused template holds only non-danger pushes', async () => {
    await app.deps.store.run((tx) => setAdvisoryPush(tx, true));
    assert.equal(dangerAdvisoryRoute(), 'notifier');
    const perlita = await resident(PERLITA, {
      token: 'synthetic-danger-' + randomUUID(),
      prefs: { channels: { general_advisories: false }, quiet_hours: { enabled: true, start: '07:00', end: '09:00' } },
    });
    const danger = await alertFixture(app, sa, 'Approved', true, { level: 'danger' });
    const d = (await publish(danger)).bundle;
    const dangerRows = await notices(d.advisory.id);
    const mine = dangerRows.find((n) => n.user_id === perlita.userId)!;
    assert.deepEqual(stripped(mine), preChangeRow(d.advisory, perlita.userId));
    assert.equal(mine.level, 'urgent');
    // Emergency: it reaches a resident who muted general advisories, and rings through her quiet hours.
    assert.equal(notifyCalls, dangerRows.length);
    await app.deps.jobs.runDue();
    const loud = channel.sent.find((m) => m.transport === 'push' && m.message.data['notification_id'] === mine.id);
    assert.ok(loud && loud.transport === 'push', 'the danger advisory is pushed');
    assert.equal(loud.message.android.notification.channel_id, 'emergency');
    assert.equal(loud.message.apns.payload.aps.sound, 'default');
    assert.equal(loud.message.apns.payload.aps['interruption-level'], 'time-sensitive');
    assert.equal(loud.message.data['quiet'], undefined);
    assert.equal(loud.message.notification.title, d.advisory.content.title);
    assert.equal(loud.message.notification.body, d.advisory.content.body);
    const sentBefore = channel.sent.length;
    notifyCalls = 0;
    const paused = await app.inject({
      method: 'PATCH',
      url: '/api/v1/staff/notification-templates/advisory.published',
      headers: sa,
      payload: { status: 'Paused' },
    });
    assert.equal(paused.statusCode, 200, paused.body);
    const info = await alertFixture(app, sa, 'Approved', true, { level: 'info' });
    const i = (await publish(info)).bundle;
    const infoRows = await notices(i.advisory.id);
    assert.ok(infoRows.length >= 1);
    assert.equal(notifyCalls, 0);
    await app.deps.jobs.runDue();
    assert.equal(channel.sent.length, sentBefore);
    // Paused template: one delivery-log row per notice, as the Notifier logs a paused template (a muted resident stays muted).
    const held = await logFor(infoRows.map((n) => n.id));
    assert.equal(held.length, infoRows.length);
    for (const d of held) {
      assert.equal(d.status, d.user_id === perlita.userId ? 'muted' : 'paused');
      assert.deepEqual([d.transport, d.device_id, d.to, d.payload, d.error, d.provider], ['push', null, null, null, null, 'mock']);
      assert.ok(d.barangay);
    }
    for (const n of infoRows) assert.deepEqual(stripped(n), preChangeRow(i.advisory, n.user_id));
    // With the switch off a paused template logs nothing: there is no push to hold.
    await app.deps.store.run((tx) => setAdvisoryPush(tx, false));
    const off = (await publish(await alertFixture(app, sa, 'Approved', true, { level: 'info' }))).bundle;
    const offRows = await notices(off.advisory.id);
    assert.ok(offRows.length >= 1);
    assert.equal((await logFor(offRows.map((n) => n.id))).length, 0);
    const sample = { id: 'x', content_revision: 1, content: { level: 'danger' } } as unknown as AlertRow;
    assert.deepEqual(advisoryRoute(sample, false, false), { route: 'inbox_only', reason: 'push_switch_off' });
    assert.deepEqual(advisoryRoute(sample, true, false), { route: 'notifier', reason: 'push' });
    assert.deepEqual(
      advisoryRoute(sample, true, true),
      { route: 'notifier', reason: 'push' },
      'a paused template never holds a danger push',
    );
    assert.deepEqual(advisoryRoute({ ...sample, content: { level: 'warning' } } as unknown as AlertRow, true, true), {
      route: 'inbox_only',
      reason: 'template_paused',
    });
    assert.deepEqual(advisoryRoute({ ...sample, content: { level: 'warning' } } as unknown as AlertRow, true, false), {
      route: 'notifier',
      reason: 'push',
    });
  });

  it('never pushes twice: replayed publish, retried push job, re-run notice and withdrawal', async () => {
    await app.deps.store.run((tx) => setAdvisoryPush(tx, true));
    const first = 'synthetic-a-' + randomUUID(),
      second = 'synthetic-b-' + randomUUID();
    const perlita = await resident(PERLITA, { token: first });
    const r = await app.inject({
      method: 'POST',
      url: '/api/v1/devices',
      headers: perlita.h,
      payload: { push_token: second, platform: 'web' },
    });
    assert.equal(r.statusCode, 201, r.body);
    channel.flaky.add(second);
    const f = await alertFixture(app, sa, 'Approved', true);
    const { bundle, body } = await publish(f);
    const rows = await notices(bundle.advisory.id);
    const jobs = (await pushJobs()).length;
    // Replaying the same publish command returns the stored result and notifies nobody again.
    const replay = await app.inject({ method: 'POST', url: '/api/v1' + f.path + '/publish', headers: sa, payload: body });
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(replay.json().advisory.version, bundle.advisory.version);
    assert.equal((await notices(bundle.advisory.id)).length, rows.length);
    assert.equal((await pushJobs()).length, jobs);
    // A provider failure on one device retries that device only.
    await app.deps.jobs.runDue();
    assert.deepEqual(
      channel.sent.map((m) => m.to),
      [first],
    );
    const others = async () => (await logFor(rows.map((n) => n.id))).filter((d) => d.user_id !== perlita.userId).length;
    const logged = await others();
    assert.equal(logged, rows.length - 1);
    clock.advance(60_000);
    await app.deps.jobs.runDue();
    assert.deepEqual(channel.sent.map((m) => m.to).sort(), [first, second].sort());
    assert.equal(await others(), logged, 'the retry logs nobody else again');
    clock.advance(60_000);
    await app.deps.jobs.runDue();
    assert.equal(channel.sent.length, 2);
    // Running the publish notice again (a retried step) finds the rows and queues nothing.
    const stored = await app.deps.store.repo(C.alertAdvisories).require(bundle.advisory.id);
    const eligible = rows.map((n) => ({ user_id: n.user_id }));
    await app.deps.store.run((tx) => noticePublished(tx, app.deps, stored, { eligible, templatePaused: false, muted: new Set() }));
    assert.equal((await notices(bundle.advisory.id)).length, rows.length);
    assert.equal((await pushJobs()).length, jobs);
    await app.deps.jobs.runDue();
    assert.equal(channel.sent.length, 2);
    // A second publish of the same revision is refused; withdrawal notifies nobody.
    const again = await app.inject({
      method: 'POST',
      url: '/api/v1' + f.path + '/publish',
      headers: sa,
      payload: { client_uuid: randomUUID(), expected_version: bundle.advisory.version, reason: 'Synthetic second publish' },
    });
    assert.equal(again.statusCode, 409, again.body);
    const notesBefore = (await app.deps.store.repo(C.notifications).all({ user_id: perlita.userId! })).length;
    const w = await app.inject({
      method: 'POST',
      url: '/api/v1' + f.path + '/withdraw',
      headers: sa,
      payload: { client_uuid: randomUUID(), expected_version: bundle.advisory.version, reason: 'Synthetic withdrawal' },
    });
    assert.equal(w.statusCode, 200, w.body);
    assert.equal(w.json().advisory.state, 'Withdrawn');
    clock.advance(60_000);
    await app.deps.jobs.runDue();
    assert.equal(channel.sent.length, 2);
    assert.equal((await app.deps.store.repo(C.notifications).all({ user_id: perlita.userId! })).length, notesBefore);
    assert.equal((await pushJobs()).length, jobs);
    const log = (await logFor(rows.map((n) => n.id))).filter((d) => d.user_id === perlita.userId);
    assert.deepEqual(
      log
        .filter((d) => d.status === 'sent')
        .map((d) => d.to)
        .sort(),
      [first, second].sort(),
    );
    assert.equal(log.filter((d) => d.status === 'failed').length, 1);
  });

  it('switches through the system setting and treats a missing or malformed row as off', async () => {
    const read = () => app.deps.store.run((tx) => advisoryPushEnabled(tx));
    assert.equal(await read(), false);
    await app.deps.store.run((tx) => setAdvisoryPush(tx, true));
    assert.equal(await read(), true);
    await app.deps.store.run((tx) => setAdvisoryPush(tx, false));
    assert.equal(await read(), false);
    const row = (await app.deps.store.repo(C.systemSettings).findOne({ key: ADVISORY_PUSH_SETTING }))!;
    assert.deepEqual(row.value, { enabled: false });
    await app.deps.store.repo(C.systemSettings).update(row.id, { value: { enabled: 'true' } });
    assert.equal(await read(), false);
  });

  it('audits each real change of the switch with a system actor and skips no-ops', async () => {
    const audits = async () =>
      (await app.deps.store.repo(C.auditLog).all({})).filter((r) => r.entity === 'system_setting' && r.entity_id === ADVISORY_PUSH_SETTING);
    const set = (on: boolean) => app.deps.store.run((tx) => setAdvisoryPush(tx, on, 'system (scripts/advisory-push.ts)'));
    assert.deepEqual(await set(false), { enabled: false, changed: false });
    assert.equal(await app.deps.store.repo(C.systemSettings).findOne({ key: ADVISORY_PUSH_SETTING }), null);
    assert.equal((await audits()).length, 0);
    assert.deepEqual(await set(true), { enabled: true, changed: true });
    assert.deepEqual(await set(true), { enabled: true, changed: false });
    assert.deepEqual(await set(false), { enabled: false, changed: true });
    assert.deepEqual(await set(false), { enabled: false, changed: false });
    const rows = await audits();
    assert.equal(rows.length, 2);
    const pick = (r: (typeof rows)[number]) => ({
      action: r.action,
      entity: r.entity,
      entity_id: r.entity_id,
      before: r.before,
      after: r.after,
      actor_name: r.actor_name,
      actor_user_id: r.actor_user_id,
      actor_person_id: r.actor_person_id,
      request_id: r.request_id,
    });
    const on = rows.find((r) => (r.after as { enabled: boolean }).enabled)!,
      offRow = rows.find((r) => !(r.after as { enabled: boolean }).enabled)!;
    assert.deepEqual(pick(on), {
      action: 'settings.advisory_push.update',
      entity: 'system_setting',
      entity_id: 'advisory_push',
      before: null,
      after: { enabled: true },
      actor_name: 'system (scripts/advisory-push.ts)',
      actor_user_id: null,
      actor_person_id: null,
      request_id: null,
    });
    assert.deepEqual(pick(offRow), { ...pick(on), before: { enabled: true }, after: { enabled: false } });
    // A malformed row is repaired, and that is a real change.
    const row = (await app.deps.store.repo(C.systemSettings).findOne({ key: ADVISORY_PUSH_SETTING }))!;
    await app.deps.store.repo(C.systemSettings).update(row.id, { value: { enabled: 'true' } });
    assert.deepEqual(await set(false), { enabled: false, changed: true });
    const last = (await audits()).find((r) => JSON.stringify(r.before) === JSON.stringify({ enabled: 'true' }));
    assert.ok(last);
    assert.deepEqual(last.after, { enabled: false });
  });

  it('refuses unknown or conflicting script arguments with usage and exit 1, before touching any data', () => {
    for (const args of [['--bogus'], ['on'], ['--on', '--off'], ['--on', '--on'], ['--off', '--verbose']]) {
      const r = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/advisory-push.ts', ...args], {
        encoding: 'utf8',
        env: { ...process.env, ENV_FILE: '/nonexistent', DATA_ADAPTER: 'memory' },
        timeout: CHILD_TIMEOUT_MS,
      });
      assert.equal(r.status, 1, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /Usage: npx tsx scripts\/advisory-push\.ts \[--on \| --off\]/);
      assert.equal(r.stdout, '');
    }
  });
});

describe('BE-04 push body fits an FCM payload', () => {
  it('passes short bodies through and cuts long ones on a character boundary with an ellipsis', () => {
    assert.equal(pushBody('Keep away from the river.'), 'Keep away from the river.');
    const long = 'Lumikas na po. '.repeat(400);
    const cut = pushBody(long);
    assert.ok(Buffer.byteLength(cut, 'utf8') <= PUSH_BODY_BYTES);
    assert.ok(cut.endsWith('…'));
    assert.ok(long.startsWith(cut.slice(0, -1)));
    const wide = 'ñ'.repeat(2000);
    const w = pushBody(wide);
    assert.ok(Buffer.byteLength(w, 'utf8') <= PUSH_BODY_BYTES);
    assert.match(w, /^ñ+…$/);
  });
});

describe('BE-05 withdrawn and superseded advisories rewrite the resident inbox rows (owner, 12 Nov 2026)', () => {
  let app: FastifyInstance;
  let sa: Record<string, string>;
  let channel: FlakyChannel;
  beforeEach(async () => {
    channel = new FlakyChannel();
    app = await buildDemoApp({}, { clock: new ManualClock('2026-10-15T00:00:00.000Z'), channel });
    sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
    await app.deps.store.run((tx) => setAdvisoryPush(tx, true));
  });
  afterEach(() => app.close());
  const rows = async (id: string) =>
    (await app.deps.store.repo(C.notifications).all({ kind: 'alert.published' })).filter((n) => n.data['advisory_id'] === id);
  const drain = async () => {
    for (let i = 0; i < 20; i++) if (!(await app.deps.jobs.runDue())) break;
  };
  const retireAudits = async (id: string) =>
    (await app.deps.store.repo(C.auditLog).all({ action: 'alert.notices_retired' })).filter((a) => a.entity_id === id);
  it('withdrawal rewrites title and body only, keeps link, data and read state, and pushes nothing new', async () => {
    const f = await alertFixture(app, sa, 'Published', true);
    await drain();
    const id = f.bundle.advisory.id;
    const before = await rows(id);
    assert.ok(before.length >= 1);
    const read = before.find((n) => n.user_id === f.account.user_id)!;
    await app.deps.store.repo(C.notifications).update(read.id, { read_at: '2026-10-15T00:00:01.000Z' });
    const sent = channel.sent.length;
    await f.request('POST', f.path + '/withdraw', {
      client_uuid: randomUUID(),
      expected_version: f.bundle.advisory.version,
      reason: 'Synthetic withdrawal',
    });
    await drain();
    const after = await rows(id);
    assert.equal(after.length, before.length);
    for (const n of after) {
      const old = before.find((b) => b.id === n.id)!;
      assert.equal(n.title, 'Withdrawn: ' + f.content.title);
      assert.equal(n.body, 'This advisory was withdrawn. Open it to see the current status.');
      assert.deepEqual(
        [n.kind, n.category, n.level, n.deep_link, n.data, n.dedupe_key, n.user_id],
        [old.kind, old.category, old.level, old.deep_link, old.data, old.dedupe_key, old.user_id],
      );
    }
    assert.equal(after.find((n) => n.id === read.id)!.read_at, '2026-10-15T00:00:01.000Z', 'read state is kept');
    assert.ok(after.filter((n) => n.id !== read.id).every((n) => n.read_at === null));
    assert.equal(channel.sent.length, sent, 'no new push');
    assert.equal((await retireAudits(id)).length, 1);
    assert.equal(((await retireAudits(id))[0]!.after as Record<string, unknown>)['rows'], before.length);
    // The app still opens it and sees the current state.
    const opened = await app.inject({ method: 'GET', url: '/api/v1/citizen/alert-notifications/' + read.id, headers: f.citizen });
    assert.equal(opened.statusCode, 200, opened.body);
    assert.equal(opened.json().state, 'withdrawn');
    // Idempotent: running it again changes nothing.
    await app.deps.store.run((tx) => queueRetireNotices(app.deps.jobs, tx, id, 'withdrawn'));
    await drain();
    assert.deepEqual(
      (await rows(id)).map((n) => [n.title, n.body]),
      after.map((n) => [n.title, n.body]),
    );
  });
  it('a superseded advisory says a newer version replaced it; the replacement keeps its own words', async () => {
    const old = await alertFixture(app, sa, 'Published', true);
    const next = await alertFixture(app, sa, 'Published', true, { title: 'Synthetic replacement advisory' });
    await drain();
    await old.request('POST', old.path + '/supersede', {
      client_uuid: randomUUID(),
      expected_version: old.bundle.advisory.version,
      reason: 'Synthetic newer version',
      replacement_id: next.bundle.advisory.id,
    });
    await drain();
    for (const n of await rows(old.bundle.advisory.id)) {
      assert.equal(n.title, 'Updated: ' + old.content.title);
      assert.equal(n.body, 'A newer version replaced this advisory. Open it to read the current one.');
    }
    for (const n of await rows(next.bundle.advisory.id)) {
      assert.equal(n.title, 'Synthetic replacement advisory');
      assert.equal(n.body, next.content.body);
    }
  });
  it('rewrites in pages of FANOUT_CHUNK, each with its own audit row, and older generic rows take the advisory title', async () => {
    const f = await alertFixture(app, sa, 'Published', true);
    await drain();
    const a = await app.deps.store.repo(C.alertAdvisories).require(f.bundle.advisory.id);
    const key = `alert:${a.id}:${a.content_revision}`;
    const extra = FANOUT_CHUNK * 2 + 5;
    await app.deps.store.run(async (tx) => {
      for (let i = 0; i < extra; i++)
        await tx.repo(C.notifications).insert({
          user_id: 'synthetic-user-' + i,
          category: 'advisories',
          kind: 'alert.published',
          level: 'warning',
          title: 'Advisory update available',
          body: 'Open to check the current authorized advisory.',
          deep_link: `milagros://advisories/${a.id}`,
          data: { advisory_id: a.id, content_revision: String(a.content_revision), contract: 'S04-1' },
          event_id: null,
          dedupe_key: key,
          read_at: null,
        });
    });
    const total = (await rows(a.id)).length;
    await app.deps.store.run((tx) => queueRetireNotices(app.deps.jobs, tx, a.id, 'withdrawn'));
    await drain();
    const after = await rows(a.id);
    assert.equal(after.length, total);
    assert.ok(
      after.every((n) => n.title === 'Withdrawn: ' + f.content.title),
      'all pages rewritten, generic rows use the advisory title',
    );
    const audits = await retireAudits(a.id);
    assert.equal(audits.length, Math.ceil(total / FANOUT_CHUNK));
    assert.equal(
      audits.reduce((s, x) => s + Number((x.after as Record<string, unknown>)['rows']), 0),
      total,
    );
    assert.ok((await app.deps.store.repo(C.jobs).all({})).filter((j) => j.name === RETIRE_NOTICES_JOB).length >= 3);
  });
  it('builds the two wordings', () => {
    assert.deepEqual(retiredNotice('withdrawn', 'Flood watch'), {
      title: 'Withdrawn: Flood watch',
      body: 'This advisory was withdrawn. Open it to see the current status.',
    });
    assert.deepEqual(retiredNotice('superseded', 'Flood watch'), {
      title: 'Updated: Flood watch',
      body: 'A newer version replaced this advisory. Open it to read the current one.',
    });
  });
});
