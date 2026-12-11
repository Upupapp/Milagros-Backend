// E2E 10 Dec 2026 (Admin Portal flow 04): the follow-up form chooses its owner from GET /staff/alert-followup-owners
// (exactly the people the follow-up accepts), and publishing asks for a follow-up only in the communities that leave
// residents with the app unreached (each community's own unresolved_registered, no longer the advisory's total).
// Demo residents and role-named sample staff only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { manilaDate } from '../../src/lib/time.ts';
import { bearer, buildDemoApp, PERLITA, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

type Owner = { person_id: string; display_name: string };
type Coverage = { community_id: string; unresolved_registered: number | null; missing_phone: number; missing_device: number };

describe('E2E 10 Dec 2026: advisory follow-up owners and per-community coverage', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  let mdrrmo: H;
  let head: H;
  let office: string;
  let tawad: string;
  let jamorawon: string;
  const at = () => app.deps.clock.now().toISOString();
  const until = () => new Date(app.deps.clock.now().getTime() + 30 * 86400000).toISOString();
  const ok = async (method: string, url: string, h: H, body?: unknown, status = 200) => {
    const r = await call(method, url, h, body);
    assert.equal(r.statusCode, status, r.body);
    return r.json();
  };
  const community = async (barangayId: string, name: string): Promise<{ id: string }> =>
    ok(
      'POST',
      '/staff/alert-communities',
      mdrrmo,
      {
        client_uuid: randomUUID(),
        data: {
          office_id: office,
          barangay_id: barangayId,
          name,
          provenance: { source: 'Sample: barangay household list', checked_at: at(), expires_at: until() },
          active: true,
        },
      },
      201,
    );
  const join = (communityId: string, userId: string) =>
    ok('PUT', `/staff/alert-communities/${communityId}/members/${userId}`, mdrrmo, {
      client_uuid: randomUUID(),
      expected_version: 0,
      provenance: { source: 'Sample: barangay household list', checked_at: at(), expires_at: until() },
      active: true,
    });
  const phone = (userId: string) =>
    app.deps.store.repo(C.devices).insert({
      user_id: userId,
      push_token: 'e2e-followup-' + randomUUID(),
      platform: 'android',
      app_version: null,
      last_seen_at: at(),
    });
  const owners = (communityId: string, h = mdrrmo) => call('GET', `/staff/alert-followup-owners?community_id=${communityId}`, h);
  const listed = async (communityId: string) => {
    const r = await owners(communityId);
    assert.equal(r.statusCode, 200, r.body);
    return (r.json().items as Owner[]).map((o) => o.person_id);
  };
  const lookup = (personId: string, communityId: string) =>
    call('GET', `/staff/alert-followup-owners/${personId}?community_id=${communityId}`, mdrrmo);
  const grantViewer = (scope: 'lgu' | string[], actions: string[]) =>
    ok('PUT', '/staff/users/viewer/grants', sa, {
      scope,
      tabs: { sakuna: { subs: ['advisories-and-alerts'], items: { 'Advisories & alerts': actions } } },
    });

  beforeEach(async () => {
    app = await buildDemoApp();
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    mdrrmo = bearer(await signIn(app, staff('mdrrmo1')));
    head = bearer(await signIn(app, staff('mdrrmo-head')));
    office = (await app.deps.store.repo(C.offices).findOne({ key: 'mdrrmo' }))!.id;
    tawad = (await app.deps.store.repo(C.barangays).findOne({ name: 'Tawad' }))!.id;
    jamorawon = (await app.deps.store.repo(C.barangays).findOne({ name: 'Jamorawon' }))!.id;
  });
  afterEach(() => app.close());

  it('lists, by name, exactly the staff a follow-up accepts as owner for the community', async () => {
    const c = await community(tawad, 'Tawad riverside households (sample)');
    const r = await owners(c.id);
    assert.equal(r.statusCode, 200, r.body);
    const items = r.json().items as Owner[];
    const ids = items.map((o) => o.person_id);
    for (const id of ['sa', 'mdrrmo-head', 'mdrrmo1']) assert.ok(ids.includes(id), `${id} is listed`);
    for (const id of ['viewer', 'tawad1', 'mswdo2', 'editor1']) assert.ok(!ids.includes(id), `${id} is not listed`);
    assert.deepEqual(
      items.map((o) => o.display_name),
      items.map((o) => o.display_name).sort((a, b) => a.localeCompare(b)),
      'sorted by display_name',
    );
    for (const o of items) assert.deepEqual(Object.keys(o).sort(), ['display_name', 'person_id'], 'a name only, no contacts');
    // The same rule as the follow-up itself: everyone listed resolves as an owner; someone left out does not.
    for (const o of items) assert.equal((await lookup(o.person_id, c.id)).statusCode, 200, o.person_id);
    assert.equal((await lookup('viewer', c.id)).statusCode, 404);
    // Given the advisory office (whole LGU, Advisories & alerts View), the auditor is listed ...
    await grantViewer('lgu', ['View']);
    await ok('PUT', '/staff/alert-office-access/viewer', sa, { expected_version: 0, office_ids: [office] });
    assert.ok((await listed(c.id)).includes('viewer'));
    assert.equal((await lookup('viewer', c.id)).statusCode, 200);
    // ... but not when the community's barangay is outside their scope ...
    await grantViewer(['Bacolod'], ['View']);
    assert.ok(!(await listed(c.id)).includes('viewer'));
    assert.equal((await lookup('viewer', c.id)).statusCode, 404);
    // ... nor once their account is turned off.
    await grantViewer('lgu', ['View']);
    assert.ok((await listed(c.id)).includes('viewer'));
    const user = (await app.deps.store.repo(C.users).findOne({ email: staff('viewer') }))!;
    await app.deps.store.repo(C.users).update(user.id, { disabled_at: at() });
    assert.ok(!(await listed(c.id)).includes('viewer'));
    assert.equal((await lookup('viewer', c.id)).statusCode, 404);
  });

  it('needs community_id, as a UUID of a community that exists', async () => {
    for (const query of ['', '?community_id=', '?community_id=not-a-uuid']) {
      const r = await call('GET', '/staff/alert-followup-owners' + query, mdrrmo);
      assert.equal(r.statusCode, 400, r.body);
      assert.equal(r.json().error.code, 'VALIDATION_FAILED');
    }
    assert.equal((await owners(randomUUID())).statusCode, 404);
  });

  it('refuses without sign-in, to a resident, without the follow-up action, outside the barangays and without the office', async () => {
    const c = await community(tawad, 'Tawad riverside households (sample)');
    const url = `/staff/alert-followup-owners?community_id=${c.id}`;
    assert.equal((await call('GET', url)).statusCode, 401);
    assert.equal((await call('GET', url, bearer(await signIn(app, PERLITA)))).statusCode, 403);
    assert.equal((await call('GET', url, bearer(await signIn(app, staff('tawad1'))))).statusCode, 403, 'no Advisories & alerts');
    const viewer = bearer(await signIn(app, staff('viewer')));
    await grantViewer('lgu', ['View']);
    const acl = await ok('PUT', '/staff/alert-office-access/viewer', sa, { expected_version: 0, office_ids: [office] });
    assert.equal((await call('GET', url, viewer)).statusCode, 403, 'View alone does not manage follow-ups');
    await grantViewer('lgu', ['View', 'Manage advisory followup']);
    assert.equal((await call('GET', url, viewer)).statusCode, 200);
    await grantViewer(['Bacolod'], ['View', 'Manage advisory followup']);
    let r = await call('GET', url, viewer);
    assert.equal(r.statusCode, 403, r.body);
    assert.equal(r.json().error.code, 'OUT_OF_SCOPE');
    await grantViewer('lgu', ['View', 'Manage advisory followup']);
    await ok('PUT', '/staff/alert-office-access/viewer', sa, { expected_version: acl.version, office_ids: [] });
    r = await call('GET', url, viewer);
    assert.equal(r.statusCode, 403, r.body);
    assert.equal(r.json().error.code, 'ALERT_OFFICE_UNASSIGNED');
  });

  it('asks for a follow-up only in the community that leaves residents with the app unreached', async () => {
    // Jamorawon: every resident with the app joins, each with a mobile number and a phone for push.
    const covered = await community(jamorawon, 'Jamorawon coastal households (sample)');
    const accounts = (await app.deps.store.repo(C.residentAccounts).find({ where: { barangay_id: jamorawon } })).filter(
      (a) => !!a.user_id && !a.import_id && !a.blocked,
    );
    const users = new Map((await app.deps.store.repo(C.users).find({ in: { id: accounts.map((a) => a.user_id!) } })).map((u) => [u.id, u]));
    const residents = accounts.filter((a) => users.get(a.user_id!)?.kind === 'citizen' && !users.get(a.user_id!)?.disabled_at);
    assert.ok(residents.length > 0, 'a demo resident with the app in Jamorawon');
    for (const a of residents) {
      assert.ok(a.mobile, `${a.resident_no} has a mobile number`);
      await join(covered.id, a.user_id!);
      await phone(a.user_id!);
    }
    // Tawad: one of its residents with the app joins; the others are not reached.
    const partial = await community(tawad, 'Tawad riverside households (sample)');
    const jocelyn = (await app.deps.store.repo(C.residentAccounts).findOne({ email: 'jocelyn.ramos@example.com' }))!;
    await join(partial.id, jocelyn.user_id!);
    await phone(jocelyn.user_id!);

    let b = await ok(
      'POST',
      '/staff/alert-advisories',
      mdrrmo,
      {
        client_uuid: randomUUID(),
        content: {
          office_id: office,
          title: 'Sample flood warning: Jamorawon and Tawad',
          authority: 'MDRRMO (sample)',
          authority_source: 'Sample check',
          level: 'warning',
          audience: 'communities',
          community_ids: [covered.id, partial.id],
          body: 'Sample: the river is rising.',
          protective_action: 'Sample: move to higher ground.',
          assistance: 'Sample: call the MDRRMO.',
          assistance_source: 'Sample source',
          source_url: null,
          issued_at: at(),
          expires_at: new Date(app.deps.clock.now().getTime() + 86400000).toISOString(),
          push_text: 'Sample: the river is rising.',
          sms_text: 'Sample: the river is rising.',
        },
      },
      201,
    );
    const coverage = (id: string) => (b.audience.communities as Coverage[]).find((c) => c.community_id === id)!;
    const full = coverage(covered.id);
    assert.deepEqual([full.unresolved_registered, full.missing_phone, full.missing_device], [0, 0, 0], 'Jamorawon is fully covered');
    const gap = coverage(partial.id).unresolved_registered;
    assert.ok(typeof gap === 'number' && gap > 0, 'Tawad residents with the app who are not reached');
    assert.equal(b.audience.unresolved_registered, gap, "the advisory's total is unchanged: each resident no community reaches, once");

    const path = '/staff/alert-advisories/' + b.advisory.id;
    const key = () => ({ client_uuid: randomUUID(), expected_version: b.advisory.version });
    const checks = { audience: true, action: true, equivalence: true };
    b = await ok('POST', path + '/review', mdrrmo, { ...key(), checks, source: 'Sample review' });
    b = await ok('POST', path + '/approve', head, { ...key(), checks, source: 'Sample approval' });
    const refused = await call('POST', path + '/publish', head, { ...key(), reason: 'Sample publication' });
    assert.equal(refused.statusCode, 409, refused.body);
    assert.equal(refused.json().error.code, 'COVERAGE_FOLLOWUP_REQUIRED', 'Tawad still needs its follow-up');
    b = await ok('POST', path + '/followup', mdrrmo, {
      ...key(),
      community_id: partial.id,
      owner_person_id: 'mdrrmo1',
      finding: 'Sample: some Tawad households with the app are not in the audience.',
      action: 'Sample: the barangay tells them in person.',
      due_on: manilaDate(app.deps.clock.now()),
    });
    // Before this fix the advisory's total stood for every community, so Jamorawon needed a follow-up too.
    b = await ok('POST', path + '/publish', head, { ...key(), reason: 'Sample publication' });
    assert.equal(b.advisory.state, 'Published');
  });
});
