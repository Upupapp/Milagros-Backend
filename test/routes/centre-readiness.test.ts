import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { buildDemoApp, bearer, signIn, PERLITA } from '../helpers.ts';
import { readinessFixture } from '../readiness-fixtures.ts';
import { actions } from '../../src/modules/centre-readiness/basis.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { AppError } from '../../src/lib/errors.ts';
import type { RepositoryFactory } from '../../src/ports/repository.ts';
import { evacuationFixture } from '../evacuation-fixtures.ts';
import { centreFixture } from '../centre-fixtures.ts';
import { indexEvacuationCentres } from '../../src/modules/evacuees/centre-index.ts';
import { ensureVulnerability } from '../../src/modules/residents/vulnerability.ts';
/** Audit rows, without the ones this test's own reads of the center page leave. */
async function auditedWrites(app: FastifyInstance) {
  const log = app.deps.store.repo(C.auditLog);
  return (await log.count()) - (await log.count({ entity: 'centre_readiness', action: 'centre_readiness.read' }));
}

describe('S05 normal sourced readiness/opening boundaries', () => {
  let app: FastifyInstance, f: Awaited<ReturnType<typeof readinessFixture>>, clock: ManualClock;
  beforeEach(async () => {
    clock = new ManualClock('2026-10-17T12:00:00Z');
    app = await buildDemoApp({}, { clock });
    f = await readinessFixture(app);
  });
  afterEach(() => app.close());
  const count = async () =>
    Promise.all([
      app.deps.store.repo(C.readinessDeclarations).count(),
      app.deps.store.repo(C.readinessHistory).count(),
      app.deps.store.repo(C.readinessCommands).count(),
      app.deps.store.repo(C.readinessCounters).count(),
      auditedWrites(app),
    ]);
  // Isolated persisted-state test fixture, never an integration preparer or source of runtime authority.
  async function canonicalPopulation() {
    const e = await evacuationFixture(app),
      other = await centreFixture(app),
      room2 = randomUUID(),
      room = f.inventory.rooms[0]!;
    const inventory = { ...f.inventory, rooms: [room, { ...room, id: room2, name: 'SYNTHETIC second room' }] };
    assert.equal(
      (
        await f.call('POST', f.configPath + '/inventory', f.sa, {
          client_uuid: randomUUID(),
          expected_version: 3,
          profile_revision: 1,
          inventory,
        })
      ).statusCode,
      200,
    );
    const evidence = await f.call('POST', f.configPath + '/evidence', f.sa, {
      client_uuid: randomUUID(),
      expected_version: 4,
      profile_revision: 1,
      fields: f.fields,
    });
    assert.equal(evidence.statusCode, 200, evidence.body);
    f.material.evidence = [{ id: evidence.json().resource_id, version: 1 }];
    f.material.rooms.push({ ...f.material.rooms[0]!, room_id: room2 });
    assert.equal(e.identity.member_ids.length, 3);
    const [a, b, c] = e.identity.member_ids as [string, string, string],
      source = { centre_id: other.id, room_id: randomUUID() },
      destination = { centre_id: f.id, room_id: room.id };
    await app.deps.store.run(async (tx) => {
      const row = await tx.repo(C.evacuationFamilies).require(e.id),
        state = {
          stays: [
            { member_id: a, family_id: row.family_id, state: 'present' as const, placement: destination },
            { member_id: b, family_id: row.family_id, state: 'present' as const, placement: { centre_id: f.id, room_id: room2 } },
            { member_id: c, family_id: row.family_id, state: 'present' as const, placement: source },
          ],
          transfers: [
            {
              id: randomUUID(),
              family_id: row.family_id,
              member_ids: [c],
              source,
              destination,
              state: 'reserved' as const,
              receiver_user_id: null,
            },
          ],
        };
      const updated = await tx.repo(C.evacuationFamilies).update(row.id, { state }, row.version);
      await indexEvacuationCentres(tx, updated);
      for (const s of state.stays)
        await tx.repo(C.evacuationMembers).insert({
          member_id: s.member_id,
          identity_key: e.identity.member_keys[s.member_id]!,
          aggregate_id: e.id,
          family_id: row.family_id,
          state: s.state,
          centre_id: s.placement.centre_id,
          room_id: s.placement.room_id,
        });
      const family = await tx.repo(C.families).require(row.family_id),
        needs = await ensureVulnerability(tx, family);
      await tx.repo(C.vulnerability).update(
        needs.id,
        {
          dependency_revision: needs.dependency_revision + 1,
          members: needs.members.map((m) => ({
            ...m,
            mobility: { status: 'none' as const, help: '' },
            medical: { status: 'none' as const, help: '' },
            assisted: { status: 'none' as const, help: '' },
          })),
        },
        needs.version,
      );
      for (const person_id of ['viewer', 'mswdo2', 'editor1'])
        await tx.repo(C.evacuationAccess).insert({ person_id, office_ids: [e.office.id], receiving_centre_ids: [] });
    });
    return { e, other, room2, a, b, c };
  }
  it('manager prepares/submits; explicit designated MDRRMO approves; approval writes no placement or physical authority', async () => {
    const v = await f.read();
    assert.equal(v.counter, null);
    assert.equal(v.applicability.available, false);
    assert.equal(v.capabilities.approve, false);
    assert.deepEqual(v.basis?.counts, {
      present: 0,
      present_families: 0,
      reserved: 0,
      reserved_families: 0,
      rooms: [{ room_id: f.inventory.rooms[0]!.id, present: 0, present_families: 0, reserved: 0, reserved_families: 0 }],
    });
    await f.save();
    await f.submit();
    const before = await app.deps.store.repo(C.evacuationMembers).count(),
      approved = await f.decide();
    assert.equal(approved.outcome.current.applicability.source_authority, 'approved_current');
    assert.equal(approved.outcome.current.applicability.physical_execution, 'arrival_only');
    assert.equal(approved.outcome.current.counter.generation, 1);
    assert.equal(approved.outcome.current.counter.version, 1);
    assert.equal(await app.deps.store.repo(C.evacuationMembers).count(), before);
    assert.equal(app.deps.evacuationAuthority.kind, 'unavailable');
    const history = await f.call('GET', f.root + '/history', f.manager);
    assert.equal(history.statusCode, 200, history.body);
    assert.equal(history.json().items.length, 3);
    assert.equal(history.json().items[0].snapshot.decision.acting_person_id, 'mswdo2');
    assert.equal((await f.raw()).current_occupancy, 0);
  });
  it('MDRRMO may prepare/submit, but no one decides their own submission; another assigned approver does (24 Dec 2026)', async () => {
    await f.save(f.material, f.mdrrmo);
    await f.submit(f.mdrrmo);
    for (const decision of ['approved', 'changes_requested'] as const) {
      const r = await f.call('POST', f.root + '/decisions', f.mdrrmo, await f.decideBody(decision, f.mdrrmo));
      assert.equal(r.statusCode, 403, r.body);
      assert.equal(r.json().error.code, 'READINESS_SELF_DECISION');
    }
    assert.equal((await f.read()).declaration?.state, 'submitted');
    await f.decide('approved', f.both);
    assert.equal((await f.read()).applicability.available, true);
  });

  it('Sakuna review (23 Dec 2026): LGU-wide staff see every managed center to open; others see only their assigned ones', async () => {
    const list = async (headers: Record<string, string>) => {
      const r = await f.call('GET', '/staff/centre-readiness-centres', headers);
      assert.equal(r.statusCode, 200, r.body);
      return (r.json().items as { id: string }[]).map((c) => c.id);
    };
    assert.deepEqual(await list(f.sa), [f.id]);
    assert.deepEqual(await list(f.manager), [f.id]);
    const centre = await app.deps.store.repo(C.evacuationCentres).require(f.id);
    await f.grant('mdrrmo1', actions, [centre.barangay]);
    const scoped = bearer(await signIn(app, 'mdrrmo1@milagros-admin.test'));
    assert.deepEqual(await list(scoped), []);
    await f.grant('mdrrmo1', actions, 'lgu');
    const wide = bearer(await signIn(app, 'mdrrmo1@milagros-admin.test'));
    assert.deepEqual(await list(wide), [f.id]);
    // Listed is not assigned: the center opens, but nothing can be prepared or approved from it.
    const view = await f.call('GET', f.root, wide);
    assert.equal(view.statusCode, 200, view.body);
    assert.equal(view.json().assignment, null);
    assert.equal(view.json().capabilities.prepare, false);
    assert.equal(view.json().capabilities.approve, false);
  });
  it('role text and SA have no assignment fallback; manager cannot approve, self-assignment and view-as writes fail', async () => {
    const b = await f.saveBody();
    assert.equal((await f.call('POST', f.root + '/material', f.sa, b)).statusCode, 403);
    await f.save();
    await f.submit();
    const decision = await f.decideBody();
    assert.equal((await f.call('POST', f.root + '/decisions', f.manager, decision)).statusCode, 403);
    assert.equal(
      (
        await f.call('POST', f.root + '/assignments/sa', f.sa, {
          client_uuid: randomUUID(),
          expected_version: 0,
          manager: true,
          mdrrmo: false,
          mdrrmo_office_id: null,
        })
      ).statusCode,
      403,
    );
    assert.equal((await f.call('POST', f.root + '/material', { ...f.sa, 'x-view-as': 'viewer' }, b)).statusCode, 403);
    assert.equal((await f.call('GET', f.root, bearer(await signIn(app, PERLITA)))).statusCode, 403);
    assert.equal((await f.call('GET', f.root)).statusCode, 401);
  });
  it('a status change leaves an approved center approved; the approver hears when one is sent', async () => {
    await f.save();
    await f.submit();
    const notices = async (email: string) => (await f.call('GET', '/staff/notices', bearer(await signIn(app, email)))).json().items;
    const waiting = (await notices('mswdo2@milagros-admin.test')).filter((n: { title: string }) =>
      n.title.startsWith('Waiting for your approval'),
    );
    assert.equal(waiting.length, 1);
    // This approver has Center readiness but not the center's page, so the notice opens what they can open.
    assert.equal(waiting[0].link, '/sakuna/centre-readiness/' + f.id);
    assert.equal(
      (await notices('viewer@milagros-admin.test')).some((n: { title: string }) => n.title.startsWith('Waiting')),
      false,
      'not whoever sent it',
    );
    await f.decide();
    assert.equal((await f.read()).applicability.available, true);
    const centre = await app.deps.store.repo(C.evacuationCentres).require(f.id);
    const r = await f.call('POST', '/staff/centre-profiles/' + f.id + '/status', f.sa, {
      client_uuid: randomUUID(),
      expected_version: centre.version,
      reported_status: centre.profile_state!.profile.reported_status === 'Full' ? 'Open' : 'Full',
    });
    assert.equal(r.statusCode, 200, r.body);
    const v = await f.read();
    assert.deepEqual(v.applicability.reasons, []);
    assert.equal(v.applicability.available, true);
    // Nor does a map pin added on its own (Kim, 16 Dec 2026).
    const now = await app.deps.store.repo(C.evacuationCentres).require(f.id);
    const edit = (version: number, change: object) =>
      f.call('PATCH', '/staff/centre-profiles/' + f.id, f.sa, {
        client_uuid: randomUUID(),
        expected_version: version,
        profile: { ...now.profile_state!.profile, ...change },
      });
    const pin = await edit(now.version, { latitude: 12.2188, longitude: 123.5112, location_source: 'Synthetic pin' });
    assert.equal(pin.statusCode, 200, pin.body);
    const pinned = await f.read();
    assert.deepEqual(pinned.applicability.reasons, []);
    assert.equal(pinned.applicability.available, true);
    // With the center's page in their access, the next notice opens that page.
    const granted = await f.call('PUT', '/staff/users/mswdo2/grants', f.sa, {
      scope: 'lgu',
      tabs: {
        sakuna: {
          subs: ['centre-readiness', 'centre-profiles'],
          items: { 'Centre readiness': actions, 'Centre profiles': ['View'] },
        },
      },
    });
    assert.equal(granted.statusCode, 200, granted.body);
    await f.save({ ...f.material, opening: { ...f.material.opening, intent: 'preserve' } });
    await f.submit();
    assert.ok(
      (await notices('mswdo2@milagros-admin.test')).some((n: { link: string }) => n.link === '/sakuna/centre-profiles/profile/' + f.id),
    );
  });
  it('team: an administrator names one manager and one approver together; two people, never oneself, never without the access', async () => {
    const url = f.root + '/team',
      put = (b: object, headers = f.sa) => f.call('PUT', url, headers, { client_uuid: randomUUID(), ...b });
    const first = (await f.call('GET', url, f.sa)).json();
    assert.deepEqual(first.managers.map((m: { person_id: string }) => m.person_id).sort(), ['editor1', 'viewer']);
    assert.equal(first.can_assign, true);
    const find = (id: string) => first.candidates.find((c: { person_id: string }) => c.person_id === id);
    assert.equal(find('viewer').can_manage && find('viewer').can_approve, true);
    assert.equal(find('sa').self, true);
    // Someone who may not assign sees who it is, and nobody to choose.
    const seen = (await f.call('GET', url, f.manager)).json();
    assert.equal(seen.can_assign, false);
    assert.deepEqual(seen.candidates, []);
    assert.equal(
      (await put({ expected_revision: first.revision, manager_person_id: 'viewer', approver_person_id: 'mswdo2' }, f.manager)).statusCode,
      403,
    );
    const same = await put({ expected_revision: first.revision, manager_person_id: 'viewer', approver_person_id: 'viewer' });
    assert.equal(same.statusCode, 422, same.body);
    assert.equal(same.json().error.code, 'READINESS_SAME_PERSON');
    const self = await put({ expected_revision: first.revision, manager_person_id: 'sa', approver_person_id: 'mswdo2' });
    assert.equal(self.json().error.code, 'READINESS_SELF_ASSIGNMENT');
    await f.grant('editor1', ['View', 'View readiness private']);
    const access = await put({ expected_revision: first.revision, manager_person_id: 'viewer', approver_person_id: 'editor1' });
    // editor1 already approves here, so keeping them is not an addition; a person newly named needs the access first.
    assert.equal(access.statusCode, 200, access.body);
    const swapped = await put({ expected_revision: access.json().revision, manager_person_id: 'editor1', approver_person_id: 'mswdo2' });
    assert.equal(swapped.json().error.code, 'READINESS_PERSON_ACCESS');
    assert.match(
      swapped.json().error.message,
      /First give them .+ on Center readiness: Access control › Admin users › .+ › What they can do\.$/,
    );
    const stale = await put({ expected_revision: first.revision, manager_person_id: 'viewer', approver_person_id: 'mswdo2' });
    assert.equal(stale.statusCode, 409, stale.body);
    const body = {
      client_uuid: randomUUID(),
      expected_revision: access.json().revision,
      manager_person_id: 'viewer',
      approver_person_id: 'mswdo2',
    };
    const done = await f.call('PUT', url, f.sa, body);
    assert.equal(done.statusCode, 200, done.body);
    assert.deepEqual(
      [
        done.json().managers.map((m: { person_id: string }) => m.person_id),
        done.json().approvers.map((m: { person_id: string }) => m.person_id),
      ],
      [['viewer'], ['mswdo2']],
    );
    const version = async () =>
      (await app.deps.store.repo(C.readinessAssignments).findOne({ centre_id: f.id, person_id: 'mswdo2' }))!.version;
    const v = await version();
    assert.equal((await f.call('PUT', url, f.sa, body)).statusCode, 200, 'the same request again');
    assert.equal(await version(), v);
    const told = (await f.call('GET', '/staff/notices', f.mdrrmo))
      .json()
      .items.filter((n: { title: string }) => n.title.startsWith('You are now the approver'));
    assert.equal(told.length, 1);
    // The two named can run the whole approval.
    await f.save();
    await f.submit();
    await f.decide();
    assert.equal((await f.read()).applicability.available, true);
  });
  it('team: saving gives the manager Center configuration and the approver My work queue, to look only, and keeps the rest', async () => {
    const url = f.root + '/team',
      mine = async (id: string) => (await f.call('GET', '/staff/users/' + id, f.sa)).json(),
      grants = async (id: string) => {
        const p = await app.deps.store.repo(C.staffProfiles).findOne({ person_id: id });
        return new Map((await app.deps.store.repo(C.staffGrants).find({ where: { staff_id: p!.id } })).map((g) => [g.tab, g]));
      };
    assert.ok(await mine('viewer'));
    // The approver has no bell before this.
    const row = (await grants('mswdo2')).get('dashboard');
    if (row) await app.deps.store.repo(C.staffGrants).delete(row.id);
    const before = { viewer: await grants('viewer'), mswdo2: await grants('mswdo2') };
    assert.equal(before.viewer.get('sakuna')!.items['Centre configuration'], undefined);
    const first = (await f.call('GET', url, f.sa)).json();
    const put = (revision: string, manager: string, approver: string) =>
      f.call('PUT', url, f.sa, {
        client_uuid: randomUUID(),
        expected_revision: revision,
        manager_person_id: manager,
        approver_person_id: approver,
      });
    const done = await put(first.revision, 'viewer', 'mswdo2');
    assert.equal(done.statusCode, 200, done.body);
    assert.equal(done.json().managers[0].has_access && done.json().approvers[0].has_access, true);
    const after = { viewer: await grants('viewer'), mswdo2: await grants('mswdo2') };
    assert.deepEqual(after.viewer.get('sakuna')!.items['Centre configuration'], ['View']);
    assert.deepEqual(after.mswdo2.get('dashboard')!.items, { 'My work queue': ['View'] });
    // Everything they held before is still there, and neither got the other's page.
    for (const [item, acts] of Object.entries(before.viewer.get('sakuna')!.items))
      assert.deepEqual([...after.viewer.get('sakuna')!.items[item]!].sort(), [...acts].sort(), item);
    assert.equal(after.mswdo2.get('sakuna')!.items['Centre configuration'], undefined);
    assert.equal((await f.call('GET', '/staff/centre-configuration-context', f.manager)).statusCode, 200);
    const audited = (await app.deps.store.repo(C.auditLog).find({ where: { action: 'readiness.assignment', entity_id: f.id } })).at(-1)!;
    assert.deepEqual(
      (audited.after as { access_given: { person_id: string }[] }).access_given.map((g) => g.person_id),
      ['mswdo2', 'viewer'],
    );
    const told = (await f.call('GET', '/staff/notices', f.mdrrmo)).json().items.map((n: { detail: string }) => n.detail);
    assert.ok(told.some((d: string) => d.startsWith('You can now open My work queue.')));
    // Someone named before this gets it on the next save, though nobody's part changed.
    const dash = (await grants('mswdo2')).get('dashboard')!;
    await app.deps.store.repo(C.staffGrants).delete(dash.id);
    const lacks = (await f.call('GET', url, f.sa)).json();
    assert.equal(lacks.approvers[0].has_access, false);
    const again = await put(lacks.revision, 'viewer', 'mswdo2');
    assert.equal(again.statusCode, 200, again.body);
    assert.equal(again.json().approvers[0].has_access, true);
  });
  it('an approver whose account was deleted stops neither the sending nor a change of the manager (U6, 26 Dec 2026)', async () => {
    const url = f.root + '/team',
      put = (revision: string, manager: string, approver: string) =>
        f.call('PUT', url, f.sa, {
          client_uuid: randomUUID(),
          expected_revision: revision,
          manager_person_id: manager,
          approver_person_id: approver,
        });
    const waiting = async (h: Record<string, string>) =>
      (await f.call('GET', '/staff/notices', h))
        .json()
        .items.filter((n: { title: string }) => n.title.startsWith('Waiting for your approval')).length;
    // Two people approve here; one of them leaves and is deleted.
    assert.equal((await f.call('DELETE', '/staff/users/mswdo2', f.sa)).statusCode, 204);
    await f.save();
    await f.submit();
    assert.equal(await waiting(f.both), 1, 'the other approver hears of it');
    // The deleted one is the only approver now, and only the manager is changed: the approver is still named.
    const first = (await f.call('GET', url, f.sa)).json();
    const row = (await app.deps.store.repo(C.readinessAssignments).findOne({ centre_id: f.id, person_id: 'editor1' }))!;
    await app.deps.store.repo(C.readinessAssignments).update(row.id, { mdrrmo: false, mdrrmo_office_id: null });
    const now = (await f.call('GET', url, f.sa)).json();
    assert.notEqual(now.revision, first.revision);
    assert.deepEqual(
      now.approvers.map((a: { person_id: string; name: string }) => [a.person_id, a.name]),
      [['mswdo2', 'Account turned off']],
    );
    const changed = await put(now.revision, 'editor1', 'mswdo2');
    assert.equal(changed.statusCode, 200, changed.body);
    assert.deepEqual(
      changed.json().managers.map((m: { person_id: string }) => m.person_id),
      ['editor1'],
    );
    // Somebody who is gone can still not be chosen anew.
    const other = await put(changed.json().revision, 'editor1', 'viewer');
    assert.equal(other.statusCode, 200, other.body);
    assert.equal((await put(other.json().revision, 'editor1', 'mswdo2')).statusCode, 404);
  });
  it('sent, but nobody who was chosen can approve it: the Super Admins hear it, and whoever they choose hears that it waits', async () => {
    const about = async (h: Record<string, string>, start: string) =>
      ((await f.call('GET', '/staff/notices', h)).json().items as { title: string; detail: string; link: string }[]).filter((n) =>
        n.title.startsWith(start),
      );
    // One approver is deleted, and the other one is who sends it: nobody approves what they sent.
    assert.equal((await f.call('DELETE', '/staff/users/mswdo2', f.sa)).statusCode, 204);
    await f.save(f.material, f.both);
    await f.submit(f.both);
    const told = await about(f.sa, 'Nobody can approve');
    assert.equal(told.length, 1);
    assert.equal(told[0]!.link, '/sakuna/centre-profiles/profile/' + f.id);
    assert.equal((await about(f.both, 'Waiting for your approval')).length, 0);
    // Now the account of the other one is turned off as well, and the manager sends it.
    assert.equal((await f.call('PATCH', '/staff/users/editor1', f.sa, { disabled: true })).statusCode, 200);
    await f.save({ ...f.material, source_revision: 'SYNTHETIC-2' });
    await f.submit();
    assert.equal((await f.read()).declaration?.state, 'submitted');
    assert.equal((await about(f.sa, 'Nobody can approve')).length, 2);
    assert.equal((await about(f.manager, 'Nobody can approve')).length, 0);
    // Somebody else is chosen, hears that it waits, and approves it.
    await f.grant('mdrrmo1');
    const chosen = await f.call('PUT', f.root + '/team', f.sa, {
      client_uuid: randomUUID(),
      expected_revision: (await f.call('GET', f.root + '/team', f.sa)).json().revision,
      manager_person_id: 'viewer',
      approver_person_id: 'mdrrmo1',
    });
    assert.equal(chosen.statusCode, 200, chosen.body);
    const approver = bearer(await signIn(app, 'mdrrmo1@milagros-admin.test'));
    assert.match((await about(approver, 'You are now the approver'))[0]!.detail, /^You can approve it now: it was sent already\./);
    await f.decide('approved', approver);
    assert.equal((await f.read()).applicability.available, true);
  });
  it('sent while no approver is chosen at all: the Super Admins hear it, or it would wait for nobody (29 Dec 2026)', async () => {
    const repo = app.deps.store.repo(C.readinessAssignments);
    for (const a of (await repo.find({ where: { centre_id: f.id } })).filter((x) => x.mdrrmo))
      await repo.update(a.id, { mdrrmo: false, mdrrmo_office_id: null });
    await f.save();
    await f.submit();
    assert.equal((await f.read()).declaration?.state, 'submitted');
    const about = async (h: Record<string, string>) =>
      ((await f.call('GET', '/staff/notices', h)).json().items as { title: string; detail: string }[]).filter((n) =>
        n.title.startsWith('Nobody can approve'),
      );
    const told = await about(f.sa);
    assert.equal(told.length, 1);
    assert.match(
      told[0]!.detail,
      /^It was sent for approval, but no approver is chosen for it yet\. Choose one on its page, so that people can be checked in\.$/,
    );
    assert.equal((await about(f.manager)).length, 0);
  });
  it('unknown facts and incomplete/nonoverlap opening stay drafts; explicit zero/known facts required', async () => {
    for (const material of [
      { ...f.material, centre_limit: null },
      { ...f.material, ready: 'unknown' as const },
      { ...f.material, opening: { ...f.material.opening, remaining_present: null } },
      { ...f.material, opening: { ...f.material.opening, non_overlap: false } },
      { ...f.material, rooms: [{ ...f.material.rooms[0]!, medical: 'unknown' as const }] },
    ]) {
      await f.save(material);
      const before = await count(),
        r = await f.call('POST', f.root + '/submit', f.manager, await f.submitBody());
      assert.equal(r.statusCode, 409, r.body);
      assert.equal(r.json().error.code, 'READINESS_NOT_APPLICABLE');
      assert.deepEqual(await count(), before);
    }
  });
  it('changes requested requires deliberate new material/resubmission; immutable prior decision survives draft', async () => {
    await f.save();
    await f.submit();
    const rejected = await f.decide('changes_requested');
    assert.equal(rejected.outcome.current.counter, null);
    assert.equal((await f.call('POST', f.root + '/submit', f.manager, await f.submitBody())).statusCode, 409);
    await f.save({ ...f.material, source_revision: 'SYNTHETIC-2' });
    const v = await f.read();
    assert.equal(v.declaration?.decision?.kind, 'changes_requested');
    assert.equal(v.declaration?.material_version, 2);
    await f.submit();
    await f.decide();
    assert.equal((await f.read()).applicability.available, true);
  });
  it('source edits and reverts invalidate bindings; approval cannot silently activate a newer configuration', async () => {
    await f.save();
    await f.submit();
    const b = await f.decideBody();
    const inv = { ...f.inventory, rooms: [{ ...f.inventory.rooms[0]!, people: 7 }] };
    const changed = await f.call('POST', f.configPath + '/inventory', f.sa, {
      client_uuid: randomUUID(),
      expected_version: 3,
      profile_revision: 1,
      inventory: inv,
    });
    assert.equal(changed.statusCode, 200, changed.body);
    const before = await count(),
      r = await f.call('POST', f.root + '/decisions', f.mdrrmo, b);
    assert.equal(r.statusCode, 409, r.body);
    assert.deepEqual(await count(), before);
    assert.equal((await f.read()).applicability.available, false);
  });
  it('lost response GET and identical replay retain original receipt, fresh current projection and no duplicate audit/history', async () => {
    const saved = await f.save(),
      before = await count(),
      replay = await f.call('POST', f.root + '/material', f.manager, saved.body);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.deepEqual(replay.json().original, saved.outcome.original);
    assert.deepEqual(await count(), before);
    await f.submit();
    const recovered = await f.call('GET', '/staff/centre-readiness-commands/' + saved.body.client_uuid, f.manager);
    assert.equal(recovered.statusCode, 200, recovered.body);
    assert.deepEqual(recovered.json().original, saved.outcome.original);
    assert.equal(recovered.json().current.declaration.state, 'submitted');
    assert.equal(
      (
        await f.call('POST', f.root + '/material', f.manager, {
          ...saved.body,
          material: { ...saved.body.material, source_revision: 'DIFFERENT' },
        })
      ).statusCode,
      409,
    );
    assert.equal((await f.call('GET', '/staff/centre-readiness-commands/' + saved.body.client_uuid, f.mdrrmo)).statusCode, 404);
    assert.equal((await f.call('GET', '/staff/centre-readiness-commands/' + randomUUID(), f.manager)).statusCode, 404);
  });
  it('a people count past 10,000,000 is refused, naming the box (25 Dec 2026)', async () => {
    const body = await f.saveBody(),
      { material } = body,
      much = 10_000_001;
    for (const [patch, path] of [
      [{ centre_limit: much }, '/material/centre_limit'],
      [{ rooms: material.rooms.map((r) => ({ ...r, limit: much })) }, '/material/rooms/0/limit'],
      [{ opening: { ...material.opening, remaining_present: much } }, '/material/opening/remaining_present'],
      [{ opening: { ...material.opening, remaining_reserved: much } }, '/material/opening/remaining_reserved'],
    ] as const) {
      const r = await f.call('POST', f.root + '/material', f.manager, { ...body, material: { ...material, ...patch } });
      assert.equal(r.statusCode, 400, r.body);
      assert.equal(r.json().error.code, 'VALIDATION_FAILED');
      assert.equal(r.json().error.details[0].path, path);
    }
  });
  it('current fine action/assignment loss blocks recovery and approval of an old submission', async () => {
    const saved = await f.save();
    await f.submit();
    await f.grant(
      'viewer',
      actions.filter((a) => a !== 'Submit centre readiness'),
    );
    const r = await f.call('POST', f.root + '/decisions', f.mdrrmo, await f.decideBody());
    assert.equal(r.statusCode, 403, r.body);
    await f.grant('viewer');
    await f.assign('viewer', false, false, 1);
    assert.equal((await f.call('GET', '/staff/centre-readiness-commands/' + saved.body.client_uuid, f.manager)).statusCode, 403);
    assert.equal((await f.call('POST', f.root + '/decisions', f.mdrrmo, await f.decideBody())).statusCode, 409);
  });
  it('private projection withholds sourced material, people and decision notes; current/historical scope applies before history paging', async () => {
    await f.save();
    await f.submit();
    await f.decide();
    await f.grant('viewer', ['View', 'View readiness history']);
    const v = await f.read();
    assert.equal(v.basis, null);
    assert.equal(v.counter, null);
    assert.equal(v.declaration?.material, null);
    assert.equal(v.declaration?.decision, null);
    const h = await f.call('GET', f.root + '/history?limit=1', f.manager);
    assert.equal(h.statusCode, 200, h.body);
    assert.equal(h.json().items[0].snapshot.material, null);
    assert.equal(h.body.includes(f.material.source), false);
    const moved = await f.call('PATCH', f.path, f.sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      profile: { ...f.profile, barangay_id: f.bars[1]!.id },
    });
    assert.equal(moved.statusCode, 200, moved.body);
    await f.grant('viewer', actions, [f.bars[1]!.name]);
    assert.equal((await f.call('GET', f.root, f.manager)).statusCode, 403);
    assert.equal((await f.call('GET', f.root + '/history?limit=1', f.manager)).statusCode, 403);
  });
  it('source start/end checked on every read; optional sourced end stays optional', async () => {
    await f.save({ ...f.material, expires: '2026-10-17T12:01:00Z' });
    await f.submit();
    await f.decide();
    assert.equal((await f.read()).applicability.available, true);
    clock.advance(61000);
    assert.ok((await f.read()).applicability.reasons.includes('SOURCE_ENDED'));
  });
  it('concurrent expected versions choose one complete material command; foreign evidence references rollback', async () => {
    const b = await f.saveBody(),
      before = await count(),
      bad = await f.call('POST', f.root + '/material', f.manager, {
        ...b,
        material: { ...b.material, evidence: [{ id: randomUUID(), version: 1 }] },
      });
    assert.equal(bad.statusCode, 422, bad.body);
    assert.deepEqual(await count(), before);
    const results = await Promise.all(
      [b, { ...b, client_uuid: randomUUID() }].map((body) => f.call('POST', f.root + '/material', f.manager, body)),
    );
    assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 409]);
    assert.equal(await app.deps.store.repo(C.readinessDeclarations).count(), 1);
    assert.equal(await app.deps.store.repo(C.readinessHistory).count(), 1);
  });
  it('preserve leaves generation/counter unchanged; explicit reconciliation advances opening generation without physical writes', async () => {
    await f.save();
    await f.submit();
    await f.decide();
    const original = (await f.read()).counter!;
    await f.save({ ...f.material, opening: { ...f.material.opening, intent: 'preserve' } });
    await f.submit();
    await f.decide();
    assert.deepEqual((await f.read()).counter, original);
    await f.save({ ...f.material, opening: { ...f.material.opening, intent: 'reconcile' } });
    await f.submit();
    await f.decide();
    const current = (await f.read()).counter!;
    assert.equal(current.generation, 2);
    assert.equal(current.version, 2);
    assert.deepEqual(current.counts, original.counts);
    assert.equal(await app.deps.store.repo(C.evacuationMembers).count(), 0);
  });
  it('failure after counter/declaration/history writes rolls back command, audit and all opening changes together', async () => {
    await f.save();
    await f.submit();
    const body = await f.decideBody(),
      before = await count(),
      store = app.deps.store,
      original = store.run.bind(store);
    store.run = (fn) =>
      original(async (tx) => {
        const wrapped: RepositoryFactory = {
          repo: (spec) => {
            const repo = tx.repo(spec);
            return spec.name === C.readinessCommands.name
              ? new Proxy(repo, {
                  get(target, key) {
                    if (key === 'insert')
                      return async () => {
                        throw new AppError(409, 'TEST_READINESS_FAULT', 'Synthetic fault after opening/history/audit writes');
                      };
                    const value = Reflect.get(target, key);
                    return typeof value === 'function' ? value.bind(target) : value;
                  },
                })
              : repo;
          },
        };
        return fn(wrapped);
      });
    try {
      const r = await f.call('POST', f.root + '/decisions', f.mdrrmo, body);
      assert.equal(r.statusCode, 409, r.body);
      assert.equal(r.json().error.code, 'TEST_READINESS_FAULT');
    } finally {
      store.run = original;
    }
    assert.deepEqual(await count(), before);
    assert.equal((await f.read()).declaration?.state, 'submitted');
    assert.equal((await f.read()).counter, null);
  });
  it('canonical people across rooms and active incoming reservations derive distinct families, with no raw external totals', async () => {
    await canonicalPopulation();
    const v = await f.read();
    assert.equal(v.basis?.present.length, 2);
    assert.equal(v.basis?.reservations.length, 1);
    assert.equal(v.basis?.counts.present_families, 1);
    assert.equal(v.basis?.counts.reserved_families, 1);
    assert.deepEqual(
      v.basis?.counts.rooms.map((r) => r.present_families),
      [1, 1],
    );
    assert.ok(v.basis?.present.every((p) => p.label.length));
    await f.save();
    await f.submit();
    await f.decide();
    assert.equal((await f.read()).applicability.available, true);
    const pub = await f.publish(),
      publicView = await f.call('GET', '/centre-profiles/' + f.id);
    assert.ok(pub.receipt);
    assert.equal(publicView.statusCode, 200, publicView.body);
    for (const word of [f.material.source, 'identity_key', 'material_basis', 'decision', '"medical":'])
      assert.equal(publicView.body.includes(word), false);
    assert.equal(publicView.json().reported_services.medical_support, 'unknown');
  });
  it('unknown needs are only said; missing office scope and canonical projection drift never become usable zero/opening', async () => {
    const p = await canonicalPopulation(),
      needs = (await app.deps.store.repo(C.vulnerability).findOne({ family_id: p.e.identity.family_id }))!;
    await app.deps.store.repo(C.vulnerability).update(
      needs.id,
      {
        dependency_revision: needs.dependency_revision + 1,
        members: needs.members.map((m) => ({ ...m, medical: { status: 'unknown', help: '' } })),
      },
      needs.version,
    );
    await f.save();
    // Someone's unknown needs are said, and don't stop the approval (decided 26 Dec 2026).
    assert.deepEqual((await f.read()).applicability.attention, ['PERSON_NEEDS_UNKNOWN']);
    await f.submit();
    const acl = (await app.deps.store.repo(C.evacuationAccess).findOne({ person_id: 'viewer' }))!;
    await app.deps.store.repo(C.evacuationAccess).update(acl.id, { office_ids: [] }, acl.version);
    assert.equal((await f.call('GET', f.root, f.manager)).statusCode, 403);
    const projection = (await app.deps.store.repo(C.evacuationMembers).findOne({ member_id: p.a }))!;
    await app.deps.store.repo(C.evacuationMembers).update(projection.id, { room_id: randomUUID() }, projection.version);
    const v = await f.read(f.mdrrmo);
    assert.equal(v.basis, null);
    assert.ok(v.applicability.reasons.includes('READINESS_PROJECTION_MISMATCH'));
  });
  it('legacy registered population without derived index is unavailable rather than presumed empty; GET never backfills it', async () => {
    const e = await evacuationFixture(app),
      index = (await app.deps.store.repo(C.evacuationStateIndex).findOne({ aggregate_id: e.id }))!;
    await app.deps.store.repo(C.evacuationStateIndex).delete(index.id);
    const v = await f.read();
    assert.equal(v.basis, null);
    assert.ok(v.applicability.reasons.includes('READINESS_INDEX_INCOMPLETE'));
    assert.equal(await app.deps.store.repo(C.evacuationStateIndex).count(), 0);
  });
  it('fresh normal private readiness discovers selectable canonical evidence without granting configuration access', async () => {
    const v = await f.read();
    assert.equal(v.declaration, null);
    const evidence = v.basis!.evidence[0]!;
    assert.equal(evidence.id, f.evidenceId);
    assert.equal(evidence.version, 1);
    assert.equal(evidence.source, f.fields.source);
    assert.equal(evidence.subject, f.fields.subject);
    assert.equal(evidence.authorization, 'unverified');
    assert.equal(evidence.current, true);
    assert.equal((await f.call('GET', f.configPath, f.manager)).statusCode, 403);
    await f.grant('viewer', ['View']);
    const redacted = await f.call('GET', f.root, f.manager);
    assert.equal(redacted.statusCode, 200, redacted.body);
    assert.equal(redacted.json().basis, null);
    assert.equal(redacted.body.includes(f.fields.source), false);
    await f.grant('viewer');
    const inv = { ...f.inventory, rooms: [{ ...f.inventory.rooms[0]!, people: 5 }] };
    assert.equal(
      (
        await f.call('POST', f.configPath + '/inventory', f.sa, {
          client_uuid: randomUUID(),
          expected_version: 3,
          profile_revision: 1,
          inventory: inv,
        })
      ).statusCode,
      200,
    );
    assert.equal((await f.read()).basis?.evidence[0]?.current, false);
    assert.ok((await f.read()).basis?.evidence[0]?.reasons.includes('EVIDENCE_BINDING_CHANGED'));
  });
  it('household drift and wrong-family projection are unavailable canonical identity, never a new approved opening', async () => {
    const p = await canonicalPopulation(),
      row = await app.deps.store.repo(C.evacuationFamilies).require(p.e.id);
    await app.deps.store.repo(C.evacuationFamilies).update(row.id, { household_id: randomUUID() }, row.version);
    assert.ok((await f.read()).applicability.reasons.includes('READINESS_IDENTITY_CHANGED'));
    const changed = await app.deps.store.repo(C.evacuationFamilies).require(row.id);
    await app.deps.store.repo(C.evacuationFamilies).update(row.id, { household_id: row.household_id }, changed.version);
    const projection = (await app.deps.store.repo(C.evacuationMembers).findOne({ member_id: p.a }))!;
    await app.deps.store.repo(C.evacuationMembers).update(projection.id, { family_id: randomUUID() }, projection.version);
    assert.ok((await f.read()).applicability.reasons.includes('READINESS_PROJECTION_MISMATCH'));
  });
  it('rolling counter row version alone preserves approval; an unapproved opening generation does not', async () => {
    await f.save();
    await f.submit();
    await f.decide();
    const original = (await f.read()).counter!;
    await app.deps.store.repo(C.readinessCounters).update(original.id, { counts: original.counts }, original.version);
    assert.equal((await f.read()).applicability.available, true);
    const current = (await f.read()).counter!;
    await app.deps.store.repo(C.readinessCounters).update(current.id, { generation: current.generation + 1 }, current.version);
    assert.ok((await f.read()).applicability.reasons.includes('OPENING_GENERATION_CHANGED'));
  });
});
