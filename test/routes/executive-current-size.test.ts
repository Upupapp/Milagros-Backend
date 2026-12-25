/**
 * The current executive report at the size of a real typhoon. It gave no figures at all ("too many records") past 500
 * incidents, families, or batches in one warehouse. The records are inserted straight into the store, just past that.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { CurrentManifest } from '../../src/modules/executive/schemas.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import type { NewRow, Row } from '../../src/ports/repository.ts';
import { commandFixture } from '../command-fixtures.ts';
import { bearer, buildDemoApp, PERLITA, signIn } from '../helpers.ts';
import { reliefFixture } from '../relief-fixtures.ts';
import { caller } from '../request-helpers.ts';

const MORE = 501;
/** A new row with the same content, and `patch` over it. */
function copy<T extends Row>(row: T, patch: object): NewRow<T> {
  const { id: _id, version: _version, created_at: _created, updated_at: _updated, ...data } = row;
  return { ...data, ...patch } as unknown as NewRow<T>;
}
const times = <R>(n: number, make: (i: number) => R) => Array.from({ length: n }, (_, i) => make(i));

describe('the current executive report past 500 records of a kind', () => {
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
    const family = await app.deps.store.repo(C.families).require(h.json().family.familyId),
      office = (await app.deps.store.repo(C.offices).findOne({ key: 'mdrrmo' }))!;
    const event = await call('POST', '/staff/damage-events', sa, {
      client_uuid: randomUUID(),
      name: 'Synthetic filing ' + randomUUID(),
      started_on: '2026-10-22',
      source: 'Synthetic test filing context only',
    });
    assert.equal(event.statusCode, 201, event.body);
    const at = clock.now().toISOString();
    const report = async (kind: string, barangay_ids: string[], headers = sa, office_ids = [office.id]) => {
      const r = await call('POST', '/staff/disaster-reports', headers, {
        client_uuid: randomUUID(),
        source_basis: 'current_scoped',
        kind,
        event_id: event.json().id,
        office_ids,
        barangay_ids,
        from: at,
        through: at,
        cutoff: null,
      });
      assert.equal(r.statusCode, 201, r.body);
      const manifest = CurrentManifest.parse(r.json().manifest);
      return {
        path: '/staff/disaster-reports/' + r.json().id,
        id: r.json().id as string,
        manifest,
        n: (key: string) => Number(manifest.metrics.find((m) => m.metric === key)!.value),
      };
    };
    return { family, office, report };
  }

  it('counts every incident', async () => {
    const x = await context();
    const f = await commandFixture(app, sa);
    const row = await app.deps.store.repo(C.commandCases).require(f.own.id);
    await app.deps.store.repo(C.commandCases).insertMany(times(MORE, () => copy(row, { incident_id: randomUUID() })));
    const r = await x.report('situation', [row.barangay_id]);
    assert.equal(r.manifest.current_sources[0]!.status, 'available');
    assert.equal(r.n('active_incidents'), MORE + 1);
    assert.equal(r.n('phase_received'), MORE + 1);
    assert.equal((await call('GET', r.path, sa)).statusCode, 200);
  });

  it('counts every family with its own support record, and opening the report later still checks each of them', async () => {
    const x = await context();
    const barangay = await app.deps.store.repo(C.barangays).require(x.family.barangay_id);
    const granted = await call('PUT', '/staff/users/viewer/grants', sa, {
      scope: [barangay.name],
      tabs: {
        sakuna: {
          subs: ['reports-and-executive', 'barangay-preparedness'],
          items: {
            'Reports & executive': ['View', 'Generate reports', 'Export reports'],
            'Barangay preparedness': ['View'],
          },
        },
        residents: { subs: ['household-vulnerability'], items: { 'Household vulnerability': ['View'] } },
      },
    });
    assert.equal(granted.statusCode, 200, granted.body);
    const acl = await call('PUT', '/staff/report-office-access/viewer', sa, { expected_version: 0, office_ids: [x.office.id] });
    assert.equal(acl.statusCode, 200, acl.body);
    const viewer = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    const before = await x.report('vulnerability', [barangay.id], viewer);
    const MEMBERS = 16;
    const added = await app.deps.store.run(async (tx) => {
      const account = await tx.repo(C.residentAccounts).require(x.family.owner_account_id);
      const head = await tx.repo(C.individuals).require(x.family.head_individual_id);
      const household = await tx.repo(C.households).require(x.family.household_id);
      const accounts = await tx
        .repo(C.residentAccounts)
        .insertMany(times(MORE, (i) => copy(account, { user_id: `size-user-${i}`, resident_no: `SIZE-${i}`, email: null, mobile: null })));
      const own = (i: number) => ({ owner_account_id: accounts[i]!.id });
      const heads = await tx.repo(C.individuals).insertMany(times(MORE, (i) => copy(head, { account_id: accounts[i]!.id })));
      const households = await tx.repo(C.households).insertMany(times(MORE, (i) => copy(household, own(i))));
      const families = await tx
        .repo(C.families)
        .insertMany(times(MORE, (i) => copy(x.family, { ...own(i), household_id: households[i]!.id, head_individual_id: heads[i]!.id })));
      const members = await tx.repo(C.familyMembers).insertMany(
        times(MORE * MEMBERS, (k) => {
          const i = Math.floor(k / MEMBERS);
          return {
            ...own(i),
            family_id: families[i]!.id,
            household_id: households[i]!.id,
            position: k % MEMBERS,
            full_name: `Synthetic member ${k}`,
            relationship_to_head: 'Child',
            sex: null,
            birthdate: null,
            civil_status: null,
            occupation: null,
          } as never;
        }),
      );
      // Every third family needs help to evacuate; the last one's record belongs to nobody in it.
      await tx.repo(C.vulnerability).insertMany(
        times(MORE, (i) => {
          const people = [heads[i]!.id, ...members.slice(i * MEMBERS, (i + 1) * MEMBERS).map((m) => m.id)];
          return {
            ...own(i),
            family_id: families[i]!.id,
            household_id: households[i]!.id,
            dependency_revision: 1,
            members: (i === MORE - 1 ? ['someone-else'] : people).map((individual_id, k) => ({
              individual_id,
              assisted: { status: i % 3 === 0 && k === 1 ? 'required' : 'none' },
            })),
            checks: {},
            plan: { pickup: '' },
          } as never;
        }),
      );
      return families;
    });
    const r = await x.report('vulnerability', [barangay.id], viewer);
    const more = (key: string) => r.n(key) - before.n(key);
    assert.equal(more('registered_families'), MORE);
    assert.equal(more('recorded_support_assessments'), MORE);
    assert.equal(more('assisted_required_families'), 167);
    assert.equal(more('assisted_none_families'), MORE - 1 - 167);
    assert.equal(more('missing_or_inconsistent_support_assessments'), 1);
    // Its count is of every record it was made from; what is kept beside it is what a later reading needs.
    const saved = await app.deps.store.repo(C.disasterReports).require(r.id);
    const source = saved.current_source_bindings!.find((b) => b.source === 'household_support')!;
    assert.ok(r.manifest.provenance.find((p) => p.source === 'household_support')!.record_count > 10_000);
    assert.deepEqual([...new Set(source.private_source_refs.map((ref) => ref.collection))], [C.families.name]);
    assert.ok(source.private_source_refs.length > MORE);
    assert.equal((await call('GET', r.path, viewer)).statusCode, 200);
    // One of them now lives where this person has no access: the saved report closes to them, as it always did.
    const other = (await app.deps.store.repo(C.barangays).find({})).find((b) => b.id !== barangay.id)!;
    const moved = added.at(-1)!;
    await app.deps.store.repo(C.families).update(moved.id, { barangay_id: other.id, barangay: other.name });
    assert.equal((await call('GET', r.path, viewer)).statusCode, 403);
    assert.equal((await call('GET', r.path, sa)).statusCode, 200);
  });

  it('adds up every batch in a warehouse, each with its own opening count', async () => {
    const x = await context();
    const f = await reliefFixture(app);
    const opened = await call('POST', '/staff/relief-lots/' + f.lot.id + '/opening', sa, {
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
    assert.equal(opened.statusCode, 200, opened.body);
    const lot = await app.deps.store.repo(C.reliefLots).require(f.lot.id);
    const opening = (await app.deps.store.repo(C.reliefStockMovements).findOne({ lot_id: lot.id, kind: 'stock_opening' }))!;
    // All but one of the others were counted too.
    await app.deps.store.run(async (tx) => {
      const lots = await tx.repo(C.reliefLots).insertMany(times(MORE, (i) => copy(lot, { lot_code: `SIZE-${i}` })));
      await tx
        .repo(C.reliefStockMovements)
        .insertMany(
          lots
            .slice(1)
            .map((l) => copy(opening, { lot_id: l.id, command_uuid: randomUUID(), movement_id: randomUUID() } as Partial<typeof opening>)),
        );
    });
    const r = await x.report('evacuation', [f.identity.barangay_id], sa, [f.office.id]);
    const metric = (key: string) =>
      r.manifest.metrics.find((m) => m.metric === key && m.dimensions?.item_id === f.i.id && m.dimensions?.warehouse_id === f.w.id)!.value;
    assert.equal(metric('known_opening_lots'), String(MORE));
    assert.equal(metric('unknown_opening_lots'), '1');
    assert.equal(metric('on_hand'), String(3.125 * MORE));
    assert.equal((await call('GET', r.path, sa)).statusCode, 200);
  });
});
