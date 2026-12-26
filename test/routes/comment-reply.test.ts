// B14 (26 Dec 2026): the LGU's one reply to a Balita comment. Synthetic residents and sample staff only.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { unzip } from '../../src/lib/zip.ts';
import { pdfTextOf, workbookText } from '../file-text.ts';
import { NICANOR, PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

const textOf = {
  xlsx: workbookText,
  pdf: pdfTextOf,
  docx: (b: Buffer) => [...unzip(b)].map(([, xml]) => xml.toString('utf8').replace(/<[^>]+>/g, ' ')).join(' '),
};

describe('B14 replies to comments', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-12-26T01:00:00.000Z');
  let call: ReturnType<typeof caller>;
  let editor: H, viewer: H, sa: H, perlita: H, nicanor: H;
  let postId = '';
  const store = () => app.deps.store;
  const ok = async (method: string, url: string, h: H, body?: unknown) => {
    clock.advance(1000);
    const r = await call(method, url, h, body);
    assert.ok(r.statusCode < 300, `${method} ${url}: ${r.statusCode} ${r.body}`);
    return r.json();
  };
  const refused = async (method: string, url: string, h: H, body?: unknown) => {
    const r = await call(method, url, h, body);
    return [r.statusCode, r.json().error.code, r.json().error.message, r.json().error.details];
  };
  const comment = async (h = perlita, body = 'TEST question') => (await ok('POST', `/posts/${postId}/comments`, h, { body })).id as string;
  const staffRow = async (id: string) =>
    (await ok('GET', `/staff/comments?post_id=${postId}`, editor)).items.find((c: { id: string }) => c.id === id);
  const reply = async (id: string, body: string, h = editor) =>
    ok('PUT', `/staff/comments/${id}/reply`, h, { body, expected_version: (await staffRow(id)).version });
  const inApp = async (id: string) =>
    (await ok('GET', `/posts/${postId}/comments`, perlita)).items.find((c: { id: string }) => c.id === id);
  const notices = async (h: H) => {
    await app.deps.background.drain();
    return (await ok('GET', '/citizen/notifications?limit=100', h)).items.filter(
      (n: { kind: string }) => n.kind === 'post.comment_replied',
    );
  };
  const audits = async (id: string) =>
    (await store().repo(C.auditLog).all({ entity_id: id }))
      .filter((a) => a.action.startsWith('comment.reply'))
      .map((a) => [a.action, (a.before as { reply: unknown }).reply, (a.after as { reply: unknown }).reply]);

  before(async () => {
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    editor = bearer(await signIn(app, staff('mio1')));
    viewer = bearer(await signIn(app, staff('viewer')));
    perlita = bearer(await signIn(app, PERLITA));
    nicanor = bearer(await signIn(app, NICANOR));
    const p = await ok('POST', '/staff/posts', editor, { kind: 'Abiso', title: 'TEST post', body: 'TEST body for replies' });
    await ok('POST', `/staff/posts/${p.id}/publish`, editor);
    postId = p.id;
  });
  after(() => app.close());

  it('writes, edits and removes the one reply; residents see the post source and the time, never a staff name', async () => {
    const id = await comment();
    assert.equal((await inApp(id)).reply, null);
    assert.equal((await staffRow(id)).reply, null);
    const first = await reply(id, '  TEST answer  ');
    assert.equal(first.reply.body, 'TEST answer', 'trimmed');
    assert.deepEqual([first.reply.edited_by, first.reply.edited_at], [null, null]);
    const post = await ok('GET', `/posts/${postId}`, perlita);
    assert.deepEqual((await inApp(id)).reply, { author: post.official, body: 'TEST answer', time: first.reply.at });
    assert.deepEqual(post.comments.find((c: { id: string }) => c.id === id).reply, (await inApp(id)).reply);
    assert.equal(post.commentTotal, 2, 'a reply counts as a comment (Kim, 26 Dec 2026)');
    const edited = await reply(id, 'TEST answer, corrected', sa);
    assert.deepEqual([edited.reply.by, edited.reply.at], [first.reply.by, first.reply.at]);
    assert.ok(edited.reply.edited_by && edited.reply.edited_at);
    const seen = JSON.stringify([await inApp(id), await ok('GET', `/posts/${postId}`, perlita)]);
    assert.ok(!seen.includes(edited.reply.by) && !seen.includes('edited'), 'no staff name or edit mark goes to the app');
    assert.equal((await inApp(id)).reply.time, first.reply.at);
    const removed = await ok('DELETE', `/staff/comments/${id}/reply?expected_version=${edited.version}`, editor);
    assert.equal(removed.reply, null);
    assert.equal((await inApp(id)).reply, null);
    assert.equal((await inApp(id)).body, 'TEST question', 'the comment stays');
    assert.deepEqual(await audits(id), [
      ['comment.reply', null, 'TEST answer'],
      ['comment.reply_update', 'TEST answer', 'TEST answer, corrected'],
      ['comment.reply_remove', 'TEST answer, corrected', null],
    ]);
  });

  it('tells the author of the comment once, also with Balita alerts off: not on an edit, nor when written again', async () => {
    await ok('PUT', '/citizen/notification-preferences', nicanor, { channels: { balita: false } });
    const id = await comment(nicanor);
    await reply(id, 'x'.repeat(200));
    const [n, ...more] = await notices(nicanor);
    assert.equal(more.length, 0);
    assert.equal(n.title, 'The LGU replied to your comment');
    assert.equal(n.body, `TEST post: ${'x'.repeat(119)}…`);
    assert.equal(n.deep_link, `milagros://balita/${postId}`);
    assert.deepEqual([n.data.post_id, n.data.comment_id, n.channel], [postId, id, 'balita']);
    await reply(id, 'TEST edited');
    await ok('DELETE', `/staff/comments/${id}/reply?expected_version=${(await staffRow(id)).version}`, editor);
    await reply(id, 'TEST again');
    assert.equal((await notices(nicanor)).length, 1);
  });

  it('nobody is told when the account of the author is closed', async () => {
    const id = await comment();
    const user = (await store().repo(C.postComments).get(id))!.user_id;
    const other = await store().repo(C.users).insert({
      auth_uid: 'test-closed',
      kind: 'citizen',
      email: null,
      mobile: null,
      display_name: 'TEST closed',
      person_id: null,
      disabled_at: clock.now().toISOString(),
      token_version: 1,
      demo: false,
    });
    assert.notEqual(user, other.id);
    await store().repo(C.postComments).update(id, { user_id: other.id });
    await reply(id, 'TEST answer');
    await app.deps.background.drain();
    assert.equal((await store().repo(C.notifications).all({ user_id: other.id })).length, 0);
  });

  it('the same text again changes nothing; a stale version is refused', async () => {
    const id = await comment();
    const r = await reply(id, 'TEST answer');
    const again = await reply(id, ' TEST answer ');
    assert.equal(again.version, r.version);
    assert.equal((await audits(id)).length, 1);
    const [status, code, , details] = await refused('PUT', `/staff/comments/${id}/reply`, editor, {
      body: 'TEST late',
      expected_version: 1,
    });
    assert.deepEqual([status, code, details.expected, details.actual], [409, 'VERSION_CONFLICT', 1, r.version]);
    // Hiding the comment moves it too, so two people on one comment never overwrite each other.
    await ok('POST', `/staff/comments/${id}/moderate`, editor, { action: 'hide', reason: 'TEST reason' });
    assert.equal(
      (await refused('PUT', `/staff/comments/${id}/reply`, editor, { body: 'TEST', expected_version: r.version }))[1],
      'VERSION_CONFLICT',
    );
  });

  it('a hidden comment keeps its reply out of the app and cannot be answered, but the reply can be removed; restoring brings it back', async () => {
    const id = await comment();
    await reply(id, 'TEST kept answer');
    const hidden = await ok('POST', `/staff/comments/${id}/moderate`, editor, { action: 'hide', reason: 'TEST reason' });
    assert.equal(hidden.reply.body, 'TEST kept answer');
    assert.deepEqual([(await inApp(id)).hidden, (await inApp(id)).reply], [true, null]);
    assert.ok(!JSON.stringify(await ok('GET', `/posts/${postId}`, {})).includes('TEST kept answer'));
    assert.deepEqual(
      (await refused('PUT', `/staff/comments/${id}/reply`, editor, { body: 'TEST new', expected_version: hidden.version })).slice(0, 3),
      [409, 'COMMENT_HIDDEN', 'Restore the comment before you reply.'],
    );
    const back = await ok('POST', `/staff/comments/${id}/moderate`, editor, { action: 'restore' });
    assert.equal((await inApp(id)).reply.body, 'TEST kept answer');
    const again = await ok('POST', `/staff/comments/${id}/moderate`, editor, { action: 'hide', reason: 'TEST reason' });
    assert.ok(again.version > back.version);
    assert.equal((await ok('DELETE', `/staff/comments/${id}/reply?expected_version=${again.version}`, editor)).reply, null);
    assert.equal((await refused('DELETE', `/staff/comments/${id}/reply?expected_version=${again.version + 1}`, editor))[1], 'NO_REPLY');
  });

  it('needs Publish on Balita posts, a text of 1 to 1000 characters and the version', async () => {
    const id = await comment();
    const body = { body: 'TEST', expected_version: 1 };
    const url = `/staff/comments/${id}/reply`;
    assert.equal((await refused('PUT', url, viewer, body))[0], 403);
    assert.equal((await refused('DELETE', `${url}?expected_version=1`, viewer))[0], 403);
    assert.equal((await refused('PUT', url, perlita, body))[0], 403);
    assert.equal((await refused('PUT', url, {}, body))[0], 401);
    for (const bad of [{ ...body, body: '   ' }, { ...body, body: 'x'.repeat(1001) }, { body: 'TEST' }])
      assert.deepEqual((await refused('PUT', url, editor, bad)).slice(0, 2), [400, 'VALIDATION_FAILED']);
    assert.equal((await refused('DELETE', url, editor))[0], 400);
    assert.equal((await refused('PUT', '/staff/comments/nope/reply', editor, body))[0], 404);
  });

  it('the export has the reply beside its comment and the number answered; the data copy of a resident has no staff name', async () => {
    const id = await comment(perlita, 'TEST for the file');
    const r = await reply(id, 'TEST printed answer');
    for (const format of ['xlsx', 'docx', 'pdf'] as const) {
      const res = await call('POST', '/staff/balita/export', editor, { format, period: 7 });
      assert.equal(res.statusCode, 200, res.body);
      const words = textOf[format](res.rawPayload).replace(/\s+/g, ' ');
      assert.match(words, /Comments answered/, format);
      assert.match(words, /TEST printed answer/, format);
      assert.match(words, format === 'pdf' ? /LGU reply: TEST/ : /LGU reply/, format);
    }
    const { collectResidentData } = await import('../../src/modules/support/service.ts');
    const c = (await store().repo(C.postComments).get(id))!;
    const account = (await store().repo(C.residentAccounts).findOne({ user_id: c.user_id }))!;
    const copy = await store().run((tx) => collectResidentData(tx, c.user_id, account.id, clock.now()));
    const mine = (copy['community.json'].comments as Array<{ id: string; reply: unknown }>).find((x) => x.id === id)!;
    assert.deepEqual(mine.reply, { body: 'TEST printed answer', at: r.reply.at });
  });

  it('a post taken out of the app: no new reply, but one can be removed; deleting a comment takes its reply along', async () => {
    const id = await comment();
    const own = await comment();
    await reply(own, 'TEST gone with the comment');
    await ok('DELETE', `/posts/${postId}/comments/${own}`, perlita);
    assert.equal(await store().repo(C.postComments).get(own), null);
    const r = await reply(id, 'TEST answer');
    await ok('POST', `/staff/posts/${postId}/archive`, editor);
    assert.deepEqual(
      (await refused('PUT', `/staff/comments/${id}/reply`, editor, { body: 'TEST new', expected_version: r.version })).slice(0, 3),
      [409, 'POST_NOT_PUBLISHED', 'This post is not in the app, so its comments cannot be answered.'],
    );
    assert.equal((await ok('DELETE', `/staff/comments/${id}/reply?expected_version=${r.version}`, editor)).reply, null);
  });
});
