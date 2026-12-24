import assert from 'node:assert/strict';
import { randomUUID, createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { bearer, buildDemoApp, NICANOR, PERLITA, signIn } from '../helpers.ts';
import { alertFixture } from '../alert-fixtures.ts';
import { caller } from '../request-helpers.ts';
import { LocalSandboxAlertTransport } from '../../src/adapters/alerts/local-sandbox.ts';
import type { AlertTransport } from '../../src/ports/alerts.ts';
import { processDelivery } from '../../src/modules/alerts/delivery.ts';
import { unzip } from '../../src/lib/zip.ts';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';
async function cleanupRestart(dir: string) {
  const target = resolve(dir);
  if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith('mil-alert-restart-'))
    throw new Error('Refusing unexpected restart-fixture cleanup path');
  await rm(target, { recursive: true, force: true });
}
describe('BE-S04 canonical advisories and targeting', () => {
  let app: FastifyInstance;
  let sa: Record<string, string>;
  let clock: ManualClock;
  let call: ReturnType<typeof caller>;
  beforeEach(async () => {
    clock = new ManualClock('2026-10-15T00:00:00.000Z');
    app = await buildDemoApp({}, { clock });
    sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
    call = caller(app);
  });
  afterEach(() => app.close());
  it('separates private draft, account targeting, explicit public audience and legacy bypass', async () => {
    const f = await alertFixture(app, sa);
    assert.equal((await call('GET', '/citizen/alert-advisories/' + f.initial.advisory.id, f.citizen)).statusCode, 404);
    assert.equal((await call('GET', '/staff/advisories/' + f.initial.advisory.id, sa)).statusCode, 409);
    assert.equal((await call('GET', '/staff/advisories', sa)).json().items.length, 0);
    const published = await alertFixture(app, sa, 'Published');
    const id = published.bundle.advisory.id;
    assert.equal((await call('GET', '/public/alert-advisories/' + id)).statusCode, 404);
    const other = bearer(await signIn(app, NICANOR));
    assert.equal((await call('GET', '/citizen/alert-advisories/' + id, other)).statusCode, 404);
    const own = await call('GET', '/citizen/alert-advisories/' + id, published.citizen);
    assert.equal(own.statusCode, 200, own.body);
    assert.equal(own.json().state, 'current');
    assert.ok(own.headers['cache-control']?.includes('no-store'));
    assert.ok(!own.body.includes('account_fingerprint'));
    assert.ok(!own.body.includes('actor_user_id'));
    assert.equal((await call('GET', '/advisories')).json().items.length, 0);
    const publicOne = await alertFixture(app, sa, 'Published', true);
    const visible = await call('GET', '/public/alert-advisories/' + publicOne.bundle.advisory.id);
    assert.equal(visible.statusCode, 200, visible.body);
    assert.equal(visible.json().delivery, 'not_proven');
  });
  it('preserves applicable approval across outreach and invalidates material edits/reverts', async () => {
    const f = await alertFixture(app, sa, 'Approved');
    let b = f.bundle;
    const revision = b.advisory.content_revision;
    b = await f.request('POST', f.path + '/outreach', {
      client_uuid: randomUUID(),
      expected_version: b.advisory.version,
      community_id: f.community.id,
      source: 'Synthetic focal source',
      occurred_at: clock.now().toISOString(),
    });
    assert.equal(b.approval_current, true);
    assert.equal(b.advisory.content_revision, revision);
    assert.equal(b.outreach.at(-1).applicable, true);
    b = await f.request('PATCH', f.path, {
      client_uuid: randomUUID(),
      expected_version: b.advisory.version,
      content: { ...f.content, body: 'Changed authoritative content' },
      reason: 'Explicit correction',
    });
    assert.equal(b.approval_current, false);
    assert.equal(b.advisory.state, 'Draft');
    assert.equal(b.outreach.at(-1).applicable, false);
    b = await f.request('PATCH', f.path, {
      client_uuid: randomUUID(),
      expected_version: b.advisory.version,
      content: f.content,
      reason: 'Revert content',
    });
    assert.equal(b.approval_current, false);
    assert.equal(b.advisory.content_revision, revision + 2);
  });
  it('withdraws/expirs public actions; the notice copy never carries the protective action and the app resolves the current advisory', async () => {
    const f = await alertFixture(app, sa, 'Published');
    const id = f.bundle.advisory.id;
    const note = (await app.deps.store.repo(C.notifications).findOne({ user_id: f.account.user_id!, kind: 'alert.published' }))!;
    assert.ok(!note.body.includes(f.content.protective_action!));
    clock.advance(86400001);
    f.citizen = bearer(await signIn(app, PERLITA));
    sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
    let r = await call('GET', '/citizen/alert-advisories/' + id, f.citizen);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().state, 'expired');
    assert.equal(r.json().protective_action, null);
    assert.equal(r.json().body, f.content.body);
    assert.equal((await f.request('GET', f.path, undefined, sa)).approval_current, false);
    const originalPublisher = (await app.deps.store.repo(C.advisories).require(id)).published_by;
    await f.request(
      'PUT',
      '/staff/users/viewer/grants',
      { scope: 'lgu', tabs: { sakuna: { subs: ['advisories-and-alerts'], items: { 'Advisories & alerts': ['View', 'Publish'] } } } },
      sa,
    );
    await f.request('PUT', '/staff/alert-office-access/viewer', { expected_version: 0, office_ids: [f.office.id] }, sa);
    const withdrawer = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    const b = await f.request(
      'POST',
      f.path + '/withdraw',
      { client_uuid: randomUUID(), expected_version: f.bundle.advisory.version, reason: 'Synthetic withdrawal' },
      withdrawer,
    );
    r = await call('GET', '/citizen/alert-notifications/' + note.id, f.citizen);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().state, 'withdrawn');
    assert.equal(r.json().body, null);
    // E2E 10 Dec 2026: the withdrawn card keeps its title; the rest stays suppressed.
    assert.equal(r.json().title, f.bundle.advisory.content.title);
    for (const k of ['authority', 'authority_source', 'source_url', 'protective_action', 'assistance', 'assistance_source', 'level'])
      assert.equal(r.json()[k], null, k);
    assert.equal(b.advisory.state, 'Withdrawn');
    assert.equal(b.approval_current, false);
    assert.equal((await app.deps.store.repo(C.advisories).require(id)).published_by, originalPublisher);
    assert.equal(b.advisory.published_by_user_id, f.bundle.advisory.published_by_user_id);
    const legacy = await app.deps.store.repo(C.notifications).insert({
      user_id: f.account.user_id!,
      category: 'advisories',
      kind: 'advisory.published',
      level: 'info',
      title: 'Legacy generic notice',
      body: 'Open for details',
      deep_link: 'milagros://advisories/legacy-unknown',
      data: {},
      event_id: null,
      read_at: null,
    });
    assert.equal((await call('GET', '/citizen/alert-notifications/' + legacy.id, f.citizen)).statusCode, 404);
  });
  it('does not turn missing providers into queued/sent or outreach delivery', async () => {
    const f = await alertFixture(app, sa, 'Published');
    const r = await call('POST', f.path + '/send', sa, {
      client_uuid: randomUUID(),
      expected_version: f.bundle.advisory.version,
      channels: ['push', 'sms'],
    });
    assert.equal(r.statusCode, 503, r.body);
    assert.equal(r.json().error.code, 'ADVISORY_PROVIDER_UNAVAILABLE');
    assert.equal(await app.deps.store.repo(C.alertDeliveries).count(), 0);
    assert.equal(f.bundle.audience.provider, 'unavailable');
  });
  it('invalidates targeting after source/account changes and rejects wrong-barangay membership', async () => {
    // BE-24 (owner, 19 Nov 2026): an approved, unpublished advisory needs approving again after the account changes; a published one keeps reading as current to the residents it reached.
    const f = await alertFixture(app, sa, 'Approved');
    const published = await alertFixture(app, sa, 'Published');
    const old = await app.deps.store.repo(C.residentAccounts).require(f.account.id);
    await app.deps.store.repo(C.residentAccounts).update(old.id, { first_name: 'Synthetic changed' });
    assert.equal((await f.request('GET', f.path)).approval_current, false);
    assert.equal((await f.request('GET', published.path)).approval_current, true);
    const own = await call('GET', '/citizen/alert-advisories/' + published.bundle.advisory.id, f.citizen);
    assert.equal(own.statusCode, 200, own.body);
    assert.equal(own.json().state, 'current');
    const other = (await app.deps.store.repo(C.residentAccounts).findOne({ email: NICANOR }))!;
    const r = await call('PUT', '/staff/alert-memberships/' + other.user_id, sa, {
      client_uuid: randomUUID(),
      expected_version: 0,
      community_id: f.community.id,
      provenance: { source: 'Invalid inferred assignment', checked_at: clock.now().toISOString(), expires_at: f.content.expires_at },
      active: true,
    });
    if (other.barangay_id !== f.account.barangay_id) assert.equal(r.statusCode, 400, r.body);
  });
  it('separates sandbox acceptance from signed delivery and rejects replay/order/signature violations', async () => {
    const secret = Buffer.alloc(32, 71);
    app.deps.alertTransport = new LocalSandboxAlertTransport(secret);
    const f = await alertFixture(app, sa, 'Published');
    await f.request('POST', '/devices', { push_token: 'synthetic-device-' + randomUUID(), platform: 'web' }, f.citizen, 201);
    const command = { client_uuid: randomUUID(), expected_version: f.bundle.advisory.version, channels: ['push'] };
    const queued = await f.request('POST', f.path + '/send', command);
    assert.equal(queued.deliveries.length, 1);
    assert.equal(queued.deliveries[0].state, 'queued');
    await app.deps.background.drain();
    const d = await app.deps.store.repo(C.alertDeliveries).require(queued.deliveries[0].id);
    assert.equal(d.state, 'provider_accepted');
    assert.equal(d.delivered_at, null);
    assert.equal(d.retry_eligible, false);
    const replayed = await f.request('POST', f.path + '/send', command);
    assert.equal(replayed.advisory_version, queued.advisory_version);
    assert.equal(replayed.deliveries[0].state, 'queued');
    assert.equal(await app.deps.store.repo(C.alertDeliveries).count(), 1);
    const body = {
      event_id: randomUUID(),
      delivery_id: d.id,
      attempt_id: d.attempt_id,
      provider_ref: d.provider_ref,
      state: 'provider_delivered',
      occurred_at: clock.now().toISOString(),
      error: null,
      retry_safe: false,
    };
    const signed = async (payload: object, signatureOverride?: string, timestampOverride?: string) => {
      const raw = JSON.stringify(payload),
        timestamp = timestampOverride ?? String(Math.floor(clock.now().getTime() / 1000));
      const signature =
        signatureOverride ??
        'v1=' +
          createHmac('sha256', secret)
            .update(timestamp + '.')
            .update(raw)
            .digest('hex');
      return app.inject({
        method: 'POST',
        url: '/api/v1/webhooks/alerts/sandbox',
        headers: { 'content-type': 'application/json', 'x-alert-signature': signature, 'x-alert-timestamp': timestamp },
        payload: raw,
      });
    };
    let r = await signed(body, 'v1=' + '0'.repeat(64));
    assert.equal(r.statusCode, 401, r.body);
    r = await signed(body);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().applied, true);
    r = await signed(body);
    assert.equal(r.json().duplicate, true);
    r = await signed({ ...body, state: 'failed' });
    assert.equal(r.statusCode, 409, r.body);
    r = await signed({ ...body, event_id: randomUUID(), state: 'provider_accepted' });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().applied, false);
    assert.equal((await app.deps.store.repo(C.alertDeliveries).require(d.id)).state, 'provider_delivered');
    r = await signed({ ...body, event_id: randomUUID() }, undefined, String(Math.floor(clock.now().getTime() / 1000) - 301));
    assert.equal(r.statusCode, 401, r.body);
    const retry = await call('POST', f.path + '/retry', sa, {
      client_uuid: randomUUID(),
      expected_version: queued.advisory_version,
      channels: ['push'],
      delivery_ids: [d.id],
    });
    assert.equal(retry.statusCode, 409, retry.body);
    assert.ok(
      (await app.deps.store.repo(C.alertDeliveryHistory).find({ where: { delivery_id: d.id } })).some((h) => h.action === 'signed_receipt'),
    );
    const safe = (await call('GET', '/citizen/alert-advisories/' + f.bundle.advisory.id, f.citizen)).json();
    assert.equal(safe.delivery, 'not_proven');
    assert.ok(!JSON.stringify(safe).includes(d.provider_ref!));
  });
  it('retries only explicit safe partial failures and never duplicates accepted/unknown attempts', async () => {
    class PartialSandbox extends LocalSandboxAlertTransport {
      fail = true;
      override async send(input: Parameters<AlertTransport['send']>[0]): ReturnType<AlertTransport['send']> {
        if (input.channel === 'sms' && this.fail)
          return { state: 'failed', provider_ref: null, error: 'Synthetic rejection before acceptance', retry_safe: true };
        return super.send(input);
      }
    }
    const transport = new PartialSandbox(Buffer.alloc(32, 72));
    app.deps.alertTransport = transport;
    const f = await alertFixture(app, sa, 'Published');
    await f.request('POST', '/devices', { push_token: 'partial-device-' + randomUUID(), platform: 'web' }, f.citizen, 201);
    const queued = await f.request('POST', f.path + '/send', {
      client_uuid: randomUUID(),
      expected_version: f.bundle.advisory.version,
      channels: ['push', 'sms'],
    });
    assert.equal(queued.deliveries.length, 2);
    await app.deps.background.drain();
    const rows = await app.deps.store.repo(C.alertDeliveries).find({ where: { advisory_id: f.bundle.advisory.id } });
    const failed = rows.find((d) => d.state === 'failed')!,
      accepted = rows.find((d) => d.state === 'provider_accepted')!;
    assert.ok(failed.retry_eligible);
    assert.ok(accepted);
    transport.fail = false;
    const retried = await f.request('POST', f.path + '/retry', {
      client_uuid: randomUUID(),
      expected_version: queued.advisory_version,
      channels: ['sms'],
      delivery_ids: [failed.id],
    });
    assert.equal(retried.deliveries.length, 1);
    assert.notEqual(retried.deliveries[0].attempt_id, failed.attempt_id);
    await app.deps.background.drain();
    assert.equal((await app.deps.store.repo(C.alertDeliveries).require(accepted.id)).attempt_number, 1);
    assert.equal((await app.deps.store.repo(C.alertDeliveries).require(failed.id)).attempt_number, 2);
    const history = await app.deps.store.repo(C.alertDeliveryHistory).find({ where: { delivery_id: failed.id } });
    assert.ok(history.some((h) => h.snapshot.state === 'failed'));
    assert.ok(history.some((h) => h.snapshot.attempt_number === 2));
  });
  it('rechecks withdrawal before provider calls and recovers interrupted sending as unknown', async () => {
    app.deps.alertTransport = new LocalSandboxAlertTransport(Buffer.alloc(32, 73));
    const f = await alertFixture(app, sa, 'Published');
    await f.request('POST', '/devices', { push_token: 'cancel-device-' + randomUUID(), platform: 'web' }, f.citizen, 201);
    const queued = await f.request('POST', f.path + '/send', {
      client_uuid: randomUUID(),
      expected_version: f.bundle.advisory.version,
      channels: ['push'],
    });
    const d = queued.deliveries[0];
    await f.request('POST', f.path + '/withdraw', {
      client_uuid: randomUUID(),
      expected_version: queued.advisory_version,
      reason: 'Cancel queued advisory',
    });
    await app.deps.background.drain();
    assert.equal((await app.deps.store.repo(C.alertDeliveries).require(d.id)).state, 'cancelled');
    const interrupted = await app.deps.store.repo(C.alertDeliveries).update(d.id, { state: 'sending' });
    await processDelivery(app.deps, interrupted.id, interrupted.attempt_id);
    assert.equal((await app.deps.store.repo(C.alertDeliveries).require(d.id)).state, 'unknown');
    assert.equal((await app.deps.store.repo(C.alertDeliveries).require(d.id)).retry_eligible, false);
  });
  it('separates fine actions, offices, full barangay scope and current revocation on one session', async () => {
    const f = await alertFixture(app, sa, 'Published');
    const viewer = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    await f.request('PUT', '/staff/users/viewer/grants', {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['advisories-and-alerts'], items: { 'Advisories & alerts': ['View'] } } },
    });
    assert.equal((await call('GET', f.path, viewer)).statusCode, 403);
    assert.equal((await call('GET', '/staff/alert-advisories', viewer)).json().items.length, 0);
    const acl = await f.request('PUT', '/staff/alert-office-access/viewer', { expected_version: 0, office_ids: [f.office.id] });
    assert.equal((await call('GET', f.path, viewer)).statusCode, 200);
    assert.equal(
      (
        await call('POST', f.path + '/approve', viewer, {
          client_uuid: randomUUID(),
          expected_version: f.bundle.advisory.version,
          checks: { audience: true, action: true, equivalence: true },
          source: 'Unauthorized approval',
        })
      ).statusCode,
      403,
    );
    assert.equal((await call('GET', f.path + '/deliveries', viewer)).statusCode, 403);
    assert.equal((await call('GET', '/staff/alert-memberships/' + f.account.user_id, viewer)).statusCode, 403);
    const otherBar = (await app.deps.store.repo(C.barangays).find({})).find((b) => b.id !== f.account.barangay_id)!;
    await f.request('PUT', '/staff/users/viewer/grants', {
      scope: [otherBar.name],
      tabs: { sakuna: { subs: ['advisories-and-alerts'], items: { 'Advisories & alerts': ['View', 'Send advisory'] } } },
    });
    assert.equal((await call('GET', f.path, viewer)).statusCode, 403);
    assert.equal((await call('GET', f.path + '/history', viewer)).statusCode, 403);
    assert.equal((await call('GET', '/staff/alert-advisories?limit=1', viewer)).json().items.length, 0);
    await f.request('PUT', '/staff/users/viewer/grants', {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['advisories-and-alerts'], items: { 'Advisories & alerts': ['View'] } } },
    });
    await f.request('PUT', '/staff/alert-office-access/viewer', { expected_version: acl.version, office_ids: [] });
    assert.equal((await call('GET', f.path, viewer)).statusCode, 403);
  });
  it('keeps stable UUID snapshots and new-UUID no-op edits without history/version churn', async () => {
    const f = await alertFixture(app, sa);
    const key = {
      client_uuid: randomUUID(),
      expected_version: f.bundle.advisory.version,
      content: f.content,
      reason: 'Same content is a no-op',
    };
    const before = await app.deps.store.repo(C.alertHistory).count({ advisory_id: f.bundle.advisory.id });
    const result = await f.request('PATCH', f.path, key);
    assert.equal(result.advisory.version, f.bundle.advisory.version);
    assert.equal(await app.deps.store.repo(C.alertHistory).count({ advisory_id: f.bundle.advisory.id }), before);
    await f.request('POST', f.path + '/review', {
      client_uuid: randomUUID(),
      expected_version: result.advisory.version,
      checks: { audience: true, action: true, equivalence: true },
      source: 'Later real review',
    });
    const replayed = await f.request('PATCH', f.path, key);
    assert.equal(replayed.advisory.state, 'Draft');
    assert.equal(replayed.advisory.version, result.advisory.version);
    const conflict = await call('PATCH', f.path, sa, { ...key, content: { ...f.content, title: 'Changed replay' } });
    assert.equal(conflict.statusCode, 409, conflict.body);
  });
  it('preserves unchanged content approval in both outreach/publication/send orderings', async () => {
    app.deps.alertTransport = new LocalSandboxAlertTransport(Buffer.alloc(32, 76));
    const f = await alertFixture(app, sa, 'Published');
    let b = await f.request('POST', f.path + '/outreach', {
      client_uuid: randomUUID(),
      expected_version: f.bundle.advisory.version,
      community_id: f.community.id,
      source: 'Post-publication focal confirmation',
      occurred_at: clock.now().toISOString(),
    });
    assert.equal(b.approval_current, true);
    assert.equal(b.advisory.state, 'Published');
    const sent = await f.request('POST', f.path + '/send', {
      client_uuid: randomUUID(),
      expected_version: b.advisory.version,
      channels: ['sms'],
    });
    b = await f.request('POST', f.path + '/outreach', {
      client_uuid: randomUUID(),
      expected_version: sent.advisory_version,
      community_id: f.community.id,
      source: 'Post-queue additional focal evidence',
      occurred_at: clock.now().toISOString(),
    });
    assert.equal(b.approval_current, true);
    assert.equal(b.advisory.content_revision, f.bundle.advisory.content_revision);
    assert.equal(b.outreach.filter((o: { applicable: boolean }) => o.applicable).length, 1);
    clock.advance(86400001);
    const currentActor = bearer(await signIn(app, 'sa@milagros-admin.test'));
    const expired = await f.request('GET', f.path, undefined, currentActor);
    assert.equal(expired.approval_current, false);
    assert.equal(expired.outreach.filter((o: { applicable: boolean }) => o.applicable).length, 0);
    assert.equal(expired.audience.communities[0].outreach_confirmed, false);
  });
  it('cancels queued work when actual sender permissions are revoked before the provider call', async () => {
    class Counted extends LocalSandboxAlertTransport {
      calls = 0;
      override async send(input: Parameters<AlertTransport['send']>[0]): ReturnType<AlertTransport['send']> {
        this.calls++;
        return super.send(input);
      }
    }
    const transport = new Counted(Buffer.alloc(32, 77));
    app.deps.alertTransport = transport;
    const f = await alertFixture(app, sa, 'Published');
    await f.request('PUT', '/staff/users/viewer/grants', {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['advisories-and-alerts'], items: { 'Advisories & alerts': ['View', 'Send advisory'] } } },
    });
    await f.request('PUT', '/staff/alert-office-access/viewer', { expected_version: 0, office_ids: [f.office.id] });
    const viewer = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    const queued = await f.request(
      'POST',
      f.path + '/send',
      { client_uuid: randomUUID(), expected_version: f.bundle.advisory.version, channels: ['sms'] },
      viewer,
    );
    await f.request('PUT', '/staff/users/viewer/grants', {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['advisories-and-alerts'], items: { 'Advisories & alerts': ['View'] } } },
    });
    await app.deps.background.drain();
    assert.equal(transport.calls, 0);
    assert.equal((await app.deps.store.repo(C.alertDeliveries).require(queued.deliveries[0].id)).state, 'cancelled');
  });
  it('keeps an uncertain provider result non-retryable after a lost response', async () => {
    class Uncertain extends LocalSandboxAlertTransport {
      calls = 0;
      override async send(): ReturnType<AlertTransport['send']> {
        this.calls++;
        throw new Error('Synthetic lost provider response');
      }
    }
    const transport = new Uncertain(Buffer.alloc(32, 78));
    app.deps.alertTransport = transport;
    const f = await alertFixture(app, sa, 'Published');
    const command = { client_uuid: randomUUID(), expected_version: f.bundle.advisory.version, channels: ['sms'] };
    const queued = await f.request('POST', f.path + '/send', command);
    await app.deps.background.drain();
    const d = await app.deps.store.repo(C.alertDeliveries).require(queued.deliveries[0].id);
    assert.equal(d.state, 'unknown');
    assert.equal(d.retry_eligible, false);
    await f.request('POST', f.path + '/send', command);
    assert.equal(transport.calls, 1);
    assert.equal(
      (
        await call('POST', f.path + '/retry', sa, {
          client_uuid: randomUUID(),
          expected_version: queued.advisory_version,
          channels: ['sms'],
          delivery_ids: [d.id],
        })
      ).statusCode,
      409,
    );
  });
  it('retains original legacy publication without treating adoption as current approval', async () => {
    const f = await alertFixture(app, sa, 'Draft', true);
    const legacy = await app.deps.store.repo(C.advisories).insert({
      title: f.content.title,
      body: f.content.body,
      level: f.content.level,
      audience_barangays: [],
      status: 'Published',
      created_by: 'Synthetic historical author',
      published_at: clock.now().toISOString(),
      published_by: 'Synthetic old authority',
      expires_at: f.content.expires_at,
      notified: 12,
    });
    const adopted = await f.request('POST', '/staff/alert-legacy-advisories/' + legacy.id + '/adopt', {
      client_uuid: randomUUID(),
      expected_version: legacy.version,
      content: f.content,
      reason: 'Explicit unreviewed legacy mapping',
    });
    assert.equal(adopted.advisory.id, legacy.id);
    assert.equal(adopted.advisory.state, 'Draft');
    assert.equal(adopted.advisory.legacy_origin, 'Published');
    assert.equal(adopted.approval_current, false);
    assert.equal((await call('GET', '/public/alert-advisories/' + legacy.id)).statusCode, 404);
    assert.equal((await call('GET', '/staff/advisories/' + legacy.id, sa)).statusCode, 409);
    const retained = await f.request('GET', '/staff/alert-advisories/' + legacy.id + '/legacy-source');
    assert.deepEqual(retained.source, legacy);
  });
  it('blocks material edits after reopening review of an ever-published advisory', async () => {
    const f = await alertFixture(app, sa, 'Published');
    const reviewed = await f.request('POST', f.path + '/review', {
      client_uuid: randomUUID(),
      expected_version: f.bundle.advisory.version,
      checks: { audience: true, action: true, equivalence: true },
      source: 'Explicit renewed review',
    });
    const changed = await call('PATCH', f.path, sa, {
      client_uuid: randomUUID(),
      expected_version: reviewed.advisory.version,
      content: { ...f.content, title: 'Unsafe same-ID replacement' },
      reason: 'Must create a replacement',
    });
    assert.equal(changed.statusCode, 409, changed.body);
    assert.equal(changed.json().error.code, 'ADVISORY_CONTENT_LOCKED');
  });
  it('requires configured byte policy for multibyte text, not character-count readiness', async () => {
    app.deps.alertTransport = new LocalSandboxAlertTransport(Buffer.alloc(32, 79));
    const f = await alertFixture(app, sa, 'Draft', true);
    // The writer of the current wording can't approve it (live test 24 Dec 2026): the fixture's author edits it.
    let b = await f.request(
      'PATCH',
      f.path,
      {
        client_uuid: randomUUID(),
        expected_version: f.bundle.advisory.version,
        content: { ...f.content, sms_text: '🚨'.repeat(100) },
        reason: 'Synthetic UTF8 budget boundary',
      },
      f.author,
    );
    for (const action of ['review', 'approve'])
      b = await f.request('POST', f.path + '/' + action, {
        client_uuid: randomUUID(),
        expected_version: b.advisory.version,
        checks: { audience: true, action: true, equivalence: true },
        source: 'Synthetic equivalent exercise text',
      });
    b = await f.request('POST', f.path + '/publish', {
      client_uuid: randomUUID(),
      expected_version: b.advisory.version,
      reason: 'Synthetic public message',
    });
    const r = await call('POST', f.path + '/send', sa, {
      client_uuid: randomUUID(),
      expected_version: b.advisory.version,
      channels: ['sms'],
    });
    assert.equal(r.statusCode, 400, r.body);
    assert.equal(r.json().error.code, 'ADVISORY_PROVIDER_TEXT_LIMIT');
  });
  it('withholds historical audience/outreach/tasks and UUID snapshots outside newly limited scope', async () => {
    const f = await alertFixture(app, sa);
    let b = await f.request('POST', f.path + '/outreach', {
      client_uuid: randomUUID(),
      expected_version: f.bundle.advisory.version,
      community_id: f.community.id,
      source: 'Private former community focal evidence',
      occurred_at: clock.now().toISOString(),
    });
    b = await f.request('POST', f.path + '/followup', {
      client_uuid: randomUUID(),
      expected_version: b.advisory.version,
      community_id: f.community.id,
      owner_person_id: 'sa',
      finding: 'Private former community finding',
      action: 'Private old follow-up action',
      due_on: '2026-10-15',
    });
    const task = (await app.deps.store.repo(C.alertFollowups).findOne({ advisory_id: f.bundle.advisory.id }))!;
    await f.request('PUT', '/staff/users/viewer/grants', {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['advisories-and-alerts'], items: { 'Advisories & alerts': ['View', 'Edit advisory'] } } },
    });
    await f.request('PUT', '/staff/alert-office-access/viewer', { expected_version: 0, office_ids: [f.office.id] });
    const viewer = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    const originalCommand = {
      client_uuid: randomUUID(),
      expected_version: b.advisory.version,
      content: { ...f.content, title: 'Former community private draft' },
      reason: 'Original actor correction',
    };
    b = await f.request('PATCH', f.path, originalCommand, viewer);
    const other = (await app.deps.store.repo(C.barangays).find({})).find((x) => x.id !== f.account.barangay_id)!;
    const c = await f.request(
      'POST',
      '/staff/alert-communities',
      {
        client_uuid: randomUUID(),
        data: {
          office_id: f.office.id,
          barangay_id: other.id,
          name: 'New authorized synthetic community',
          active: true,
          provenance: f.community.provenance,
        },
      },
      sa,
      201,
    );
    await f.request('PATCH', f.path, {
      client_uuid: randomUUID(),
      expected_version: b.advisory.version,
      content: { ...f.content, title: 'New community draft', community_ids: [c.id] },
      reason: 'Explicit audience change',
    });
    await f.request('PUT', '/staff/users/viewer/grants', {
      scope: [other.name],
      tabs: { sakuna: { subs: ['advisories-and-alerts'], items: { 'Advisories & alerts': ['View', 'Edit advisory'] } } },
    });
    const current = await call('GET', f.path, viewer);
    assert.equal(current.statusCode, 200, current.body);
    assert.equal(current.json().outreach_history_complete, false);
    assert.ok(!current.body.includes('Private former'));
    const history = await call('GET', f.path + '/history?limit=1', viewer);
    assert.equal(history.statusCode, 200, history.body);
    assert.equal(history.json().withheld_scopes, true);
    assert.ok(
      history
        .json()
        .items.every((h: { snapshot: { content: { community_ids: string[] } } }) => h.snapshot.content.community_ids.includes(c.id)),
    );
    assert.equal((await call('GET', f.path + '/followups', viewer)).json().items.length, 0);
    assert.equal((await call('GET', '/staff/alert-followups/' + task.id + '/history', viewer)).statusCode, 403);
    assert.equal((await call('PATCH', f.path, viewer, originalCommand)).statusCode, 403);
  });
  it('edge test X4 (25 Dec 2026): creating an audience again after a lost answer gets the one it made', async () => {
    const f = await alertFixture(app, sa);
    const data = {
      office_id: f.office.id,
      barangay_id: f.community.barangay_id,
      name: 'Synthetic retried audience',
      active: true,
      provenance: f.community.provenance,
    };
    const body = { client_uuid: randomUUID(), data };
    const post = (b: object) => call('POST', '/staff/alert-communities', sa, b);
    const made = await post(body);
    assert.equal(made.statusCode, 201, made.body);
    const again = await post(body);
    assert.equal(again.statusCode, 201, again.body);
    assert.deepEqual(again.json(), made.json());
    assert.equal(await app.deps.store.repo(C.alertCommunities).count({ name: data.name }), 1);
    const other = await post({ ...body, data: { ...data, name: 'Synthetic other audience' } });
    assert.equal(other.statusCode, 409, other.body);
    assert.equal(other.json().error.code, 'IDEMPOTENCY_CONFLICT');
  });
  it('keeps source edit/revert and expiry from restoring a previously approved audience', async () => {
    const f = await alertFixture(app, sa, 'Approved');
    let c = f.community;
    const update = async (name: string) => {
      clock.advance(1);
      c = await f.request('PATCH', '/staff/alert-communities/' + c.id, {
        client_uuid: randomUUID(),
        expected_version: c.version,
        data: {
          office_id: c.office_id,
          barangay_id: c.barangay_id,
          name,
          active: true,
          provenance: { ...c.provenance, checked_at: clock.now().toISOString() },
        },
      });
    };
    await update('Changed source community label');
    assert.equal((await f.request('GET', f.path)).approval_current, false);
    await update(f.community.name);
    assert.equal((await f.request('GET', f.path)).approval_current, false);
    const stale = await call('POST', f.path + '/publish', sa, {
      client_uuid: randomUUID(),
      expected_version: f.bundle.advisory.version,
      reason: 'Cannot restore old evidence',
    });
    assert.equal(stale.statusCode, 409, stale.body);
    c = await f.request('PATCH', '/staff/alert-communities/' + c.id, {
      client_uuid: randomUUID(),
      expected_version: c.version,
      data: {
        office_id: c.office_id,
        barangay_id: c.barangay_id,
        name: c.name,
        active: true,
        provenance: {
          source: 'Short-lived checked community source',
          checked_at: clock.now().toISOString(),
          expires_at: new Date(clock.now().getTime() + 60000).toISOString(),
        },
      },
    });
    let b = await f.request('GET', f.path);
    for (const action of ['review', 'approve'])
      b = await f.request('POST', f.path + '/' + action, {
        client_uuid: randomUUID(),
        expected_version: b.advisory.version,
        checks: { audience: true, action: true, equivalence: true },
        source: 'Current source rechecked',
      });
    b = await f.request('POST', f.path + '/followup', {
      client_uuid: randomUUID(),
      expected_version: b.advisory.version,
      community_id: c.id,
      owner_person_id: 'sa',
      finding: 'Unknown community channel reach',
      action: 'Sourced accountable follow-up',
      due_on: '2026-10-15',
    });
    b = await f.request('POST', f.path + '/publish', {
      client_uuid: randomUUID(),
      expected_version: b.advisory.version,
      reason: 'Publish with current bounded source',
    });
    assert.equal(b.approval_current, true);
    // BE-24 (owner, 19 Nov 2026): once published, the community source expiring no longer unverifies it for the residents it reached; the audience itself reads as not current.
    clock.advance(60001);
    const own = await call('GET', '/citizen/alert-advisories/' + b.advisory.id, f.citizen);
    assert.equal(own.statusCode, 200, own.body);
    assert.equal(own.json().state, 'current');
    const later = await f.request('GET', f.path);
    assert.equal(later.audience.current, false);
    assert.equal(later.approval_current, true);
  });
  it('BE-27: an advisory withdrawn before it was ever published is not in the resident feed or detail; a published one still reads as withdrawn', async () => {
    const never = await alertFixture(app, sa, 'Approved');
    await never.request('POST', never.path + '/withdraw', {
      client_uuid: randomUUID(),
      expected_version: never.bundle.advisory.version,
      reason: 'Withdrawn before publication',
    });
    const shown = await alertFixture(app, sa, 'Published');
    await shown.request('POST', shown.path + '/withdraw', {
      client_uuid: randomUUID(),
      expected_version: shown.bundle.advisory.version,
      reason: 'All clear',
    });
    const feed = await call('GET', '/citizen/alert-feed?limit=50', never.citizen);
    assert.equal(feed.statusCode, 200, feed.body);
    const ids = feed.json().items.map((a: { id: string }) => a.id);
    assert.ok(!ids.includes(never.bundle.advisory.id), 'never published: not listed');
    assert.ok(ids.includes(shown.bundle.advisory.id), 'published then withdrawn: listed');
    assert.equal(feed.json().items.find((a: { id: string }) => a.id === shown.bundle.advisory.id).state, 'withdrawn');
    assert.equal((await call('GET', '/citizen/alert-advisories/' + never.bundle.advisory.id, never.citizen)).statusCode, 404);
  });
  it('paginates authorized staff and public libraries without missing or repeated IDs', async () => {
    const f = await alertFixture(app, sa, 'Draft', true);
    const ids = [];
    for (let n = 0; n < 3; n++) {
      let b = await f.request(
        'POST',
        '/staff/alert-advisories',
        { client_uuid: randomUUID(), content: { ...f.content, title: 'Paged synthetic public ' + n } },
        f.author,
        201,
      );
      const path = '/staff/alert-advisories/' + b.advisory.id;
      ids.push(b.advisory.id);
      for (const action of ['review', 'approve'])
        b = await f.request('POST', path + '/' + action, {
          client_uuid: randomUUID(),
          expected_version: b.advisory.version,
          checks: { audience: true, action: true, equivalence: true },
          source: 'Page fixture review',
        });
      await f.request('POST', path + '/publish', {
        client_uuid: randomUUID(),
        expected_version: b.advisory.version,
        reason: 'Synthetic explicit publication',
      });
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const r = await call('GET', '/public/alert-feed?limit=1' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
      assert.equal(r.statusCode, 200, r.body);
      const page = r.json();
      seen.push(...page.items.map((a: { id: string }) => a.id));
      cursor = page.next_cursor;
    } while (cursor);
    assert.deepEqual(seen.sort(), ids.sort());
    assert.equal(new Set(seen).size, 3);
    const invalid = await call('GET', '/staff/alert-advisories?cursor=not-a-real-cursor', sa);
    assert.equal(invalid.statusCode, 400, invalid.body);
  });
  it('exports only safe own membership without private provenance, outreach or recipient lists', async () => {
    const f = await alertFixture(app, sa, 'Published');
    const request = await f.request('POST', '/citizen/privacy-requests', { type: 'access' }, f.citizen, 201);
    await f.request('POST', '/staff/privacy-requests/' + request.id + '/verify', { note: 'Synthetic ownership check' });
    await f.request('POST', '/staff/privacy-requests/' + request.id + '/complete', { note: 'Synthetic personal copy' });
    await app.deps.background.drain();
    const privacy = await app.deps.store.repo(C.privacyRequests).require(request.id);
    const file = await app.deps.store.repo(C.files).require(privacy.export_file_id!);
    const entries = unzip((await app.deps.storage.get(file.key))!);
    const raw = entries.get('advisory-membership.json')!.toString();
    const member = (JSON.parse(raw) as { community_id: string; source_current: boolean }[]).find((m) => m.community_id === f.community.id)!;
    assert.ok(member);
    assert.equal(member.source_current, true);
    assert.ok(!raw.includes('account_fingerprint'));
    assert.ok(!raw.includes('Synthetic explicit membership'));
    assert.ok(!raw.includes('actor_user_id'));
    assert.ok(!raw.includes('provider_ref'));
  });
  it('persists canonical publication, scoped history, membership and original UUID result across a fresh OS process', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mil-alert-restart-'));
    let fileApp: FastifyInstance | undefined;
    try {
      fileApp = await buildDemoApp({ DATA_ADAPTER: 'file', DATA_DIR: dir }, { clock });
      const staff = bearer(await signIn(fileApp, 'sa@milagros-admin.test'));
      const f = await alertFixture(fileApp, staff, 'Published');
      await fileApp.close();
      fileApp = undefined;
      // The resend of the create comes from its writer, MDRRMO Staff 1 (the fixture's author since 24 Dec 2026, B5.12).
      const script = `import {buildDemoApp,bearer,signIn,PERLITA} from './test/helpers.ts';import {ManualClock} from './src/ports/clock.ts';const app=await buildDemoApp({DATA_ADAPTER:'file',DATA_DIR:${JSON.stringify(dir)}},{clock:new ManualClock('2026-10-15T00:00:00.000Z')});try{const sa=bearer(await signIn(app,'sa@milagros-admin.test')),author=bearer(await signIn(app,'mdrrmo1@milagros-admin.test')),owner=bearer(await signIn(app,PERLITA));const get=async(url,headers)=>{const r=await app.inject({method:'GET',url:'/api/v1'+url,headers});if(r.statusCode!==200)throw new Error(r.body);return r.json();};const current=await get(${JSON.stringify(f.path)},sa);const citizen=await get('/citizen/alert-advisories/'+${JSON.stringify(f.bundle.advisory.id)},owner);const history=await get(${JSON.stringify(f.path + '/history')},sa);const r=await app.inject({method:'POST',url:'/api/v1/staff/alert-advisories',headers:author,payload:${JSON.stringify(f.createBody)}});if(r.statusCode!==201)throw new Error(r.body);const replay=r.json();console.log(JSON.stringify({id:current.advisory.id,state:current.advisory.state,version:current.advisory.version,owner_state:citizen.state,approval_current:current.approval_current,history:history.items.length,replay_id:replay.advisory.id,replay_version:replay.advisory.version,replay_state:replay.advisory.state}));}finally{await app.close();}`;
      const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
        cwd: process.cwd(),
        env: { ...process.env, NODE_ENV: 'test', ENV_FILE: '/nonexistent' },
        encoding: 'utf8',
        timeout: CHILD_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      });
      assert.equal(child.status, 0, child.stderr);
      const result = JSON.parse(child.stdout.trim());
      assert.equal(result.id, f.bundle.advisory.id);
      assert.equal(result.state, 'Published');
      assert.equal(result.owner_state, 'current');
      assert.equal(result.approval_current, true);
      assert.equal(result.version, f.bundle.advisory.version);
      assert.ok(result.history >= 5);
      assert.equal(result.replay_id, result.id);
      assert.equal(result.replay_version, f.initial.advisory.version);
      assert.equal(result.replay_state, 'Draft');
    } finally {
      if (fileApp) await fileApp.close();
      await cleanupRestart(dir);
    }
  });
  it('atomically chooses one queue command and ignores a concurrent live duplicate worker', async () => {
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const started = new Promise<void>((r) => {
      entered = r;
    });
    class Controlled extends LocalSandboxAlertTransport {
      calls = 0;
      override async send(input: Parameters<AlertTransport['send']>[0]): ReturnType<AlertTransport['send']> {
        this.calls++;
        entered();
        await gate;
        return super.send(input);
      }
    }
    const transport = new Controlled(Buffer.alloc(32, 80));
    app.deps.alertTransport = transport;
    const f = await alertFixture(app, sa, 'Published');
    const commands = await Promise.all(
      [0, 1].map(() =>
        call('POST', f.path + '/send', sa, { client_uuid: randomUUID(), expected_version: f.bundle.advisory.version, channels: ['sms'] }),
      ),
    );
    assert.deepEqual(commands.map((r) => r.statusCode).sort(), [200, 409]);
    const d = commands.find((r) => r.statusCode === 200)!.json().deliveries[0];
    const first = processDelivery(app.deps, d.id, d.attempt_id);
    await started;
    try {
      await processDelivery(app.deps, d.id, d.attempt_id);
      assert.equal((await app.deps.store.repo(C.alertDeliveries).require(d.id)).state, 'sending');
      assert.equal(transport.calls, 1);
    } finally {
      release();
      await first;
    }
    assert.equal((await app.deps.store.repo(C.alertDeliveries).require(d.id)).state, 'provider_accepted');
    assert.equal(await app.deps.store.repo(C.alertDeliveries).count(), 1);
  });
  it('respects paused general-push templates and preferences while preserving explicit emergency policy', async () => {
    app.deps.alertTransport = new LocalSandboxAlertTransport(Buffer.alloc(32, 81));
    const f = await alertFixture(app, sa, 'Published');
    await f.request('POST', '/devices', { push_token: 'paused-device-' + randomUUID(), platform: 'web' }, f.citizen, 201);
    await f.request('PATCH', '/staff/notification-templates/advisory.published', { status: 'Paused' });
    const current = await f.request('GET', f.path);
    assert.equal(current.approval_current, true);
    assert.equal(current.audience.template_paused, true);
    assert.equal(current.audience.communities[0].paused_push, 1);
    const queued = await f.request('POST', f.path + '/send', {
      client_uuid: randomUUID(),
      expected_version: current.advisory.version,
      channels: ['push', 'sms'],
    });
    assert.equal(queued.deliveries.length, 1);
    assert.equal(queued.deliveries[0].channel, 'sms');
    assert.equal(queued.skipped.template_paused, 1);
    const urgent = await alertFixture(app, sa, 'Published', false, { level: 'danger' });
    await f.request('PUT', '/citizen/notification-preferences', { channels: { general_advisories: false } }, urgent.citizen);
    const high = await urgent.request('GET', urgent.path);
    assert.equal(high.audience.template_paused, false);
    const emergency = await urgent.request('POST', urgent.path + '/send', {
      client_uuid: randomUUID(),
      expected_version: high.advisory.version,
      channels: ['push'],
    });
    assert.equal(emergency.deliveries.length, 1);
    assert.equal(emergency.deliveries[0].channel, 'push');
    assert.equal(emergency.deliveries[0].state, 'queued');
  });
});
