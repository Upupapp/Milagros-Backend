// Round 2, item 8 (owner-approved 23 Nov 2026): lists and figures that used to stop at 500 rows without a word now
// count every row, in the database where they can, or refuse with the one shared error. Synthetic rows only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { MemoryEngine } from '../../src/adapters/data/memory/engine.ts';
import { C } from '../../src/data/collections.ts';
import { AppError } from '../../src/lib/errors.ts';
import { assertWithin, findWithin, TOO_MANY_RECORDS, tooManyRecords } from '../../src/lib/row-limits.ts';
import { recoverSending } from '../../src/modules/alerts/delivery.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { SequentialIdGen } from '../../src/ports/idgen.ts';
import { defineCollection, type Row } from '../../src/ports/repository.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff } from '../request-helpers.ts';
import { damageFixture } from '../damage-fixtures.ts';
import { commandFixture } from '../command-fixtures.ts';

describe('round 2 item 8: the shared "too many records" bound', () => {
  const Things = defineCollection<Row & { n: number }>('row_limit_things');

  it('is one code and status, with the bound and what was counted in details; a code a client reads can be kept', () => {
    const e = tooManyRecords(500, 'evacuation centres');
    assert.ok(e instanceof AppError);
    assert.equal(e.statusCode, 409);
    assert.equal(e.code, TOO_MANY_RECORDS);
    assert.deepEqual(e.details, { max: 500, what: 'evacuation centres' });
    assert.match(e.message, /more than 500 evacuation centres/);
    const kept = tooManyRecords(5000, 'records', { legacy: { code: 'READINESS_LOCAL_LIMIT', status: 503 }, message: 'Narrow the scope' });
    assert.deepEqual([kept.statusCode, kept.code, kept.message], [503, 'READINESS_LOCAL_LIMIT', 'Narrow the scope']);
    assert.doesNotThrow(() => assertWithin(500, 500, 'rows'));
    assert.throws(
      () => assertWithin(501, 500, 'rows'),
      (err: AppError) => err.code === TOO_MANY_RECORDS,
    );
  });

  it('findWithin returns every row up to the bound and refuses one more; it never returns a cut list', async () => {
    const store = new MemoryEngine(new ManualClock('2026-11-23T00:00:00.000Z'), new SequentialIdGen());
    await store.run(async (tx) => {
      for (let n = 0; n < 501; n++) await tx.repo(Things).insert({ n });
    });
    assert.equal((await findWithin(store.repo(Things), {}, 501, 'things')).length, 501);
    await assert.rejects(
      findWithin(store.repo(Things), {}, 500, 'things'),
      (err: AppError) => err.code === TOO_MANY_RECORDS && (err.details as { max: number }).max === 500,
    );
    await store.close();
  });
});

