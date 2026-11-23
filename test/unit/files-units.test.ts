import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import sharp from 'sharp';
import { LocalDiskStorage, MemoryStorage } from '../../src/adapters/storage/index.ts';
import { MIME, sniffMime } from '../../src/modules/files/purposes.ts';
import { checkFileSignature, signFileUrl } from '../../src/modules/files/signing.ts';
import { processImage } from '../../src/modules/files/image.ts';
import type { StorageProvider } from '../../src/ports/storage.ts';

const KEY = '2026/10/123e4567-e89b-42d3-a456-426614174000.jpg';

for (const [name, make] of [
  ['memory', async () => ({ s: new MemoryStorage() as StorageProvider, done: async () => {} })],
  [
    'local disk',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'mil-up-'));
      return { s: new LocalDiskStorage(dir) as StorageProvider, done: () => rm(dir, { recursive: true, force: true }), dir };
    },
  ],
] as const) {
  describe(`storage contract: ${name}`, () => {
    it('put / get / list / delete', async () => {
      const { s, done } = await make();
      try {
        assert.equal(await s.get(KEY), null);
        await s.put(KEY, Buffer.from('hello'));
        assert.equal((await s.get(KEY))!.toString(), 'hello');
        const list = await s.list();
        assert.deepEqual(
          list.map((o) => [o.key, o.size]),
          [[KEY, 5]],
        );
        assert.ok(list[0]!.modifiedAt instanceof Date);
        await s.delete(KEY);
        await s.delete(KEY);
        assert.equal(await s.get(KEY), null);
        assert.deepEqual(await s.list(), []);
      } finally {
        await done();
      }
    });
    it('refuses keys it did not generate (no path traversal)', async () => {
      const { s, done } = await make();
      try {
        for (const bad of ['../etc/passwd', '2026/10/../../x.jpg', 'a.jpg', '/abs/2026/10/x.jpg'])
          await assert.rejects(s.put(bad, Buffer.from('x')));
      } finally {
        await done();
      }
    });
  });
}

describe('local disk storage', () => {
  it('lists only keys it wrote (ignores tmp and foreign files)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mil-up-'));
    try {
      const s = new LocalDiskStorage(dir);
      await s.put(KEY, Buffer.from('x'));
      await mkdir(join(dir, '2026', '10'), { recursive: true });
      await writeFile(join(dir, '2026', '10', 'notes.txt'), 'x');
      assert.deepEqual(
        (await s.list()).map((o) => o.key),
        [KEY],
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('magic-byte sniffing', () => {
  it('detects allowed types and nothing else', async () => {
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#fff' } })
      .png()
      .toBuffer();
    const jpg = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#fff' } })
      .jpeg()
      .toBuffer();
    const webp = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#fff' } })
      .webp()
      .toBuffer();
    assert.equal(sniffMime(png), MIME.png);
    assert.equal(sniffMime(jpg), MIME.jpeg);
    assert.equal(sniffMime(webp), MIME.webp);
    assert.equal(sniffMime(Buffer.from('%PDF-1.7\n')), MIME.pdf);
    assert.equal(sniffMime(Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(8)])), MIME.mp4);
    assert.equal(
      sniffMime(Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.from('....[Content_Types].xml word/document.xml')])),
      MIME.docx,
    );
    assert.equal(sniffMime(Buffer.from([0x50, 0x4b, 3, 4, 1, 2, 3])), null, 'a plain zip is not a docx');
    assert.equal(sniffMime(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), null);
    assert.equal(sniffMime(Buffer.from('MZ\x90\x00')), null);
    assert.equal(sniffMime(Buffer.alloc(0)), null);
  });
});

describe('image normalisation', () => {
  it('fits within 1200 px, never enlarges, strips EXIF', async () => {
    const big = await sharp({ create: { width: 3000, height: 2000, channels: 3, background: '#c33' } })
      .withExif({ IFD0: { Copyright: 'synthetic', Make: 'TestCam' } })
      .jpeg()
      .toBuffer();
    assert.ok((await sharp(big).metadata()).exif, 'fixture carries EXIF');
    const out = await processImage(big, MIME.jpeg);
    assert.deepEqual([out.width, out.height], [1200, 800]);
    const meta = await sharp(out.data).metadata();
    assert.equal(meta.exif, undefined);
    const small = await sharp({ create: { width: 300, height: 200, channels: 4, background: '#0000' } })
      .png()
      .toBuffer();
    const s = await processImage(small, MIME.png);
    assert.deepEqual([s.width, s.height], [300, 200]);
  });
  it('a corrupt image → 422 INVALID_IMAGE', async () => {
    await assert.rejects(
      processImage(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(50)]), MIME.jpeg),
      (e: { statusCode?: number; code?: string }) => e.code === 'INVALID_IMAGE',
    );
  });
});

describe('signed URLs', () => {
  const secret = 'x'.repeat(32);
  it('accepts a valid signature before expiry; rejects tampering and expiry', () => {
    const sig = signFileUrl(secret, 'f1', 1000);
    assert.equal(checkFileSignature(secret, 'f1', 1000, sig, 999), 'ok');
    assert.equal(checkFileSignature(secret, 'f1', 1000, sig, 1001), 'expired');
    assert.equal(checkFileSignature(secret, 'f1', 2000, sig, 999), 'bad_signature');
    assert.equal(checkFileSignature(secret, 'f2', 1000, sig, 999), 'bad_signature');
    assert.equal(checkFileSignature('y'.repeat(32), 'f1', 1000, sig, 999), 'bad_signature');
    assert.equal(checkFileSignature(secret, 'f1', 1000, 'short', 999), 'bad_signature');
  });
});
