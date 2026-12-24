import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { ensureAssessment } from '../../src/modules/preparedness/service.ts';
import { CurrentManifest } from '../../src/modules/executive/schemas.ts';
import { bearer, buildDemoApp, signIn, PERLITA } from '../helpers.ts';
import { caller } from '../request-helpers.ts';
import { commandFixture } from '../command-fixtures.ts';
import { reliefFixture } from '../relief-fixtures.ts';
import { readinessFixture } from '../readiness-fixtures.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';

describe('S09-2 pure current scoped report sources', () => {
  let app: FastifyInstance, clock: ManualClock, sa: Record<string, string>, call: ReturnType<typeof caller>;
  beforeEach(async () => {
    clock = new ManualClock('2026-10-23T00:00:00Z');
    app = await buildDemoApp({}, { clock });
    sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
    call = caller(app);
  });
  afterEach(() => app.close());
  async function context() {
    const citizen = bearer(await signIn(app, PERLITA)),
      h = await call('GET', '/citizen/household', citizen);
    assert.equal(h.statusCode, 200, h.body);
    const f = await app.deps.store.repo(C.families).require(h.json().family.familyId),
      bar = await app.deps.store.repo(C.barangays).require(f.barangay_id),
      office = (await app.deps.store.repo(C.offices).findOne({ key: 'mdrrmo' }))!;
    const e = await call('POST', '/staff/damage-events', sa, {
      client_uuid: randomUUID(),
      name: 'Synthetic filing ' + randomUUID(),
      started_on: '2026-10-22',
      source: 'Synthetic test filing context only',
    });
    assert.equal(e.statusCode, 201, e.body);
    return {
      f,
      bar,
      office,
      body: {
        client_uuid: randomUUID(),
        source_basis: 'current_scoped',
        kind: 'situation',
        event_id: e.json().id,
        office_ids: [office.id],
        barangay_ids: [bar.id],
        from: clock.now().toISOString(),
        through: clock.now().toISOString(),
        cutoff: null,
      },
    };
  }
  const metric = (m: unknown, key: string, unit?: string) =>
    CurrentManifest.parse(m).metrics.find((v) => v.metric === key && (!unit || v.dimensions?.unit_code === unit))!;
  it('populates actual current non-event command counts, freezes retry/exports and rejects historical or deferred modes', async () => {
    const x = await context();
    await commandFixture(app, sa);
    const r = await call('POST', '/staff/disaster-reports', sa, x.body);
    assert.equal(r.statusCode, 201, r.body);
    const report = r.json(),
      m = report.manifest;
    assert.equal(m.schema_version, 'S09-2');
    assert.equal(m.event_role, 'filing_context_only');
    assert.equal(m.period_application, 'period_not_applied_to_current_snapshot');
    assert.equal(metric(m, 'active_incidents').value, '1');
    assert.equal(m.provenance[0].inspection, 'summary_only');
    const before = await app.deps.store.repo(C.disasterReports).count();
    assert.deepEqual((await call('POST', '/staff/disaster-reports', sa, x.body)).json(), report);
    assert.equal(await app.deps.store.repo(C.disasterReports).count(), before);
    assert.equal((await call('POST', '/staff/disaster-reports', sa, { ...x.body, kind: 'vulnerability' })).statusCode, 409);
    for (const patch of [{ cutoff: clock.now().toISOString() }, { kind: 'executive' }, { kind: 'afteraction' }, { kind: 'damage' }])
      assert.equal((await call('POST', '/staff/disaster-reports', sa, { ...x.body, client_uuid: randomUUID(), ...patch })).statusCode, 400);
    const path = '/staff/disaster-reports/' + report.id,
      json = await call('GET', path + '/export?format=json', sa),
      csv = await call('GET', path + '/export?format=csv', sa);
    assert.deepEqual(json.json(), report);
    assert.ok(csv.body.includes('They are not tied to this disaster.'));
    assert.ok(csv.body.toLowerCase().includes(m.metrics[0].label.toLowerCase()));
    assert.ok(csv.body.includes(x.bar.name));
    assert.ok(!csv.body.includes(x.bar.id));
    assert.ok(!json.body.includes('private_source_refs'));
    assert.ok(!json.body.includes('Synthetic incident exercise'));
    const c = (await app.deps.store.repo(C.commandCases).find({ limit: 1 }))[0]!;
    await app.deps.store.repo(C.commandCases).update(c.id, { phase: 'closed' }, c.version);
    assert.equal((await call('GET', path + '/export?format=json', sa)).body, json.body);
    assert.equal((await call('GET', path + '/provenance/' + m.provenance[0].ref, sa)).statusCode, 404);
  });
  it('partitions family support and missing preparedness without initializing source rows or exposing identity', async () => {
    const x = await context(),
      other = (await app.deps.store.repo(C.barangays).find({ limit: 27 })).find((b) => b.id !== x.bar.id)!;
    const a = await ensureAssessment(app.deps.store, x.bar);
    await app.deps.store.repo(C.preparednessAssessments).update(
      a.id,
      {
        risk: 'low',
        assessed_on: '2026-10-22',
        expires_on: '2026-10-23',
        validation: { state: 'validated', source: 'SYNTHETIC_PRIVATE_ASSESSMENT', actor_user_id: null, at: clock.now().toISOString() },
      },
      a.version,
    );
    const before = {
      v: await app.deps.store.repo(C.vulnerability).find({}),
      p: await app.deps.store.repo(C.preparednessAssessments).find({}),
    };
    const r = await call('POST', '/staff/disaster-reports', sa, { ...x.body, kind: 'vulnerability', barangay_ids: [x.bar.id, other.id] });
    assert.equal(r.statusCode, 201, r.body);
    const m = r.json().manifest;
    const n = (key: string) => Number(metric(m, key).value);
    assert.equal(n('registered_families'), n('assisted_required_families') + n('assisted_none_families') + n('assisted_unknown_families'));
    assert.equal(n('selected_preparedness_barangays'), 2);
    assert.equal(n('current_validated_preparedness_barangays'), 1);
    assert.equal(n('missing_preparedness_assessments'), 1);
    assert.deepEqual(await app.deps.store.repo(C.vulnerability).find({}), before.v);
    assert.deepEqual(await app.deps.store.repo(C.preparednessAssessments).find({}), before.p);
    assert.ok(!r.body.includes(x.f.id));
    assert.ok(!r.body.includes('SYNTHETIC_PRIVATE_ASSESSMENT'));
    assert.equal(m.current_sources[0].office_application, 'not_applicable');
    clock.set('2026-10-23T16:00:00Z');
    sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
    const next = await call('POST', '/staff/disaster-reports', sa, { ...x.body, kind: 'vulnerability', client_uuid: randomUUID() });
    assert.equal(next.statusCode, 201, next.body);
    assert.equal(metric(next.json().manifest, 'stale_preparedness_barangays').value, '1');
  });
  it('separates both vulnerability source authorities and freezes denied blocks; later revocation denies stored data', async () => {
    const x = await context();
    const grant = async (support: boolean, prepared: boolean) => {
      const r = await call('PUT', '/staff/users/viewer/grants', sa, {
        scope: 'lgu',
        tabs: {
          sakuna: {
            subs: ['reports-and-executive', ...(prepared ? ['barangay-preparedness'] : [])],
            items: {
              'Reports & executive': ['View', 'Generate reports', 'Export reports'],
              ...(prepared ? { 'Barangay preparedness': ['View'] } : {}),
            },
          },
          ...(support ? { residents: { subs: ['household-vulnerability'], items: { 'Household vulnerability': ['View'] } } } : {}),
        },
      });
      assert.equal(r.statusCode, 200, r.body);
    };
    await grant(true, false);
    const acl = await call('PUT', '/staff/report-office-access/viewer', sa, { expected_version: 0, office_ids: [x.office.id] });
    assert.equal(acl.statusCode, 200, acl.body);
    const user = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    const r = await call('POST', '/staff/disaster-reports', user, { ...x.body, kind: 'vulnerability' });
    assert.equal(r.statusCode, 201, r.body);
    const denied = r.json().manifest.current_sources.find((s: { source: string }) => s.source === 'preparedness');
    assert.equal(denied.status, 'denied');
    for (const k of ['office_ids', 'barangay_ids', 'known_records', 'unknown_records', 'source_digest']) assert.equal(denied[k], null);
    assert.ok(!r.json().manifest.metrics.some((m: { source: string }) => m.source === 'preparedness'));
    await grant(true, true);
    const path = '/staff/disaster-reports/' + r.json().id;
    assert.deepEqual((await call('GET', path, user)).json(), r.json());
    await grant(false, true);
    for (const suffix of ['', '/export?format=json', '/compare/' + r.json().id])
      assert.equal((await call('GET', path + suffix, user)).statusCode, 403);
    assert.equal(
      (
        await call(
          'GET',
          '/staff/disaster-reports?event_id=' + x.body.event_id + '&office_ids=' + x.office.id + '&barangay_ids=' + x.bar.id,
          user,
        )
      ).statusCode,
      403,
    );
  });
  it('preserves per-unit exact inventory and missing opening without treating stock as delivered', async () => {
    const x = await context(),
      f = await reliefFixture(app);
    const opening = await call('POST', '/staff/relief-lots/' + f.lot.id + '/opening', sa, {
      client_uuid: randomUUID(),
      expected_version: f.lot.version,
      expected_item_version: f.i.version,
      fields: {
        quantity: '3.125',
        source: 'Synthetic known opening',
        reason: 'Synthetic source report',
        occurred_at: clock.now().toISOString(),
      },
    });
    assert.equal(opening.statusCode, 200, opening.body);
    const unknown = await call('POST', '/staff/relief-lots', sa, {
      client_uuid: randomUUID(),
      data: { ...f.lotData, lot_code: randomUUID() },
    });
    assert.equal(unknown.statusCode, 200, unknown.body);
    const second = await call('POST', '/staff/relief-items', sa, {
      client_uuid: randomUUID(),
      data: { ...f.itemData, name: 'Synthetic kits', unit_code: 'kits', precision: 0, low_buffer: '0' },
    });
    assert.equal(second.statusCode, 200, second.body);
    const kit = await call('POST', '/staff/relief-lots', sa, {
      client_uuid: randomUUID(),
      data: { ...f.lotData, item_id: second.json().id, lot_code: randomUUID(), expiry_kind: 'not_applicable' },
    });
    assert.equal(kit.statusCode, 200, kit.body);
    assert.equal(
      (
        await call('POST', '/staff/relief-lots/' + kit.json().id + '/opening', sa, {
          client_uuid: randomUUID(),
          expected_version: 1,
          expected_item_version: 1,
          fields: { quantity: '0', source: 'Synthetic known zero', reason: 'Unit separation', occurred_at: clock.now().toISOString() },
        })
      ).statusCode,
      200,
    );
    const r = await call('POST', '/staff/disaster-reports', sa, {
      ...x.body,
      kind: 'evacuation',
      office_ids: [f.office.id],
      barangay_ids: [f.identity.barangay_id],
    });
    assert.equal(r.statusCode, 201, r.body);
    const m = r.json().manifest;
    assert.equal(metric(m, 'on_hand', f.itemData.unit_code).value, '3.125');
    assert.equal(metric(m, 'unknown_opening_lots', f.itemData.unit_code).value, '1');
    assert.equal(metric(m, 'on_hand', f.itemData.unit_code).dimensions!.precision, 3);
    assert.ok(metric(m, 'on_hand', f.itemData.unit_code).qualification.includes('not issuable or distributed'));
    const compared = await call('GET', '/staff/disaster-reports/' + r.json().id + '/compare/' + r.json().id, sa);
    assert.equal(compared.statusCode, 200, compared.body);
    assert.equal(
      m.metrics.find(
        (v: { metric: string; dimensions: { unit_code: string }; value: string }) =>
          v.metric === 'on_hand' && v.dimensions.unit_code === 'kits',
      ).value,
      '0',
    );
    assert.equal(
      (
        await call('POST', '/staff/relief-lots/' + unknown.json().id + '/opening', sa, {
          client_uuid: randomUUID(),
          expected_version: 1,
          expected_item_version: f.i.version,
          fields: {
            quantity: '1.000',
            source: 'Synthetic resolved opening',
            reason: 'Exact comparison',
            occurred_at: clock.now().toISOString(),
          },
        })
      ).statusCode,
      200,
    );
    const known = await call('POST', '/staff/disaster-reports', sa, {
      ...x.body,
      client_uuid: randomUUID(),
      kind: 'evacuation',
      office_ids: [f.office.id],
      barangay_ids: [f.identity.barangay_id],
    });
    assert.equal(known.statusCode, 201, known.body);
    // Review of the server items (25 Dec 2026): every batch is counted now, but two have no known expiry, so none of their
    // stock can be given out yet. The figures say so instead of reading as complete.
    const stock = (r: typeof known) =>
      r.json().manifest.current_sources.find((s: { reasons: string[]; source: string }) => s.source === 'relief_inventory');
    assert.equal(metric(known.json().manifest, 'unknown_opening_lots', f.itemData.unit_code).value, '0');
    assert.deepEqual([stock(known).status, stock(known).complete, stock(known).reasons], ['partial', false, ['EXPIRY_UNKNOWN']]);
    const frozen = await call('GET', '/staff/disaster-reports/' + known.json().id + '/export?format=json', sa),
      target = await call('GET', '/staff/relief-access-targets/sa', sa);
    assert.equal(
      (
        await call('PUT', '/staff/relief-access/' + target.json().target.profile_id, sa, {
          expected_version: target.json().access.version,
          office_ids: [f.office.id],
          warehouse_ids: [f.w.id],
        })
      ).statusCode,
      200,
    );
    const moved = await app.deps.store.repo(C.reliefLots).require(f.lot.id),
      adjusted = await call('POST', '/staff/relief-lots/' + moved.id + '/adjust', sa, {
        client_uuid: randomUUID(),
        expected_version: moved.version,
        expected_item_version: f.i.version,
        fields: {
          counted_on_hand: '2.000',
          source: 'Synthetic physical count',
          reason: 'Synthetic report lineage',
          occurred_at: clock.now().toISOString(),
        },
      });
    assert.equal(adjusted.statusCode, 200, adjusted.body);
    assert.equal((await call('GET', '/staff/disaster-reports/' + known.json().id + '/export?format=json', sa)).body, frozen.body);
    const newer = await call('POST', '/staff/disaster-reports', sa, {
      ...x.body,
      client_uuid: randomUUID(),
      kind: 'evacuation',
      office_ids: [f.office.id],
      barangay_ids: [f.identity.barangay_id],
    });
    assert.equal(newer.statusCode, 201, newer.body);
    const difference = await call('GET', '/staff/disaster-reports/' + newer.json().id + '/compare/' + known.json().id, sa);
    assert.equal(difference.statusCode, 200, difference.body);
    assert.ok(difference.json().rows.some((v: { metric: string; delta: string }) => v.metric === 'on_hand' && v.delta === '-1.125'));
    // Once both expiries are recorded, the same figures are complete.
    for (const id of [f.lot.id, unknown.json().id as string]) {
      const lot = await app.deps.store.repo(C.reliefLots).require(id);
      const recorded = await call('POST', `/staff/relief-lots/${id}/expiry`, sa, {
        client_uuid: randomUUID(),
        expected_version: lot.version,
        expiry_kind: 'not_applicable',
        expires_on: null,
        reason: 'Synthetic label checked',
      });
      assert.equal(recorded.statusCode, 200, recorded.body);
    }
    const complete = await call('POST', '/staff/disaster-reports', sa, {
      ...x.body,
      client_uuid: randomUUID(),
      kind: 'evacuation',
      office_ids: [f.office.id],
      barangay_ids: [f.identity.barangay_id],
    });
    assert.equal(complete.statusCode, 201, complete.body);
    assert.deepEqual([stock(complete).complete, stock(complete).reasons], [true, []]);
  });
  it('evaluates normal approved centre counters; assignment loss denies frozen access to barangay staff, not to LGU-wide staff', async () => {
    const x = await context(),
      f = await readinessFixture(app);
    await f.save();
    await f.submit();
    await f.decide();
    const u = await call('GET', '/staff/users/viewer', sa),
      tabs = u.json().person.tabs;
    tabs.sakuna.subs.push('reports-and-executive');
    tabs.sakuna.items['Reports & executive'] = ['View', 'Generate reports', 'Export reports'];
    assert.equal((await call('PUT', '/staff/users/viewer/grants', sa, { scope: 'lgu', tabs })).statusCode, 200);
    assert.equal(
      (await call('PUT', '/staff/report-office-access/viewer', sa, { expected_version: 0, office_ids: [x.office.id] })).statusCode,
      200,
    );
    const centre = await app.deps.store.repo(C.evacuationCentres).require(f.id),
      bar = (await app.deps.store.repo(C.barangays).findOne({ name: centre.barangay }))!;
    const r = await call('POST', '/staff/disaster-reports', f.manager, { ...x.body, kind: 'evacuation', barangay_ids: [bar.id] });
    assert.equal(r.statusCode, 201, r.body);
    const m = r.json().manifest;
    assert.equal(metric(m, 'approved_capacity_people').value, '10');
    assert.equal(metric(m, 'recorded_present_people').value, '0');
    assert.equal(m.current_sources[0].office_application, 'not_applicable');
    assert.equal(m.current_sources[1].status, 'denied');
    const a = (await app.deps.store.repo(C.readinessAssignments).findOne({ centre_id: f.id, person_id: 'viewer' }))!;
    await app.deps.store.repo(C.readinessAssignments).update(a.id, { manager: false, mdrrmo: false }, a.version);
    const read = () => call('GET', '/staff/disaster-reports/' + r.json().id, f.manager);
    // LGU-wide staff read every managed center (owner, 1 Dec 2026), so the saved report stays open to them ...
    assert.equal((await read()).statusCode, 200);
    // ... until "View readiness private" is taken away.
    const without = structuredClone(tabs);
    without.sakuna.items['Centre readiness'] = without.sakuna.items['Centre readiness'].filter(
      (v: string) => v !== 'View readiness private',
    );
    assert.equal((await call('PUT', '/staff/users/viewer/grants', sa, { scope: 'lgu', tabs: without })).statusCode, 200);
    assert.equal((await read()).statusCode, 403);
    // Staff limited to the center's own barangay read only the centers assigned to them.
    assert.equal((await call('PUT', '/staff/users/viewer/grants', sa, { scope: [centre.barangay], tabs })).statusCode, 200);
    assert.equal((await read()).statusCode, 403);
    const lost = await app.deps.store.repo(C.readinessAssignments).require(a.id);
    await app.deps.store.repo(C.readinessAssignments).update(a.id, { manager: true }, lost.version);
    assert.equal((await read()).statusCode, 200);
  });
  it('live test F4.4 (25 Dec 2026): the evacuation report counts the places of every center its maker reads, assigned or not', async () => {
    const x = await context(),
      f = await readinessFixture(app);
    await f.save();
    await f.submit();
    await f.decide();
    const centre = await app.deps.store.repo(C.evacuationCentres).require(f.id),
      bar = (await app.deps.store.repo(C.barangays).findOne({ name: centre.barangay }))!;
    assert.equal(await app.deps.store.repo(C.readinessAssignments).findOne({ centre_id: f.id, person_id: 'sa' }), null);
    const page = await call('GET', '/staff/sakuna-analytics/evacuation-centres', sa);
    assert.equal(page.statusCode, 200, page.body);
    const r = await call('POST', '/staff/disaster-reports', sa, { ...x.body, kind: 'evacuation', barangay_ids: [bar.id] });
    assert.equal(r.statusCode, 201, r.body);
    const m = r.json().manifest;
    assert.equal(metric(m, 'approved_capacity_people').value, '10');
    assert.equal(metric(m, 'capacity_residual_people').value, '10');
    assert.equal(metric(m, 'approved_capacity_people').value, String(page.json().managed.data.approved_capacity_people));
    assert.equal((await call('GET', '/staff/disaster-reports/' + r.json().id, sa)).statusCode, 200);
  });
  it('live test S2.84 (25 Dec 2026): the evacuation report counts who was checked in during the period, not only who is inside now', async () => {
    const x = await context(),
      f = await readinessFixture(app);
    await f.save();
    await f.submit();
    await f.decide();
    const u = await call('GET', '/staff/users/viewer', sa),
      tabs = u.json().person.tabs;
    tabs.sakuna.subs.push('reports-and-executive');
    tabs.sakuna.items['Reports & executive'] = ['View', 'Generate reports', 'Export reports'];
    assert.equal((await call('PUT', '/staff/users/viewer/grants', sa, { scope: 'lgu', tabs })).statusCode, 200);
    assert.equal(
      (await call('PUT', '/staff/report-office-access/viewer', sa, { expected_version: 0, office_ids: [x.office.id] })).statusCode,
      200,
    );
    const centre = await app.deps.store.repo(C.evacuationCentres).require(f.id),
      bar = (await app.deps.store.repo(C.barangays).findOne({ name: centre.barangay }))!;
    const ago = (minutes: number) => new Date(clock.now().getTime() - minutes * 60_000).toISOString();
    const checkIn = (
      aggregate: string,
      centreId: string,
      ids: string[],
      created_at: string,
      transfer: { id: string; from: string } | null = null,
    ) =>
      app.deps.store.repo(C.evacuationHistory).insert(
        {
          aggregate_id: aggregate,
          action: transfer ? 'receive' : 'arrive',
          actor_user_id: 'sample-user',
          acting_person_id: 'sa',
          snapshot: {
            state: {
              stays: ids.map((member_id) => ({
                member_id,
                family_id: aggregate,
                placement: { centre_id: centreId, room_id: randomUUID() },
                state: 'present',
              })),
              transfers: transfer
                ? [
                    {
                      id: transfer.id,
                      family_id: aggregate,
                      member_ids: ids,
                      source: { centre_id: transfer.from, room_id: randomUUID() },
                      destination: { centre_id: centreId, room_id: randomUUID() },
                      state: 'received',
                      receiver_user_id: randomUUID(),
                    },
                  ]
                : [],
            },
          },
          detail: { member_ids: ids, destination: '', follow_up: '', transfer_id: transfer?.id ?? null },
        } as never,
        { created_at },
      );
    // Two families checked in at this center during the period (both gone home now, so none inside), one person twice;
    // one family before the period, and one at a center outside the report: neither counts.
    const [f1, f2] = [randomUUID(), randomUUID()];
    await checkIn(f1, f.id, ['m1', 'm2', 'm3'], ago(50));
    await checkIn(f1, f.id, ['m1'], ago(40));
    await checkIn(f2, f.id, ['m4', 'm5'], ago(30));
    await checkIn(randomUUID(), f.id, ['m6'], ago(120));
    await checkIn(randomUUID(), randomUUID(), ['m7'], ago(20));
    // A family received here by transfer from another center during the period came to this center too.
    await checkIn(randomUUID(), f.id, ['m8'], ago(10), { id: randomUUID(), from: randomUUID() });
    const r = await call('POST', '/staff/disaster-reports', f.manager, {
      ...x.body,
      kind: 'evacuation',
      barangay_ids: [bar.id],
      from: ago(60),
      through: clock.now().toISOString(),
    });
    assert.equal(r.statusCode, 201, r.body);
    const m = r.json().manifest;
    assert.equal(metric(m, 'recorded_present_people').value, '0', 'nobody inside now');
    const people = metric(m, 'people_checked_in_in_period'),
      families = metric(m, 'families_checked_in_in_period');
    assert.equal(people.value, '6');
    assert.equal(families.value, '3');
    assert.equal(people.kind, 'Flow');
    assert.equal(people.domain, 'evacuation');
    assert.ok(people.qualification.includes('each person and family once'));
  });
  it('persists V2 authority bindings and exact safe exports through a fresh OS process', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'milagros-current-reports-'));
    await app.close();
    try {
      app = await buildDemoApp(
        { DATA_ADAPTER: 'file', DATA_DIR: join(dir, 'data'), STORAGE: 'local', UPLOADS_DIR: join(dir, 'uploads') },
        { clock },
      );
      call = caller(app);
      sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
      const x = await context();
      await commandFixture(app, sa);
      const r = await call('POST', '/staff/disaster-reports', sa, x.body);
      assert.equal(r.statusCode, 201, r.body);
      const json = await call('GET', '/staff/disaster-reports/' + r.json().id + '/export?format=json', sa);
      await app.close();
      const child = spawnSync(
        process.execPath,
        [
          '--import',
          'tsx',
          '--input-type=module',
          '-e',
          `
    import {buildDemoApp,bearer,signIn} from './test/helpers.ts';import {ManualClock} from './src/ports/clock.ts';
    const app=await buildDemoApp({DATA_ADAPTER:'file',DATA_DIR:process.env.CURRENT_DATA,STORAGE:'local',UPLOADS_DIR:process.env.CURRENT_UPLOADS},{clock:new ManualClock('2026-10-23T00:00:00Z')});
    try{const h=bearer(await signIn(app,'sa@milagros-admin.test'));const r=await app.inject({method:'GET',url:'/api/v1/staff/disaster-reports/'+process.env.CURRENT_ID+'/export?format=json',headers:h});if(r.statusCode!==200)throw Error(r.body);process.stdout.write(r.body);}finally{await app.close();}
   `,
        ],
        {
          encoding: 'utf8',
          timeout: CHILD_TIMEOUT_MS,
          env: { ...process.env, CURRENT_DATA: join(dir, 'data'), CURRENT_UPLOADS: join(dir, 'uploads'), CURRENT_ID: r.json().id },
        },
      );
      assert.equal(child.status, 0, child.stderr);
      assert.equal(child.stdout, json.body);
    } finally {
      await app.close();
      assert.ok(dir.startsWith(join(tmpdir(), 'milagros-current-reports-')));
      await rm(dir, { recursive: true, force: true });
    }
  });
});
