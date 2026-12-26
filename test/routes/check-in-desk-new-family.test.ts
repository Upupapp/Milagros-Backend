import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { roleByKey } from '../../src/modules/access/portal/roles.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

/**
 * A family that isn't on record stands at the center's door (decided 26 Dec 2026): whoever checks families in adds them and notes
 * the help they need, without any right to residents' records. Everything else in those records stays closed to the desk.
 */
const DESK = ['View', 'View evacuee needs', 'Register evacuees', 'Manage evacuation'];
const NEW = { firstName: 'Rosenda', lastName: 'Dumating', birthdate: '1984-06-02', sex: 'Female', barangay: 'Tawad', classes: [] };

describe('check-in desk: a family that is not on record yet', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  let desk: H;
  let clock: ManualClock;
  beforeEach(async () => {
    clock = new ManualClock('2026-12-26T01:00:00Z');
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    desk = bearer(await signIn(app, staff('viewer')));
  });
  afterEach(async () => app.close());

  async function atDesk(actions = DESK, scope: 'lgu' | string[] = 'lgu') {
    const r = await call('PUT', '/staff/users/viewer/grants', sa, {
      scope,
      tabs: { sakuna: { subs: ['evacuee-monitoring'], items: { 'Evacuee monitoring': actions } } },
    });
    assert.equal(r.statusCode, 200, r.body);
  }
  async function added(by = desk, over: Record<string, unknown> = {}) {
    const r = await call('POST', '/staff/residents', by, { ...NEW, ...over });
    assert.equal(r.statusCode, 201, r.body);
    const id = r.json().id as string;
    const home = (await app.deps.store.repo(C.households).findOne({ owner_account_id: id }))!;
    const family = (await app.deps.store.repo(C.families).findOne({ household_id: home.id, owner_account_id: id }))!;
    return { id, home: home.id, family: family.id };
  }
  const member = (over: Record<string, unknown> = {}) => ({
    full_name: 'Bituin Dumating',
    relationship_to_head: 'Daughter',
    birthdate: '2015-03-04',
    sex: 'Female',
    ...over,
  });

  it('the MDRRMO roles that check families in have the four actions', () => {
    const has = roleByKey('mdrrmo')!.grant['sakuna']!.items['Evacuee monitoring']!;
    for (const a of DESK) assert.ok(has.includes(a), a);
  });

  it('adds the head, a member and the help the member needs, with no right to the residents pages', async () => {
    await atDesk();
    const f = await added();
    const head = await app.deps.store.repo(C.residentAccounts).require(f.id);
    assert.equal(head.user_id, null);
    assert.equal(head.status, 'Unverified');

    const open = await call('GET', `/staff/households/${f.id}`, desk);
    assert.equal(open.statusCode, 200, open.body);
    const saved = await call('POST', `/staff/households/${f.home}/members`, desk, member());
    assert.equal(saved.statusCode, 201, saved.body);
    assert.ok(saved.body.includes('Bituin Dumating'));

    const needs = await call('GET', `/staff/families/${f.family}/vulnerability`, desk);
    assert.equal(needs.statusCode, 200, needs.body);
    const { state } = needs.json();
    assert.equal(state.members.length, 2);
    const noted = await call('PATCH', `/staff/families/${f.family}/vulnerability`, desk, {
      expected_version: state.version,
      members: [{ ...state.members[1], assisted: { status: 'required', help: 'Carry from the truck' } }],
    });
    assert.equal(noted.statusCode, 200, noted.body);
    assert.equal(noted.json().state.members[1].assisted.help, 'Carry from the truck');

    // The lists of residents and households stay closed.
    for (const url of ['/staff/registry/people?barangay=Tawad', '/staff/households', '/staff/household-vulnerabilities'])
      assert.equal((await call('GET', url, desk)).statusCode, 403, url);
  });

  it('takes a head whose date of birth nobody knows, only from the desk; the same name there is found (27 Dec 2026)', async () => {
    await atDesk();
    const f = await added(desk, { birthdate: null });
    const head = await app.deps.store.repo(C.residentAccounts).require(f.id);
    assert.equal(head.birthdate, null);
    assert.equal((await call('GET', `/staff/households/${f.id}`, desk)).statusCode, 200);
    // Once more, also with nothing said about the date, is the same person; another middle name is another one.
    const { birthdate: _known, ...unsaid } = NEW;
    const again = await call('POST', '/staff/residents', desk, unsaid);
    assert.deepEqual([again.statusCode, again.json().error?.code], [409, 'ALREADY_IN_REGISTRY'], again.body);
    await added(desk, { birthdate: null, middleName: 'Reyes' });
    const same = await call('POST', '/staff/residents', desk, { ...unsaid, middleName: ' reyes' });
    assert.equal(same.statusCode, 409, same.body);
    // In the registry itself the date is needed.
    const r = await call('PUT', '/staff/users/viewer/grants', sa, {
      scope: 'lgu',
      tabs: { residents: { subs: ['resident-registry'], items: { 'Resident registry': ['View', 'Edit'] } } },
    });
    assert.equal(r.statusCode, 200, r.body);
    const refused = await call('POST', '/staff/residents', desk, { ...unsaid, firstName: 'Corazon' });
    assert.deepEqual([refused.statusCode, refused.json().error?.code], [400, 'VALIDATION_FAILED'], refused.body);
  });

  it('writes nothing of a family record but what its members need', async () => {
    await atDesk();
    const f = await added();
    const url = `/staff/families/${f.family}/vulnerability`;
    const { state } = (await call('GET', url, desk)).json();
    for (const extra of [{ preferences: { pickup: 'At the chapel' } }, { confirm: ['centre'] }]) {
      for (const body of [extra, { members: [state.members[0]], ...extra }]) {
        const r = await call('PATCH', url, desk, { expected_version: state.version, ...body });
        assert.equal(r.statusCode, 403, JSON.stringify(body) + r.body);
      }
    }
    assert.equal((await call('GET', url, sa)).json().state.version, state.version);
  });

  it('opens and changes only a family that staff added in the last 24 hours', async () => {
    await atDesk();
    const f = await added();
    const accounts = app.deps.store.repo(C.residentAccounts);
    const refused = async (id: string, home: string) => {
      const open = await call('GET', `/staff/households/${id}`, desk);
      assert.equal(open.statusCode, 403, open.body);
      const add = await call('POST', `/staff/households/${home}/members`, desk, member({ full_name: 'Somebody Else' }));
      assert.equal(add.statusCode, 403, add.body);
      assert.equal(add.json().error.code, 'NO_ACCESS');
    };
    // Someone with a sign-in of their own keeps their household to themselves.
    const signsIn = new Set((await accounts.all()).filter((a) => a.user_id).map((a) => a.id));
    const home = (await app.deps.store.repo(C.households).all()).find((h) => signsIn.has(h.owner_account_id))!;
    await refused(home.owner_account_id, home.id);
    // A day later the family belongs to whoever edits Households.
    clock.advance(24 * 60 * 60 * 1000 + 60_000);
    desk = bearer(await signIn(app, staff('viewer')));
    await refused(f.id, f.home);
  });

  it('never links a member to another resident', async () => {
    await atDesk();
    const f = await added();
    const other = await added(sa, { firstName: 'Teodora' });
    const r = await call('POST', `/staff/households/${f.home}/members`, desk, member({ linked_account_id: other.id }));
    assert.equal(r.statusCode, 403, r.body);
  });

  it('needs all four actions, and the barangay in the scope', async () => {
    for (const gone of DESK.slice(1)) {
      await atDesk(DESK.filter((a) => a !== gone));
      assert.equal((await call('POST', '/staff/residents', desk, NEW)).statusCode, 403, gone);
    }
    await atDesk(DESK, ['Bacolod']);
    assert.equal((await call('POST', '/staff/residents', desk, NEW)).statusCode, 403, 'another barangay');
    await atDesk();
    await added();
  });

  it('is never open to someone looking at the portal as the desk', async () => {
    await atDesk();
    const looking = { ...sa, 'x-view-as': 'viewer' };
    const r = await call('POST', '/staff/residents', looking, NEW);
    assert.equal(r.statusCode, 403, r.body);
  });
});