describe('round 2 item 8: disasters, teams, SitReps and the report context past 500 rows', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: Record<string, string>;
  let eventId: string;
  const CENTRES = 520,
    DISASTERS = 530,
    CASES = 600,
    FAMILIES = 620,
    EVACUEES = 700;

  before(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-11-19T02:00:00.000Z') });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    const store = app.deps.store;
    // A validated damage assessment (it starts its own disaster) and one incident report filed under that disaster.
    const damage = await damageFixture(app, sa, 'validated', { families: 3, people: 12 });
    eventId = damage.event.id;
    const own = (await commandFixture(app, sa)).own;
    const event = await store.repo(C.damageEvents).require(eventId);
    const caseRow = await store.repo(C.commandCases).require(own.id);
    const centre = (await store.repo(C.evacuationCentres).find({ limit: 1 }))[0]!;
    const family = (await store.repo(C.families).find({ limit: 1 }))[0]!;
    const strip = <T extends Row>(r: T) => {
      const { id: _i, version: _v, created_at: _c, updated_at: _u, ...rest } = r;
      void _i;
      void _v;
      void _c;
      void _u;
      return rest;
    };
    await store.run(async (tx) => {
      for (let i = 0; i < DISASTERS; i++)
        await tx
          .repo(C.damageEvents)
          .insert({ ...strip(event), client_uuid: randomUUID(), key: `synthetic-disaster-${i}`, name: `Synthetic disaster ${i}` });
      for (let i = 0; i < CENTRES; i++)
        await tx.repo(C.evacuationCentres).insert({ ...strip(centre), name: `Synthetic centre ${String(i).padStart(4, '0')}` });
      for (let i = 0; i < CASES; i++)
        await tx.repo(C.commandCases).insert({
          ...strip(caseRow),
          incident_id: randomUUID(),
          event_id: eventId,
          barangay: 'Tawad',
          phase: i % 3 ? 'received' : 'closed',
        });
      // Evacuee lists: 175 families of 4 people over 7 centres.
      for (let i = 0; i < EVACUEES; i++) {
        await tx.repo(C.evacueeRecords).insert({
          event_id: eventId,
          import_id: 'synthetic-import',
          file_row: i + 1,
          centre: `Synthetic centre ${i % 7}`,
          family_key: `synthetic-family-${Math.floor(i / 4)}`,
          is_head: i % 4 === 0,
          last_name: 'Sample',
          first_name: `Person ${i}`,
          middle_name: null,
          suffix: null,
          relationship: null,
          birthdate: i % 10 === 0 ? '1950-01-01' : '1990-01-01',
          sex: null,
          place_of_birth: null,
          civil_status: null,
          education: null,
          occupation: null,
          contact: null,
          address: null,
          pregnant: false,
          lactating: false,
          pwd: i % 5 === 0,
          solo_parent: false,
          four_ps: false,
          person_link: null,
          person_key: `synthetic-person-${i}`,
        } as never);
      }
      // Families named in the validated assessment: synthetic heads with no members.
      const ids: string[] = [];
      for (let i = 0; i < FAMILIES; i++) {
        const head = await tx.repo(C.individuals).insert({
          account_id: `synthetic-account-${i}`,
          first_name: 'Sample',
          last_name: `Head ${i}`,
          is_senior_citizen: i % 2 === 0,
        } as never);
        const f = await tx.repo(C.families).insert({
          ...strip(family),
          owner_account_id: `synthetic-account-${i}`,
          household_id: `synthetic-household-${i}`,
          head_individual_id: head.id,
          family_name: `Synthetic ${i}`,
        });
        ids.push(f.id);
      }
      const a = (await tx.repo(C.damageAssessments).find({ where: { event_id: eventId } }))[0]!;
      await tx.repo(C.damageAssessments).update(a.id, { data: { ...a.data, family_ids: ids } }, a.version);
    });
  });
  after(() => app.close());

  it('lists every disaster (never the first 500) and pages them on request, in the same order', async () => {
    const all = await call('GET', '/staff/disasters', sa);
    assert.equal(all.statusCode, 200, all.body);
    const total = await app.deps.store.repo(C.damageEvents).count();
    assert.ok(total > 500);
    assert.equal(all.json().items.length, total);
    assert.equal(all.json().next_cursor, null);
    const seen: string[] = [];
    for (let cursor: string | null = null, pages = 0; ; pages++) {
      const r = await call('GET', `/staff/disasters?limit=200${cursor ? `&cursor=${cursor}` : ''}`, sa);
      assert.equal(r.statusCode, 200, r.body);
      seen.push(...r.json().items.map((i: { disaster: { id: string } }) => i.disaster.id));
      cursor = r.json().next_cursor;
      if (!cursor) {
        assert.equal(pages, Math.ceil(total / 200) - 1);
        break;
      }
    }
    assert.deepEqual(
      seen,
      all.json().items.map((i: { disaster: { id: string } }) => i.disaster.id),
    );
  });

  it('counts every incident of a disaster in the database (600 synthetic reports), open and closed', async () => {
    const r = await call('GET', `/staff/disasters/${eventId}`, sa);
    assert.equal(r.statusCode, 200, r.body);
    const inc = r.json().figures.incidents;
    const all = await app.deps.store.repo(C.commandCases).find({ where: { event_id: eventId } });
    assert.ok(all.length >= CASES);
    assert.equal(inc.total, all.length);
    assert.equal(inc.open, all.filter((c) => c.phase !== 'closed' && c.phase !== 'legacy_closed').length);
    assert.equal(
      inc.by_barangay.reduce((n: number, b: { total: number }) => n + b.total, 0),
      all.length,
    );
    assert.deepEqual(r.json().figures.evacuees_recorded, { families: EVACUEES / 4, people: EVACUEES });
  });

  it('lists every centre with its team (520 more centres), and pages them on request', async () => {
    const all = await call('GET', `/staff/disasters/${eventId}/teams`, sa);
    assert.equal(all.statusCode, 200, all.body);
    const centres = await app.deps.store.repo(C.evacuationCentres).count();
    assert.ok(centres > 500);
    assert.equal(all.json().centres.length, centres);
    assert.ok(all.json().staff.length > 0);
    const paged: string[] = [];
    for (let cursor: string | null = null; ;) {
      const r = await call('GET', `/staff/disasters/${eventId}/teams?limit=200${cursor ? `&cursor=${cursor}` : ''}`, sa);
      assert.equal(r.statusCode, 200, r.body);
      assert.ok(r.json().centres.length <= 200);
      paged.push(...r.json().centres.map((c: { centre: { id: string } }) => c.centre.id));
      cursor = r.json().next_cursor;
      if (!cursor) break;
    }
    assert.deepEqual(
      paged,
      all.json().centres.map((c: { centre: { id: string } }) => c.centre.id),
    );
    const csv = await call('GET', `/staff/disasters/${eventId}/teams/export`, sa);
    assert.equal(csv.statusCode, 200);
    assert.equal(csv.body.trim().split('\n').length, centres + 1, 'one line per centre in the personnel report');
  });

  it('a SitRep counts every centre, every named family and every evacuee record', async () => {
    const r = await call('POST', `/staff/disasters/${eventId}/sitreps`, sa, { client_uuid: randomUUID() });
    assert.equal(r.statusCode, 201, r.body);
    const c = r.json().content;
    assert.equal(c.teams.centres, await app.deps.store.repo(C.evacuationCentres).count());
    assert.equal(c.detail.teams.by_centre.length, c.teams.centres);
    assert.equal(c.affected.families, FAMILIES, 'every family the assessment named (read a chunk at a time)');
    assert.equal(c.affected.people, FAMILIES);
    assert.equal(c.affected.sectors.seniors, FAMILIES / 2);
    assert.deepEqual(c.evacuees_recorded, { families: EVACUEES / 4, people: EVACUEES });
    assert.equal(
      c.detail.evacuees_recorded.by_centre.reduce((n: number, x: { people: number }) => n + x.people, 0),
      EVACUEES,
    );
    assert.equal(c.detail.evacuees_recorded.sectors.pwd, EVACUEES / 5);
    assert.equal(c.detail.evacuees_recorded.sectors.seniors, EVACUEES / 10);
    assert.equal(c.incidents.total, (await app.deps.store.repo(C.commandCases).find({ where: { event_id: eventId } })).length);
  });

  it('the report context lists every disaster (it showed the latest 100) and every role', async () => {
    const r = await call('GET', '/staff/disaster-report-context', sa);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().events.length, await app.deps.store.repo(C.damageEvents).count());
    assert.equal(r.json().roles.length, await app.deps.store.repo(C.roles).count());
  });
});

describe('round 2 item 8: a stuck delivery backlog past 1,001 rows is recovered in full', () => {
  it('marks every attempt stuck in sending for 5 minutes as unknown, in batches, and leaves newer ones', async () => {
    const clock = new ManualClock('2026-11-23T00:00:00.000Z');
    const app = await buildDemoApp({}, { clock });
    try {
      const store = app.deps.store;
      await store.run(async (tx) => {
        for (let i = 0; i < 1100; i++)
          await tx.repo(C.alertDeliveries).insert({ advisory_id: 'synthetic', attempt_id: `a${i}`, state: 'sending' } as never);
      });
      clock.set('2026-11-23T00:10:00.000Z');
      await store.run(async (tx) => {
        for (let i = 0; i < 3; i++)
          await tx.repo(C.alertDeliveries).insert({ advisory_id: 'synthetic', attempt_id: `new${i}`, state: 'sending' } as never);
      });
      await recoverSending(app.deps, 250);
      assert.equal(await store.repo(C.alertDeliveries).count({ state: 'unknown' } as never), 1100);
      assert.equal(await store.repo(C.alertDeliveries).count({ state: 'sending' } as never), 3);
    } finally {
      await app.close();
    }
  });
});
