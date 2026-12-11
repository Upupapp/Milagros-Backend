// BE-16: what the portal's Advisories › Audiences page needs: member counts, a community's members and a resident search
// in its barangay, all under the community's own office and barangay scope. Demo residents and role-named staff only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { manilaDate } from '../../src/lib/time.ts'; // the server checks due dates against the Manila day
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

describe('BE-16: advisory audiences (communities) for the portal', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  let mdrrmo: H;
  let head: H;
  let office: string;
  let tawad: string;
  let community: { id: string; version: number };
  const at = () => app.deps.clock.now().toISOString();
  const until = () => new Date(app.deps.clock.now().getTime() + 30 * 86400000).toISOString();
  const account = async (email: string) => (await app.deps.store.repo(C.residentAccounts).findOne({ email }))!;
  const ok = async (method: string, url: string, h: H, body?: unknown, status = 200) => {
    const r = await call(method, url, h, body);
    assert.equal(r.statusCode, status, r.body);
    return r.json();
  };
  const setMember = async (h: H, email: string, active: boolean) => {
    const a = await account(email);
    const old = await app.deps.store.repo(C.alertMemberships).findOne({ community_id: community.id, user_id: a.user_id! });
    return call('PUT', `/staff/alert-communities/${community.id}/members/${a.user_id}`, h, {
      client_uuid: randomUUID(),
      expected_version: old?.version ?? 0,
      provenance: { source: 'Sample: Barangay Tawad household list', checked_at: at(), expires_at: until() },
      active,
    });
  };

  before(async () => {
    app = await buildDemoApp();
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    mdrrmo = bearer(await signIn(app, staff('mdrrmo1')));
    head = bearer(await signIn(app, staff('mdrrmo-head')));
    office = (await app.deps.store.repo(C.offices).findOne({ key: 'mdrrmo' }))!.id;
    tawad = (await app.deps.store.repo(C.barangays).findOne({ name: 'Tawad' }))!.id;
    community = await ok(
      'POST',
      '/staff/alert-communities',
      mdrrmo,
      {
        client_uuid: randomUUID(),
        data: {
          office_id: office,
          barangay_id: tawad,
          name: 'Tawad creekside households (sample)',
          provenance: { source: 'Sample: Barangay Tawad household list', checked_at: at(), expires_at: until() },
          active: true,
        },
      },
      201,
    );
  });
  after(() => app.close());

  it("the list carries each community's member count; members lists the active ones with the total", async () => {
    let list = await ok('GET', '/staff/alert-communities', mdrrmo);
    assert.equal(list.items.find((c: { id: string }) => c.id === community.id).member_count, 0);
    for (const email of ['jocelyn.ramos@example.com', 'rosario.villanueva@example.com'])
      assert.equal((await setMember(mdrrmo, email, true)).statusCode, 200);
    list = await ok('GET', '/staff/alert-communities', head);
    assert.equal(list.items.find((c: { id: string }) => c.id === community.id).member_count, 2);
    const members = await ok('GET', `/staff/alert-communities/${community.id}/members`, mdrrmo);
    assert.equal(members.total, 2);
    assert.deepEqual(members.items.map((m: { display_name: string }) => m.display_name).sort(), ['Jocelyn Ramos', 'Rosario Villanueva']);
    for (const m of members.items) {
      assert.equal(m.current, true);
      assert.equal(typeof m.version, 'number');
      // Minimal identity: no contacts.
      assert.equal('mobile' in m || 'email' in m || 'address' in m, false);
    }
    // One page at a time.
    const first = await ok('GET', `/staff/alert-communities/${community.id}/members?limit=1`, mdrrmo);
    assert.equal(first.items.length, 1);
    assert.ok(first.next_cursor);
  });

  it("candidates: residents of the community's barangay only, by name or resident number, with their membership", async () => {
    const short = await call('GET', `/staff/alert-communities/${community.id}/candidates?q=r`, mdrrmo);
    assert.equal(short.statusCode, 400);
    assert.equal(short.json().error.code, 'VALIDATION_FAILED');
    const r = await ok('GET', `/staff/alert-communities/${community.id}/candidates?q=villanueva`, mdrrmo);
    assert.deepEqual(r.items.map((c: { display_name: string }) => c.display_name).sort(), ['Danilo Villanueva', 'Rosario Villanueva']);
    const rosario = r.items.find((c: { display_name: string }) => c.display_name === 'Rosario Villanueva');
    assert.equal(rosario.membership.community_id, community.id);
    assert.equal(rosario.membership.community_name, 'Tawad creekside households (sample)');
    assert.equal(rosario.membership.active, true);
    assert.equal(r.items.find((c: { display_name: string }) => c.display_name === 'Danilo Villanueva').membership, null);
    assert.deepEqual(
      rosario.memberships.map((m: { community_id: string }) => m.community_id),
      [community.id],
    );
    // Armando Cruz lives in Bacolod: not a candidate for a Tawad community.
    assert.equal((await ok('GET', `/staff/alert-communities/${community.id}/candidates?q=armando`, mdrrmo)).items.length, 0);
    const byNumber = await account('jocelyn.ramos@example.com');
    assert.ok(
      (await ok('GET', `/staff/alert-communities/${community.id}/candidates?q=${byNumber.resident_no}`, mdrrmo)).items.some(
        (c: { user_id: string }) => c.user_id === byNumber.user_id,
      ),
    );
  });

  it('an advisory to the community reaches its members only', async () => {
    const issued = at(),
      expires = new Date(app.deps.clock.now().getTime() + 86400000).toISOString();
    const content = {
      office_id: office,
      title: 'Sample flood warning: Tawad creek',
      authority: 'MDRRMO (sample)',
      authority_source: 'Sample check',
      level: 'warning',
      audience: 'communities',
      community_ids: [community.id],
      body: 'Sample: the creek is rising.',
      protective_action: 'Sample: move to higher ground.',
      assistance: 'Sample: call the MDRRMO.',
      assistance_source: 'Sample source',
      source_url: null,
      issued_at: issued,
      expires_at: expires,
      push_text: 'Sample flood warning',
      sms_text: 'Sample flood warning',
    };
    let b = await ok('POST', '/staff/alert-advisories', mdrrmo, { client_uuid: randomUUID(), content }, 201);
    assert.equal(b.audience.known_registered_eligible, 2);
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
    // Unresolved Tawad accounts (not in the community) need an accountable follow-up before publishing, as for any advisory.
    b = await ok('POST', path + '/followup', mdrrmo, {
      client_uuid: randomUUID(),
      expected_version: b.advisory.version,
      community_id: community.id,
      owner_person_id: 'mdrrmo1',
      finding: 'Sample: some households have no app account.',
      action: 'Sample: barangay tanod tells them in person.',
      due_on: manilaDate(app.deps.clock.now()),
    });
    await ok('POST', path + '/publish', head, {
      client_uuid: randomUUID(),
      expected_version: b.advisory.version,
      reason: 'Sample publication',
    });
    await app.deps.background.drain();
    const feed = async (email: string) =>
      (await ok('GET', '/citizen/alert-feed', bearer(await signIn(app, email)))).items.map((a: { id: string }) => a.id);
    assert.ok((await feed('jocelyn.ramos@example.com')).includes(b.advisory.id));
    assert.ok((await feed('rosario.villanueva@example.com')).includes(b.advisory.id));
    assert.ok(!(await feed('danilo.villanueva@example.com')).includes(b.advisory.id));
    assert.ok(!(await feed('armando.cruz@example.com')).includes(b.advisory.id));
  });

  it('removing a member (active false) drops them from the list and the count', async () => {
    assert.equal((await setMember(mdrrmo, 'rosario.villanueva@example.com', false)).statusCode, 200);
    const members = await ok('GET', `/staff/alert-communities/${community.id}/members`, mdrrmo);
    assert.deepEqual(
      members.items.map((m: { display_name: string }) => m.display_name),
      ['Jocelyn Ramos'],
    );
    assert.equal(members.total, 1);
    assert.equal(
      (await ok('GET', '/staff/alert-communities', mdrrmo)).items.find((c: { id: string }) => c.id === community.id).member_count,
      1,
    );
    const r = await ok('GET', `/staff/alert-communities/${community.id}/candidates?q=rosario`, mdrrmo);
    assert.equal(r.items[0].membership.active, false);
  });

  it("members and candidates need Manage advisory targeting and the community's barangay", async () => {
    const viewer = bearer(await signIn(app, staff('viewer')));
    await ok('PUT', '/staff/users/viewer/grants', sa, {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['advisories-and-alerts'], items: { 'Advisories & alerts': ['View'] } } },
    });
    const acl = await app.deps.store.repo(C.alertAccess).findOne({ person_id: 'viewer' });
    await ok('PUT', '/staff/alert-office-access/viewer', sa, { expected_version: acl?.version ?? 0, office_ids: [office] });
    for (const url of [`/staff/alert-communities/${community.id}/members`, `/staff/alert-communities/${community.id}/candidates?q=ramos`]) {
      const r = await call('GET', url, viewer);
      assert.equal(r.statusCode, 403, url);
    }
    await ok('PUT', '/staff/users/viewer/grants', sa, {
      scope: ['Bacolod'],
      tabs: { sakuna: { subs: ['advisories-and-alerts'], items: { 'Advisories & alerts': ['View', 'Manage advisory targeting'] } } },
    });
    for (const url of [`/staff/alert-communities/${community.id}/members`, `/staff/alert-communities/${community.id}/candidates?q=ramos`]) {
      const r = await call('GET', url, viewer);
      assert.equal(r.statusCode, 403, url);
      assert.equal(r.json().error.code, 'OUT_OF_SCOPE', url);
    }
    // Their own barangay's list does not show the Tawad community.
    assert.ok(!(await ok('GET', '/staff/alert-communities', viewer)).items.some((c: { id: string }) => c.id === community.id));
  });
});
