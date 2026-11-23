/**
 * Phase 2b object storage: what clients see when storage is down (503 STORAGE_UNAVAILABLE, never a hang or a half
 * record), deletes that survive an outage (the orphan sweep finishes them), and STORAGE=s3 end to end against a local
 * S3-compatible server (MILAGROS_S3_TEST_ENDPOINT) under a prefix of its own, removed afterwards. Synthetic images only.
 */
import assert from 'node:assert/strict';
import { createServer, type Server, type Socket } from 'node:net';
import { after, describe, it } from 'node:test';
import { DeleteObjectCommand, HeadObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { MemoryStorage } from '../../src/adapters/storage/memory.ts';
import { S3Storage } from '../../src/adapters/storage/s3.ts';
import { C } from '../../src/data/collections.ts';
import { cleanupOrphans } from '../../src/modules/files/service.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { StorageUnavailableError, type StorageProvider } from '../../src/ports/storage.ts';
import { bearer, buildDemoApp, PERLITA, signIn } from '../helpers.ts';
import { uploadAs } from '../request-helpers.ts';

const KEY = '2026/11/0b5c3c4e-1d2a-4c1e-9f00-123456789abc.pdf';

/** A port nothing listens on (connection refused). */
async function closedPort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

/** In-memory storage that can be switched off, like a bucket during an outage. */
class FlakyStorage implements StorageProvider {
  readonly kind = 'memory' as const;
  down = false;
  constructor(readonly inner: MemoryStorage) {}
  private check(op: string) {
    if (this.down) throw new StorageUnavailableError(op, { cause: new Error('synthetic outage') });
  }
  async put(key: string, data: Buffer) {
    this.check('put');
    return this.inner.put(key, data);
  }
  async get(key: string) {
    this.check('get');
    return this.inner.get(key);
  }
  async delete(key: string) {
    this.check('delete');
    return this.inner.delete(key);
  }
  async list() {
    this.check('list');
    return this.inner.list();
  }
}

describe('object storage outages', () => {
  it('an unreachable S3 endpoint fails every operation with StorageUnavailableError (cause kept)', async () => {
    const port = await closedPort();
    const s3 = new S3Storage({
      bucket: 'milagros-test',
      region: 'us-east-1',
      endpoint: `http://127.0.0.1:${port}`,
      forcePathStyle: true,
      accessKeyId: 'S3RVER',
      secretAccessKey: 'S3RVER',
    });
    try {
      for (const op of [() => s3.put(KEY, Buffer.from('%PDF-')), () => s3.get(KEY), () => s3.delete(KEY), () => s3.list()]) {
        await assert.rejects(op(), (err: unknown) => err instanceof StorageUnavailableError && (err as Error).cause !== undefined);
      }
      await assert.rejects(
        s3.put('../escape.pdf', Buffer.from('x')),
        /invalid storage key/,
        'a bad key is still a programming error, not an outage',
      );
    } finally {
      s3.close();
    }
  });

  it('a server that accepts but never answers times out instead of hanging the request', async () => {
    const sockets: Socket[] = [];
    const silent: Server = createServer((sock) => void sockets.push(sock));
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
    const port = (silent.address() as { port: number }).port;
    const s3 = new S3Storage({
      bucket: 'milagros-test',
      region: 'us-east-1',
      endpoint: `http://127.0.0.1:${port}`,
      forcePathStyle: true,
      accessKeyId: 'S3RVER',
      secretAccessKey: 'S3RVER',
      timeouts: { connectMs: 500, requestMs: 300 },
    });
    const started = Date.now();
    try {
      await assert.rejects(s3.get(KEY), StorageUnavailableError);
      assert.ok(Date.now() - started < 15_000, `took ${Date.now() - started} ms`);
    } finally {
      s3.close();
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => silent.close(() => r()));
    }
  });

  it('the API answers 503 STORAGE_UNAVAILABLE, keeps no half upload, and a delete still succeeds', async () => {
    const clock = new ManualClock('2026-11-09T02:00:00.000Z');
    const storage = new FlakyStorage(new MemoryStorage(() => clock.now()));
    const app = await buildDemoApp({}, { clock, storage });
    try {
      const h = bearer(await signIn(app, PERLITA));
      const files = () => app.deps.store.repo(C.files).count();
      const before = await files();
      storage.down = true;
      const mp =
        '--b\r\ncontent-disposition: form-data; name="purpose"\r\n\r\nrequirement\r\n--b\r\ncontent-disposition: form-data; name="file"; filename="x.pdf"\r\ncontent-type: application/pdf\r\n\r\n%PDF-1.4 synthetic\r\n--b--\r\n';
      const failed = await app.inject({
        method: 'POST',
        url: '/api/v1/files',
        headers: { ...h, 'content-type': 'multipart/form-data; boundary=b' },
        payload: mp,
      });
      assert.equal(failed.statusCode, 503, failed.body);
      assert.deepEqual(failed.json(), {
        error: { code: 'STORAGE_UNAVAILABLE', message: 'File storage is unavailable; try again shortly' },
      });
      assert.equal(await files(), before, 'no file row: the object is stored before the row, and that failed');

      storage.down = false;
      const id = await uploadAs(app, h, 'requirement');
      const signed = (await app.inject({ method: 'GET', url: `/api/v1/files/${id}/url`, headers: h })).json();
      storage.down = true;
      const raw = await app.inject({ method: 'GET', url: signed.path });
      assert.equal(raw.statusCode, 503);
      assert.equal(raw.json().error.code, 'STORAGE_UNAVAILABLE');

      const del = await app.inject({ method: 'DELETE', url: `/api/v1/files/${id}`, headers: h });
      assert.equal(del.statusCode, 204, 'the delete stands although the object could not be removed yet');
      const row = (await app.deps.store.repo(C.files).get(id))!;
      assert.ok(row.deleted_at);
      assert.ok(await storage.inner.get(row.key), 'object left behind during the outage');

      storage.down = false;
      clock.advance(2 * 3600_000);
      const swept = await cleanupOrphans(app.deps, 24);
      assert.ok(swept.strays >= 1);
      assert.equal(await storage.inner.get(row.key), null, 'the orphan sweep removed it once storage was back');
    } finally {
      await app.close();
    }
  });
});

