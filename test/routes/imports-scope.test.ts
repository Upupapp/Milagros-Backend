// Edge check X1 (25 Dec 2026): an upload covers the whole municipality and its rows keep the file's own values, so
// imports are only for staff who cover every barangay. Someone limited to one barangay, holding every import action, is
// refused by each read and each step of an upload. Synthetic data only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

const KINDS = ['residents', 'tulong_history', 'disasters', 'incidents', 'evacuees'];
const NAME = 'Sampleton-Tagum';

describe('imports: whole-municipality staff only', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  const uploads = new Map<string, string>();

  /** The viewer with every import action, for the whole municipality or the barangays named. */
  async function importer(scope: 'lgu' | string[]) {
    const r = await call('PUT', '/staff/users/viewer/grants', sa, {
      scope,
      tabs: {
        residents: { subs: ['resident-registry'], items: { 'Resident registry': ['View', 'Import residents'] } },
        tulong: { subs: ['applications'], items: { 'Medical AICS': ['View', 'Import past records'] } },
        sakuna: { subs: ['reports-and-executive'], items: { 'Reports & executive': ['View', 'Import records'] } },
      },
    });
    assert.equal(r.statusCode, 200, r.body);
    return bearer(await signIn(app, staff('viewer')));
  }
  const reads = (kind: string) => {
    const id = uploads.get(kind)!;
    return [
      `/staff/imports?kind=${kind}`,
      `/staff/imports/${id}`,
      `/staff/imports/${id}/rows`,
      `/staff/imports/${id}/rows?outcome=failed`,
      `/staff/imports/${id}/rows.csv`,
      `/staff/imports/${id}/rows.csv?outcome=created`,
    ];
  };

  before(async () => {
    app = await buildDemoApp();
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    // One past upload of each kind by the Super Admin, with a row of another barangay.
    for (const [i, kind] of KINDS.entries()) {
      const upload = await app.deps.store.repo(C.imports).insert({
        ref: `IMP-SAMPLE-${i + 1}`,
        kind,
        filename: `sample-${kind}.csv`,
        columns: ['Name', 'Birthday', 'Barangay'],
        status: 'open',
        mapping: { fields: {}, values: {} },
        counts: { created: 1, linked: 0, duplicate: 0, failed: 1, skipped: 0 },
        client_uuid: randomUUID(),
        actor_user_id: 'sample',
        request_hash: 'sample',
        created_by: 'Super Admin',
        finished_at: null,
        finished_by: null,
        finish_note: null,
        undone_at: null,
        undone_by: null,
        undone_reason: null,
        undo_kept: [],
      });
      uploads.set(kind, upload.id);
      for (const [n, outcome] of (['created', 'failed'] as const).entries())
        await app.deps.store.repo(C.importRows).insert({
          import_id: upload.id,
          row_no: n + 2,
          outcome,
          record_id: null,
          record_ref: null,
          message: outcome === 'failed' ? 'Sample problem' : 'Saved',
          values: [NAME, '1980-01-02', 'Matanglad'],
          group_key: null,
          role: null,
          created: [],
          undone_at: null,
        });
    }
  });
  after(() => app.close());

  it('a person limited to one barangay can not open a past upload, its rows or its file', async () => {
    const h = await importer(['Tawad']);
    for (const path of ['/staff/imports', ...KINDS.flatMap(reads)]) {
      const r = await call('GET', path, h);
      assert.equal(r.statusCode, 403, `${path}: ${r.body}`);
      assert.equal(r.json().error.code, 'NO_ACCESS', path);
      assert.ok(!r.body.includes(NAME) && !r.body.includes('IMP-SAMPLE'), `${path} names nothing from the upload`);
    }
  });

  it('nor upload one: every step is refused and nothing is written', async () => {
    const h = await importer(['Tawad']);
    const { store } = app.deps;
    const state = async () =>
      JSON.stringify([
        (await store.repo(C.imports).find({})).map((r) => [r.id, r.version, r.status]).sort(),
        await store.repo(C.importRows).count({}),
        await store.repo(C.individuals).count({}),
      ]);
    const before = await state();
    const mapping = { fields: {} };
    const rows = [{ row_no: 2, values: [NAME, '1980-01-02', 'Tawad'] }];
    for (const kind of KINDS) {
      const id = uploads.get(kind)!;
      const steps: Array<[string, string, unknown?]> = [
        ['GET', `/staff/imports/${kind}/template`],
        [
          'POST',
          `/staff/imports/${kind}/parse`,
          { filename: 'sample.csv', content_base64: Buffer.from('Name,Birthday\nSample,1980-01-02').toString('base64') },
        ],
        ['POST', `/staff/imports/${kind}/check`, { mapping, rows }],
        ['POST', '/staff/imports', { client_uuid: randomUUID(), kind, filename: 'sample.csv', columns: ['Name'], mapping }],
        ['POST', `/staff/imports/${id}/rows`, { rows }],
        ['POST', `/staff/imports/${id}/finish`, {}],
        ['POST', `/staff/imports/${id}/undo`, { reason: 'Sample reason' }],
      ];
      for (const [method, path, body] of steps) {
        const r = await call(method, path, h, body);
        assert.equal(r.statusCode, 403, `${method} ${path}: ${r.body}`);
        assert.equal(r.json().error.code, 'NO_ACCESS', `${method} ${path}`);
      }
    }
    assert.equal(await state(), before);
  });

  it('the same person covering the whole municipality opens them all', async () => {
    const h = await importer('lgu');
    const list = await call('GET', '/staff/imports', h);
    assert.equal(list.statusCode, 200, list.body);
    assert.deepEqual(
      list
        .json()
        .items.map((i: { kind: string }) => i.kind)
        .sort(),
      [...KINDS].sort(),
    );
    for (const path of KINDS.flatMap(reads)) {
      const r = await call('GET', path, h);
      assert.equal(r.statusCode, 200, `${path}: ${r.body}`);
      if (/\/rows/.test(path)) assert.ok(r.body.includes(NAME), path);
    }
  });
});
