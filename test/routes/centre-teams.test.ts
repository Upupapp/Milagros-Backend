// Sakuna step 4 (Kim, 19 Nov 2026): evacuation centre teams per disaster. One leader and up to 4 members, staff
// accounts only, one centre per officer per disaster, every change kept. Sample staff and sample centres only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { seedDemoCentres } from '../../src/modules/centres/demo.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff } from '../request-helpers.ts';

describe('Sakuna step 4: centre teams', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let head: Record<string, string>;
  let disaster: { id: string; version: number };
  let centres: { id: string; name: string }[];
  beforeEach(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-11-19T02:00:00.000Z') });
    call = caller(app);
    await seedDemoCentres(app);
    head = bearer(await signIn(app, staff('mdrrmo-head')));
    const made = await call('POST', '/staff/disasters', head, {
      client_uuid: randomUUID(),
      name: 'Sample typhoon',
      hazard: 'typhoon',
      level: 'signal_3',
      state: 'active',
      started_on: '2026-11-19',
      source: 'Sample bulletin',
    });
    assert.equal(made.statusCode, 201, made.body);
    disaster = made.json();
    const list = await call('GET', `/staff/disasters/${disaster.id}/teams`, head);
    assert.equal(list.statusCode, 200, list.body);
    centres = list.json().centres.map((c: { centre: { id: string; name: string } }) => c.centre);
    assert.ok(centres.length >= 2, 'sample centres are listed');
  });
  afterEach(() => app.close());
  const put = (who: Record<string, string>, centre: string, version: number, members: { person_id: string; role: string }[]) =>
    call('PUT', `/staff/disasters/${disaster.id}/teams/${centre}`, who, { expected_version: version, members });

  it('BE-27: each centre shows the reported status of its profile, as Evacuation centres and the app do', async () => {
    const repo = app.deps.store.repo(C.evacuationCentres);
    const row = await repo.require(centres[0]!.id);
    // A profile reported Open while the older row still says Standby (as the Sakuna demo seed leaves it).
    await repo.update(
      row.id,
      {
        status: 'Standby',
        profile_state: { ...(row.profile_state ?? {}), profile: { ...(row.profile_state?.profile ?? {}), reported_status: 'Open' } },
      } as never,
      row.version,
    );
    const list = (await call('GET', `/staff/disasters/${disaster.id}/teams`, head)).json();
    assert.equal(list.centres.find((c: { centre: { id: string } }) => c.centre.id === row.id).centre.status, 'Open');
  });

  it('live test F5.9 (25 Dec 2026): teams and SitReps count the centers of the Evacuation centers page, and an older one only while it has a team', async () => {
    const rows = await app.deps.store.repo(C.evacuationCentres).find({});
    const older = rows.find((r) => !r.managed_profile);
    assert.ok(older, 'the older sample rows are there too');
    const managed = rows.filter((r) => r.managed_profile).map((r) => r.id);
    assert.deepEqual(centres.map((c) => c.id).sort(), managed.sort());
    const sitrep = async () => {
      const r = await call('POST', `/staff/disasters/${disaster.id}/sitreps`, head, { client_uuid: randomUUID() });
      assert.equal(r.statusCode, 201, r.body);
      const c = r.json().content;
      assert.equal(c.detail.teams.by_centre.length, c.teams.centres);
      return [c.teams.centres, c.teams.with_team, c.teams.without_leader];
    };
    assert.equal((await put(head, centres[0]!.id, 0, [{ person_id: 'mswdo2', role: 'leader' }])).statusCode, 200);
    assert.deepEqual(await sitrep(), [managed.length, 1, managed.length - 1]);

    // A team at an older center is counted and listed, with its history; emptied, the center leaves the list again.
    const saved = await put(head, older.id, 0, [{ person_id: 'mdrrmo1', role: 'leader' }]);
    assert.equal(saved.statusCode, 200, saved.body);
    assert.deepEqual(await sitrep(), [managed.length + 1, 2, managed.length - 1]);
    const listed = async () => (await call('GET', `/staff/disasters/${disaster.id}/teams`, head)).json().centres.length;
    assert.equal(await listed(), managed.length + 1);
    assert.equal((await put(head, older.id, saved.json().version, [])).statusCode, 200);
    assert.equal(await listed(), managed.length);
    const history = await call('GET', `/staff/disasters/${disaster.id}/teams/${older.id}/history`, head);
    assert.equal(history.json().items.length, 2, history.body);
  });

  it('the MDRRMO head sets a team of one leader and members; it is listed, kept in its history and the audit log', async () => {
    const r = await put(head, centres[0]!.id, 0, [
      { person_id: 'mdrrmo1', role: 'member' },
      { person_id: 'mdrrmo-head', role: 'leader' },
      { person_id: 'mswdo2', role: 'member' },
    ]);
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(
      r.json().members.map((m: { person_id: string; role: string }) => [m.person_id, m.role]),
      [
        ['mdrrmo-head', 'leader'],
        ['mdrrmo1', 'member'],
        ['mswdo2', 'member'],
      ],
    );
    const list = (await call('GET', `/staff/disasters/${disaster.id}/teams`, head)).json();
    const row = list.centres.find((c: { centre: { id: string } }) => c.centre.id === centres[0]!.id);
    assert.equal(row.team.members[0].name, 'MDRRMO Head');
    assert.ok(list.can_assign);
    assert.ok(list.staff.some((s: { person_id: string }) => s.person_id === 'mswdo2'));
    const swap = await put(head, centres[0]!.id, r.json().version, [
      { person_id: 'mdrrmo1', role: 'leader' },
      { person_id: 'mswdo2', role: 'member' },
    ]);
    assert.equal(swap.statusCode, 200, swap.body);
    const hist = (await call('GET', `/staff/disasters/${disaster.id}/teams/${centres[0]!.id}/history`, head)).json().items;
    assert.equal(hist.length, 2);
    assert.deepEqual(
      hist[0].before.map((m: { person_id: string }) => m.person_id),
      ['mdrrmo-head', 'mdrrmo1', 'mswdo2'],
    );
    assert.deepEqual(
      hist[0].after.map((m: { person_id: string }) => m.person_id),
      ['mdrrmo1', 'mswdo2'],
    );
    assert.equal(hist[0].by, 'MDRRMO Head');
    assert.equal((await app.deps.store.repo(C.auditLog).find({ where: { action: 'centre_team.set' } })).length, 2);
    const again = await put(head, centres[0]!.id, swap.json().version, [
      { person_id: 'mswdo2', role: 'member' },
      { person_id: 'mdrrmo1', role: 'leader' },
    ]);
    assert.equal(again.json().version, swap.json().version, 'the same team again changes nothing');
  });

  it('needs exactly one leader, at most 5 officers, each listed once and from the staff accounts', async () => {
    const c = centres[0]!.id;
    assert.equal(
      (
        await put(head, c, 0, [
          { person_id: 'mdrrmo1', role: 'leader' },
          { person_id: 'mswdo2', role: 'leader' },
        ])
      ).json().error.code,
      'TEAM_LEADER',
    );
    assert.equal((await put(head, c, 0, [{ person_id: 'mdrrmo1', role: 'member' }])).json().error.code, 'TEAM_LEADER');
    assert.equal(
      (
        await put(head, c, 0, [
          { person_id: 'mdrrmo1', role: 'leader' },
          { person_id: 'mdrrmo1', role: 'member' },
        ])
      ).json().error.code,
      'TEAM_DUPLICATE',
    );
    assert.equal((await put(head, c, 0, [{ person_id: 'nobody', role: 'leader' }])).json().error.code, 'TEAM_UNKNOWN_STAFF');
    assert.equal((await put(head, c, 0, [])).json().error.code, 'TEAM_EMPTY');
    const six = ['mdrrmo-head', 'mdrrmo1', 'mswdo2', 'mswdo-head', 'tawad1', 'editor1'].map((p, i) => ({
      person_id: p,
      role: i ? 'member' : 'leader',
    }));
    assert.equal((await put(head, c, 0, six)).statusCode, 400);
    assert.equal((await put(head, c, 0, six.slice(0, 5))).statusCode, 200);
  });

  it('keeps each officer on one centre per disaster, and refuses a stale version', async () => {
    const a = await put(head, centres[0]!.id, 0, [{ person_id: 'mdrrmo1', role: 'leader' }]);
    assert.equal(a.statusCode, 200, a.body);
    const b = await put(head, centres[1]!.id, 0, [
      { person_id: 'mswdo2', role: 'leader' },
      { person_id: 'mdrrmo1', role: 'member' },
    ]);
    assert.equal(b.json().error.code, 'OFFICER_ALREADY_ASSIGNED');
    assert.match(b.json().error.message, new RegExp(centres[0]!.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal((await put(head, centres[0]!.id, 0, [{ person_id: 'mswdo2', role: 'leader' }])).statusCode, 409);
  });

  it('lets MDRRMO staff read teams and the personnel report but not assign; a completed disaster is locked', async () => {
    await put(head, centres[0]!.id, 0, [
      { person_id: 'mdrrmo-head', role: 'leader' },
      { person_id: 'mdrrmo1', role: 'member' },
    ]);
    const worker = bearer(await signIn(app, staff('mdrrmo1')));
    const list = await call('GET', `/staff/disasters/${disaster.id}/teams`, worker);
    assert.equal(list.statusCode, 200, list.body);
    assert.equal(list.json().can_assign, false);
    assert.deepEqual(list.json().staff, []);
    assert.equal((await put(worker, centres[1]!.id, 0, [{ person_id: 'mdrrmo1', role: 'leader' }])).statusCode, 403);
    const csv = await app.inject({ method: 'GET', url: `/api/v1/staff/disasters/${disaster.id}/teams/export`, headers: worker });
    assert.equal(csv.statusCode, 200, csv.body);
    assert.match(csv.headers['content-type'] as string, /text\/csv/);
    assert.ok(csv.body.includes('Center,Barangay,Role,Name,Position'));
    assert.ok(csv.body.includes(`${centres[0]!.name},`) && csv.body.includes('Team leader,MDRRMO Head'));
    assert.ok(csv.body.includes('No team yet'));
    const done = await call('PATCH', `/staff/disasters/${disaster.id}`, head, { expected_version: disaster.version, state: 'completed' });
    assert.equal(done.statusCode, 200, done.body);
    assert.equal((await put(head, centres[1]!.id, 0, [{ person_id: 'mswdo2', role: 'leader' }])).json().error.code, 'DISASTER_COMPLETED');
    assert.equal((await call('GET', `/staff/disasters/${disaster.id}/teams`, head)).json().can_assign, false);
  });
});
