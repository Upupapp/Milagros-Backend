/**
 * QA D1: an upload on Postgres while the S3 endpoint accepts connections but never answers. The upload used to store
 * its object inside the unit of work, holding the schema's write lock for the whole S3 timeout: another resident's
 * sign-in waited 30 s and failed, and once the hang outlasted idle_in_transaction_session_timeout the unhandled
 * connection error crashed the process. Now the object is stored before any unit of work opens, so other writes go
 * on, the upload fails alone with 503 STORAGE_UNAVAILABLE within the bounded S3 time, and no row is left. Runs when
 * MILAGROS_PG_TEST_URL is set; a throwaway schema and a local socket that never answers (nothing reaches a bucket).
 */
import assert from 'node:assert/strict';
import { createServer, type Server, type Socket } from 'node:net';
import { after, describe, it } from 'node:test';
import { PgStore } from '../../src/adapters/data/postgres/pg-store.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { randomIdGen } from '../../src/ports/idgen.ts';
import { bearer, buildDemoApp, NICANOR, PERLITA, signIn } from '../helpers.ts';
import { dropSchemas, PG_SKIP, PG_URL, schemaName } from '../pg-schemas.ts';

describe('object storage hang on Postgres (QA D1)', { skip: PG_SKIP }, () => {
  const sockets: Socket[] = [];
  let silent: Server | undefined;
  const schema = schemaName('pgstore_test_hang');
  let store: PgStore | undefined;
  after(async () => {
    for (const s of sockets) s.destroy();
    if (silent) await new Promise<void>((r) => silent!.close(() => r()));
    await store?.close();
    await dropSchemas(schema);
  });

  it('the upload fails alone with 503, other writes go on, no row is left and the process survives', async () => {
    silent = createServer((sock) => void sockets.push(sock)); // accepts, never answers
    await new Promise<void>((r) => silent!.listen(0, '127.0.0.1', r));
    const port = (silent.address() as { port: number }).port;
    // Short server-side limits: if anything still held a transaction open across the hang, the server would close the
    // connection after 2 s (the crash QA saw after 60 s) and a waiting writer would fail after 5 s.
    store = new PgStore(
      { connectionString: PG_URL!, schema, max: 4, lockTimeoutMs: 5_000, idleInTransactionTimeoutMs: 2_000 },
      new ManualClock('2026-11-09T03:00:00.000Z'),
      randomIdGen,
    );
    // The S3 adapter with its production timeouts (no test override): the hang must end on its own, well below the
    // store's lock_timeout (30 s) and idle_in_transaction_session_timeout (60 s).
    const app = await buildDemoApp(
      {
        STORAGE: 's3',
        S3_BUCKET: 'milagros-test',
        S3_ENDPOINT: `http://127.0.0.1:${port}`,
        S3_FORCE_PATH_STYLE: 'true',
        S3_ACCESS_KEY_ID: 'S3RVER',
        S3_SECRET_ACCESS_KEY: 'S3RVER',
        S3_PREFIX: 'fix2-hang/',
      },
      { store },
    );
    const unhandled: unknown[] = [];
    const onUncaught = (err: unknown) => unhandled.push(err);
    process.on('uncaughtException', onUncaught);
    process.on('unhandledRejection', onUncaught);
    try {
      const h = bearer(await signIn(app, PERLITA));
      const files = () => app.deps.store.repo(C.files).count();
      const before = await files();
      const mp =
        '--b\r\ncontent-disposition: form-data; name="purpose"\r\n\r\nrequirement\r\n--b\r\ncontent-disposition: form-data; name="file"; filename="x.pdf"\r\ncontent-type: application/pdf\r\n\r\n%PDF-1.4 synthetic\r\n--b--\r\n';
      const t0 = Date.now();
      const upload = app
        .inject({ method: 'POST', url: '/api/v1/files', headers: { ...h, 'content-type': 'multipart/form-data; boundary=b' }, payload: mp })
        .then((r) => ({ r, ms: Date.now() - t0 }));

      await new Promise((r) => setTimeout(r, 1_500)); // the upload is now waiting on the silent endpoint
      const t1 = Date.now();
      const write = await app.inject({
        method: 'POST',
        url: '/api/v1/dev/auth/sign-in',
        payload: { identifier: NICANOR, password: 'demo' },
      });
      const writeMs = Date.now() - t1;
      assert.equal(write.statusCode, 200, write.body);
      assert.ok(writeMs < 3_000, `another resident's sign-in (a write) took ${writeMs} ms during the hang`);
      const read = await app.inject({ method: 'GET', url: '/api/v1/barangays' });
      assert.equal(read.statusCode, 200);

      const { r, ms } = await upload;
      assert.equal(r.statusCode, 503, r.body);
      assert.deepEqual(r.json(), { error: { code: 'STORAGE_UNAVAILABLE', message: 'File storage is unavailable; try again shortly' } });
      assert.ok(ms < 28_000, `the upload failed after ${ms} ms`);
      assert.equal(await files(), before, 'no file row for the failed upload');

      // Past the idle-in-transaction limit: nothing was left holding a connection, and the store still writes.
      await new Promise((r) => setTimeout(r, 2_500));
      assert.equal(
        (await app.inject({ method: 'POST', url: '/api/v1/dev/auth/sign-in', payload: { identifier: PERLITA, password: 'demo' } }))
          .statusCode,
        200,
      );
    } finally {
      await app.close();
      process.off('uncaughtException', onUncaught);
      process.off('unhandledRejection', onUncaught);
    }
    assert.deepEqual(unhandled, [], 'no unhandled error');
  });
});
