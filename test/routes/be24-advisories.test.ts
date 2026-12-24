// BE-24 (owner, 19 Nov 2026): (1) one advisory never texts a shared phone number twice; (4) a published advisory keeps
// its approval and its recipients after audience changes, while an unpublished one still needs approving again. Demo residents, role-named
// staff and synthetic numbers only; SMS goes to a fake Semaphore client.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { SemaphoreSmsTransport, type SemaphoreFetch } from '../../src/adapters/alerts/semaphore.ts';
import { C } from '../../src/data/collections.ts';
import { SMS_DAILY_USAGE_SETTING } from '../../src/modules/alerts/delivery.ts';
import { recordEarlierPublications } from '../../src/modules/alerts/publication-backfill.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

const ROSARIO = 'rosario.villanueva@example.com';
const DANILO = 'danilo.villanueva@example.com';
const JOCELYN = 'jocelyn.ramos@example.com';

describe('BE-24 advisories: shared phones and published recipients', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let clock: ManualClock;
  let mdrrmo: H;
  let head: H;
  let office: string;
  let tawad: string;
  let numbers: string[];
  const at = () => clock.now().toISOString();
  const until = () => new Date(clock.now().getTime() + 30 * 86400000).toISOString();
  const ok = async (method: string, url: string, h: H, body?: unknown, status = 200) => {
    const r = await call(method, url, h, body);
    assert.equal(r.statusCode, status, r.body);
    return r.json();
  };
  const account = async (email: string) => (await app.deps.store.repo(C.residentAccounts).findOne({ email }))!;
  const version = async (communityId: string, userId: string) =>
    (await app.deps.store.repo(C.alertMemberships).findOne({ community_id: communityId, user_id: userId }))?.version ?? 0;
  const member = async (communityId: string, userId: string, active: boolean) =>
    ok('PUT', `/staff/alert-communities/${communityId}/members/${userId}`, mdrrmo, {
      client_uuid: randomUUID(),
      expected_version: await version(communityId, userId),
      provenance: { source: 'Sample: Barangay Tawad household list', checked_at: at(), expires_at: until() },
      active,
    });
  const community = async (name: string) =>
    ok(
      'POST',
      '/staff/alert-communities',
      mdrrmo,
      {
        client_uuid: randomUUID(),
        data: {
          office_id: office,
          barangay_id: tawad,
          name,
          provenance: { source: 'Sample: Barangay Tawad household list', checked_at: at(), expires_at: until() },
          active: true,
        },
      },
      201,
    );
  const checks = { audience: true, action: true, equivalence: true };
  async function advisory(communityId: string, publish: boolean) {
    const content = {
      office_id: office,
      title: 'Sample flood warning: Tawad',
      authority: 'MDRRMO (sample)',
      authority_source: 'Sample check',
      level: 'warning',
      audience: 'communities',
      community_ids: [communityId],
      body: 'Sample: the creek is rising.',
      protective_action: 'Sample: move to higher ground.',
      assistance: 'Sample: ask the barangay hall.',
      assistance_source: 'Sample source',
      source_url: null,
      issued_at: at(),
      expires_at: new Date(clock.now().getTime() + 86400000).toISOString(),
      push_text: 'Sample: the creek is rising.',
      sms_text: 'Sample: the creek is rising. Move to higher ground.',
    };
    let b = await ok('POST', '/staff/alert-advisories', mdrrmo, { client_uuid: randomUUID(), content }, 201);
    const path = '/staff/alert-advisories/' + b.advisory.id;
    b = await ok('POST', path + '/review', mdrrmo, {
      client_uuid: randomUUID(),
      expected_version: b.advisory.version,
      checks,
      source: 'Sample review',
    });
    b = await ok('POST', path + '/approve', head, {
      client_uuid: randomUUID(),
      expected_version: b.advisory.version,
      checks,
      source: 'Sample approval',
    });
    if (publish) {
      b = await ok('POST', path + '/followup', mdrrmo, {
        client_uuid: randomUUID(),
        expected_version: b.advisory.version,
        community_id: communityId,
        owner_person_id: 'mdrrmo1',
        finding: 'Sample: some households have no app account.',
        action: 'Sample: the barangay tells them in person.',
        due_on: at().slice(0, 10),
      });
      b = await ok('POST', path + '/publish', head, {
        client_uuid: randomUUID(),
        expected_version: b.advisory.version,
        reason: 'Sample publication',
      });
    }
    return { path, bundle: b, id: b.advisory.id as string };
  }
  const sms = (path: string, v: number) =>
    call('POST', path + '/send', head, { client_uuid: randomUUID(), expected_version: v, channels: ['sms'] });

  beforeEach(async () => {
    clock = new ManualClock('2026-11-19T00:00:00.000Z');
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    numbers = [];
    const fetch: SemaphoreFetch = async (_url, init) => {
      numbers.push(new URLSearchParams(init.body).get('number')!);
      return {
        status: 200,
        text: async () => JSON.stringify([{ message_id: numbers.length, recipient: '', status: 'Queued', network: 'Smart' }]),
      };
    };
    app.deps.alertTransport = new SemaphoreSmsTransport({
      apiKey: 'synthetic-semaphore-key-0000',
      senderName: 'MILAGROS',
      dailyPartCap: 500,
      fetch,
    });
    mdrrmo = bearer(await signIn(app, staff('mdrrmo1')));
    head = bearer(await signIn(app, staff('mdrrmo-head')));
    office = (await app.deps.store.repo(C.offices).findOne({ key: 'mdrrmo' }))!.id;
    tawad = (await app.deps.store.repo(C.barangays).findOne({ name: 'Tawad' }))!.id;
  });
  afterEach(() => app.close());

  it('(1) two residents sharing one mobile get one SMS attempt; the other is logged shared_phone and the cap counts one text', async () => {
    const rosario = await account(ROSARIO);
    const danilo = await account(DANILO);
    // A family phone: Danilo's profile carries Rosario's number (written as 0917…, stored as typed).
    await app.deps.store.repo(C.residentAccounts).update(danilo.id, { mobile: '+63 917 900 9101' }, danilo.version);
    const c = await community('Tawad creekside households (sample)');
    await member(c.id, rosario.user_id!, true);
    await member(c.id, danilo.user_id!, true);
    const a = await advisory(c.id, true);
    const r = await sms(a.path, a.bundle.advisory.version);
    assert.equal(r.statusCode, 200, r.body);
    const sent = r.json();
    assert.equal(sent.deliveries.length, 1, 'one attempt for the number');
    assert.deepEqual(sent.skipped, { shared_phone: 1 });
    await app.deps.background.drain();
    assert.deepEqual(numbers, ['639179009101'], 'texted once');
    const rows = await app.deps.store.repo(C.alertDeliveries).find({ where: { advisory_id: a.id } });
    const first = rows.find((d) => d.state !== 'cancelled')!;
    const other = rows.find((d) => d.state === 'cancelled')!;
    assert.equal(rows.length, 2);
    assert.equal(first.state, 'provider_accepted');
    assert.deepEqual([other.error, other.retry_eligible, other.channel], ['SHARED_PHONE', false, 'sms']);
    assert.notEqual(other.user_id, first.user_id);
    assert.deepEqual((await app.deps.store.repo(C.systemSettings).findOne({ key: SMS_DAILY_USAGE_SETTING }))!.value, {
      day: '2026-11-19',
      parts: 1,
    });
    const history = (await ok('GET', a.path + '/history?limit=50', head)).items as { action: string; reason: string }[];
    assert.match(
      history.find((h) => h.action === 'send')!.reason,
      /1 attempt queued through semaphore; not sent: same number as another resident; texted once \(1\)/,
    );
    // Sending again adds nothing: the first already has its attempt, the second still shares the number.
    const again = await sms(a.path, sent.advisory_version);
    assert.equal(again.statusCode, 409, again.body);
    assert.equal(again.json().error.code, 'ADVISORY_NO_NEW_ELIGIBLE_ATTEMPTS');
    assert.deepEqual(again.json().error.details, { already_has_attempt: 1, shared_phone: 1 });
    await app.deps.background.drain();
    assert.equal(numbers.length, 1);
  });

  it('(1) when the one chosen for a shared phone leaves before it is sent, a later send texts another who is still there, once', async () => {
    const family = [await account(ROSARIO), await account(DANILO), await account(JOCELYN)];
    for (const x of family.slice(1)) await app.deps.store.repo(C.residentAccounts).update(x.id, { mobile: family[0]!.mobile }, x.version);
    const c = await community('Tawad lower street (sample)');
    for (const x of family) await member(c.id, x.user_id!, true);
    const a = await advisory(c.id, true);
    const rows = async () => {
      const all = await app.deps.store.repo(C.alertDeliveries).find({ where: { advisory_id: a.id } });
      return new Map(all.map((d) => [d.user_id, d]));
    };
    const needed = async () => (await ok('GET', a.path + '/audience', head)).sms.texts_needed;
    let r = await sms(a.path, a.bundle.advisory.version);
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual([r.json().queued_count, r.json().skipped], [1, { shared_phone: 2 }]);
    const chosen = r.json().deliveries[0].user_id as string;
    const others = family.map((x) => x.user_id!).filter((x) => x !== chosen);
    for (const x of others) assert.equal((await rows()).get(x)!.shared_with, chosen);
    assert.equal(await needed(), 0, 'their phone is about to be texted');
    await member(c.id, chosen, false);
    await app.deps.background.drain();
    assert.deepEqual(numbers, [], 'the one chosen left first, so nobody was texted');
    assert.equal(await needed(), 1);

    r = await sms(a.path, r.json().advisory_version);
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual([r.json().queued_count, r.json().skipped], [1, { left_audience: 1, shared_phone: 1 }]);
    const next = r.json().deliveries[0];
    assert(others.includes(next.user_id));
    assert.equal(next.attempt_number, 1);
    assert.equal('shared_with' in next, false, 'who shares a phone with whom is not in the reply');
    await app.deps.background.drain();
    assert.deepEqual(numbers, ['639179009101']);
    const last = others.find((x) => x !== next.user_id)!;
    assert.deepEqual([(await rows()).get(next.user_id)!.state, (await rows()).get(last)!.shared_with], ['provider_accepted', next.user_id]);

    // One text a phone: not when the first one comes back, nor when the one who was texted has no account any more.
    const again = async () => {
      const x = await sms(a.path, r.json().advisory_version);
      assert.deepEqual([x.statusCode, x.json().error.code], [409, 'ADVISORY_NO_NEW_ELIGIBLE_ATTEMPTS'], x.body);
      return x.json().error.details;
    };
    await member(c.id, chosen, true);
    assert.deepEqual(await again(), { shared_phone: 2, already_has_attempt: 1 });
    const user = await app.deps.store.repo(C.users).require(next.user_id);
    await app.deps.store.repo(C.users).update(user.id, { disabled_at: at() }, user.version);
    assert.deepEqual(await again(), { shared_phone: 2 });
    assert.equal(await needed(), 0);
    await app.deps.background.drain();
    assert.equal(numbers.length, 1);
  });

  it('(4) a published advisory stays current for its recipients after audience changes; new members do not get it', async () => {
    const rosario = await account(ROSARIO);
    const jocelyn = await account(JOCELYN);
    const danilo = await account(DANILO);
    const c = await community('Tawad school zone (sample)');
    await member(c.id, rosario.user_id!, true);
    await member(c.id, jocelyn.user_id!, true);
    const a = await advisory(c.id, true);
    assert.equal(a.bundle.advisory.publication.recipient_count, 2);
    assert.equal(a.bundle.advisory.publication.source, 'publish');
    const seen = async (email: string) => {
      const h = bearer(await signIn(app, email));
      const one = await call('GET', '/citizen/alert-advisories/' + a.id, h);
      const feed = (await ok('GET', '/citizen/alert-feed', h)).items.filter((x: { id: string }) => x.id === a.id);
      return { status: one.statusCode, state: one.statusCode === 200 ? one.json().state : null, inFeed: feed.length === 1 };
    };
    // Add Danilo, remove Jocelyn, rename the community.
    await member(c.id, danilo.user_id!, true);
    await member(c.id, jocelyn.user_id!, false);
    const cur = await ok('GET', '/staff/alert-communities/' + c.id, mdrrmo);
    await ok('PATCH', '/staff/alert-communities/' + c.id, mdrrmo, {
      client_uuid: randomUUID(),
      expected_version: cur.version,
      data: {
        office_id: office,
        barangay_id: tawad,
        name: 'Tawad school zone, renamed (sample)',
        provenance: cur.provenance,
        active: true,
      },
    });
    const b = await ok('GET', a.path, head);
    assert.equal(b.approval_current, true, 'no approving again after publication');
    assert.deepEqual(await seen(ROSARIO), { status: 200, state: 'current', inFeed: true });
    assert.deepEqual(await seen(JOCELYN), { status: 200, state: 'current', inFeed: true }, 'removed later: keeps what she received');
    assert.deepEqual(await seen(DANILO), { status: 404, state: null, inFeed: false }, 'added later: not in his feed');
    assert.equal(
      (await app.deps.store.repo(C.notifications).find({ where: { user_id: danilo.user_id!, kind: 'alert.published' } })).length,
      0,
      'no notice',
    );
    // SMS goes to the recipients at publication who are still in a targeted audience (owner, 19 Nov 2026): not to the
    // member added later, and not to Jocelyn, who was removed (she keeps the advisory in the app; her row says why).
    let r = await sms(a.path, b.advisory.version);
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(
      r.json().deliveries.map((d: { user_id: string }) => d.user_id),
      [rosario.user_id],
    );
    assert.deepEqual(r.json().skipped, { left_audience: 1 });
    await app.deps.background.drain();
    assert.deepEqual(numbers, ['639179009101']);
    const leftRow = (await app.deps.store.repo(C.alertDeliveries).find({ where: { advisory_id: a.id, user_id: jocelyn.user_id! } }))[0]!;
    assert.deepEqual([leftRow.state, leftRow.error, leftRow.retry_eligible], ['cancelled', 'LEFT_AUDIENCE', false]);
    const history = (await ok('GET', a.path + '/history?limit=50', head)).items as { action: string; reason: string }[];
    assert.match(history.find((h) => h.action === 'send')!.reason, /not sent: no longer in this audience; not texted \(1\)/);
    // Back in the audience: the next send texts her once, on the same row.
    await member(c.id, jocelyn.user_id!, true);
    r = await sms(a.path, r.json().advisory_version);
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(
      r.json().deliveries.map((d: { id: string; user_id: string; attempt_number: number }) => [d.id, d.user_id, d.attempt_number]),
      [[leftRow.id, jocelyn.user_id, 1]],
    );
    assert.deepEqual(r.json().skipped, { already_has_attempt: 1 });
    await app.deps.background.drain();
    assert.deepEqual(numbers.sort(), ['639179009101', '639179009103']);
    // Withdrawal still ends it for everyone who received it.
    const w = await ok('POST', a.path + '/withdraw', head, {
      client_uuid: randomUUID(),
      expected_version: r.json().advisory_version,
      reason: 'Sample withdrawal',
    });
    assert.equal(w.approval_current, false);
    assert.equal((await seen(ROSARIO)).state, 'withdrawn');
  });

  it('(4) a recipient removed between the send and the provider call is not texted', async () => {
    const rosario = await account(ROSARIO);
    const jocelyn = await account(JOCELYN);
    const c = await community('Tawad market (sample)');
    await member(c.id, rosario.user_id!, true);
    await member(c.id, jocelyn.user_id!, true);
    const a = await advisory(c.id, true);
    const r = await sms(a.path, a.bundle.advisory.version);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().deliveries.length, 2);
    await member(c.id, jocelyn.user_id!, false);
    await app.deps.background.drain();
    assert.deepEqual(numbers, ['639179009101']);
    const hers = (await app.deps.store.repo(C.alertDeliveries).find({ where: { advisory_id: a.id, user_id: jocelyn.user_id! } }))[0]!;
    assert.deepEqual([hers.state, hers.error], ['cancelled', 'LEFT_AUDIENCE']);
  });

  it('(4) an advisory not yet published still needs approving again after an audience change', async () => {
    const rosario = await account(ROSARIO);
    const danilo = await account(DANILO);
    const c = await community('Tawad riverbank (sample)');
    await member(c.id, rosario.user_id!, true);
    const a = await advisory(c.id, false);
    assert.equal(a.bundle.approval_current, true);
    await member(c.id, danilo.user_id!, true);
    assert.equal((await ok('GET', a.path, head)).approval_current, false);
    const r = await call('POST', a.path + '/publish', head, {
      client_uuid: randomUUID(),
      expected_version: a.bundle.advisory.version,
      reason: 'Sample',
    });
    assert.equal(r.statusCode, 409, r.body);
    assert.equal(r.json().error.code, 'ADVISORY_APPROVAL_STALE');
  });

  it('(4) an advisory published before BE-24 gets its recipients from its inbox notices at boot and stays current', async () => {
    const rosario = await account(ROSARIO);
    const danilo = await account(DANILO);
    const c = await community('Tawad hillside (sample)');
    await member(c.id, rosario.user_id!, true);
    const a = await advisory(c.id, true);
    // Make it look like a row saved before BE-24: no publication, no recipient rows.
    const row = await app.deps.store.repo(C.alertAdvisories).require(a.id);
    await app.deps.store.repo(C.alertAdvisories).update(a.id, { publication: null });
    for (const x of await app.deps.store.repo(C.alertRecipients).find({ where: { advisory_id: a.id } }))
      await app.deps.store.repo(C.alertRecipients).delete(x.id);
    await member(c.id, danilo.user_id!, true);
    assert.equal((await ok('GET', a.path, head)).approval_current, false, 'the old rule, before the boot step');
    assert.equal(await recordEarlierPublications(app.deps.store, app.deps.clock), 1);
    assert.equal(await recordEarlierPublications(app.deps.store, app.deps.clock), 0, 'once');
    const after = await app.deps.store.repo(C.alertAdvisories).require(a.id);
    assert.deepEqual(
      { ...after.publication },
      { audience_fingerprint: row.approval!.audience_fingerprint, recipient_count: 1, captured_at: row.published_at, source: 'migrated' },
    );
    assert.equal((await ok('GET', a.path, head)).approval_current, true);
    const own = await ok('GET', '/citizen/alert-advisories/' + a.id, bearer(await signIn(app, ROSARIO)));
    assert.deepEqual([own.state, own.audience_label], ['current', 'Tawad hillside (sample)']);
    assert.equal((await call('GET', '/citizen/alert-advisories/' + a.id, bearer(await signIn(app, DANILO)))).statusCode, 404);
    assert.equal(
      (await app.deps.store.repo(C.auditLog).find({ where: { action: 'alert.publication_recorded', entity_id: a.id } })).length,
      1,
    );
  });
});
