// GET /staff/audit-log (26 Dec 2026): a page reads only its own rows, however long the log is, and keeps its place while
// new rows arrive. It can be asked for days, for changes or looks, for residents or the system, and for several kinds.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C, type AuditLogRow } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import type { RowData } from '../../src/ports/repository.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { staff, type H } from '../request-helpers.ts';

type Entry = { id: string; at: string; action: string; entity: string };
type Log = { items: Entry[]; next_cursor: string | null; filters: string[] };

const row = (o: Partial<RowData<AuditLogRow>> = {}): RowData<AuditLogRow> => ({
  actor_user_id: 'u-staff',
  actor_person_id: 'sa',
  actor_name: 'Super Admin',
  viewing_as_person_id: null,
  viewing_as_name: null,
  action: 'office.update',
  entity: 'office',
  entity_id: 'o1',
  before: null,
  after: null,
  request_id: null,
  ip: null,
  ...o,
});
const many = (n: number, o: (i: number) => Partial<RowData<AuditLogRow>>) => Array.from({ length: n }, (_, i) => row(o(i)));

describe('audit log, page by page', () => {
  const clock = new ManualClock('2026-12-20T02:00:00.000Z');
  let app: FastifyInstance;
  let sa: H;
  const stored = () => app.deps.store.repo(C.auditLog);
  const ask = (q: string) => app.inject({ method: 'GET', url: `/api/v1/staff/audit-log?${q}`, headers: sa });
  const log = async (q: string): Promise<Log> => {
    const res = await ask(q);
    assert.equal(res.statusCode, 200, res.body);
    return res.json() as Log;
  };
  /** Every page of one question, as the portal reads on; `between` runs after each page. */
  const pages = async (q: string, between: () => Promise<unknown> = async () => undefined): Promise<Entry[][]> => {
    const all: Entry[][] = [];
    let mark: string | null = null;
    do {
      const page: Log = await log(mark ? `${q}&cursor=${mark}` : q);
      all.push(page.items);
      mark = page.next_cursor;
      await between();
    } while (mark);
    return all;
  };
  /** What `fn` answers, and how many rows of the log the store handed out for it. */
  const counted = async <T>(fn: () => Promise<T>): Promise<{ out: T; rows: number }> => {
    const store = app.deps.store as { repo: FastifyInstance['deps']['store']['repo'] };
    const real = store.repo.bind(store);
    let n = 0;
    store.repo = ((spec: Parameters<typeof real>[0]) => {
      const repo = real(spec);
      if (spec.name !== C.auditLog.name) return repo;
      return new Proxy(repo, {
        get: (t, k) => {
          const v = (t as never)[k] as unknown;
          if (typeof v !== 'function') return v;
          return async (...a: unknown[]) => {
            const out = (await (v as (...x: unknown[]) => Promise<unknown>).apply(t, a)) as unknown;
            n += Array.isArray(out) ? out.length : out ? 1 : 0;
            return out;
          };
        },
      });
    }) as typeof real;
    try {
      const out = await fn();
      return { out, rows: n };
    } finally {
      store.repo = real;
    }
  };

  before(async () => {
    app = await buildDemoApp({}, { clock });
    sa = bearer(await signIn(app, staff('sa')));
  });
  after(() => app.close());

  it('one page reads its own rows and one more, not the whole log', async () => {
    await stored().insertMany(many(3000, (i) => ({ entity: 'long', entity_id: `n${i}` })));
    clock.advance(1000);
    const first = await counted(() => log('limit=50'));
    assert.equal(first.rows, 51);
    assert.equal(first.out.items.length, 50);
    // The row the page mark names, the page, and one more to know whether there is another page.
    const second = await counted(() => log(`limit=50&cursor=${first.out.next_cursor}`));
    assert.equal(second.rows, 52);
    assert.equal(second.out.items.length, 50);
  });

  it('40 rows of the very same moment come once each, while new rows arrive between the pages', async () => {
    const same = await stored().insertMany(many(40, () => ({ entity: 'same_moment' })));
    clock.advance(1000);
    const got = await pages('entity=same_moment&limit=7', () => stored().insert(row({ entity: 'same_moment' })));
    assert.deepEqual(
      got.map((p) => p.length),
      [7, 7, 7, 7, 7, 5],
    );
    assert.deepEqual(
      got
        .flat()
        .map((e) => e.id)
        .sort(),
      same.map((r) => r.id).sort(),
    );
  });

  it('gives a question of before the same rows in the same order, and an old page mark goes on where it was', async () => {
    const all = (await stored().all()).reverse().map((r) => r.id);
    assert.deepEqual(
      (await pages('limit=500')).flat().map((e) => e.id),
      all,
    );
    const mark = (id: string) => Buffer.from(`a:${id}`).toString('base64url');
    assert.equal((await log(`limit=1&cursor=${mark(all[9]!)}`)).items[0]!.id, all[10]);
    for (const wrong of ['bogus', mark('no-such-row')]) {
      const res = await ask(`cursor=${wrong}`);
      assert.equal(res.statusCode, 400);
      assert.equal(res.json().error.code, 'INVALID_CURSOR');
    }
  });

  it('asks for whole days in Manila, the first and the last included', async () => {
    // 18 Dec 23:59:59.999, 19 Dec 00:00, 19 Dec 23:59:59.999 and 20 Dec 00:00 in Manila.
    const at = ['2026-12-18T15:59:59.999Z', '2026-12-18T16:00:00.000Z', '2026-12-19T15:59:59.999Z', '2026-12-19T16:00:00.000Z'] as const;
    for (const created_at of at) await stored().insert(row({ entity: 'dated' }), { created_at });
    const times = async (q: string) => (await log(`entity=dated&${q}`)).items.map((e) => e.at);
    assert.deepEqual(await times('from=2026-12-19&to=2026-12-19'), [at[2], at[1]]);
    assert.deepEqual(await times('from=2026-12-19'), [at[3], at[2], at[1]]);
    assert.deepEqual(await times('to=2026-12-19'), [at[2], at[1], at[0]]);
    assert.deepEqual(
      (await pages('entity=dated&from=2026-12-19&limit=1')).map((p) => p.map((e) => e.at)),
      [[at[3]], [at[2]], [at[1]]],
      'the first day is the end, though the log goes on',
    );
    const wrong = await ask('from=2026-12-20&to=2026-12-19');
    assert.equal(wrong.statusCode, 400);
    assert.equal(wrong.json().error.code, 'VALIDATION_FAILED');
    assert.equal(wrong.json().error.details.field, 'to');
    assert.equal((await ask('from=2026-02-31')).statusCode, 400);
  });

  it('finds three changes below 5,000 looks, and says there is more until it has looked', async () => {
    const changes = await stored().insertMany(
      ['office.update', 'relief_decision.waiting_list', 'office.delete'].map((action) => row({ entity: 'looked_at', action })),
    );
    clock.advance(1000);
    const looks = ['office.read', 'resident.search', 'file.url_issue', 'office.history_read', 'office.type_holders_read'];
    await stored().insertMany(many(5000, (i) => ({ entity: 'looked_at', action: looks[i % looks.length]! })));
    clock.advance(1000);
    const got = await pages('entity=looked_at&kind=changes');
    assert.deepEqual(got[0], [], 'the first 5,000 rows are all looks');
    assert.deepEqual(
      got
        .flat()
        .map((e) => e.id)
        .sort(),
      changes.map((r) => r.id).sort(),
    );
    assert.equal((await pages('entity=looked_at&kind=looks&limit=500')).flat().length, 5000);
  });

  it('tells apart what staff did, what a resident did and what the system did', async () => {
    const [byStaff, byResident, bySystem] = await stored().insertMany([
      row({ entity: 'who' }),
      row({ entity: 'who', actor_user_id: 'u-resident', actor_person_id: null, actor_name: 'Resident' }),
      row({ entity: 'who', actor_user_id: null, actor_person_id: null, actor_name: 'system' }),
    ]);
    const ids = async (q: string) => (await log(`entity=who&${q}`)).items.map((e) => e.id);
    assert.deepEqual(await ids('actor=resident'), [byResident!.id]);
    assert.deepEqual(await ids('actor=system'), [bySystem!.id]);
    assert.deepEqual(await ids('actor_person_id=sa'), [byStaff!.id]);
    assert.deepEqual(await ids('actor_person_id=sa&actor=system'), [], 'everything asked applies');
  });

  it('takes several kinds of record at once, and always says which questions it understands', async () => {
    const both = await log('entity=who,%20dated&limit=500');
    assert.deepEqual([...new Set(both.items.map((e) => e.entity))].sort(), ['dated', 'who']);
    assert.equal(both.items.length, 7);
    assert.equal((await ask(`entity=${Array.from({ length: 41 }, (_, i) => `k${i}`).join(',')}`)).statusCode, 400);
    const none = await log('entity=no_such_kind');
    assert.deepEqual([none.items, none.next_cursor], [[], null]);
    for (const known of ['from', 'to', 'kind', 'actor', 'entities']) assert.ok(none.filters.includes(known), known);
  });
});
