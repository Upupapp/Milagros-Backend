// Administration, 26 Dec 2026 (P1): a program the LGU makes itself can be given to staff and roles like the built-in ones,
// and whoever publishes it goes on working on it. Before, the list access is given from was fixed, so only the Super Admin
// could open a new program, and its maker lost it by publishing it.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { bearer, buildDemoApp, PERLITA, signIn } from '../helpers.ts';
import { caller, staff, withRequiredFiles, type H } from '../request-helpers.ts';

const BEN = 'Typhoon Ben Relief';
type Tick = { group: string; items: string[] };

describe('access to a program the LGU made', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H, head: H, mswdo2: H;
  let key: string;
  const tulong = async (h: H = sa) =>
    (await call('GET', '/staff/access/catalog', h)).json().tabs.find((t: { key: string }) => t.key === 'tulong') as {
      item_groups: Tick[];
      item_labels: Record<string, string>;
    };
  const ticks = async () => (await tulong()).item_groups.flatMap((g) => g.items);
  const user = async (id: string) => (await call('GET', `/staff/users/${id}`, sa)).json();
  const make = async (h: H, name: string, group = 'AICS') => {
    const r = await call('POST', '/staff/services', h, {
      kind: 'tulong',
      definition: { name, group, days: '1 working day', requirements: ['Interview at the MSWDO'] },
    });
    assert.equal(r.statusCode, 201, r.body);
    return r.json().key as string;
  };

  before(async () => {
    app = await buildDemoApp();
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    head = bearer(await signIn(app, staff('mswdo-head')));
    mswdo2 = bearer(await signIn(app, staff('mswdo2')));
  });
  after(() => app.close());

  it('a draft is not in the list of ticks; whoever publishes it gets View and Approve on it, and still opens it', async () => {
    key = await make(head, BEN);
    assert.ok(!(await ticks()).includes(BEN), 'a draft is its author’s alone');
    const before = await user('mswdo-head');
    const done = await call('POST', `/staff/services/${key}/publish`, head);
    assert.equal(done.statusCode, 200, done.body);
    assert.equal(done.json().can_manage, true, 'the answer to publishing already knows it');
    const open = await call('GET', `/staff/services/${key}`, head);
    assert.equal(open.statusCode, 200, open.body);
    assert.equal(open.json().can_manage, true);
    assert.ok((await call('GET', '/staff/services?kind=tulong', head)).json().items.some((i: { key: string }) => i.key === key));
    // Exactly View and Approve on this program; everything else they had is as it was.
    const now = await user('mswdo-head');
    assert.deepEqual(now.person.tabs.tulong.items[BEN], ['View', 'Approve']);
    const { [BEN]: _new, ...rest } = now.person.tabs.tulong.items;
    assert.deepEqual({ ...now.person.tabs, tulong: { subs: now.person.tabs.tulong.subs, items: rest } }, before.person.tabs);
    assert.ok(now.version > before.version, 'a form somebody has open on them is told so');
    const row = (await app.deps.store.repo(C.auditLog).all({ entity_id: key })).find((a) => a.action === 'service.publish')!;
    assert.deepEqual((row.after as { access_given: unknown }).access_given, [
      { person_id: 'mswdo-head', added: [`act:tulong:${BEN}:View`, `act:tulong:${BEN}:Approve`] },
    ]);
    // Nobody else got anything by it.
    for (const u of (await call('GET', '/staff/users?include=access&limit=500', sa)).json().items)
      if (u.person_id !== 'mswdo-head') assert.equal(u.person.tabs.tulong?.items[BEN], undefined, u.person_id);
  });

  it('it is in the list of ticks, in its group; ticked for someone else, they see its applications', async () => {
    const list = (await tulong()).item_groups;
    assert.ok(list.find((g) => g.group === 'AICS')!.items.includes(BEN));
    assert.deepEqual(
      list.map((g) => g.group),
      ['AICS', 'Social welfare', 'Livelihood & skills'],
      'a known group is not doubled',
    );
    const perlita = bearer(await signIn(app, PERLITA));
    const filed = await call(
      'POST',
      '/citizen/requests',
      perlita,
      await withRequiredFiles(app, perlita, {
        client_uuid: randomUUID(),
        service_key: key,
        purpose: 'Rice for the family',
        form_fields: {},
      }),
    );
    assert.equal(filed.statusCode, 201, filed.body);
    const id = filed.json().id as string;
    const seen = async (h: H) =>
      (await call('GET', '/staff/requests?kind=tulong', h)).json().items.some((r: { id: string }) => r.id === id) as boolean;
    assert.equal(await seen(mswdo2), false);
    assert.equal((await call('GET', `/staff/requests/${id}`, mswdo2)).statusCode, 403);
    const them = await user('mswdo2');
    const tabs = structuredClone(them.person.tabs);
    tabs.tulong.items[BEN] = ['View', 'Process'];
    const saved = await call('PUT', '/staff/users/mswdo2/grants', sa, { tabs, expected_version: them.version });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.deepEqual(saved.json().person.tabs.tulong.items[BEN], ['View', 'Process']);
    // The applicant's barangay is one of theirs only when they have the whole LGU; give them that for this check.
    if (saved.json().scope !== 'lgu') await call('PUT', '/staff/users/mswdo2/grants', sa, { scope: 'lgu', tabs });
    assert.equal(await seen(mswdo2), true);
    assert.equal((await call('GET', `/staff/requests/${id}`, mswdo2)).statusCode, 200);
    // The one who published it sees them too, without asking anybody.
    assert.equal(await seen(head), true);
  });

  it('a role can hold it, and give it', async () => {
    const role = await call('POST', '/staff/roles', sa, {
      title: 'Typhoon relief encoder',
      scope: 'lgu',
      grant: { tulong: { subs: ['applications'], items: { [BEN]: ['Process'] } } },
    });
    assert.equal(role.statusCode, 201, role.body);
    assert.deepEqual(role.json().grant.tulong.items[BEN], ['View', 'Process']);
    const given = await call('POST', '/staff/users/editor1/apply-role', sa, { role_key: role.json().key });
    assert.equal(given.statusCode, 200, given.body);
    assert.deepEqual(given.json().person.tabs.tulong.items[BEN], ['View', 'Process']);
    // A name that is no program is refused as before.
    const wrong = await call('PATCH', `/staff/roles/${role.json().key}`, sa, {
      grant: { tulong: { subs: ['applications'], items: { 'Typhoon Nobody Relief': ['View'] } } },
    });
    assert.equal(wrong.statusCode, 400);
    assert.equal(wrong.json().error.code, 'INVALID_GRANT');
  });

  it('renamed or archived it stays the same tick, under the name it has now; a group of its own comes last', async () => {
    const other = await make(sa, 'Boat Repair Help', 'Fisherfolk');
    assert.equal((await call('POST', `/staff/services/${other}/publish`, sa)).statusCode, 200);
    assert.equal(
      (await call('PUT', `/staff/services/${other}/draft`, sa, { definition: { name: 'Boat and Net Repair Help' } })).statusCode,
      200,
    );
    assert.equal((await tulong()).item_labels['Boat Repair Help'], undefined, 'a new name counts once it is published');
    assert.equal((await call('POST', `/staff/services/${other}/publish`, sa)).statusCode, 200);
    let list = await tulong();
    assert.equal(list.item_groups.at(-1)!.group, 'Fisherfolk');
    assert.equal(list.item_labels['Boat Repair Help'], 'Boat and Net Repair Help');
    assert.equal((await call('POST', `/staff/services/${other}/archive`, sa)).statusCode, 200);
    list = await tulong();
    assert.equal(list.item_labels['Boat Repair Help'], 'Boat and Net Repair Help (archived)');
    // The Super Admin published it: nobody needs to be given anything.
    assert.equal((await call('GET', `/staff/services/${other}`, head)).statusCode, 404);
  });

  it('a deleted program leaves nobody and no role with access, so one made later with that name starts with nobody', async () => {
    const name = 'Rice Stub 2026';
    const first = await make(head, name);
    assert.equal((await call('POST', `/staff/services/${first}/publish`, head)).statusCode, 200);
    const role = (
      await call('POST', '/staff/roles', sa, {
        title: 'Rice stub desk',
        scope: 'lgu',
        grant: { tulong: { subs: ['applications'], items: { [name]: ['View'], 'Food AICS': ['View'] } } },
      })
    ).json();
    assert.equal((await call('POST', `/staff/services/${first}/archive`, sa)).statusCode, 200);
    assert.equal((await call('DELETE', `/staff/services/${first}`, sa)).statusCode, 204);
    assert.equal((await user('mswdo-head')).person.tabs.tulong.items[name], undefined);
    assert.deepEqual((await call('GET', `/staff/roles/${role.key}`, sa)).json().grant.tulong.items, { 'Food AICS': ['View'] });
    const row = (await app.deps.store.repo(C.auditLog).all({ entity_id: first })).find((a) => a.action === 'service.delete')!;
    assert.deepEqual((row.before as { access: unknown }).access, { people: ['mswdo-head'], roles: [role.key] });
    const again = await make(sa, name);
    assert.equal((await call('POST', `/staff/services/${again}/publish`, sa)).statusCode, 200);
    assert.equal((await call('GET', `/staff/services/${again}`, head)).statusCode, 404);
  });

  it('its relief reviewers and application dates go with it; one that has families’ relief requests can’t be deleted', async () => {
    const ASSIGN = 'S07-INTAKE-ASSIGNMENTS-1';
    const name = 'Typhoon Rice Packs';
    const first = await make(sa, name);
    assert.equal((await call('POST', `/staff/services/${first}/publish`, sa)).statusCode, 200);
    const named = await call('PUT', '/staff/relief-intake-assignments/viewer', sa, {
      contract: ASSIGN,
      client_uuid: randomUUID(),
      attempt_id: randomUUID(),
      expected_version: 0,
      scope: { kind: 'program', program_key: first },
      active: true,
    });
    assert.equal(named.statusCode, 200, named.body);
    const closed = await call('PUT', `/staff/programs/${first}/window`, sa, { open: false, reason: 'All packs were given out' });
    assert.equal(closed.statusCode, 200, closed.body);
    assert.equal((await call('POST', `/staff/services/${first}/archive`, sa)).statusCode, 200);

    // A family sent a request for relief under it. One that was only begun is no request yet.
    const intakes = app.deps.store.repo(C.reliefIntakes);
    const asked = await intakes.insert({
      owner_user_id: randomUUID(),
      owner_account_id: randomUUID(),
      family_id: randomUUID(),
      barangay_id: randomUUID(),
      need: 'Rice for the family',
      program_key: first,
      program_label: name,
      catalogue_choice: null,
      stage: 'declined',
      assessment: null,
    });
    const kept = await call('DELETE', `/staff/services/${first}`, sa);
    assert.deepEqual([kept.statusCode, kept.json().error.code], [409, 'HAS_REQUESTS']);
    assert.match(kept.json().error.message, /^Families’ relief requests belong to this program/);
    await intakes.update(asked.id, { stage: 'draft' });
    assert.equal((await call('DELETE', `/staff/services/${first}`, sa)).statusCode, 204);
    await intakes.delete(asked.id);
    const row = (await app.deps.store.repo(C.auditLog).all({ entity_id: first })).find((a) => a.action === 'service.delete')!;
    assert.deepEqual((row.before as { relief_reviewers: unknown }).relief_reviewers, ['viewer']);

    // The next typhoon: the same name, so the same key. Nobody reviews for it yet, and it isn't closed.
    const again = await make(sa, name);
    assert.equal(again, first);
    assert.equal((await call('POST', `/staff/services/${again}/publish`, sa)).statusCode, 200);
    const control = await call('GET', `/staff/relief-intake-assignments/viewer?contract=${ASSIGN}`, sa);
    assert.equal(control.statusCode, 200, control.body);
    const theirs = control.json().assignments as { id: string; active: boolean }[];
    assert.deepEqual(
      theirs.map((a) => a.active),
      [false],
    );
    assert.equal(await app.deps.store.repo(C.reliefIntakeAssignmentHistory).count({ assignment_id: theirs[0]!.id }), 2);
    const dates = (await call('GET', `/staff/programs/${again}/window`, sa)).json();
    assert.deepEqual([dates.window_status, dates.closed_by_staff, dates.version], ['Open', false, 0]);
  });

  it('viewing the portal as someone publishes nothing, and gives that person nothing', async () => {
    const as = { ...sa, 'x-view-as': 'mswdo-head' };
    const k = await make(sa, 'Made while viewing');
    const refused = await call('POST', `/staff/services/${k}/publish`, as);
    assert.deepEqual([refused.statusCode, refused.json().error.code], [403, 'VIEW_AS_READ_ONLY']);
    assert.equal((await call('POST', `/staff/services/${k}/publish`, sa)).statusCode, 200);
    assert.equal((await user('mswdo-head')).person.tabs.tulong.items['Made while viewing'], undefined);
  });

  it('an author who lost Approve since they wrote the draft can’t publish it, and gets nothing back by trying', async () => {
    const name = 'Rice Aid 2026';
    const before = await user('mswdo-head');
    const draft = await make(head, name);
    const theirs = async () => (await call('GET', `/staff/services/${draft}`, head)).json();
    assert.equal((await theirs()).can_publish, true);
    // They may only look now, the Programs page included.
    const less = await call('POST', '/staff/users/mswdo-head/apply-role', sa, { role_key: 'auditor' });
    assert.equal(less.statusCode, 200, less.body);
    const seen = await theirs();
    assert.deepEqual([seen.status, seen.can_manage, seen.can_publish], ['Draft', true, false]);
    const refused = await call('POST', `/staff/services/${draft}/publish`, head);
    assert.equal(refused.statusCode, 403, refused.body);
    assert.equal(refused.json().error.code, 'MISSING_ACTION');
    assert.deepEqual(refused.json().error.details, { tab: 'tulong', action: 'Approve' });
    const now = (await user('mswdo-head')).person.tabs.tulong.items as Record<string, string[]>;
    assert.equal(now[name], undefined);
    assert.ok(!Object.values(now).some((actions) => actions.includes('Approve')));
    assert.equal((await call('GET', `/staff/services/${draft}`, sa)).json().published_version, null);
    // Given Approve again, they can.
    const back = await call('PUT', '/staff/users/mswdo-head/grants', sa, { scope: before.scope, tabs: before.person.tabs });
    assert.equal(back.statusCode, 200, back.body);
    assert.equal((await theirs()).can_publish, true);
    assert.equal((await call('POST', `/staff/services/${draft}/publish`, head)).statusCode, 200);
    assert.deepEqual((await user('mswdo-head')).person.tabs.tulong.items[name], ['View', 'Approve']);
  });
});
