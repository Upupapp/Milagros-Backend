// Sakuna dashboard additions (owner, 30 Nov 2026): active incidents for the map, the advisories in effect, the families
// sheltered with their recorded needs, relief by barangay and by item, and the event_id filter. Every new figure keeps
// the endpoint's own gate and scope.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C, type VulnerabilityRow } from '../../src/data/collections.ts';
import { requireStaff } from '../../src/modules/access/service.ts';
import { exportParts } from '../../src/modules/overview/exports.ts';
import type { OverviewPage } from '../../src/modules/overview/policy.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';
import { commandData, commandFixture } from '../command-fixtures.ts';
import { alertFixture } from '../alert-fixtures.ts';
import { physicalFixture } from '../relief-physical-fixtures.ts';
import { normalArrivalFixture } from '../normal-arrival-fixtures.ts';

type Clock = { set(iso: string): void };
type Active = {
  total: number;
  with_location: number;
  items: Array<{
    id: string;
    reference_no: string;
    type: string;
    barangay: string;
    phase: string;
    decision: string | null;
    lat: number | null;
    lng: number | null;
    updated_at: string;
    sos: boolean;
  }>;
};
const located = (lat: number, lng: number) => ({ location: { ...commandData().location, lat, lng } });

describe('Sakuna dashboard additions (owner, 30 Nov 2026)', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  beforeEach(async () => {
    app = await buildDemoApp({}, {}, (a) => {
      // The figures the overview export would write, so the new parts can be read without parsing a file.
      a.get('/api/v1/staff/test-export-parts/:page', { schema: { hide: true } }, async (req) => {
        await requireStaff(req);
        return exportParts(req, (req.params as { page: OverviewPage }).page, req.query as Record<string, string>);
      });
    });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
  });
  afterEach(() => app.close());
  const get = async (path: string, h: H = sa, status = 200) => {
    const r = await call('GET', path, h);
    assert.equal(r.statusCode, status, r.body);
    return r.json();
  };
  const ok = async (method: string, path: string, h: H, body: unknown) => {
    const r = await call(method, path, h, body);
    assert.ok(r.statusCode < 300, r.body);
    return r.json();
  };
  const at = async (iso: string) => {
    (app.deps.clock as unknown as Clock).set(iso);
    sa = bearer(await signIn(app, staff('sa')));
  };
  /** Minutes after now: advisory membership checks must follow the seeded account changes, so never before boot. */
  const later = (minutes: number) => at(new Date(app.deps.clock.now().getTime() + minutes * 60_000).toISOString());
  const viewer = () => signIn(app, staff('viewer')).then(bearer);
  const grant = (scope: 'lgu' | string[], subs: string[], items: Record<string, string[]>) =>
    ok('PUT', '/staff/users/viewer/grants', sa, { scope, tabs: { sakuna: { subs, items } } });
  const disaster = (name: string) =>
    ok('POST', '/staff/damage-events', sa, {
      client_uuid: randomUUID(),
      name: `Synthetic ${name} ${randomUUID()}`,
      started_on: '2026-11-20',
      source: 'Synthetic dashboard test',
    }) as Promise<{ id: string }>;

  it('incidents: the active cases for the map, newest update first, with their coordinates and the page filters', async () => {
    await at('2026-11-20T01:00:00Z');
    const sos = await commandFixture(app, sa, 'validated', { type: 'sos', ...located(12.21, 123.51) });
    await at('2026-11-20T02:00:00Z');
    const plain = await commandFixture(app, sa);
    await at('2026-11-20T03:00:00Z');
    const closed = await commandFixture(app, sa, 'closed', located(12.3, 123.6));
    const body = await get('/staff/sakuna-analytics/incidents');
    const active = body.active as Active;
    assert.equal(active.total, body.command.data.active_now, 'the same set as active_now');
    assert.ok(active.total <= 200 && active.items.length === active.total);
    assert.equal(active.with_location, active.items.filter((i) => i.lat !== null && i.lng !== null).length);
    const ids = active.items.map((i) => i.id);
    assert.ok(!ids.includes(closed.own.id), 'a closed case is not active');
    const s = active.items.find((i) => i.id === sos.own.id)!;
    assert.deepEqual(
      { ...s, updated_at: typeof s.updated_at },
      {
        id: sos.own.id,
        reference_no: sos.bundle.incident.ref,
        type: 'sos',
        barangay: sos.bundle.incident.barangay,
        phase: 'validated',
        decision: 'validate',
        lat: 12.21,
        lng: 123.51,
        updated_at: 'string',
        sos: true,
      },
    );
    const p = active.items.find((i) => i.id === plain.own.id)!;
    assert.deepEqual([p.phase, p.decision, p.lat, p.lng, p.sos], ['received', null, null, null, false]);
    assert.ok(ids.indexOf(plain.own.id) < ids.indexOf(sos.own.id), 'newest update first');
    for (let i = 1; i < active.items.length; i++) assert.ok(active.items[i - 1]!.updated_at >= active.items[i]!.updated_at);
    // event_id limits the list as it limits every figure; "none" is the cases with no disaster.
    const event = await disaster('flood');
    await app.deps.store.repo(C.commandCases).update(sos.own.id, { event_id: event.id });
    const linked = (await get(`/staff/sakuna-analytics/incidents?event_id=${event.id}`)).active as Active;
    assert.deepEqual(
      linked.items.map((i) => i.id),
      [sos.own.id],
    );
    assert.deepEqual([linked.total, linked.with_location], [1, 1]);
    const none = ((await get('/staff/sakuna-analytics/incidents?event_id=none')).active as Active).items.map((i) => i.id);
    assert.ok(none.includes(plain.own.id) && !none.includes(sos.own.id));
    assert.equal(((await get(`/staff/sakuna-analytics/incidents?event_id=${randomUUID()}`)).active as Active).total, 0);
    // The type filter applies too.
    const sosOnly = (await get('/staff/sakuna-analytics/incidents?type=sos')).active as Active;
    assert.ok(sosOnly.items.every((i) => i.type === 'sos' && i.sos));
    assert.ok(sosOnly.items.some((i) => i.id === sos.own.id));
    // Without Command & response (Incident reports only) there is no command figure, so no list: null, never empty.
    await grant('lgu', ['incident-reports'], { 'Incident reports': ['View'] });
    const legacyOnly = await get('/staff/sakuna-analytics/incidents', await viewer());
    assert.equal(legacyOnly.command.status, 'denied');
    assert.equal(legacyOnly.active, null);
  });

  it('incidents: at most 200 listed, newest update first; a barangay-scoped person gets only their barangays', async () => {
    // In 2027, so the copies are newer than anything the demo seed wrote at boot.
    await at('2027-01-05T00:00:00Z');
    const f = await commandFixture(app, sa, 'received', located(12.2, 123.5));
    const row = await app.deps.store.repo(C.commandCases).require(f.own.id);
    const other = (await app.deps.store.repo(C.barangays).find({})).find((b) => b.name !== row.barangay)!;
    const { id: _id, version: _v, created_at: _c, updated_at: _u, ...data } = row;
    for (let i = 0; i < 205; i++) {
      (app.deps.clock as unknown as Clock).set(new Date(Date.parse('2027-01-05T01:00:00Z') + i * 60_000).toISOString());
      const home = i % 2 === 0;
      await app.deps.store.repo(C.commandCases).insert({
        ...data,
        incident_id: randomUUID(),
        ref: `IR-2027-${String(9000 + i)}`,
        barangay: home ? row.barangay : other.name,
        barangay_id: home ? row.barangay_id : other.id,
        ...(i % 5 === 0 ? { assessment: { ...data.assessment, location: { ...data.assessment.location, lat: null, lng: null } } } : {}),
      });
    }
    await at('2027-01-05T05:00:00Z');
    const all = (await get('/staff/sakuna-analytics/incidents')).active as Active;
    assert.ok(all.total >= 206, String(all.total));
    assert.equal(all.items.length, 200, 'at most 200 items');
    assert.equal(all.items[0]!.reference_no, 'IR-2027-9204', 'the newest update first');
    assert.equal(all.items[1]!.reference_no, 'IR-2027-9203');
    for (let i = 1; i < all.items.length; i++) assert.ok(all.items[i - 1]!.updated_at >= all.items[i]!.updated_at);
    // with_location counts every active case with coordinates, not only the 200 listed.
    assert.ok(all.with_location >= 165, 'the fixture and the 164 copies with a location, listed or not');
    assert.ok(all.with_location <= all.total - 41, 'the 41 copies without a location are not counted');
    // A person scoped to the fixture's barangay: only that barangay's cases and points.
    await grant([row.barangay], ['command-and-response'], { 'Command & response': ['View'] });
    const access = await app.deps.store.repo(C.commandAccess).findOne({ person_id: 'viewer' });
    await ok('PUT', '/staff/command-office-access/viewer', sa, { expected_version: access?.version ?? 0, office_ids: [f.office.id] });
    const scoped = (await get('/staff/sakuna-analytics/incidents', await viewer())).active as Active;
    assert.ok(scoped.total > 0 && scoped.total < all.total);
    assert.ok(scoped.items.every((i) => i.barangay === row.barangay));
    assert.ok(!scoped.items.some((i) => i.reference_no === 'IR-2027-9203'), 'the other barangay is not listed');
    assert.ok(scoped.items.some((i) => i.reference_no === 'IR-2027-9204'));
  });

  it('advisories: the S04 advisories in effect, newest first, at most 20; event_id is not applied and says so', async () => {
    await later(1);
    const community = await alertFixture(app, sa, 'Published');
    await later(5);
    const pub = await alertFixture(app, sa, 'Published', true, { level: 'danger', title: 'Synthetic public advisory' });
    const body = await get('/staff/sakuna-analytics/advisories');
    const items = body.in_effect_items as Array<Record<string, unknown>>;
    assert.equal(items.length, Math.min(20, body.managed.data.in_effect_now));
    assert.deepEqual(items[0], {
      id: pub.bundle.advisory.id,
      title: 'Synthetic public advisory',
      level: 'danger',
      area_label: 'Whole municipality',
      published_at: pub.bundle.advisory.published_at,
      event_id: null,
    });
    const c = items.find((i) => i['id'] === community.bundle.advisory.id)!;
    assert.equal(c['area_label'], community.community.name, 'a community advisory is labelled by its communities');
    assert.equal(c['level'], 'warning');
    // More than 20 in effect: the 20 newest are listed, newest publication first.
    for (let i = 0; i < 20; i++) {
      await later(1);
      await alertFixture(app, sa, 'Published', true, { title: `Synthetic advisory ${i}` });
    }
    const many = await get('/staff/sakuna-analytics/advisories');
    assert.ok(many.managed.data.in_effect_now >= 22);
    assert.equal(many.in_effect_items.length, 20);
    assert.equal(many.in_effect_items[0].title, 'Synthetic advisory 19');
    assert.equal(many.in_effect_items[19].title, 'Synthetic advisory 0');
    for (let i = 1; i < 20; i++) assert.ok(many.in_effect_items[i - 1].published_at >= many.in_effect_items[i].published_at);
    // event_id: accepted, not applied (advisories have no disaster link), and said so.
    const event = await disaster('typhoon');
    const filtered = await get(`/staff/sakuna-analytics/advisories?event_id=${event.id}`);
    assert.deepEqual(filtered.managed.data, many.managed.data);
    assert.deepEqual(filtered.in_effect_items, many.in_effect_items);
    assert.ok(filtered.not_available.some((x: { metric: string }) => x.metric === 'event_id'));
    assert.ok(!many.not_available.some((x: { metric: string }) => x.metric === 'event_id'));
    // The Auditor holds Advisories & alerts View with no advisory office: S04 is denied, so no list (null).
    const auditor = await get('/staff/sakuna-analytics/advisories', await viewer());
    assert.equal(auditor.managed.status, 'denied');
    assert.equal(auditor.in_effect_items, null);
  });

  it('evacuation centres: open centres, families sheltered and their recorded needs, per need and per centre, in scope', async () => {
    const store = app.deps.store;
    const office = (await store.repo(C.offices).findOne({ key: 'mdrrmo' }))!;
    const barangays = await store.repo(C.barangays).find({});
    const home = barangays[0]!,
      away = barangays[1]!;
    const X = randomUUID(),
      Y = randomUUID();
    type Member = VulnerabilityRow['members'][number];
    const member = (p: Partial<Member> = {}): Member => ({
      individual_id: randomUUID(),
      medical: { status: 'none', help: '' },
      mobility: { status: 'none', help: '' },
      assisted: { status: 'unknown', help: '' },
      senior: 'no',
      pwd: 'unknown',
      infant: 'no',
      ...p,
    });
    const need = { status: 'required' as const, help: 'Synthetic help' };
    const family = async (
      barangay: { id: string },
      stays: Array<{ centre: string; state?: 'present' | 'departed' }>,
      record: Member[] | null,
    ) => {
      const family_id = randomUUID();
      const agg = await store.repo(C.evacuationFamilies).insert({
        family_id,
        household_id: randomUUID(),
        owner_account_id: randomUUID(),
        owner_user_id: randomUUID(),
        barangay_id: barangay.id,
        office_id: office.id,
        state: { stays: [], transfers: [] },
      });
      for (const s of stays)
        await store.repo(C.evacuationMembers).insert({
          member_id: randomUUID(),
          identity_key: randomUUID(),
          aggregate_id: agg.id,
          family_id,
          state: s.state ?? 'present',
          centre_id: s.centre,
          room_id: randomUUID(),
        });
      if (record)
        await store.repo(C.vulnerability).insert({
          owner_account_id: randomUUID(),
          family_id,
          household_id: randomUUID(),
          members: record,
          preferences: { pickup: '', transport: '', support: '', centre: '' },
          plan: { pickup: '', transport: '', support: '', centre: '', team: '' },
          validation: { state: 'needs_validation', source: 'Synthetic', actor_user_id: null, at: null },
          checks: { location: null, pickup: null, resources: null, centre: null, handoff: null },
          dependency_revision: 1,
        });
    };
    // A: three needs from two members. B: a record with no need. C: no record. D: in two centres. E: departed. F: elsewhere.
    await family(home, [{ centre: X }, { centre: X }], [member({ infant: 'yes', medical: need }), member({ senior: 'yes' })]);
    await family(home, [{ centre: X }], [member()]);
    await family(home, [{ centre: Y }], null);
    await family(home, [{ centre: X }, { centre: Y }], [member({ pwd: 'yes', mobility: need }), member({ assisted: need })]);
    await family(home, [{ centre: X, state: 'departed' }], [member({ infant: 'yes' })]);
    await family(away, [{ centre: Y }], [member({ infant: 'yes' })]);
    const needs = (n: { needs: Array<{ key: string; families: number }> }) => Object.fromEntries(n.needs.map((x) => [x.key, x.families]));
    const centre = (n: { by_centre: Array<{ centre_id: string; needs: Record<string, number> }> }, id: string) =>
      n.by_centre.find((c) => c.centre_id === id)!.needs;
    const body = await get('/staff/sakuna-analytics/evacuation-centres');
    assert.equal(body.open_centres, 2);
    assert.equal(body.families_sheltered, 5, 'each family once, the departed one not at all');
    assert.equal(body.support_needs_reason, null);
    const s = body.support_needs;
    assert.equal(s.families_sheltered, 5);
    assert.equal(s.families_with_record, 4, 'the family without a record is sheltered but has none');
    assert.deepEqual(
      s.needs.map((x: { key: string; label: string }) => [x.key, x.label]),
      [
        ['infant', 'Infant'],
        ['senior', 'Senior citizen'],
        ['pwd', 'Person with disability'],
        ['medical', 'Medical support during evacuation'],
        ['mobility', 'Help with walking or moving'],
        ['assisted_evacuation', 'Help to evacuate'],
      ],
    );
    assert.deepEqual(needs(s), { infant: 2, senior: 1, pwd: 1, medical: 1, mobility: 1, assisted_evacuation: 1 });
    assert.deepEqual(centre(s, X), { infant: 1, senior: 1, pwd: 1, medical: 1, mobility: 1, assisted_evacuation: 1 });
    assert.deepEqual(centre(s, Y), { infant: 1, senior: 0, pwd: 1, medical: 0, mobility: 1, assisted_evacuation: 1 });
    // A person scoped to one barangay counts only its families; another barangay's family is left out.
    const profile = (await store.repo(C.staffProfiles).findOne({ person_id: 'viewer' }))!;
    await ok('PUT', `/staff/evacuation-office-access/${profile.id}`, sa, {
      expected_version: (await store.repo(C.evacuationAccess).findOne({ person_id: 'viewer' }))?.version ?? 0,
      office_ids: [office.id],
      receiving_centre_ids: [],
    });
    await grant([home.name], ['evacuee-monitoring'], { 'Evacuee monitoring': ['View', 'View evacuee needs'] });
    const mine = await get('/staff/sakuna-analytics/evacuation-centres', await viewer());
    assert.deepEqual([mine.open_centres, mine.families_sheltered], [2, 4]);
    assert.equal(mine.support_needs.families_with_record, 3);
    assert.deepEqual(needs(mine.support_needs), { infant: 1, senior: 1, pwd: 1, medical: 1, mobility: 1, assisted_evacuation: 1 });
    assert.deepEqual(centre(mine.support_needs, Y), { infant: 0, senior: 0, pwd: 1, medical: 0, mobility: 1, assisted_evacuation: 1 });
    await grant([away.name], ['evacuee-monitoring'], { 'Evacuee monitoring': ['View', 'View evacuee needs'] });
    const theirs = await get('/staff/sakuna-analytics/evacuation-centres', await viewer());
    assert.deepEqual([theirs.open_centres, theirs.families_sheltered], [1, 1]);
    assert.deepEqual(needs(theirs.support_needs), { infant: 1, senior: 0, pwd: 0, medical: 0, mobility: 0, assisted_evacuation: 0 });
    // Without "View evacuee needs": the counts, but no needs (null with the reason).
    await grant([home.name], ['evacuee-monitoring'], { 'Evacuee monitoring': ['View'] });
    const plain = await get('/staff/sakuna-analytics/evacuation-centres', await viewer());
    assert.deepEqual([plain.open_centres, plain.families_sheltered, plain.support_needs], [2, 4, null]);
    assert.equal(plain.support_needs_reason, 'NEEDS_NOT_GRANTED');
    // Without Evacuee monitoring: the roster is denied and none of the three is given.
    await grant('lgu', ['evacuation-centres'], { 'Evacuation centres': ['View'] });
    const none = await get('/staff/sakuna-analytics/evacuation-centres', await viewer());
    assert.equal(none.roster.status, 'denied');
    assert.deepEqual([none.open_centres, none.families_sheltered, none.support_needs], [null, null, null]);
    assert.equal(none.support_needs_reason, 'ROSTER_NOT_AVAILABLE');
  });

  it('evacuation centres: a real arrival is sheltered with its family record', async () => {
    const f = await normalArrivalFixture(app);
    await f.arrive();
    const body = await get('/staff/sakuna-analytics/evacuation-centres', f.operator);
    assert.equal(body.open_centres, 1);
    assert.equal(body.families_sheltered, 1);
    assert.equal(body.support_needs.families_with_record, 1);
    assert.deepEqual(
      body.support_needs.by_centre.map((c: { centre_id: string }) => c.centre_id),
      [f.id],
    );
    // The fixture recorded medical, mobility and assisted evacuation as "none".
    const by = Object.fromEntries(body.support_needs.needs.map((x: { key: string; families: number }) => [x.key, x.families]));
    assert.deepEqual([by.medical, by.mobility, by.assisted_evacuation], [0, 0, 0]);
  });

  it('relief: releases by barangay and by item, summed exactly; the disaster filter; a barangay-scoped person', async () => {
    const f = await physicalFixture(app);
    const a = await f.approved();
    await f.reserve(a.id);
    await f.release(a.id);
    const store = app.deps.store;
    const movement = (await store.repo(C.reliefStockMovements).find({ where: { kind: 'stock_release' } }))[0]!;
    const command = (await store.repo(C.reliefPhysicalCommands).find({ where: { intake_id: a.id } })).find((c) => c.kind === 'release')!;
    assert.equal(command.client_uuid, movement.command_uuid, 'the release movement is written by the release command');
    const intake = await store.repo(C.reliefIntakes).require(a.id);
    const operation = (await store.repo(C.reliefOperations).findOne({ intake_id: a.id }))!;
    const cycle = await store.repo(C.reliefCycles).require(operation.mapping.cycle.id);
    const home = await store.repo(C.barangays).require(command.authorization.barangay_id);
    const away = (await store.repo(C.barangays).find({})).find((b) => b.id !== home.id)!;
    const strip = <T extends { id: string; version: number; created_at: string; updated_at: string }>(r: T) => {
      const { id: _i, version: _v, created_at: _c, updated_at: _u, ...rest } = r;
      return rest;
    };
    // More releases from the same warehouse: one to a second family of the same barangay, one more to the first family,
    // and one to a family of another barangay whose relief cycle has no disaster.
    const plainCycle = await store.repo(C.reliefCycles).insert({ ...strip(cycle), code: `SYN-${randomUUID()}`, event_id: null });
    let copies = 0;
    const copy = async (quantity: string, o: { newFamily?: boolean; barangay?: string; cycleId?: string } = {}) => {
      let intakeId = intake.id;
      if (o.newFamily) {
        const i = await store.repo(C.reliefIntakes).insert({
          ...strip(intake),
          family_id: randomUUID(),
          barangay_id: o.barangay ?? intake.barangay_id,
        });
        intakeId = i.id;
        await store.repo(C.reliefOperations).insert({
          ...strip(operation),
          intake_id: i.id,
          mapping: { ...operation.mapping, cycle: { ...operation.mapping.cycle, id: o.cycleId ?? cycle.id } },
        });
      }
      const uuid = randomUUID();
      await store.repo(C.reliefPhysicalCommands).insert({
        ...strip(command),
        client_uuid: uuid,
        intake_id: intakeId,
        authorization: { ...command.authorization, barangay_id: o.barangay ?? command.authorization.barangay_id },
      });
      await store.repo(C.reliefStockMovements).insert({
        ...strip(movement),
        command_uuid: uuid,
        movement_id: randomUUID(),
        lot_before_version: movement.lot_before_version + 100 + copies,
        lot_after_version: movement.lot_after_version + 100 + copies++,
        quantity,
      });
    };
    await copy('2.500', { newFamily: true });
    await copy('0.125');
    await copy('1.000', { newFamily: true, barangay: away.id, cycleId: plainCycle.id });
    const item = await store.repo(C.reliefItems).require(movement.item_id);
    const add = (...v: string[]) => (v.reduce((t, x) => t + Math.round(Number(x) * 1000), 0) / 1000).toFixed(3);
    const body = await get('/staff/sakuna-analytics/summary');
    const r = body.relief.data;
    assert.equal(r.releases_in_range, 4);
    assert.deepEqual(r.relief_by_barangay, [
      { barangay_id: home.id, barangay: home.name, releases: 3, families: 2 },
      { barangay_id: away.id, barangay: away.name, releases: 1, families: 1 },
    ]);
    assert.deepEqual(r.relief_by_item, [
      { item: item.name, quantity: add(movement.quantity, '2.500', '0.125', '1.000'), unit: movement.unit.unit_code },
    ]);
    assert.equal(body.filters.event_id, null);
    // The overview export writes both lists, each item by name.
    const file = await get('/staff/test-export-parts/sakuna');
    const relief = file.parts.find((p: { name: string }) => p.name === 'Relief handed out').rows as Array<[string, unknown]>;
    const cell = (k: string) => relief.find(([f]) => f === k)?.[1];
    assert.equal(cell(`Relief by item: ${item.name} · Quantity`), r.relief_by_item[0].quantity);
    assert.equal(cell(`Relief by item: ${item.name} · Unit`), movement.unit.unit_code);
    assert.equal(cell(`Relief by barangay: ${home.name} · Families`), 2);
    assert.equal(cell(`Relief by barangay: ${away.name} · Hand-outs`), 1);
    // The same numbers in the short tables, the quantity as a number a spreadsheet can add up.
    const table = (name: string) => (file.tables as Array<{ name: string; rows: unknown[][] }>).find((t) => t.name === name)!.rows;
    assert.deepEqual(table('Relief handed out by item'), [[item.name, Number(r.relief_by_item[0].quantity), movement.unit.unit_code]]);
    assert.ok(table('Relief handed out by barangay').some((x) => x[0] === home.name && x[2] === 2));
    // The barangay filter: what its families were given, wherever the warehouse stands (30 Dec 2026: only warehouses in the
    // barangay counted, so one served from the municipal warehouse read "No relief was handed out").
    assert.notEqual((await store.repo(C.reliefWarehouses).require(movement.warehouse_id)).barangay_id, away.id);
    const theirs = (await get(`/staff/sakuna-analytics/summary?barangay_id=${away.id}`)).relief.data;
    assert.equal(theirs.releases_in_range, 1);
    assert.deepEqual(theirs.relief_by_barangay, [{ barangay_id: away.id, barangay: away.name, releases: 1, families: 1 }]);
    assert.equal(theirs.relief_by_item[0].quantity, add('1.000'));
    assert.deepEqual(
      theirs.by_warehouse.map((w: { warehouse_id: string; releases: number }) => [w.warehouse_id, w.releases]),
      [[movement.warehouse_id, 1]],
    );
    assert.equal((await get(`/staff/sakuna-analytics/summary?barangay_id=${home.id}`)).relief.data.releases_in_range, 3);
    // The disaster filter: the releases whose relief cycle is linked to it; "none" the others.
    const event = await disaster('earthquake');
    await store.repo(C.reliefCycles).update(cycle.id, { event_id: event.id });
    const linked = await get(`/staff/sakuna-analytics/summary?event_id=${event.id}`);
    assert.equal(linked.filters.event_id, event.id);
    assert.equal(linked.relief.data.releases_in_range, 3);
    assert.deepEqual(linked.relief.data.relief_by_barangay, [{ barangay_id: home.id, barangay: home.name, releases: 3, families: 2 }]);
    assert.deepEqual(linked.relief.data.relief_by_item[0].quantity, add(movement.quantity, '2.500', '0.125'));
    assert.deepEqual([linked.relief.data.pending_review, linked.relief.data.pending_review_reason], [null, 'NOT_BY_EVENT']);
    assert.equal(linked.damage.status, body.damage.status, 'the other blocks are not filtered');
    const unlinked = await get('/staff/sakuna-analytics/summary?event_id=none');
    assert.equal(unlinked.relief.data.releases_in_range, 1);
    assert.deepEqual(unlinked.relief.data.relief_by_barangay, [{ barangay_id: away.id, barangay: away.name, releases: 1, families: 1 }]);
    const other = await get(`/staff/sakuna-analytics/summary?event_id=${randomUUID()}`);
    assert.deepEqual(
      [other.relief.data.releases_in_range, other.relief.data.relief_by_barangay, other.relief.data.relief_by_item],
      [0, [], []],
    );
    assert.equal((await call('GET', '/staff/sakuna-analytics/summary?event_id=flood', sa)).statusCode, 400);
    // The relief reviewer scoped to the warehouse's barangay: the other barangay's families are not named.
    await grant([home.name], ['relief-and-logistics'], { 'Relief & logistics': ['View'] });
    const scoped = await get('/staff/sakuna-analytics/summary', await viewer());
    assert.equal(scoped.relief.data.releases_in_range, 4);
    assert.deepEqual(scoped.relief.data.relief_by_barangay, [{ barangay_id: home.id, barangay: home.name, releases: 3, families: 2 }]);
    // By item counts the same releases as by barangay (21 Dec 2026): not the away barangay's 1.000.
    assert.deepEqual(scoped.relief.data.relief_by_item[0].quantity, add(movement.quantity, '2.500', '0.125'));
    // Scoped to the other barangay: the warehouse is out of scope, so there is nothing to count.
    await grant([away.name], ['relief-and-logistics'], { 'Relief & logistics': ['View'] });
    const outside = await get('/staff/sakuna-analytics/summary', await viewer());
    assert.deepEqual([outside.relief.data.releases_in_range, outside.relief.data.relief_by_barangay], [0, []]);
  });

  it('the Sakuna overview export writes the new figures, without map coordinates', async () => {
    await later(1);
    const c = await commandFixture(app, sa, 'validated', { type: 'flood', ...located(12.25, 123.55) });
    await alertFixture(app, sa, 'Published', true, { title: 'Synthetic exported advisory' });
    const file = await get('/staff/test-export-parts/sakuna');
    const part = (name: string) =>
      file.parts.find((p: { name: string }) => p.name === name) as { status: string; rows: Array<[string, unknown]> };
    const active = part('Active incidents now');
    assert.equal(active.status, 'available');
    const page = (await get('/staff/sakuna-analytics/incidents')).active as Active;
    assert.deepEqual(active.rows.slice(0, 2), [
      ['Active now', page.total],
      ['With a map location', page.with_location],
    ]);
    const row = active.rows.find(([k]) => k === c.bundle.incident.ref)!;
    assert.match(String(row[1]), /^Flooding · /);
    assert.ok(String(row[1]).includes('Validated'));
    assert.ok(!JSON.stringify(active.rows).includes('12.25'), 'no coordinates in the file');
    const advisories = part('Advisories in effect now');
    assert.ok(advisories.rows.some(([k, v]) => k === 'Synthetic exported advisory' && String(v).includes('Whole municipality')));
    const sheltered = part('Families sheltered and their needs');
    assert.deepEqual(sheltered.rows.slice(0, 2), [
      ['Open centers (anyone checked in)', 0],
      ['Families sheltered', 0],
    ]);
    // The relief block carries the new lists; the summary's event filter reaches the file.
    assert.equal(part('Relief handed out').status, 'available');
    const eventId = randomUUID();
    const filtered = await get(`/staff/test-export-parts/sakuna?event_id=${eventId}`);
    assert.equal(filtered.filters.event_id, eventId);
    assert.ok(filtered.notStored.some((r: string) => r.startsWith('Advisories are not linked to a disaster')));
    // Said in the file: which figures a filter reaches, and only for the filters that were chosen.
    const reach = (notes: string[]) => notes.filter((n) => !n.startsWith('Stock counts'));
    assert.deepEqual(reach(filtered.notes), [
      'The disaster counts for the incident, damage and relief figures. Centers, advisories and stock are shown for all disasters',
    ]);
    assert.deepEqual(reach(file.notes), [], 'not without a filter');
    const tawad = (await app.deps.store.repo(C.barangays).findOne({ name: 'Tawad' }))!;
    const narrowed = await get(`/staff/test-export-parts/sakuna?barangay_id=${tawad.id}&type=flood&level=danger`);
    assert.deepEqual(
      reach(narrowed.notes).map((n) => n.split(/[.,]| are| counts/)[0]),
      ['The reports', 'The incident type', 'The level'],
    );
    // A person who can read but not export Command & response gets the part listed as not included.
    await grant('lgu', ['command-and-response'], { 'Command & response': ['View'] });
    const access = await app.deps.store.repo(C.commandAccess).findOne({ person_id: 'viewer' });
    await ok('PUT', '/staff/command-office-access/viewer', sa, { expected_version: access?.version ?? 0, office_ids: [c.office.id] });
    const v = await get('/staff/test-export-parts/sakuna', await viewer());
    const denied = v.parts.find((p: { name: string }) => p.name === 'Active incidents now');
    assert.deepEqual([denied.status, denied.reasons, denied.rows], ['denied', ['EXPORT_NOT_GRANTED'], []]);
  });
});
