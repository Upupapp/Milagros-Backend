// Kim, 26 Dec 2026: many replies per comment, the LGU's own comments, replies in the counts, shares, and videos and
// documents on a post. Synthetic residents and sample staff only.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { PDFDocument } from 'pdf-lib';
import { C } from '../../src/data/collections.ts';
import { AppError } from '../../src/lib/errors.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { PERLITA, bearer, buildDemoApp, multipart, signIn } from '../helpers.ts';
import { caller, staff, uploadAs, type H } from '../request-helpers.ts';

describe('Balita: replies, LGU comments, shares and attachments', () => {
  let app: FastifyInstance;
  let draw: () => Promise<Buffer | null> = async () => null;
  let drawn = 0;
  const clock = new ManualClock('2026-12-26T01:00:00.000Z');
  let call: ReturnType<typeof caller>;
  let editor: H, viewer: H, perlita: H;
  let postId = '';
  const ok = async (method: string, url: string, h: H, body?: unknown) => {
    clock.advance(1000);
    const r = await call(method, url, h, body);
    assert.ok(r.statusCode < 300, `${method} ${url}: ${r.statusCode} ${r.body}`);
    return r.json();
  };
  const refused = async (method: string, url: string, h: H, body?: unknown) => {
    const r = await call(method, url, h, body);
    return [r.statusCode, r.json().error.code];
  };
  const comment = async (body = 'TEST question') => (await ok('POST', `/posts/${postId}/comments`, perlita, { body })).id as string;
  const inApp = async (id: string) =>
    (await ok('GET', `/posts/${postId}/comments`, perlita)).items.find((c: { id: string }) => c.id === id);
  const counts = async () => [
    (await ok('GET', `/posts/${postId}`, perlita)).commentTotal,
    (await ok('GET', `/staff/posts/${postId}`, editor)).comment_count,
  ];
  const upload = async (data: Buffer, filename: string, contentType: string) => {
    const mp = multipart({ purpose: 'post_media' }, { data, filename, contentType });
    const r = await app.inject({ method: 'POST', url: '/api/v1/files', headers: { ...editor, ...mp.headers }, payload: mp.payload });
    assert.equal(r.statusCode, 201, r.body);
    return r.json().id as string;
  };

  before(async () => {
    const media = {
      inspectMp4: async () => ({ width: 1, height: 1, duration_ms: 1 }),
      posterOfMp4: () => (drawn++, draw()),
    };
    app = await buildDemoApp({}, { clock, media });
    call = caller(app);
    editor = bearer(await signIn(app, staff('mio1')));
    viewer = bearer(await signIn(app, staff('viewer')));
    perlita = bearer(await signIn(app, PERLITA));
    const p = await ok('POST', '/staff/posts', editor, { kind: 'Abiso', title: 'TEST post', body: 'TEST body' });
    await ok('POST', `/staff/posts/${p.id}/publish`, editor);
    postId = p.id;
  });
  after(() => app.close());

  it('takes several replies, oldest first; each can be edited or removed alone, and all of them count', async () => {
    const id = await comment();
    const base = `/staff/comments/${id}/replies`;
    const one = await ok('POST', base, editor, { body: ' TEST one ', expected_version: 1 });
    const two = await ok('POST', base, editor, { body: 'TEST two', expected_version: one.version });
    const three = await ok('POST', base, editor, { body: 'TEST two', expected_version: two.version });
    assert.deepEqual(
      three.replies.map((r: { body: string }) => r.body),
      ['TEST one', 'TEST two', 'TEST two'],
    );
    assert.deepEqual(await counts(), [4, 4], 'one comment and three replies');
    const [, second, third] = three.replies;
    const edited = await ok('PUT', `${base}/${second.id}`, editor, { body: 'TEST two, corrected', expected_version: three.version });
    assert.ok(edited.replies[1].edited_by);
    const left = await ok('DELETE', `${base}/${third.id}?expected_version=${edited.version}`, editor);
    const seen = await inApp(id);
    assert.deepEqual(
      seen.replies.map((r: { body: string }) => r.body),
      ['TEST one', 'TEST two, corrected'],
    );
    assert.deepEqual(seen.reply, seen.replies[0], 'an older app reads the first');
    assert.ok(!JSON.stringify(seen).includes(left.replies[0].by), 'no staff name goes to the app');
    assert.deepEqual(await counts(), [3, 3]);
    assert.deepEqual(await refused('POST', base, editor, { body: 'TEST late', expected_version: 1 }), [409, 'VERSION_CONFLICT']);
    assert.deepEqual(await refused('DELETE', `${base}/nope?expected_version=${left.version}`, editor), [404, 'NOT_FOUND']);
    assert.equal((await refused('POST', base, viewer, { body: 'TEST', expected_version: left.version }))[0], 403);
    // A hidden comment takes its replies out of the counts too.
    await ok('POST', `/staff/comments/${id}/moderate`, editor, { action: 'hide', reason: 'TEST reason' });
    assert.deepEqual(await counts(), [0, 0]);
    assert.deepEqual((await inApp(id)).replies, []);
  });

  it('tells the resident of each new reply', async () => {
    const id = await comment();
    const a = await ok('POST', `/staff/comments/${id}/replies`, editor, { body: 'TEST first', expected_version: 1 });
    await ok('POST', `/staff/comments/${id}/replies`, editor, { body: 'TEST second', expected_version: a.version });
    await app.deps.background.drain();
    const mine = (await ok('GET', '/citizen/notifications?limit=100', perlita)).items.filter(
      (n: { kind: string; data: { comment_id?: string } }) => n.kind === 'post.comment_replied' && n.data.comment_id === id,
    );
    assert.equal(mine.length, 2);
  });

  it('a reply from before many replies is still there, and a new one goes after it', async () => {
    const id = await comment();
    await ok('PUT', `/staff/comments/${id}/reply`, editor, { body: 'TEST old', expected_version: 1 });
    const row = (await app.deps.store.repo(C.postComments).get(id))!;
    const { replies: _gone, ...older } = row;
    await app.deps.store.run(async (tx) => {
      await tx.repo(C.postComments).delete(id);
      await tx.repo(C.postComments).insert(older);
    });
    const now = (await ok('GET', `/staff/comments?post_id=${postId}`, editor)).items.find((c: { id: string }) => c.id === id);
    assert.equal(now.replies.length, 1);
    const more = await ok('POST', `/staff/comments/${id}/replies`, editor, { body: 'TEST new', expected_version: now.version });
    assert.deepEqual(
      more.replies.map((r: { body: string }) => r.body),
      ['TEST old', 'TEST new'],
    );
  });

  it('the LGU comments on its post more than once; residents read the source, and only its own can be changed', async () => {
    const [was] = await counts();
    const a = await ok('POST', `/staff/posts/${postId}/comments`, editor, { body: 'TEST reminder' });
    const b = await ok('POST', `/staff/posts/${postId}/comments`, editor, { body: 'TEST reminder two' });
    assert.deepEqual(await counts(), [was + 2, was + 2]);
    const seen = await inApp(a.id);
    const post = await ok('GET', `/posts/${postId}`, perlita);
    assert.deepEqual([seen.official, seen.author, seen.mine], [true, post.official, false]);
    assert.ok(!JSON.stringify(seen).includes(a.author));
    const edited = await ok('PUT', `/staff/comments/${a.id}`, editor, { body: 'TEST reminder, new time', expected_version: a.version });
    assert.ok(edited.edited_by);
    await ok('DELETE', `/staff/comments/${b.id}?expected_version=${b.version}`, editor);
    assert.deepEqual(await counts(), [was + 1, was + 1]);
    const theirs = await comment();
    assert.deepEqual(await refused('PUT', `/staff/comments/${theirs}`, editor, { body: 'TEST', expected_version: 1 }), [
      409,
      'NOT_LGU_COMMENT',
    ]);
    assert.deepEqual(await refused('DELETE', `/staff/comments/${theirs}?expected_version=1`, editor), [409, 'NOT_LGU_COMMENT']);
    assert.equal((await refused('POST', `/staff/posts/${postId}/comments`, viewer, { body: 'TEST' }))[0], 403);
  });

  it('counts a share by a signed-in resident', async () => {
    assert.equal((await ok('POST', `/posts/${postId}/share`, perlita)).shares, 1);
    clock.advance(86_400_000);
    perlita = bearer(await signIn(app, PERLITA));
    editor = bearer(await signIn(app, staff('mio1')));
    assert.equal((await ok('POST', `/posts/${postId}/share`, perlita)).shares, 2);
    assert.equal((await ok('GET', `/posts/${postId}`, perlita)).shares, 2);
    const row = await ok('GET', `/staff/posts/${postId}`, editor);
    assert.deepEqual([row.share_count, row.view_count], [2, 0], 'a share is not a view');
    assert.equal((await refused('POST', `/posts/${postId}/share`, {}))[0], 401);
  });

  it('a post carries a photo, a video and a document; the document is never sent as a photo', async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage();
    const doc = await upload(Buffer.from(await pdf.save()), 'TEST schedule.pdf', 'application/pdf');
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom0000isommp42'), Buffer.alloc(100, 7)]);
    const video = await upload(mp4, 'TEST.mp4', 'video/mp4');
    const photo = await uploadAs(app, editor, 'post_media');
    const p = await ok('POST', '/staff/posts', editor, {
      title: 'TEST files',
      body: 'TEST body',
      media: [{ file_id: doc }, { file_id: photo }, { file_id: video }],
    });
    assert.deepEqual(
      p.media.map((m: { type: string }) => m.type),
      ['document', 'image', 'video'],
    );
    assert.equal(p.media[0].name, 'TEST schedule.pdf');
    assert.equal((await call('GET', `/public-files/${doc}`, {})).statusCode, 404, 'a draft is not public');
    await ok('POST', `/staff/posts/${p.id}/publish`, editor);
    const seen = await ok('GET', `/posts/${p.id}`, {});
    assert.deepEqual([seen.media.type, seen.gallery.length], ['image', 2]);
    assert.deepEqual([seen.documents.length, seen.documents[0].name], [1, 'TEST schedule.pdf']);
    assert.ok(seen.documents[0].size > 0);
    const file = await call('GET', `/public-files/${doc}`, {});
    assert.match(String(file.headers['content-disposition']), /^inline; filename\*=UTF-8''TEST%20schedule\.pdf$/);
    const part = await call('GET', `/public-files/${video}`, { range: 'bytes=4-7' });
    assert.deepEqual([part.statusCode, part.body, part.headers['content-range']], [206, 'ftyp', `bytes 4-7/${mp4.length}`]);
    assert.equal((await call('GET', `/public-files/${video}`, { range: 'bytes=-10' })).rawPayload.length, 10);
    assert.equal((await call('GET', `/public-files/${video}`, { range: `bytes=${mp4.length}-` })).statusCode, 416);
    assert.equal((await call('GET', `/public-files/${video}`, {})).rawPayload.length, mp4.length);

    // A video comes with a picture of itself; a photo and a document do not.
    const path = `/api/v1/public-files/${video}/poster`;
    assert.deepEqual(
      seen.gallery.map((g: { poster?: string }) => g.poster),
      [undefined, path],
    );
    assert.equal((await call('GET', `/public-files/${photo}/poster`, {})).statusCode, 404);
    const get = () => call('GET', `/public-files/${video}/poster`, {});
    draw = async () => {
      throw new AppError(503, 'MEDIA_DECODER_UNAVAILABLE', 'TEST');
    };
    assert.equal((await get()).statusCode, 503);
    draw = async () => Buffer.from('TEST jpeg');
    const two = await Promise.all([get(), get()]);
    for (const r of two) assert.deepEqual([r.statusCode, r.headers['content-type'], r.body], [200, 'image/jpeg', 'TEST jpeg']);
    assert.equal(drawn, 2, 'made once, and tried again only after the tool was missing');
    await ok('POST', `/staff/posts/${p.id}/archive`, editor);
    assert.equal((await get()).statusCode, 404, 'a post taken down takes its picture along');
  });
});
