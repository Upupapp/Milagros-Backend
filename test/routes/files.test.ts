import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { C } from '../../src/data/collections.ts';
import { attachFile } from '../../src/modules/files/service.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { NICANOR, PERLITA, bearer, buildDemoApp, multipart, signIn } from '../helpers.ts';

const staff = (id: string) => `${id}@milagros-admin.test`;
const jpeg = (w = 3000, h = 2000) =>
  sharp({ create: { width: w, height: h, channels: 3, background: '#2a6' } })
    .withExif({ IFD0: { Copyright: 'synthetic' } })
    .jpeg()
    .toBuffer();
const png = (w = 40, h = 20) =>
  sharp({ create: { width: w, height: h, channels: 4, background: '#0000' } })
    .png()
    .toBuffer();

describe('files (Sprint 6)', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00.000Z');
  let perlita: Record<string, string>;
  let nicanor: Record<string, string>;

  async function upload(
    h: Record<string, string>,
    purpose: string | null,
    data: Buffer,
    opts: { inQuery?: boolean; filename?: string; contentType?: string } = {},
  ) {
    const mp = multipart(purpose && !opts.inQuery ? { purpose } : {}, {
      data,
      filename: opts.filename ?? 'x.jpg',
      contentType: opts.contentType ?? 'image/jpeg',
    });
    const url = `/api/v1/files${purpose && opts.inQuery ? `?purpose=${purpose}` : ''}`;
    return app.inject({ method: 'POST', url, headers: { ...h, ...mp.headers }, payload: mp.payload });
  }

  before(async () => {
    app = await buildDemoApp({}, { clock });
    perlita = bearer(await signIn(app, PERLITA));
    nicanor = bearer(await signIn(app, NICANOR));
  });
  after(() => app.close());

  it('uploads an image: downscaled to 1200 px, EXIF stripped, sha256 of the stored bytes, scoped to the barangay', async () => {
    const res = await upload(perlita, 'id_scan', await jpeg());
    assert.equal(res.statusCode, 201, res.body);
    const f = res.json();
    assert.equal(f.mime, 'image/jpeg');
    assert.deepEqual([f.width, f.height], [1200, 800]);
    assert.equal(f.attached, false);
    assert.equal(f.scan_status, 'skipped');
    const row = (await app.deps.store.repo(C.files).get(f.id))!;
    assert.equal(row.barangay, 'Matanglad');
    const bytes = (await app.deps.storage.get(row.key))!;
    assert.equal(createHash('sha256').update(bytes).digest('hex'), f.sha256);
    assert.equal((await sharp(bytes).metadata()).exif, undefined);
  });

  it('purpose may come as ?purpose= (limits the read to that purpose’s size)', async () => {
    const res = await upload(perlita, 'signature', await png(), { inQuery: true, contentType: 'image/png' });
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(res.json().purpose, 'signature');
  });

  it('the type is sniffed from the bytes, not the declared type or name', async () => {
    const asPdf = await upload(perlita, 'requirement', await png(), { filename: 'scan.pdf', contentType: 'application/pdf' });
    assert.equal(asPdf.statusCode, 201);
    assert.equal(asPdf.json().mime, 'image/png');
    const pdf = await upload(perlita, 'requirement', Buffer.from('%PDF-1.4\n1 0 obj <<>> endobj\n%%EOF\n'), {
      filename: 'a.pdf',
      contentType: 'application/pdf',
    });
    assert.equal(pdf.json().mime, 'application/pdf');
    assert.equal(pdf.json().width, null);
  });

  it('wrong mime → 422 FILE_TYPE_NOT_ALLOWED', async () => {
    const pdfAsId = await upload(perlita, 'id_scan', Buffer.from('%PDF-1.4\n'), { filename: 'id.jpg', contentType: 'image/jpeg' });
    assert.equal(pdfAsId.statusCode, 422);
    assert.equal(pdfAsId.json().error.code, 'FILE_TYPE_NOT_ALLOWED');
    const html = await upload(perlita, 'requirement', Buffer.from('<html><script>alert(1)</script></html>'), { contentType: 'image/png' });
    assert.equal(html.statusCode, 422);
  });

  it('oversize → 413 FILE_TOO_LARGE (v1.1.1; purpose in the query or as a field)', async () => {
    const big = Buffer.concat([await png(), Buffer.alloc(1024 * 1024 + 10)]);
    for (const inQuery of [true, false]) {
      const res = await upload(perlita, 'signature', big, { inQuery, contentType: 'image/png' });
      assert.equal(res.statusCode, 413, `inQuery=${inQuery}`);
      assert.equal(res.json().error.code, 'FILE_TOO_LARGE');
    }
  });

  it('a corrupt image → 422 INVALID_IMAGE; validation errors → 400; guest → 401', async () => {
    const corrupt = await upload(perlita, 'selfie', Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100)]));
    assert.equal(corrupt.json().error.code, 'INVALID_IMAGE');
    assert.equal((await upload(perlita, 'nope', await png())).json().error.code, 'UNKNOWN_PURPOSE');
    assert.equal((await upload(perlita, null, await png())).json().error.code, 'UNKNOWN_PURPOSE');
    const notMp = await app.inject({ method: 'POST', url: '/api/v1/files', headers: perlita, payload: { a: 1 } });
    assert.equal(notMp.json().error.code, 'NOT_MULTIPART');
    const noFile = multipart({ purpose: 'selfie' });
    assert.equal(
      (
        await app.inject({ method: 'POST', url: '/api/v1/files', headers: { ...perlita, ...noFile.headers }, payload: noFile.payload })
      ).json().error.code,
      'FILE_MISSING',
    );
    assert.equal((await upload({}, 'selfie', await png())).statusCode, 401);
  });

  it('citizens cannot upload staff content and staff cannot upload citizen ID scans', async () => {
    assert.equal((await upload(perlita, 'banner', await png())).json().error.code, 'PURPOSE_NOT_ALLOWED');
    assert.equal(
      (await upload(bearer(await signIn(app, staff('editor1'))), 'id_scan', await png())).json().error.code,
      'PURPOSE_NOT_ALLOWED',
    );
  });

  it('a citizen cannot fetch another citizen’s file (metadata or URL)', async () => {
    const f = (await upload(perlita, 'selfie', await jpeg(200, 200))).json();
    assert.equal((await app.inject({ method: 'GET', url: `/api/v1/files/${f.id}`, headers: perlita })).statusCode, 200);
    for (const url of [`/api/v1/files/${f.id}`, `/api/v1/files/${f.id}/url`]) {
      const res = await app.inject({ method: 'GET', url, headers: nicanor });
      assert.equal(res.statusCode, 403);
      assert.equal(res.json().error.code, 'FILE_FORBIDDEN');
    }
  });

  it('signed URL: works without a token; tampered or expired → 403', async () => {
    const f = (await upload(perlita, 'profile_photo', await jpeg(300, 300))).json();
    const signed = (await app.inject({ method: 'GET', url: `/api/v1/files/${f.id}/url`, headers: perlita })).json();
    assert.match(signed.url, /^http:\/\/localhost(:\d+)?\/api\/v1\/files\//);
    const raw = await app.inject({ method: 'GET', url: signed.path });
    assert.equal(raw.statusCode, 200);
    assert.equal(raw.headers['content-type'], 'image/jpeg');
    assert.equal(raw.headers['x-content-type-options'], 'nosniff');
    assert.equal(createHash('sha256').update(raw.rawPayload).digest('hex'), f.sha256);
    const u = new URL(signed.url);
    const exp = Number(u.searchParams.get('exp'));
    const sig = u.searchParams.get('sig')!;
    const tamperedSig = await app.inject({ method: 'GET', url: `/api/v1/files/${f.id}/raw?exp=${exp}&sig=${sig.slice(0, -2)}xx` });
    assert.equal(tamperedSig.statusCode, 403);
    assert.equal(tamperedSig.json().error.code, 'BAD_SIGNATURE');
    const longer = await app.inject({ method: 'GET', url: `/api/v1/files/${f.id}/raw?exp=${exp + 3600}&sig=${sig}` });
    assert.equal(longer.json().error.code, 'BAD_SIGNATURE', 'extending exp breaks the signature');
    const other = (await upload(perlita, 'profile_photo', await jpeg(100, 100))).json();
    assert.equal(
      (await app.inject({ method: 'GET', url: `/api/v1/files/${other.id}/raw?exp=${exp}&sig=${sig}` })).json().error.code,
      'BAD_SIGNATURE',
    );
    clock.advance(301_000);
    const expired = await app.inject({ method: 'GET', url: signed.path });
    assert.equal(expired.statusCode, 403);
    assert.equal(expired.json().error.code, 'URL_EXPIRED');
  });

  it('staff read resident files only within their scope and tabs', async () => {
    perlita = bearer(await signIn(app, PERLITA));
    const f = (await upload(perlita, 'id_scan', await jpeg(200, 200))).json(); // Perlita lives in Matanglad
    const get = async (id: string) =>
      (await app.inject({ method: 'GET', url: `/api/v1/files/${f.id}/url`, headers: bearer(await signIn(app, staff(id))) })).statusCode;
    assert.equal(await get('sa'), 200);
    assert.equal(await get('viewer'), 200, 'LGU-wide residents View');
    assert.equal(await get('tawad1'), 403, 'Tawad only');
    assert.equal(await get('editor1'), 403, 'no Residents tab');
    const sa = bearer(await signIn(app, staff('sa')));
    const asTawad = await app.inject({ method: 'GET', url: `/api/v1/files/${f.id}`, headers: { ...sa, 'x-view-as': 'tawad1' } });
    assert.equal(asTawad.statusCode, 403, 'view-as applies the viewed person’s scope');
  });

  it('public app content (banner) is readable by residents once live; before that only staff and the uploader (v1.1.3)', async () => {
    const ed = bearer(await signIn(app, staff('editor1')));
    const b = await upload(ed, 'banner', await jpeg(2400, 1350));
    assert.equal(b.statusCode, 201, b.body);
    assert.deepEqual([b.json().width, b.json().height], [1200, 675]);
    assert.equal(
      (await app.inject({ method: 'GET', url: `/api/v1/files/${b.json().id}/url`, headers: nicanor })).statusCode,
      403,
      'not live yet',
    );
    assert.equal(
      (await app.inject({ method: 'GET', url: `/api/v1/files/${b.json().id}/url`, headers: ed })).statusCode,
      200,
      'the uploader',
    );
    // Live pictures stay public: see test/routes/v113-a4.test.ts (item 7).
  });

  it('owner can delete an unattached upload; others cannot; attached files cannot be deleted', async () => {
    const f = (await upload(perlita, 'selfie', await jpeg(100, 100))).json();
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/v1/files/${f.id}`, headers: nicanor })).statusCode, 403);
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/v1/files/${f.id}`, headers: perlita })).statusCode, 204);
    assert.equal((await app.inject({ method: 'GET', url: `/api/v1/files/${f.id}`, headers: perlita })).statusCode, 404);
    const g = (await upload(perlita, 'selfie', await jpeg(100, 100))).json();
    await app.deps.store.run((tx) => attachFile(tx, g.id, { entity: 'test', entity_id: 't1' }, { purposes: ['selfie'] }));
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/v1/files/${g.id}`, headers: perlita })).json().error.code, 'FILE_IN_USE');
  });

  it('attachFile checks owner, purpose and single use', async () => {
    const f = (await upload(perlita, 'selfie', await jpeg(100, 100))).json();
    const user = (await app.deps.store.repo(C.files).get(f.id))!.owner_user_id;
    const run = (fn: Parameters<typeof app.deps.store.run>[0]) => app.deps.store.run(fn);
    await assert.rejects(
      run((tx) => attachFile(tx, f.id, { entity: 'x', entity_id: '1' }, { purposes: ['id_scan'] })),
      /Expected a id_scan/,
    );
    await assert.rejects(
      run((tx) => attachFile(tx, f.id, { entity: 'x', entity_id: '1' }, { purposes: ['selfie'], ownerUserId: 'someone' })),
      /not yours/,
    );
    await run((tx) => attachFile(tx, f.id, { entity: 'x', entity_id: '1' }, { purposes: ['selfie'], ownerUserId: user }));
    await run((tx) => attachFile(tx, f.id, { entity: 'x', entity_id: '1' }, { purposes: ['selfie'] }));
    await assert.rejects(
      run((tx) => attachFile(tx, f.id, { entity: 'x', entity_id: '2' }, { purposes: ['selfie'] })),
      /already attached/,
    );
  });

  it('orphan cleanup removes unattached uploads after FILES_ORPHAN_HOURS and stray objects; keeps attached ones', async () => {
    const orphan = (await upload(perlita, 'selfie', await jpeg(100, 100))).json();
    const kept = (await upload(perlita, 'selfie', await jpeg(100, 100))).json();
    await app.deps.store.run((tx) => attachFile(tx, kept.id, { entity: 'x', entity_id: 'keep' }, { purposes: ['selfie'] }));
    const strayKey = '2026/10/00000000-0000-4000-8000-00000000abcd.jpg';
    await app.deps.storage.put(strayKey, Buffer.from('stray'));
    const first = (await app.inject({ method: 'POST', url: '/api/v1/dev/files/cleanup' })).json();
    assert.equal(first.orphans, 0);
    assert.ok((await app.deps.store.repo(C.files).get(orphan.id))!.deleted_at === null, 'young orphans stay');
    clock.advance(25 * 3600_000);
    const res = (await app.inject({ method: 'POST', url: '/api/v1/dev/files/cleanup' })).json();
    assert.ok(res.orphans >= 1);
    assert.ok(res.strays >= 1);
    const o = (await app.deps.store.repo(C.files).get(orphan.id))!;
    assert.ok(o.deleted_at);
    assert.equal(await app.deps.storage.get(o.key), null);
    const k = (await app.deps.store.repo(C.files).get(kept.id))!;
    assert.equal(k.deleted_at, null);
    assert.ok(await app.deps.storage.get(k.key));
    assert.equal(await app.deps.storage.get(strayKey), null);
  });
});

describe('files on the local disk adapter', () => {
  it('stores under UPLOADS_DIR and serves it back', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mil-uploads-'));
    const app = await buildDemoApp({ STORAGE: 'local', UPLOADS_DIR: dir });
    try {
      const h = bearer(await signIn(app, PERLITA));
      const mp = multipart({ purpose: 'selfie' }, { data: await png(), contentType: 'image/png', filename: 's.png' });
      const f = (await app.inject({ method: 'POST', url: '/api/v1/files', headers: { ...h, ...mp.headers }, payload: mp.payload })).json();
      const row = (await app.deps.store.repo(C.files).get(f.id))!;
      assert.ok(existsSync(join(dir, row.key)));
      const signed = (await app.inject({ method: 'GET', url: `/api/v1/files/${f.id}/url`, headers: h })).json();
      assert.equal((await app.inject({ method: 'GET', url: signed.path })).statusCode, 200);
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
