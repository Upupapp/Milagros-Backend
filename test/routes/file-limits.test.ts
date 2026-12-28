// The per-type limits at POST /files: refused with the type's own limit, before the picture or video is opened.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { bearer, buildDemoApp, multipart, signIn } from '../helpers.ts';
import { staff, type H } from '../request-helpers.ts';

const MB = 1024 * 1024;
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom0000isommp42')]);
const PDF = Buffer.from('%PDF-1.4\n');

describe('file size limits by type', () => {
  let app: FastifyInstance;
  let sa: H;
  const send = (head: Buffer, size: number, name: string) => {
    const mp = multipart({}, { data: Buffer.concat([head, Buffer.alloc(size - head.length)]), filename: name });
    return app.inject({ method: 'POST', url: '/api/v1/files?purpose=post_media', headers: { ...sa, ...mp.headers }, payload: mp.payload });
  };
  before(async () => {
    app = await buildDemoApp();
    sa = bearer(await signIn(app, staff('sa')));
  });
  after(() => app.close());

  it('Balita: a picture over 10 MB and a video over 25 MB are refused; a video of 25 MB and a PDF of 30 MB are taken', async () => {
    for (const [head, size, max, word] of [
      [JPEG, 10 * MB + 1, 10, 'file'],
      [MP4, 25 * MB + 1, 25, 'video'],
      [PDF, 50 * MB + 1, 50, 'file'],
    ] as const) {
      const res = await send(head, size, 'TEST');
      assert.equal(res.statusCode, 413, res.body.slice(0, 200));
      const { error } = res.json();
      assert.deepEqual(
        [error.code, error.details.max_bytes, error.message],
        ['FILE_TOO_LARGE', max * MB, `A post_media ${word} can be at most ${max} MB`],
      );
    }
    for (const [head, size] of [
      [MP4, 25 * MB],
      [PDF, 30 * MB],
    ] as const) {
      const res = await send(head, size, 'TEST');
      assert.equal(res.statusCode, 201, res.body.slice(0, 200));
    }
  });
});
