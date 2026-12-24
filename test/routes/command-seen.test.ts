import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { randomUUID } from 'node:crypto';
import { bearer, buildDemoApp, PERLITA, signIn } from '../helpers.ts';
import { caller, staff } from '../request-helpers.ts';
import { commandData, commandFixture, commandReviewer } from '../command-fixtures.ts';

/**
 * Improvements (14 Dec 2026): a report that sits at Submitted tells the resident when staff first opened it ("Seen by the
 * MDRRMO"), so it does not look ignored. The mark is written once, by the first actual staff read while Submitted.
 */
describe('Seen by the MDRRMO', () => {
  let app: FastifyInstance;
  let sa: Record<string, string>;
  let call: ReturnType<typeof caller>;
  let clock: ManualClock;
  beforeEach(async () => {
    clock = new ManualClock('2026-12-14T01:00:00.000Z');
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
  });
  afterEach(() => app.close());

  it('is null until staff open the Submitted report, then keeps the first time staff opened it', async () => {
    const citizen = bearer(await signIn(app, PERLITA));
    const created = await call('POST', '/citizen/command-reports', citizen, {
      client_uuid: randomUUID(),
      event_id: null,
      data: commandData(),
    });
    assert.equal(created.statusCode, 201, created.body);
    const id = created.json().id as string;
    const mine = async () => {
      const r = await call('GET', `/citizen/command-reports/${id}`, citizen);
      assert.equal(r.statusCode, 200, r.body);
      return r.json();
    };
    assert.deepEqual([(await mine()).phase, (await mine()).seen_at], ['received', null]);

    clock.set('2026-12-14T01:05:00.000Z');
    assert.equal((await call('GET', `/staff/command-incidents/${id}`, sa)).statusCode, 200);
    assert.equal((await mine()).seen_at, '2026-12-14T01:05:00.000Z');

    clock.set('2026-12-14T02:00:00.000Z');
    assert.equal((await call('GET', `/staff/command-incidents/${id}`, sa)).statusCode, 200);
    assert.equal((await mine()).seen_at, '2026-12-14T01:05:00.000Z');
    // The list the app reads carries it too, and the record names no person.
    const list = await call('GET', '/citizen/command-reports', citizen);
    assert.equal(list.json().items.find((x: { id: string }) => x.id === id).seen_at, '2026-12-14T01:05:00.000Z');
    const rows = await app.deps.store.repo(C.commandSeen).all({ incident_id: id });
    assert.equal(rows.length, 1);
    assert.deepEqual(
      Object.keys(rows[0]!)
        .filter((k) => !['id', 'version', 'created_at', 'updated_at'].includes(k))
        .sort(),
      ['incident_id', 'office_id', 'seen_at'],
    );
  });

  it('gives staff the same time as the resident’s app, and only opening the report sets it', async () => {
    const citizen = bearer(await signIn(app, PERLITA));
    const send = async () => {
      const r = await call('POST', '/citizen/command-reports', citizen, { client_uuid: randomUUID(), event_id: null, data: commandData() });
      assert.equal(r.statusCode, 201, r.body);
      return `/staff/command-incidents/${r.json().id}`;
    };
    const inApp = async (path: string) =>
      (await call('GET', path.replace('/staff/command-incidents', '/citizen/command-reports'), citizen)).json();
    const edit = async (path: string, expected_version: number) => {
      const r = await call('PATCH', path, sa, {
        client_uuid: randomUUID(),
        expected_version,
        data: { ...commandData(), people: 2 },
        reason: 'Count confirmed by phone',
      });
      assert.equal(r.statusCode, 200, r.body);
      return r.json().incident;
    };

    // An action's reply carries the time without setting it, and so does a look at the portal as someone else.
    const path = await send();
    const edited = await edit(path, 1);
    assert.equal(edited.seen_at, null);
    await commandReviewer(app, sa, edited.office_id);
    const seenAs = await call('GET', path, { ...sa, 'x-view-as': 'viewer' });
    assert.equal(seenAs.statusCode, 200, seenAs.body);
    assert.equal(seenAs.json().incident.seen_at, null);
    assert.equal((await inApp(path)).seen_at, null);

    // The first real opening sets it, and its own reply already has it; a later opening or action keeps it.
    clock.set('2026-12-14T01:05:00.000Z');
    for (const later of ['2026-12-14T01:05:00.000Z', '2026-12-14T02:00:00.000Z']) {
      clock.set(later);
      assert.equal((await call('GET', path, sa)).json().incident.seen_at, '2026-12-14T01:05:00.000Z');
      assert.equal((await inApp(path)).seen_at, '2026-12-14T01:05:00.000Z');
    }
    assert.equal((await edit(path, edited.version)).seen_at, '2026-12-14T01:05:00.000Z');
  });

  it('says nothing about being seen on a report staff wrote down, which is in nobody’s app', async () => {
    const f = await commandFixture(app, sa);
    const created = await call('POST', '/staff/command-incidents', sa, {
      client_uuid: randomUUID(),
      event_id: null,
      office_id: f.office.id,
      barangay_id: f.bundle.incident.barangay_id,
      reporter: 'Synthetic caller',
      source: 'hotline',
      data: commandData(),
    });
    assert.equal(created.statusCode, 201, created.body);
    assert.ok(!('seen_at' in created.json().incident));
    const read = await call('GET', `/staff/command-incidents/${created.json().incident.id}`, sa);
    assert.equal(read.statusCode, 200, read.body);
    assert.ok(!('seen_at' in read.json().incident));
  });

  it('keeps the Submitted-time mark after the report moves on; later reads change nothing', async () => {
    const f = await commandFixture(app, sa, 'validated');
    clock.set('2026-12-14T03:00:00.000Z');
    assert.equal((await call('GET', f.path, sa)).statusCode, 200);
    assert.equal((await app.deps.store.repo(C.commandSeen).all({ incident_id: f.own.id })).length, 1);
    const r = await call('GET', `/citizen/command-reports/${f.own.id}`, f.citizen);
    assert.deepEqual([r.json().phase, r.json().seen_at], ['validated', '2026-12-14T01:00:00.000Z']);
    assert.equal((await call('GET', f.path, sa)).json().incident.seen_at, '2026-12-14T01:00:00.000Z');
  });
});
