/**
 * v1 review sweep: the hot paths keep their answers while their cost stops growing with the data.
 * Timings live in bench/hot-paths.ts (bench/results); these tests pin the behaviour the optimisations must keep.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C, type ResidentAccountRow } from '../../src/data/collections.ts';
import { ManualClock, manilaYear } from '../../src/ports/clock.ts';
import { FANOUT_CHUNK, sendBroadcast, sendBroadcastChunk } from '../../src/modules/notifications/service.ts';
import { matchOf, orderPair, scanAll } from '../../src/modules/duplicates/matcher.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

/** Synthetic residents cloned from a demo account (AGENTS.md rule 1: synthetic data only). */
async function addResidents(app: FastifyInstance, n: number, make: (i: number) => Partial<ResidentAccountRow>, prefix: string) {
  const tpl = (await app.deps.store.repo(C.residentAccounts).all()).sort((a, b) => a.resident_no.localeCompare(b.resident_no))[0]!;
  const rows: ResidentAccountRow[] = [];
  await app.deps.store.run(async (tx) => {
    for (let i = 0; i < n; i++) {
      const { id: _id, version: _v, created_at: _c, updated_at: _u, ...base } = structuredClone(tpl);
      rows.push(
        await tx.repo(C.residentAccounts).insert({
          ...base,
          id: `${prefix}-${i}`,
          user_id: `${prefix}-user-${i}`,
          resident_no: `MM-RES-2099-${prefix}${String(i).padStart(5, '0')}`,
          email: null,
          mobile: null,
          blocked: false,
          ...make(i),
        }),
      );
    }
  });
  return rows;
}

