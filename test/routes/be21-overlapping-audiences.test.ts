// BE-21 (owner, 18 Nov 2026, "Allow overlapping groups"): a resident can be in several advisory communities at once.
// Membership is per (community, resident); adding or removing one leaves the others alone; an advisory to several
// communities reaches each resident once (inbox, push, SMS). Demo residents and role-named staff only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { LocalSandboxAlertTransport } from '../../src/adapters/alerts/local-sandbox.ts';
import { C } from '../../src/data/collections.ts';
import { manilaDate } from '../../src/lib/time.ts'; // the server checks due dates against the Manila day
import { setAdvisoryPush } from '../../src/modules/alerts/push.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

describe('BE-21: overlapping advisory audiences', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let mdrrmo: H;
  let head: H;
  let office: string;
  let tawad: string;
  let creek: { id: string };
  let school: { id: string };
  let jocelyn: { user_id: string };
  let rosario: { user_id: string };
  const at = () => app.deps.clock.now().toISOString();
  const until = () => new Date(app.deps.clock.now().getTime() + 30 * 86400000).toISOString();
  const ok = async (method: string, url: string, h: H, body?: unknown, status = 200) => {
    const r = await call(method, url, h, body);
    assert.equal(r.statusCode, status, r.body);
    return r.json();
  };
  const version = async (communityId: string, userId: string) =>
    (await app.deps.store.repo(C.alertMemberships).findOne({ community_id: communityId, user_id: userId }))?.version ?? 0;
  const put = async (communityId: string, userId: string, active: boolean) =>
    call('PUT', `/staff/alert-communities/${communityId}/members/${userId}`, mdrrmo, {
      client_uuid: randomUUID(),
      expected_version: await version(communityId, userId),
      provenance: { source: 'Sample: Barangay Tawad household list', checked_at: at(), expires_at: until() },
      active,
    });
  const names = async (communityId: string) =>
    (await ok('GET', `/staff/alert-communities/${communityId}/members`, mdrrmo)).items
      .map((m: { display_name: string }) => m.display_name)
      .sort();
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

  before(async () => {
    app = await buildDemoApp();
    call = caller(app);
    mdrrmo = bearer(await signIn(app, staff('mdrrmo1')));
    head = bearer(await signIn(app, staff('mdrrmo-head')));
    office = (await app.deps.store.repo(C.offices).findOne({ key: 'mdrrmo' }))!.id;
    tawad = (await app.deps.store.repo(C.barangays).findOne({ name: 'Tawad' }))!.id;
    creek = await community('Tawad creekside households (sample)');
    school = await community('Tawad school zone (sample)');
    jocelyn = (await app.deps.store.repo(C.residentAccounts).findOne({ email: 'jocelyn.ramos@example.com' }))! as { user_id: string };
    rosario = (await app.deps.store.repo(C.residentAccounts).findOne({ email: 'rosario.villanueva@example.com' }))! as { user_id: string };
  });
  after(() => app.close());

  it('a resident joins a second community without leaving the first; candidates list both', async () => {
    assert.equal((await put(creek.id, jocelyn.user_id, true)).statusCode, 200);
    assert.equal((await put(creek.id, rosario.user_id, true)).statusCode, 200);
    const second = await put(school.id, jocelyn.user_id, true);
    assert.equal(second.statusCode, 200, second.body);
    assert.equal(second.json().version, 1);
    assert.deepEqual(await names(creek.id), ['Jocelyn Ramos', 'Rosario Villanueva']);
    assert.deepEqual(await names(school.id), ['Jocelyn Ramos']);
    const counts = (await ok('GET', '/staff/alert-communities', mdrrmo)).items;
    assert.equal(counts.find((c: { id: string }) => c.id === creek.id).member_count, 2);
    assert.equal(counts.find((c: { id: string }) => c.id === school.id).member_count, 1);
    const found = (await ok('GET', `/staff/alert-communities/${school.id}/candidates?q=jocelyn`, mdrrmo)).items.find(
      (c: { user_id: string }) => c.user_id === jocelyn.user_id,
    );
    assert.equal(found.membership.community_id, school.id, "membership is this community's");
    assert.deepEqual(
      found.memberships.map((m: { community_name: string; active: boolean }) => [m.community_name, m.active]),
      [
        ['Tawad creekside households (sample)', true],
        ['Tawad school zone (sample)', true],
      ],
    );
    const rosa = (await ok('GET', `/staff/alert-communities/${school.id}/candidates?q=rosario`, mdrrmo)).items[0];
    assert.equal(rosa.membership, null, 'not in this community yet: version 0');
    assert.equal(rosa.memberships.length, 1);
    // A stale version is refused per membership.
    const stale = await call('PUT', `/staff/alert-communities/${school.id}/members/${jocelyn.user_id}`, mdrrmo, {
      client_uuid: randomUUID(),
      expected_version: 0,
      provenance: { source: 'Sample', checked_at: at(), expires_at: until() },
      active: true,
    });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().error.code, 'VERSION_CONFLICT');
    assert.equal((await ok('GET', `/staff/alert-communities/${school.id}/members/${jocelyn.user_id}`, mdrrmo)).community_id, school.id);
  });

  it('an advisory to both communities counts, notifies and sends to the shared resident once', async () => {
    const sms = new LocalSandboxAlertTransport(Buffer.alloc(32, 21));
    app.deps.alertTransport = sms;
    await app.deps.store.run((tx) => setAdvisoryPush(tx, true, 'test'));
    const citizen = bearer(await signIn(app, 'jocelyn.ramos@example.com'));
    await ok('POST', '/devices', citizen, { push_token: 'be21-device-' + randomUUID(), platform: 'web' }, 201);
    const content = {
      office_id: office,
      title: 'Sample flood warning: Tawad',
      authority: 'MDRRMO (sample)',
      authority_source: 'Sample check',
      level: 'warning',
      audience: 'communities',
      community_ids: [creek.id, school.id],
      body: 'Sample: the creek is rising.',
      protective_action: 'Sample: move to higher ground.',
      assistance: 'Sample: call the MDRRMO.',
      assistance_source: 'Sample source',
      source_url: null,
      issued_at: at(),
      expires_at: new Date(app.deps.clock.now().getTime() + 86400000).toISOString(),
      push_text: 'Sample: the creek is rising.',
      sms_text: 'Sample: the creek is rising.',
    };
    let b = await ok('POST', '/staff/alert-advisories', mdrrmo, { client_uuid: randomUUID(), content }, 201);
    assert.equal(b.audience.known_registered_eligible, 2, 'Jocelyn and Rosario, each once');
    const coverage = (id: string) =>
      b.audience.communities.find((c: { community_id: string }) => c.community_id === id).known_registered_eligible;
    assert.deepEqual([coverage(creek.id), coverage(school.id)], [2, 1], 'each community counts its own members');
    const path = '/staff/alert-advisories/' + b.advisory.id;
    const checks = { audience: true, action: true, equivalence: true };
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
    for (const id of [creek.id, school.id])
      b = await ok('POST', path + '/followup', mdrrmo, {
        client_uuid: randomUUID(),
        expected_version: b.advisory.version,
        community_id: id,
        owner_person_id: 'mdrrmo1',
        finding: 'Sample: some households have no app account.',
        action: 'Sample: the barangay tells them in person.',
        due_on: manilaDate(app.deps.clock.now()),
      });
    b = await ok('POST', path + '/publish', head, {
      client_uuid: randomUUID(),
      expected_version: b.advisory.version,
      reason: 'Sample publication',
    });
    await app.deps.background.drain();
    const inbox = (
      await app.deps.store.repo(C.notifications).find({ where: { user_id: jocelyn.user_id, kind: 'alert.published' } })
    ).filter((n) => n.data['advisory_id'] === b.advisory.id);
    assert.equal(inbox.length, 1, 'one inbox notice');
    assert.equal(
      (await app.deps.store.repo(C.deliveryLog).find({ where: { notification_id: inbox[0]!.id } })).length,
      1,
      'one push for her one phone',
    );
    const own = await ok('GET', '/citizen/alert-advisories/' + b.advisory.id, citizen);
    assert.equal(own.audience_label, 'Tawad creekside households (sample), Tawad school zone (sample)');
    const sent = await ok('POST', path + '/send', head, {
      client_uuid: randomUUID(),
      expected_version: b.advisory.version,
      channels: ['push', 'sms'],
    });
    const hers = sent.deliveries
      .filter((d: { user_id: string }) => d.user_id === jocelyn.user_id)
      .map((d: { channel: string }) => d.channel)
      .sort();
    assert.deepEqual(hers, ['push', 'sms'], 'one attempt per channel');
    assert.equal(
      sent.deliveries.filter((d: { user_id: string; channel: string }) => d.user_id === rosario.user_id && d.channel === 'sms').length,
      1,
    );
  });

  it('removing her from one community keeps the other; a published advisory keeps its approval (BE-24)', async () => {
    const advisory = (await app.deps.store.repo(C.alertAdvisories).find({ where: { state: 'Published' } })).find((a) =>
      a.content.community_ids.includes(school.id),
    )!;
    assert.equal((await ok('GET', '/staff/alert-advisories/' + advisory.id, mdrrmo)).approval_current, true);
    assert.equal((await put(school.id, jocelyn.user_id, false)).statusCode, 200);
    assert.deepEqual(await names(school.id), []);
    assert.deepEqual(await names(creek.id), ['Jocelyn Ramos', 'Rosario Villanueva']);
    const held = await app.deps.store.repo(C.alertMemberships).find({ where: { user_id: jocelyn.user_id } });
    assert.deepEqual(
      held.map((m) => [m.community_id, m.active]).sort(),
      [
        [creek.id, true],
        [school.id, false],
      ].sort(),
    );
    // BE-24 (owner, 19 Nov 2026): already published, so it keeps its approval and still opens for her, labelled with the
    // communities she was in when it was published (an unpublished one needs approving again: be24-owner-decisions).
    assert.equal((await ok('GET', '/staff/alert-advisories/' + advisory.id, mdrrmo)).approval_current, true);
    const own = await ok('GET', '/citizen/alert-advisories/' + advisory.id, bearer(await signIn(app, 'jocelyn.ramos@example.com')));
    assert.equal(own.audience_label, 'Tawad creekside households (sample), Tawad school zone (sample)');
  });

  it('the deprecated PUT /staff/alert-memberships/{userId} sets only the community in its body', async () => {
    const r = await call('PUT', '/staff/alert-memberships/' + rosario.user_id, mdrrmo, {
      client_uuid: randomUUID(),
      expected_version: 0,
      community_id: school.id,
      provenance: { source: 'Sample', checked_at: at(), expires_at: until() },
      active: true,
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(await names(creek.id), ['Jocelyn Ramos', 'Rosario Villanueva']);
    assert.deepEqual(await names(school.id), ['Rosario Villanueva']);
  });

  it('a membership row saved before BE-21 (one per resident) is read as it is, and the resident can join another', async () => {
    // Rows written before BE-21 have the same fields; only the unique key changed (Postgres: migration 0006).
    const danilo = (await app.deps.store.repo(C.residentAccounts).findOne({ email: 'danilo.villanueva@example.com' }))!;
    const user = await app.deps.store.repo(C.users).require(danilo.user_id!);
    const { accountFingerprint } = await import('../../src/modules/alerts/audience.ts');
    await app.deps.store.repo(C.alertMemberships).insert({
      user_id: danilo.user_id!,
      community_id: creek.id,
      provenance: { source: 'Sample: saved before BE-21', checked_at: at(), expires_at: until() },
      active: true,
      account_fingerprint: accountFingerprint(user, danilo),
    });
    assert.deepEqual(await names(creek.id), ['Danilo Villanueva', 'Jocelyn Ramos', 'Rosario Villanueva']);
    assert.equal((await put(school.id, danilo.user_id!, true)).statusCode, 200);
    assert.deepEqual(await names(creek.id), ['Danilo Villanueva', 'Jocelyn Ramos', 'Rosario Villanueva']);
    assert.deepEqual(await names(school.id), ['Danilo Villanueva', 'Rosario Villanueva']);
  });
});
