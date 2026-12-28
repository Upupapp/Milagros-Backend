// 28 Dec 2026: a tester sent a barangay update as the second Super Admin and got stuck, because no page said that somebody else
// has to approve it, or who. Every step that waits for a second person now names who can take it (`/staff/who-can`), by the
// same rule as the step itself, and those people get a notice.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { alertFixture } from '../alert-fixtures.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, verifiedCitizen, type H } from '../request-helpers.ts';

type Named = { name: string; role: string; super_admin: boolean; barangays: string[] | null };
type WhoCan = { waiting: boolean; mine: boolean; needs: { item: string; action: string }; people: Named[]; total: number };

describe('who can take the next step', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H, tawad1: H, mcr1: H, mdrrmoHead: H, mdrrmo1: H;
  let tawadId: string;
  /** The names as the server keeps them, by account. */
  const name = async (id: string) => (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: id }))!;
  const nameOf = async (h: H) => (await call('GET', '/staff/me', h)).json().person.name as string;
  const who = async (h: H, step: string, id: string): Promise<WhoCan> => {
    const r = await call('GET', `/staff/who-can/${step}/${id}`, h);
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };
  const noticesOf = async (personId: string) => {
    await app.deps.background.drain();
    return app.deps.store.repo(C.staffNotices).find({ where: { user_id: (await name(personId)).user_id } });
  };

  before(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-10-15T00:00:00.000Z') });
    call = caller(app);
    const as = async (id: string) => bearer(await signIn(app, staff(id)));
    [sa, tawad1, mcr1, mdrrmoHead, mdrrmo1] = await Promise.all([as('sa'), as('tawad1'), as('mcr1'), as('mdrrmo-head'), as('mdrrmo1')]);
    tawadId = (await app.deps.store.repo(C.barangays).findOne({ name: 'Tawad' }))!.id;
  });
  after(() => app.close());

  let n = 0;
  const send = async (h: H) => {
    const r = await call('POST', '/staff/barangay-updates', h, {
      client_uuid: randomUUID(),
      barangay_id: tawadId,
      event_on: '2026-10-10',
      kind: 'moved_in',
      arrival: { head_name: `Arrival ${++n} Sample`, people: 2, came_from: 'Masbate City' },
    });
    assert.equal(r.statusCode, 201, r.body);
    return r.json() as { id: string; version: number };
  };

  it('a barangay update: whoever sent it reads that somebody else approves it, and who', async () => {
    const u = await send(tawad1),
      registrar = await nameOf(mcr1),
      secretary = await nameOf(tawad1);
    const mine = await who(tawad1, 'barangay-update', u.id);
    assert.equal(mine.waiting, true);
    assert.equal(mine.mine, true);
    assert.deepEqual(mine.needs, { item: 'Barangay updates', action: 'Approve moves' });
    assert.ok(
      mine.people.some((p) => p.name === registrar),
      'the Civil Registrar is named',
    );
    assert.ok(!mine.people.some((p) => p.name === secretary), 'never whoever sent it');
    assert.equal(mine.total, mine.people.length);
    // Whoever isn't a Super Admin comes first: they are the ones to ask.
    const firstSuper = mine.people.findIndex((p) => p.super_admin);
    assert.ok(firstSuper > 0 && mine.people.slice(firstSuper).every((p) => p.super_admin));

    // The same rule as the decision itself.
    const seen = await who(mcr1, 'barangay-update', u.id);
    assert.equal(seen.mine, false);
    assert.equal((await call('GET', `/staff/barangay-updates/${u.id}`, mcr1)).json().can_decide, true);
    assert.equal((await call('GET', `/staff/barangay-updates/${u.id}`, tawad1)).json().can_decide, false);

    const done = await call('POST', `/staff/barangay-updates/${u.id}/decision`, mcr1, { expected_version: u.version, decision: 'approve' });
    assert.equal(done.statusCode, 200, done.body);
    const after = await who(tawad1, 'barangay-update', u.id);
    assert.deepEqual([after.waiting, after.mine, after.people, after.total], [false, false, [], 0]);
  });

  it('a Super Admin who sent one is not named either', async () => {
    const u = await send(sa),
      mine = await who(sa, 'barangay-update', u.id);
    assert.equal(mine.mine, true);
    assert.ok(!mine.people.some((p) => p.super_admin && p.name === undefined));
    const me = await nameOf(sa);
    assert.ok(!mine.people.some((p) => p.name === me));
    assert.ok(mine.total > 0, 'somebody else can');
  });

  it('the people who can approve it get one notice; the Super Admins only when nobody else can', async () => {
    const u = await send(tawad1),
      about = async (person: string) => (await noticesOf(person)).filter((x) => x.link === `/residents/barangay-updates/${u.id}`).length;
    assert.equal(await about('mcr1'), 1);
    assert.equal(await about('sa'), 0, 'a Super Admin is not asked while the Registrar can');
    assert.equal(await about('tawad1'), 0, 'whoever sent it is not asked');
  });

  it('an advisory: its writer reads who approves it, and the approver hears once it is reviewed', async () => {
    const f = await alertFixture(app, sa),
      id = f.bundle.advisory.id as string,
      staff1 = await nameOf(mdrrmo1),
      head = await nameOf(mdrrmoHead);
    const mine = await who(mdrrmo1, 'advisory', id);
    assert.equal(mine.mine, true, 'MDRRMO Staff 1 wrote it');
    assert.equal(mine.needs.action, 'Approve advisory');
    assert.ok(mine.people.some((p) => p.name === head));
    assert.ok(!mine.people.some((p) => p.name === staff1));
    const reviewed = await call('POST', `${f.path}/review`, mdrrmo1, {
      client_uuid: randomUUID(),
      expected_version: f.bundle.advisory.version,
      checks: { audience: true, action: true, equivalence: true },
      source: 'Sample check',
    });
    assert.equal(reviewed.statusCode, 200, reviewed.body);
    const link = `/sakuna/advisories-and-alerts/review/${id}`;
    assert.equal((await noticesOf('mdrrmo-head')).filter((x) => x.link === link).length, 1);
    assert.equal((await noticesOf('mdrrmo1')).filter((x) => x.link === link).length, 0);
  });

  it('a page: who has each right on it, with the area of whoever works in some barangays only', async () => {
    const q = (item: string, actions: string, extra = '') =>
        `/staff/who-can?tab=residents&item=${encodeURIComponent(item)}&actions=${encodeURIComponent(actions)}${extra}`,
      r = await call('GET', q('Barangay updates', 'Submit barangay updates|Approve moves'), mcr1);
    assert.equal(r.statusCode, 200, r.body);
    const rights = r.json().rights as { action: string; people: Named[]; total: number }[];
    assert.deepEqual(
      rights.map((x) => x.action),
      ['Submit barangay updates', 'Approve moves'],
    );
    const secretary = await nameOf(tawad1),
      registrar = await nameOf(mcr1),
      [sends, approves] = rights;
    assert.deepEqual(sends!.people.find((p) => p.name === secretary)?.barangays, ['Tawad']);
    assert.equal(approves!.people.find((p) => p.name === registrar)?.barangays, null);
    assert.ok(!approves!.people.some((p) => p.name === secretary));

    // Only the staff whose area has the record's barangay.
    const elsewhere = await call('GET', q('Barangay updates', 'Submit barangay updates', '&barangay=Matanglad'), mcr1);
    assert.ok(!elsewhere.json().rights[0].people.some((p: Named) => p.name === secretary));
    const there = await call('GET', q('Barangay updates', 'Submit barangay updates', '&barangay=Tawad'), mcr1);
    assert.ok(there.json().rights[0].people.some((p: Named) => p.name === secretary));

    const unknown = await call('GET', q('Barangay updates', 'Fly'), mcr1);
    assert.equal(unknown.statusCode, 400);
    assert.equal(unknown.json().error.code, 'UNKNOWN_RIGHT');
    assert.equal((await call('GET', q('Verification queue', 'Verify'), mcr1)).statusCode, 403, 'only for whoever may open the page');
  });

  it('in Sakuna only whoever also has an office for that page', async () => {
    const ask = async () =>
      (await call('GET', '/staff/who-can?tab=sakuna&item=Advisories%20%26%20alerts&actions=Approve%20advisory', sa)).json().rights[0]
        .people as Named[];
    const head = await nameOf(mdrrmoHead),
      row = (await app.deps.store.repo(C.alertAccess).findOne({ person_id: (await name('mdrrmo-head')).person_id }))!;
    assert.ok((await ask()).some((p) => p.name === head));
    await app.deps.store.repo(C.alertAccess).update(row.id, { office_ids: [] }, row.version);
    assert.ok(!(await ask()).some((p) => p.name === head), 'the right alone opens nothing there');
    await app.deps.store.repo(C.alertAccess).update(row.id, { office_ids: row.office_ids }, row.version + 1);
    // Evacuees too: a right without a center is no help to whoever looks for somebody (28 Dec 2026).
    const evac = async () =>
        (await call('GET', '/staff/who-can?tab=sakuna&item=Evacuee%20monitoring&actions=Manage%20evacuation', sa)).json().rights[0]
          .people as Named[],
      centers = app.deps.store.repo(C.evacuationAccess),
      had = await centers.findOne({ person_id: row.person_id });
    if (had) await centers.update(had.id, { office_ids: [], receiving_centre_ids: [] }, had.version);
    assert.ok(!(await evac()).some((p) => p.name === head));
    if (had) await centers.update(had.id, { office_ids: had.office_ids, receiving_centre_ids: had.receiving_centre_ids }, had.version + 1);
    else await centers.insert({ person_id: row.person_id, office_ids: [row.office_ids[0]!], receiving_centre_ids: [] });
    assert.ok((await evac()).some((p) => p.name === head));
  });

  it('on Reports & executive a report asks for an office there, a disaster record doesn’t (29 Dec 2026)', async () => {
    const ask = async () => {
        const r = await call(
          'GET',
          `/staff/who-can?tab=sakuna&item=${encodeURIComponent('Reports & executive')}&actions=${encodeURIComponent('Manage disasters|Close improvements')}`,
          sa,
        );
        assert.equal(r.statusCode, 200, r.body);
        return (r.json().rights as { people: Named[] }[]).map((x) => x.people.map((p) => p.name));
      },
      head = await nameOf(mdrrmoHead),
      me = await nameOf(sa),
      { person_id } = await name('mdrrmo-head'),
      reports = app.deps.store.repo(C.reportAccess),
      office = (await app.deps.store.repo(C.alertAccess).findOne({ person_id }))!.office_ids[0]!,
      had = await reports.findOne({ person_id });
    // The right alone: pressing "Mark done" would be refused (REPORT_OFFICE_OUT_OF_SCOPE), so nobody is sent to them.
    if (had) await reports.update(had.id, { office_ids: [] }, had.version);
    let [disasters, closes] = await ask();
    assert.ok(disasters!.includes(head));
    assert.ok(!closes!.includes(head));
    // A Super Admin reads every report.
    assert.ok(closes!.includes(me));
    if (had) await reports.update(had.id, { office_ids: had.office_ids.length ? had.office_ids : [office] }, had.version + 1);
    else await reports.insert({ person_id, office_ids: [office] });
    [disasters, closes] = await ask();
    assert.ok(disasters!.includes(head));
    assert.ok(closes!.includes(head));
  });

  it('on Relief & logistics stock asks for an own warehouse, and a decision for an own relief program (29 Dec 2026)', async () => {
    const actions = ['Receive stock', 'Adjust stock', 'Distribute relief', 'Approve relief', 'Manage relief catalogue'],
      ask = async () => {
        const r = await call(
          'GET',
          `/staff/who-can?tab=sakuna&item=${encodeURIComponent('Relief & logistics')}&actions=${encodeURIComponent(actions.join('|'))}`,
          sa,
        );
        assert.equal(r.statusCode, 200, r.body);
        const rights = r.json().rights as { action: string; people: Named[] }[];
        return (who: string) => rights.filter((x) => x.people.some((p) => p.name === who)).map((x) => x.action);
      },
      head = await nameOf(mdrrmoHead),
      me = await nameOf(sa),
      boss = await name('sa'),
      chief = await name('mdrrmo-head'),
      stores = app.deps.store.repo(C.reliefAccess),
      programs = app.deps.store.repo(C.reliefIntakeAssignments),
      office = (await app.deps.store.repo(C.alertAccess).findOne({ person_id: chief.person_id }))!.office_ids[0]!;
    // Give one of the two the warehouse and the program, or take both away.
    const set = async (who: { person_id: string }, warehouse_ids: string[], active: boolean) => {
      const had = await stores.findOne({ person_id: who.person_id });
      if (had) await stores.update(had.id, { office_ids: [office], warehouse_ids }, had.version);
      else await stores.insert({ person_id: who.person_id, office_ids: [office], warehouse_ids });
      const of = await programs.find({ where: { person_id: who.person_id } });
      for (const a of of) await programs.update(a.id, { active }, a.version);
      if (active && !of.length)
        await programs.insert({
          person_id: who.person_id,
          scope_key: 'overall',
          program_key: null,
          program_label: null,
          active,
          recorded_at: app.deps.clock.now().toISOString(),
        });
    };
    await set(chief, [], false);
    await set(boss, [], false);
    let can = await ask();
    // The right alone: every one of these pages would say "You aren't assigned to a warehouse yet", so nobody is sent to them.
    assert.deepEqual(can(head), ['Manage relief catalogue']);
    // A Super Admin receives stock anywhere, and needs the rest like everyone else.
    assert.deepEqual(can(me), ['Receive stock', 'Manage relief catalogue']);
    await set(chief, [randomUUID()], true);
    await set(boss, [randomUUID()], true);
    can = await ask();
    assert.deepEqual(can(head), actions);
    assert.deepEqual(can(me), actions);
  });

  it('a record nobody may see stays that way, for residents too', async () => {
    const u = await send(tawad1);
    assert.equal((await call('GET', `/staff/who-can/barangay-update/${u.id}`, mdrrmo1)).statusCode, 403);
    assert.equal((await call('GET', `/staff/who-can/barangay-update/${randomUUID()}`, mcr1)).statusCode, 404);
    assert.equal((await call('GET', `/staff/who-can/nothing/${u.id}`, mcr1)).statusCode, 400);
    const resident = await verifiedCitizen(app, { first: 'Who', last: 'Sample', mobile: '09175559901', barangay: 'Tawad' });
    assert.ok([401, 403].includes((await call('GET', `/staff/who-can/barangay-update/${u.id}`, resident.h)).statusCode));
  });
});