describe('hot paths (v1 review sweep)', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00.000Z');
  let call: ReturnType<typeof caller>;
  let sa: H;

  before(async () => {
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
  });
  after(async () => app.close());

  it('a broadcast fans out in chunks of FANOUT_CHUNK, each its own unit of work; the last chunk marks it Sent', async () => {
    const n = FANOUT_CHUNK * 2 + 17;
    const calasuche = (await app.deps.store.repo(C.barangays).findOne({ name: 'Calasuche' }))!;
    await addResidents(app, n, (i) => ({ first_name: `Bulk${i}`, barangay: calasuche.name, barangay_id: calasuche.id }), 'bc');
    const audience = (await app.deps.store.repo(C.residentAccounts).all({ barangay: 'Calasuche' })).filter((a) => !a.blocked).length;
    const created = await call('POST', '/staff/broadcasts', sa, {
      title: 'Road works',
      body: 'Synthetic chunking test.',
      audience_barangays: ['Calasuche'],
      scheduled_at: new Date(clock.now().getTime() + 3600_000).toISOString(),
    });
    assert.equal(created.statusCode, 201, created.body);
    const id = created.json().id as string;

    await sendBroadcast(app.deps, id); // the scheduled job body, run directly
    const chunkJobs = (await app.deps.store.repo(C.jobs).all({ name: 'broadcast.chunk' }))
      .filter((j) => j.payload['broadcast_id'] === id)
      .sort((a, b) => Number(a.key!.split(':').pop()) - Number(b.key!.split(':').pop()));
    assert.equal(chunkJobs.length, Math.ceil(audience / FANOUT_CHUNK));
    assert.ok(chunkJobs.every((j) => (j.payload['user_ids'] as string[]).length <= FANOUT_CHUNK));
    assert.equal((await app.deps.store.repo(C.broadcasts).get(id))!.status, 'Scheduled', 'still sending');

    // Count notifications per top-level unit of work while the chunks run.
    const store = app.deps.store;
    const origRun = store.run.bind(store);
    const perUnit: number[] = [];
    let depth = 0;
    (store as { run: typeof store.run }).run = async (fn) => {
      if (depth > 0) return origRun(fn);
      depth++;
      const before = await store.repo(C.notifications).count();
      try {
        return await origRun(fn);
      } finally {
        depth--;
        const d = (await store.repo(C.notifications).count()) - before;
        if (d > 0) perUnit.push(d);
      }
    };
    try {
      for (const j of chunkJobs) await sendBroadcastChunk(app.deps, id, j.payload['user_ids'] as string[]);
    } finally {
      (store as { run: typeof store.run }).run = origRun;
    }
    assert.ok(perUnit.length >= 3 && Math.max(...perUnit) <= FANOUT_CHUNK, `units: ${perUnit.join(',')}`);
    const b = (await app.deps.store.repo(C.broadcasts).get(id))!;
    assert.equal(b.status, 'Sent');
    assert.equal(b.recipients, audience);
    const notes = await app.deps.store.repo(C.notifications).all({ dedupe_key: `broadcast:${id}` });
    assert.equal(notes.length, audience);
    // Their pushes went into one job a chunk, never one a resident.
    const pushes = (await app.deps.store.repo(C.jobs).all({ name: 'notify.push' })).flatMap((j) =>
      j.payload['pushes'] ? [(j.payload['pushes'] as unknown[]).length] : [],
    );
    assert.deepEqual(pushes.sort(), chunkJobs.map((j) => (j.payload['user_ids'] as unknown[]).length).sort());
    // A retried chunk notifies nobody twice.
    await sendBroadcastChunk(app.deps, id, chunkJobs[0]!.payload['user_ids'] as string[]);
    assert.equal((await app.deps.store.repo(C.notifications).all({ dedupe_key: `broadcast:${id}` })).length, audience);
  });

  it('cancelling a broadcast while it is sending stops the remaining chunks', async () => {
    const created = await call('POST', '/staff/broadcasts', sa, {
      title: 'Cancelled midway',
      body: 'Synthetic cancel test.',
      audience_barangays: ['Calasuche'],
      scheduled_at: new Date(clock.now().getTime() + 3600_000).toISOString(),
    });
    const id = created.json().id as string;
    await sendBroadcast(app.deps, id);
    const chunkJobs = (await app.deps.store.repo(C.jobs).all({ name: 'broadcast.chunk' }))
      .filter((j) => j.payload['broadcast_id'] === id)
      .sort((a, b) => Number(a.key!.split(':').pop()) - Number(b.key!.split(':').pop()));
    await sendBroadcastChunk(app.deps, id, chunkJobs[0]!.payload['user_ids'] as string[]);
    assert.equal((await call('POST', `/staff/broadcasts/${id}/cancel`, sa)).statusCode, 200);
    for (const j of chunkJobs.slice(1)) await sendBroadcastChunk(app.deps, id, j.payload['user_ids'] as string[]);
    const b = (await app.deps.store.repo(C.broadcasts).get(id))!;
    assert.equal(b.status, 'Cancelled');
    assert.equal(
      (await app.deps.store.repo(C.notifications).all({ dedupe_key: `broadcast:${id}` })).length,
      (chunkJobs[0]!.payload['user_ids'] as string[]).length,
    );
    assert.equal(b.recipients, FANOUT_CHUNK);
  });

  it('delivery counts per broadcast and the delivery log come from indexed reads and match the rows', async () => {
    await app.deps.background.drain(); // pushes for the notices above
    const list = await call('GET', '/staff/broadcasts', sa);
    assert.equal(list.statusCode, 200, list.body);
    const sent = list.json().items.find((x: { title: string }) => x.title === 'Road works');
    const logs = await app.deps.store.repo(C.deliveryLog).all({ broadcast_id: sent.id });
    assert.equal(logs.length, sent.recipients);
    const total = Object.values(sent.delivery as Record<string, number>).reduce((s, x) => s + x, 0);
    assert.equal(total, logs.length);
    assert.ok(
      logs.every((l) => l.barangay === 'Calasuche'),
      'barangay is recorded at push time',
    );
    const log = await call('GET', `/staff/delivery-log?broadcast_id=${sent.id}&limit=5`, sa);
    assert.equal(log.statusCode, 200, log.body);
    assert.equal(
      Object.values(log.json().summary as Record<string, number>).reduce((s, x) => s + x, 0),
      logs.length,
    );
    assert.equal(log.json().items.length, 5);
    const ats = log.json().items.map((i: { at: string }) => i.at);
    assert.deepEqual(ats, [...ats].sort().reverse(), 'newest first');
  });

  it('the blocking-key duplicate scan flags exactly the pairs an all-pairs comparison finds', async () => {
    const app2 = await buildDemoApp({}, { clock: new ManualClock('2026-10-04T01:00:00.000Z') });
    try {
      const first = ['Ana', 'Ben', 'Cora', 'Dado'];
      await addResidents(
        app2,
        160,
        (i) => ({
          first_name: first[i % 4]!,
          last_name: `Reyes${Math.floor(i / 8)}`,
          birthdate: `1990-01-${String(1 + (Math.floor(i / 2) % 28)).padStart(2, '0')}`,
          // Some shared mobiles written differently (+63 / 09 / spaces), some shared emails in different case.
          mobile:
            i % 9 === 0
              ? i % 2
                ? `+63 917 000 ${String(i % 4).padStart(4, '0')}`
                : `0917000${String(i % 4).padStart(4, '0')}`
              : `0918${String(i).padStart(7, '0')}`,
          email: i % 13 === 0 ? (i % 2 ? `Shared${i % 3}@Example.test` : `shared${i % 3}@example.test`) : null,
        }),
        'dup',
      );
      const accounts = await app2.deps.store.repo(C.residentAccounts).all();
      const expected = new Set<string>();
      for (let i = 0; i < accounts.length; i++)
        for (let j = i + 1; j < accounts.length; j++) {
          if (matchOf(accounts[i]!, accounts[j]!)) {
            const [a, b] = orderPair(accounts[i]!, accounts[j]!);
            expected.add(`${a.id}|${b.id}`);
          }
        }
      // Round 2 item 7: one read unit, then short write units of `batch` pairs (never one unit over every account).
      const store = app2.deps.store;
      const units = { read: 0, run: 0 };
      const counted = {
        read: <R>(fn: Parameters<typeof store.read<R>>[0]) => (units.read++, store.read(fn)),
        run: <R>(fn: Parameters<typeof store.run<R>>[0]) => (units.run++, store.run(fn)),
      };
      const already = await store.repo(C.duplicateCandidates).count();
      const n = await scanAll(counted, app2.deps.clock, 7);
      const rows = await store.repo(C.duplicateCandidates).all();
      const flagged = new Set(rows.map((d) => `${d.a_account_id}|${d.b_account_id}`));
      assert.ok(expected.size > 20, `enough pairs to mean something (${expected.size})`);
      assert.deepEqual([...flagged].sort(), [...expected].sort());
      assert.equal(n, expected.size - already);
      assert.deepEqual(units, { read: 1, run: Math.ceil(expected.size / 7) });
      assert.deepEqual(
        rows.map((d) => d.ref).sort(),
        Array.from({ length: expected.size }, (_, i) => `DUP-${manilaYear(app2.deps.clock.now())}-${String(i + 1).padStart(4, '0')}`),
        'gapless references of the year (standards batch 4)',
      );
      assert.equal(await scanAll(store, app2.deps.clock), 0, 'a second scan flags nothing new');
    } finally {
      await app2.close();
    }
  });

  it('the search cache never serves a stale index: a renamed resident is found right after the write', async () => {
    const before = await call('GET', '/staff/search?q=Zyxwvutsrq', sa);
    assert.equal(before.json().total, 0);
    const a = (await app.deps.store.repo(C.residentAccounts).findOne({ id: 'bc-0' }))!;
    await app.deps.store.repo(C.residentAccounts).update(a.id, { first_name: 'Zyxwvutsrq' });
    const afterRename = await call('GET', '/staff/search?q=Zyxwvutsrq', sa);
    assert.equal(afterRename.json().total, 1);
    assert.equal(afterRename.json().items[0].open, a.resident_no);
  });
});
