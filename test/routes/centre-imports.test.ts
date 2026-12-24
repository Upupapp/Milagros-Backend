import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { AppError } from '../../src/lib/errors.ts';
import type { RepositoryFactory } from '../../src/ports/repository.ts';
import { buildDemoApp, bearer, signIn } from '../helpers.ts';
import { importFixture, csv } from '../centre-import-fixtures.ts';
describe('S05-A2 durable CSV partial commits and recovery', () => {
  let app: FastifyInstance;
  let clock: ManualClock;
  let f: Awaited<ReturnType<typeof importFixture>>;
  beforeEach(async () => {
    clock = new ManualClock('2026-10-16T08:00:00Z');
    app = await buildDemoApp({}, { clock });
    f = await importFixture(app);
  });
  afterEach(() => app.close());
  it('preview/cancel writes no collection, validates strict columns/bounds/quoted lines and private source', async () => {
    const before = {
      centres: await app.deps.store.repo(C.evacuationCentres).count(),
      jobs: await app.deps.store.repo(C.centreImportJobs).count(),
      rows: await app.deps.store.repo(C.centreImportRows).count(),
      audit: await app.deps.store.repo(C.auditLog).count(),
    };
    const p = await f.preview([{ ...f.fields, address: 'Synthetic, quoted\naddress' }]);
    assert.equal(p.writes, 'none');
    assert.ok(p.rows[0].row_token);
    assert.deepEqual(
      {
        centres: await app.deps.store.repo(C.evacuationCentres).count(),
        jobs: await app.deps.store.repo(C.centreImportJobs).count(),
        rows: await app.deps.store.repo(C.centreImportRows).count(),
        audit: await app.deps.store.repo(C.auditLog).count(),
      },
      before,
    );
    assert.equal(
      (await f.call('POST', '/staff/centre-import-preview', f.sa, { job_id: randomUUID(), csv: 'wrong,columns\nx,y' })).statusCode,
      400,
    );
    for (const rows of [
      [{ ...f.fields, capacity: '-1' }],
      [{ ...f.fields, capacity: '10000001' }],
      [{ ...f.fields, latitude: '12' }],
      [f.fields, f.fields],
    ]) {
      const invalid = await f.preview(rows);
      assert.ok(invalid.rows.every((r: { errors: string[]; row_token: null }) => r.errors.length && r.row_token === null));
    }
    assert.equal(
      (
        await f.call('POST', '/staff/centre-import-preview', f.sa, {
          job_id: randomUUID(),
          csv: csv(Array.from({ length: 201 }, () => f.fields)),
        })
      ).statusCode,
      400,
    );
  });
  it('mixed Saved/stale Failed/Skipped rows reconcile; corrected failure uses new preview/job and UUID', async () => {
    const rows = [
      f.fields,
      { ...f.fields, centre_id: f.id, expected_version: '1', name: f.profile.name, address: 'Synthetic CSV update' },
      { ...f.fields, name: 'Synthetic skipped ' + randomUUID() },
    ];
    const p = await f.preview(rows);
    assert.equal(
      p.rows.every((r: { row_token: string }) => !!r.row_token),
      true,
    );
    const edit = await f.call('PATCH', f.path, f.sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      profile: { ...f.profile, address: 'Competing manual edit' },
    });
    assert.equal(edit.statusCode, 200, edit.body);
    const a = await f.commit(p, 0),
      b = await f.commit(p, 1, 'Update', randomUUID(), f.sa, true),
      c = await f.commit(p, 2, 'Skip');
    assert.equal(a.json().status, 'Saved', a.body);
    assert.equal(b.json().status, 'Failed', b.body);
    assert.equal(b.json().error_code, 'VERSION_CONFLICT');
    assert.equal(c.json().status, 'Skipped', c.body);
    const results = await f.call('GET', '/staff/centre-imports/' + p.job_id + '?limit=2', f.sa);
    assert.equal(results.statusCode, 200, results.body);
    assert.equal(results.json().items.length, 2);
    assert.ok(results.json().next_cursor);
    const corrected = await f.preview([{ ...rows[1]!, expected_version: '2' }]);
    const done = await f.commit(corrected, 0, 'Update', randomUUID(), f.sa, true);
    assert.equal(done.json().status, 'Saved', done.body);
    assert.equal((await f.raw()).version, 3);
  });
  it('immutable successful/skip/failed replay survives expiry, never repeats or binds changed decisions', async () => {
    const p = await f.preview(),
      uuid = randomUUID();
    const a = await f.commit(p, 0, 'Create', uuid);
    assert.equal(a.json().status, 'Saved', a.body);
    const id = a.json().receipt.entity_id;
    const changed = await f.call('PATCH', f.base + '/' + id, f.sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      profile: { ...f.profile, name: f.fields.name, address: 'Synthetic later manual edit' },
    });
    assert.equal(changed.statusCode, 200, changed.body);
    clock.advance(16 * 60000);
    const replay = await f.commit(p, 0, 'Create', uuid);
    assert.deepEqual(replay.json(), a.json());
    assert.equal(replay.json().receipt.version, 1);
    assert.equal((await app.deps.store.repo(C.evacuationCentres).require(id)).version, 2);
    assert.equal((await f.commit(p, 0, 'Skip', uuid)).statusCode, 409);
    assert.equal((await f.commit(p, 0, 'Create', randomUUID())).statusCode, 409);
    const expired = await f.preview([{ ...f.fields, name: 'Synthetic expired ' + randomUUID() }]);
    clock.advance(15 * 60000);
    assert.equal((await f.commit(expired)).statusCode, 409);
    clock.advance(7 * 86400000);
    const fresh = bearer(await signIn(app, 'sa@milagros-admin.test'));
    assert.equal((await f.call('GET', '/staff/centre-imports/' + p.job_id, fresh)).statusCode, 409);
  });
  it('current owner/grant/private/historical scope gates preview, result paging and receipt recovery', async () => {
    assert.equal(
      (await f.call('POST', '/staff/centre-import-preview', f.viewer, { job_id: randomUUID(), csv: csv([f.fields]) })).statusCode,
      403,
    );
    const actions = ['View', 'Edit centre profiles', 'View centre private', 'Import centre profiles'];
    await f.grant(actions);
    const p = await f.preview([f.fields], f.viewer);
    const uuid = randomUUID(),
      r = await f.commit(p, 0, 'Create', uuid, f.viewer);
    assert.equal(r.json().status, 'Saved', r.body);
    assert.equal((await f.commit(p, 0, 'Create', uuid, f.sa)).statusCode, 403);
    await f.grant(['View', 'Edit centre profiles', 'Import centre profiles']);
    assert.equal((await f.call('GET', '/staff/centre-imports/' + p.job_id, f.viewer)).statusCode, 403);
    await f.grant(actions, [f.bars[1]!.name]);
    assert.equal((await f.commit(p, 0, 'Create', uuid, f.viewer)).statusCode, 403);
  });
  it('ticket tampering/job reuse/competing creates and changed row payload cannot silently commit', async () => {
    const p = await f.preview();
    const bad = await f.call('POST', '/staff/centre-imports/' + p.job_id + '/rows/1', f.sa, {
      client_uuid: randomUUID(),
      row_token: p.rows[0].row_token + 'x',
      decision: 'Create',
    });
    assert.equal(bad.statusCode, 400);
    const other = await f.preview([{ ...f.fields, name: 'Other synthetic ' + randomUUID() }], f.sa, p.job_id);
    const a = await f.commit(p);
    assert.equal(a.json().status, 'Saved', a.body);
    assert.equal((await f.commit(other)).statusCode, 409);
    const [x, y] = await Promise.all([
      f.preview([{ ...f.fields, name: 'Race synthetic' }]),
      f.preview([{ ...f.fields, name: 'Race synthetic' }]),
    ]);
    const [rx, ry] = await Promise.all([f.commit(x), f.commit(y)]);
    assert.deepEqual([rx.json().status, ry.json().status].sort(), ['Failed', 'Saved']);
  });
  it('CSV update preserves canonical ID, clears sharing on material change/revert and never writes operational fields', async () => {
    await f.publish();
    const base = {
      ...f.fields,
      centre_id: f.id,
      expected_version: '2',
      name: f.profile.name,
      address: 'Synthetic material import change',
      capacity: '0',
      status: 'Full',
    };
    const p = await f.preview([base]);
    const r = await f.commit(p, 0, 'Update', randomUUID(), f.sa, true);
    assert.equal(r.json().status, 'Saved', r.body);
    assert.equal(r.json().receipt.entity_id, f.id);
    const row = await f.raw();
    assert.equal(row.profile_state!.sharing, null);
    assert.equal(row.profile_state!.profile.reported_capacity, 0);
    assert.equal(row.current_occupancy, 0);
    assert.equal((await f.call('GET', '/centre-profiles/' + f.id)).statusCode, 404);
  });
  it('result-stage fault rolls back centre/history/receipt/job/result without false Saved', async () => {
    const p = await f.preview(),
      before = await app.deps.store.repo(C.evacuationCentres).count(),
      store = app.deps.store,
      original = store.run.bind(store);
    store.run = (fn) =>
      original((tx) =>
        fn(
          new Proxy(tx, {
            get(target, key) {
              if (key !== 'repo') return Reflect.get(target, key);
              return (spec: Parameters<RepositoryFactory['repo']>[0]) => {
                const repository = target.repo(spec);
                return spec.name !== 'centre_import_rows'
                  ? repository
                  : new Proxy(repository, {
                      get(repo, method) {
                        if (method === 'insert')
                          return async () => {
                            throw new AppError(409, 'SYNTHETIC_IMPORT_RESULT_FAULT', 'Synthetic result fault');
                          };
                        const value = Reflect.get(repo, method);
                        return typeof value === 'function' ? value.bind(repo) : value;
                      },
                    });
              };
            },
          }),
        ),
      );
    const uuid = randomUUID();
    try {
      const r = await f.commit(p, 0, 'Create', uuid);
      assert.equal(r.statusCode, 409, r.body);
      assert.equal(await store.repo(C.evacuationCentres).count(), before);
      assert.equal(await store.repo(C.centreImportJobs).count(), 0);
      assert.equal(await store.repo(C.centreImportRows).count(), 0);
      assert.equal(await store.repo(C.centreCommands).findOne({ client_uuid: uuid }), null);
    } finally {
      store.run = original;
    }
    assert.equal((await f.commit(p, 0, 'Create', uuid)).json().status, 'Saved');
  });
  it('manual and import UUID namespaces cannot recycle a finalized Skip or earlier manual command', async () => {
    const p = await f.preview();
    assert.equal((await f.commit(p, 0, 'Skip', f.body.client_uuid)).statusCode, 409);
    const uuid = randomUUID(),
      skip = await f.commit(p, 0, 'Skip', uuid);
    assert.equal(skip.json().status, 'Skipped', skip.body);
    const manual = await f.call('POST', f.base, f.sa, {
      client_uuid: uuid,
      profile: { ...f.profile, name: 'Synthetic forbidden UUID reuse' },
    });
    assert.equal(manual.statusCode, 409, manual.body);
    assert.equal(manual.json().error.code, 'IDEMPOTENCY_CONFLICT');
  });
});
describe('Imports QA (24 Nov 2026): a 200-row centre file in a few batch requests, under the write limit', () => {
  let app: FastifyInstance;
  let f: Awaited<ReturnType<typeof importFixture>>;
  beforeEach(async () => {
    // The write limit on, as in production (120 a minute): one request per row stopped a 200-row file after ~150.
    app = await buildDemoApp({ RATE_LIMIT: 'on', RATE_LIMIT_WRITE_PER_MIN: 120 }, { clock: new ManualClock('2026-11-24T02:00:00Z') });
    f = await importFixture(app);
  });
  afterEach(() => app.close());
  type Item = {
    row_key: string;
    result: { status: string; client_uuid: string; receipt: { entity_id: string } | null } | null;
    error: { code: string } | null;
  };
  const batch = (job: string, rows: object[]) => f.call('POST', '/staff/centre-imports/' + job + '/rows', f.sa, { rows });
  it('saves all 200 rows in batches of 50 with one result and one audit row each; a batch sent again saves nothing twice', async () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({ ...f.fields, name: `Synthetic batch centre ${i + 1} ${randomUUID()}` }));
    const p = await f.preview(rows);
    assert.ok(p.rows.every((r: { row_token: string | null }) => r.row_token));
    const bodies = p.rows.map((r: { key: string; row_token: string }) => ({
      key: r.key,
      client_uuid: randomUUID(),
      row_token: r.row_token,
      decision: 'Create',
      confirmed_update: false,
    }));
    const centres = await app.deps.store.repo(C.evacuationCentres).count(),
      audits = await app.deps.store.repo(C.auditLog).count();
    const items: Item[] = [];
    for (let i = 0; i < 200; i += 50) {
      const r = await batch(p.job_id, bodies.slice(i, i + 50));
      assert.equal(r.statusCode, 200, r.body);
      items.push(...r.json().items);
    }
    assert.equal(items.length, 200);
    assert.ok(items.every((x) => x.error === null && x.result?.status === 'Saved'));
    assert.equal((await app.deps.store.repo(C.evacuationCentres).count()) - centres, 200);
    assert.equal((await app.deps.store.repo(C.auditLog).count()) - audits, 200, 'one audit row per saved row, as the one-row route');
    // The reply to the last batch was lost: sending it again answers with the same results and adds nothing.
    const again = await batch(p.job_id, bodies.slice(150));
    assert.equal(again.statusCode, 200, again.body);
    assert.deepEqual(
      again.json().items.map((x: Item) => x.result?.receipt?.entity_id),
      items.slice(150).map((x) => x.result?.receipt?.entity_id),
    );
    assert.equal((await app.deps.store.repo(C.evacuationCentres).count()) - centres, 200);
    assert.equal((await app.deps.store.repo(C.centreImportRows).find({ where: { job_id: p.job_id } })).length, 200);
  });
  it('a refused row gets an error item and the others go on; a key twice, or an empty batch, is refused', async () => {
    const p = await f.preview([
      { ...f.fields, name: 'Synthetic batch a ' + randomUUID() },
      { ...f.fields, name: 'Synthetic batch b ' + randomUUID() },
    ]);
    const body = (i: number, extra: object = {}) => ({
      key: p.rows[i].key,
      client_uuid: randomUUID(),
      row_token: p.rows[i].row_token,
      decision: 'Create',
      ...extra,
    });
    const r = await batch(p.job_id, [body(0, { row_token: p.rows[0].row_token + 'x' }), body(1)]);
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(
      r.json().items.map((x: Item) => [x.row_key, x.error?.code ?? x.result?.status]),
      [
        ['1', 'CENTRE_IMPORT_TOKEN'],
        ['2', 'Saved'],
      ],
    );
    const final = await batch(p.job_id, [body(1)]);
    assert.equal(final.json().items[0].error.code, 'CENTRE_IMPORT_ROW_FINAL', 'a row with a result is never saved again under a new UUID');
    assert.equal((await batch(p.job_id, [body(0), body(0)])).statusCode, 400);
    assert.equal((await batch(p.job_id, [])).statusCode, 400);
    assert.equal(
      (await f.call('POST', '/staff/centre-imports/' + p.job_id + '/rows', f.viewer, { rows: [body(0)] })).statusCode,
      403,
      'the same permission as one row',
    );
  });
  it('the preview speaks plainly: field names as the template has them, a centre already in the list, a row twice', async () => {
    const existing = f.profile.name;
    const p = await f.preview([
      { ...f.fields, status: 'Openish' },
      { ...f.fields, name: existing },
      { ...f.fields, name: 'Synthetic twice' },
      { ...f.fields, name: 'Synthetic twice' },
    ]);
    assert.match(p.rows[0].errors.join(' '), /^Check these columns in this row: status \(Standby, Open, Full or Closed\)\.$/);
    assert.match(p.rows[1].errors.join(' '), /is already in the center list\. To change it, fill in its centre_id and expected_version/);
    assert.match(p.rows[2].errors.join(' '), /in the file more than once/);
    assert.ok(!JSON.stringify(p.rows).includes('reported_status'));
  });
  it('lines starting with # are notes: the template’s instructions and examples are not rows', async () => {
    const text = [
      '# Milagros centre profiles. Lines starting with # are not imported.',
      csv([{ ...f.fields, name: 'Synthetic noted ' + randomUUID() }]).replace(
        '\n',
        '\n# Example: ,,Sample Centre,Bacolod,Sample address,Sample manager,,100,Standby,,,\n',
      ),
    ].join('\n');
    const r = await f.call('POST', '/staff/centre-import-preview', f.sa, { job_id: randomUUID(), csv: text });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().rows.length, 1);
    assert.equal(r.json().rows[0].line, 4, 'lines keep their numbers in the file');
  });
});
