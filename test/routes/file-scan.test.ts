// Uploads go through the malware scanner before anything is stored (Kim, 28 Dec 2026).
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { C } from '../../src/data/collections.ts';
import { FileScanUnavailableError, type FileScanner, type ScanVerdict } from '../../src/ports/file-scan.ts';
import { PERLITA, bearer, buildDemoApp, multipart, signIn } from '../helpers.ts';
import { staff } from '../request-helpers.ts';

describe('malware scan of uploads', () => {
  let app: FastifyInstance;
  let perlita: Record<string, string>;
  let sa: Record<string, string>;
  let photo: Buffer;
  let verdict: ScanVerdict | 'down' = 'clean';
  let seen: { bytes: Buffer; ext: string }[] = [];
  const scanner: FileScanner = {
    kind: 'metadefender',
    scan: async (bytes, ext) => {
      seen.push({ bytes, ext });
      if (verdict === 'down') throw new FileScanUnavailableError('METADEFENDER_LIMIT_REACHED');
      return verdict;
    },
  };
  const upload = (data = photo) => {
    const mp = multipart({ purpose: 'requirement' }, { data, filename: 'maria-santos-id.jpg', contentType: 'image/jpeg' });
    return app.inject({ method: 'POST', url: '/api/v1/files', headers: { ...perlita, ...mp.headers }, payload: mp.payload });
  };
  const stored = async () => [(await app.deps.store.repo(C.files).all()).length, (await app.deps.storage.list()).length];

  before(async () => {
    app = await buildDemoApp({}, { scanner });
    perlita = bearer(await signIn(app, PERLITA));
    sa = bearer(await signIn(app, staff('sa')));
    photo = await sharp({ create: { width: 60, height: 40, channels: 3, background: '#2a6' } })
      .jpeg()
      .toBuffer();
  });
  after(() => app.close());
  beforeEach(() => {
    verdict = 'clean';
    seen = [];
  });

  it('a clean file is stored and says so; the scanner saw the bytes as they were sent, not the name', async () => {
    const res = await upload();
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(res.json().scan_status, 'clean');
    assert.equal(seen.length, 1);
    assert.deepEqual([seen[0]!.bytes.equals(photo), seen[0]!.ext], [true, 'jpg']);
  });

  it('an infected file, one that could not be checked, and a scanner that is down: refused, and nothing is stored', async () => {
    const before = await stored();
    for (const [v, status, code] of [
      ['infected', 422, 'FILE_INFECTED'],
      ['unchecked', 422, 'FILE_NOT_CHECKED'],
      ['down', 503, 'FILE_SCAN_UNAVAILABLE'],
    ] as const) {
      verdict = v;
      const res = await upload();
      assert.deepEqual([res.statusCode, res.json().error.code], [status, code]);
      assert.ok(!res.body.includes('METADEFENDER'));
    }
    assert.deepEqual(await stored(), before);
  });

  it('a file of a type that is not allowed never reaches the scanner', async () => {
    assert.equal((await upload(Buffer.from('MZ not a photo'))).json().error.code, 'FILE_TYPE_NOT_ALLOWED');
    assert.equal(seen.length, 0);
  });

  it('a spreadsheet to import is scanned before it is read', async () => {
    verdict = 'infected';
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/staff/imports/residents/parse',
      headers: sa,
      payload: { filename: 'x.csv', content_base64: Buffer.from('Last name,First name\nPrueba,Ana\n').toString('base64') },
    });
    assert.deepEqual([res.statusCode, res.json().error.code, seen[0]?.ext], [422, 'FILE_INFECTED', 'csv'], res.body);
  });
});
