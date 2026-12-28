/**
 * FILE_SCAN=metadefender (Kim, 28 Dec 2026): uploads are scanned by MetaDefender Cloud before they are stored. No test
 * reaches MetaDefender.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MetaDefenderScanner, type ScanFetch } from '../../src/adapters/scan/metadefender.ts';
import { ConfigError, parseConfig } from '../../src/config/env.ts';
import { createDeps } from '../../src/container.ts';

const KEY = 'test-metadefender-key-0000';
const URL = 'https://scan.example.test/v4';
const FILE = Buffer.from('%PDF-1.4 synthetic');
type Reply = { status?: number; body?: unknown };
const done = (code: number, more: object = {}): Reply => ({
  body: {
    scan_results: { progress_percentage: 100, scan_all_result_i: code },
    process_info: { result: 'Allowed' },
    share_file: 0,
    ...more,
  },
});
const queued: Reply = { body: { data_id: 'abc/1', status: 'inqueue' } };

function fake(replies: Reply[], allowSharing = false) {
  const calls: { url: string; method: string; headers: Record<string, string>; body: FormData | undefined }[] = [];
  const fetch: ScanFetch = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    const r = replies.shift();
    if (!r) throw new Error('no more replies');
    return { status: r.status ?? 200, json: async () => r.body };
  };
  const scanner = new MetaDefenderScanner({ apiKey: KEY, url: URL + '/', timeoutMs: 2000, pollMs: 1, allowSharing, fetch });
  return { calls, scanner };
}

describe('MetaDefender scan', () => {
  it('sends the file privately and without its name, then waits for the result', async () => {
    const f = fake([queued, { body: { scan_results: { progress_percentage: 40, scan_all_result_i: 255 } } }, done(0)]);
    assert.equal(await f.scanner.scan(FILE, 'pdf'), 'clean');
    assert.deepEqual(
      f.calls.map((c) => [c.method, c.url]),
      [
        ['POST', `${URL}/file`],
        ['GET', `${URL}/file/abc%2F1`],
        ['GET', `${URL}/file/abc%2F1`],
      ],
    );
    const { headers, body } = f.calls[0]!;
    assert.deepEqual([headers['apikey'], headers['privateprocessing'], headers['samplesharing']], [KEY, '1', '0']);
    const sent = body!.get('file') as File;
    assert.equal(sent.name, 'upload.pdf');
    assert.deepEqual(Buffer.from(await sent.arrayBuffer()), FILE);
  });

  it('only "nothing found" is clean: found, suspicious, unreadable and blocked files are refused', async () => {
    const cases: [Reply, string][] = [
      [done(0), 'clean'],
      [done(7), 'clean'],
      [done(1), 'infected'],
      [done(2), 'infected'],
      [done(8), 'infected'],
      [done(3), 'unchecked'],
      [done(10), 'unchecked'],
      [done(12), 'unchecked'],
      [done(0, { process_info: { result: 'Blocked' } }), 'unchecked'],
    ];
    for (const [reply, verdict] of cases) assert.equal(await fake([queued, reply]).scanner.scan(FILE, 'pdf'), verdict);
  });

  it('no answer is a failure with a short code that never carries the key', async () => {
    const cases: [Reply[], RegExp][] = [
      [[{ status: 401 }], /METADEFENDER_AUTH_REJECTED/],
      [[{ status: 429 }], /METADEFENDER_LIMIT_REACHED/],
      [[{ status: 500 }], /METADEFENDER_REJECTED:500/],
      [[{ body: {} }], /METADEFENDER_NO_DATA_ID/],
      [[queued, { body: { scan_results: { progress_percentage: 100 } } }], /METADEFENDER_NO_RESULT/],
      [[], /METADEFENDER_UNREACHABLE/],
    ];
    for (const [replies, code] of cases)
      await assert.rejects(fake(replies).scanner.scan(FILE, 'pdf'), (e: Error) => code.test(e.message) && !e.message.includes(KEY));
  });

  it('gives up after its time limit', async () => {
    const fetch: ScanFetch = async (_url, init) => ({
      status: 200,
      json: async () => (init.method === 'POST' ? queued.body : { scan_results: { progress_percentage: 10 } }),
    });
    const scanner = new MetaDefenderScanner({ apiKey: KEY, url: URL, timeoutMs: 40, pollMs: 5, fetch });
    await assert.rejects(scanner.scan(FILE, 'pdf'), /METADEFENDER_TIMEOUT/);
  });

  it('a test server that allows sharing goes on with a free key, and does not ask for private scanning', async () => {
    const f = fake([queued, done(0, { share_file: 1 }), queued, done(1, { share_file: 1 })], true);
    assert.equal(await f.scanner.scan(FILE, 'pdf'), 'clean');
    assert.equal(await f.scanner.scan(FILE, 'pdf'), 'infected');
    const { headers } = f.calls[0]!;
    assert.deepEqual([headers['rule'], headers['privateprocessing'], headers['samplesharing']], ['multiscan', undefined, undefined]);
    const on = { FILE_SCAN: 'metadefender', METADEFENDER_API_KEY: KEY, METADEFENDER_ALLOW_SHARING: 'on' };
    assert.equal(parseConfig(on).METADEFENDER_ALLOW_SHARING, 'on');
    assert.equal(parseConfig({}).METADEFENDER_ALLOW_SHARING, 'off');
    assert.throws(() => parseConfig({ ...on, NODE_ENV: 'production' }), /METADEFENDER_ALLOW_SHARING/);
  });

  it('a key that shares files (a free one) stops at the first file: no other is sent', async () => {
    const f = fake([queued, done(0, { share_file: 1 })]);
    await assert.rejects(f.scanner.scan(FILE, 'pdf'), /METADEFENDER_NOT_PRIVATE/);
    await assert.rejects(f.scanner.scan(FILE, 'pdf'), /METADEFENDER_NOT_PRIVATE/);
    assert.equal(f.calls.length, 2);
  });

  it('config: off by default; needs its key, never echoes it, and only takes an https address', () => {
    const base = { NODE_ENV: 'test', DATA_ADAPTER: 'memory' };
    assert.equal(createDeps(parseConfig(base)).deps.scanner.kind, 'none');
    const on = { ...base, FILE_SCAN: 'metadefender' };
    assert.throws(() => parseConfig(on), /METADEFENDER_API_KEY/);
    assert.throws(
      () => parseConfig({ ...on, METADEFENDER_API_KEY: 'short-zq7' }),
      (e: unknown) => e instanceof ConfigError && !e.message.includes('short-zq7'),
    );
    assert.throws(() => parseConfig({ ...on, METADEFENDER_API_KEY: KEY, METADEFENDER_URL: 'http://scan.example.test' }), /https/);
    assert.equal(createDeps(parseConfig({ ...on, METADEFENDER_API_KEY: KEY })).deps.scanner.kind, 'metadefender');
  });
});