const ENDPOINT = process.env['MILAGROS_S3_TEST_ENDPOINT'];
const BUCKET = process.env['MILAGROS_S3_TEST_BUCKET'] ?? 'milagros-test';
const ACCESS = process.env['MILAGROS_S3_TEST_ACCESS_KEY_ID'] ?? 'S3RVER';
const SECRET = process.env['MILAGROS_S3_TEST_SECRET_ACCESS_KEY'] ?? 'S3RVER';

describe('STORAGE=s3 end to end (local S3-compatible server)', { skip: ENDPOINT ? false : 'set MILAGROS_S3_TEST_ENDPOINT' }, () => {
  const run = `${process.pid}-${Date.now().toString(36)}`;
  const prefix = `phase2b-app-${run}/`;
  const otherPrefix = `phase2b-other-${run}/`;
  const raw = () =>
    new S3Client({
      region: 'us-east-1',
      endpoint: ENDPOINT,
      forcePathStyle: true,
      credentials: { accessKeyId: ACCESS, secretAccessKey: SECRET },
    });
  async function keysUnder(p: string): Promise<string[]> {
    const c = raw();
    try {
      return ((await c.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: p }))).Contents ?? []).map((o) => o.Key!);
    } finally {
      c.destroy();
    }
  }
  after(async () => {
    // Remove everything this file wrote, then prove its prefixes are empty.
    const c = raw();
    try {
      for (const p of [prefix, otherPrefix])
        for (const k of await keysUnder(p)) await c.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: k }));
    } finally {
      c.destroy();
    }
    assert.deepEqual([...(await keysUnder(prefix)), ...(await keysUnder(otherPrefix))], []);
  });

  it('uploads under the prefix with a Content-Type, serves the bytes via the signed link, deletes, and stays inside its prefix', async () => {
    const app = await buildDemoApp({
      STORAGE: 's3',
      S3_BUCKET: BUCKET,
      S3_ENDPOINT: ENDPOINT,
      S3_FORCE_PATH_STYLE: 'true',
      S3_PREFIX: prefix,
      S3_ACCESS_KEY_ID: ACCESS,
      S3_SECRET_ACCESS_KEY: SECRET,
    });
    const other = new S3Storage({
      bucket: BUCKET,
      region: 'us-east-1',
      endpoint: ENDPOINT!,
      forcePathStyle: true,
      prefix: otherPrefix,
      accessKeyId: ACCESS,
      secretAccessKey: SECRET,
    });
    try {
      assert.equal(app.deps.storage.kind, 's3');
      const h = bearer(await signIn(app, PERLITA));
      const id = await uploadAs(app, h, 'requirement');
      const row = (await app.deps.store.repo(C.files).get(id))!;
      assert.deepEqual(await keysUnder(prefix), [prefix + row.key]);
      const c = raw();
      try {
        const head = await c.send(new HeadObjectCommand({ Bucket: BUCKET, Key: prefix + row.key }));
        assert.equal(head.ContentType, 'image/png');
        assert.equal(head.ContentLength, row.size);
      } finally {
        c.destroy();
      }

      await other.put(KEY, Buffer.from('%PDF- other prefix'));
      assert.deepEqual(
        (await app.deps.storage.list()).map((o) => o.key),
        [row.key],
        'another prefix is invisible to this app',
      );

      const signed = (await app.inject({ method: 'GET', url: `/api/v1/files/${id}/url`, headers: h })).json();
      const bytes = await app.inject({ method: 'GET', url: signed.path });
      assert.equal(bytes.statusCode, 200);
      assert.equal(bytes.headers['content-type'], 'image/png');
      assert.equal(bytes.rawPayload.length, row.size);

      assert.equal((await app.inject({ method: 'DELETE', url: `/api/v1/files/${id}`, headers: h })).statusCode, 204);
      assert.deepEqual(await keysUnder(prefix), []);
      assert.deepEqual(await keysUnder(otherPrefix), [otherPrefix + KEY], 'the other prefix was not touched');
    } finally {
      other.close();
      await app.close();
    }
  });
});
