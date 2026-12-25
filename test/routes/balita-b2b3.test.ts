// Balita redesign BL-23, BL-25, BL-33, BL-34, BL-30 (API-BALITA.md §5–§9). Synthetic posts and demo residents only.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { readZip } from '../../src/lib/zip.ts';
import { balitaNotice, publishDuePosts } from '../../src/modules/content/service.ts';
import { pdfTextOf } from '../file-text.ts';
import { PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

describe('Balita BL-23, BL-25, BL-33, BL-34, BL-30', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  const clock = new ManualClock('2026-11-11T02:00:00.000Z');
  let editor: H, writer: H, perlita: H, viewer: H;
  let perlitaBarangay = '';
  const resign = async () => {
    // BE-13: the Publish holder is the Information office head (mio1); the sample editor1 holds no Publish since portal FE-21.
    editor = bearer(await signIn(app, staff('mio1')));
    viewer = bearer(await signIn(app, staff('viewer')));
    perlita = bearer(await signIn(app, PERLITA));
    writer = bearer(await signIn(app, staff('mswdo2')));
  };
  const draft = async (extra: Record<string, unknown> = {}) => {
    const r = await call('POST', '/staff/posts', editor, {
      title: 'Synthetic Balita post',
      body: 'Synthetic text for the Balita tests, long enough to cut at ninety characters for the notification body line.',
      ...extra,
    });
    assert.equal(r.statusCode, 201, r.body);
    return r.json() as { id: string; version: number; allow_comments: boolean; scheduled_at: string | null };
  };

  before(async () => {
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    const sa = bearer(await signIn(app, staff('sa')));
    const cur = (await call('GET', '/staff/users/mswdo2', sa)).json().person;
    assert.equal(
      (
        await call('PUT', '/staff/users/mswdo2/grants', sa, {
          tabs: { ...cur.tabs, balita: { subs: ['balita-posts'], items: { 'Balita posts': ['View', 'Write'] } } },
        })
      ).statusCode,
      200,
    );
    await resign();
    perlitaBarangay = (await app.deps.store.repo(C.residentAccounts).all()).find((a) => a.email === PERLITA)!.barangay;
  });
  after(() => app.close());

  it('BL-23: comments off answers 409 COMMENTS_OFF; earlier comments stay readable; the app sees commentsAllowed', async () => {
    const p = await draft();
    assert.equal(p.allow_comments, true);
    assert.equal((await call('POST', `/staff/posts/${p.id}/publish`, editor)).statusCode, 200);
    assert.equal((await call('POST', `/posts/${p.id}/comments`, perlita, { body: 'Synthetic first comment' })).statusCode, 201);
    const off = await call('PATCH', `/staff/posts/${p.id}`, editor, { allow_comments: false });
    assert.equal(off.statusCode, 200, off.body);
    assert.equal(off.json().allow_comments, false);
    const refused = await call('POST', `/posts/${p.id}/comments`, perlita, { body: 'Too late' });
    assert.deepEqual(
      [refused.statusCode, refused.json().error.code, refused.json().error.message],
      [409, 'COMMENTS_OFF', 'Comments are turned off for this post.'],
    );
    const pub = (await call('GET', `/posts/${p.id}`, perlita)).json();
    assert.equal(pub.commentsAllowed, false);
    assert.equal((await call('GET', `/posts/${p.id}/comments`, perlita)).json().items.length, 1, 'earlier comments are still readable');
    // A live edit needs Publish (writer has Write only).
    assert.equal((await call('PATCH', `/staff/posts/${p.id}`, writer, { allow_comments: true })).statusCode, 403);
    assert.equal((await call('PATCH', `/staff/posts/${p.id}`, editor, { allow_comments: true })).json().allow_comments, true);
    assert.equal((await call('POST', `/posts/${p.id}/comments`, perlita, { body: 'Back on' })).statusCode, 201);
    const created = await draft({ allow_comments: false });
    assert.equal(created.allow_comments, false);
  });

  it('BL-25: schedule 10 minutes to 90 days ahead; publishes on time and notifies then; cancel; an edit without Publish clears it', async () => {
    const p = await draft({ kind: 'Programa' });
    const at = (ms: number) => new Date(clock.now().getTime() + ms).toISOString();
    const err = async (when: string) => (await call('POST', `/staff/posts/${p.id}/schedule`, editor, { at: when })).json().error.code;
    assert.equal(await err(at(5 * 60_000)), 'SCHEDULE_TOO_SOON');
    assert.equal(await err(at(91 * 86_400_000)), 'SCHEDULE_TOO_FAR');
    assert.equal((await call('POST', `/staff/posts/${p.id}/schedule`, writer, { at: at(3600_000) })).statusCode, 403, 'Publish only');
    const when = at(3600_000);
    const s = await call('POST', `/staff/posts/${p.id}/schedule`, editor, { at: when });
    assert.equal(s.statusCode, 200, s.body);
    assert.deepEqual([s.json().scheduled_at, s.json().status], [new Date(when).toISOString(), 'Draft']);
    assert.ok(s.json().scheduled_by, 'who scheduled it');
    // Not yet due: nothing happens, no notification.
    clock.advance(30 * 60_000);
    assert.equal(await publishDuePosts(app.deps), 0);
    // Due: published at the scheduled time, by the scheduler, and the fan-out happens now.
    clock.advance(31 * 60_000);
    assert.equal(await publishDuePosts(app.deps), 1);
    const row = (await app.deps.store.repo(C.posts).get(p.id))!;
    assert.deepEqual(
      [row.status, row.published_at, row.published_by, row.scheduled_at],
      ['Published', new Date(when).toISOString(), s.json().scheduled_by, null],
    );
    const audit = (await app.deps.store.repo(C.auditLog).all()).filter((a) => a.entity_id === p.id).map((a) => a.action);
    assert.ok(audit.includes('post.schedule') && audit.includes('post.publish_scheduled'));
    const ev = (await app.deps.store.repo(C.outboxEvents).all()).filter((e) => e.type === 'post.published' && e.entity_id === p.id);
    assert.equal(ev.length, 1, 'post.published once, at publish time');
    assert.equal(await publishDuePosts(app.deps), 0, 'a second run publishes nothing');
    // Cancel; an edit without Publish clears the schedule; out-of-state.
    await resign();
    const q = await draft();
    await call('POST', `/staff/posts/${q.id}/schedule`, editor, { at: at(2 * 3600_000) });
    const c = await call('DELETE', `/staff/posts/${q.id}/schedule`, editor);
    assert.deepEqual([c.statusCode, c.json().scheduled_at], [200, null]);
    assert.equal((await call('DELETE', `/staff/posts/${q.id}/schedule`, editor)).json().error.code, 'NOT_SCHEDULED');
    await call('POST', `/staff/posts/${q.id}/schedule`, editor, { at: at(2 * 3600_000) });
    const edited = await call('PATCH', `/staff/posts/${q.id}`, writer, { title: 'Synthetic retitled draft' });
    assert.equal(edited.statusCode, 200, edited.body);
    assert.equal(edited.json().scheduled_at, null, 'Write-only edit cleared the schedule');
    assert.equal((await call('POST', `/staff/posts/${p.id}/schedule`, editor, { at: at(3600_000) })).json().error.code, 'NOT_DRAFT');
  });

  it('BL-33: a barangay post reaches only its barangay residents; guests see Whole LGU only; hidden comments come back without text', async () => {
    const other = (await app.deps.store.repo(C.barangays).all()).map((b) => b.name).find((n) => n !== perlitaBarangay)!;
    const mine = await draft({ kind: 'Barangay', barangay: perlitaBarangay });
    const theirs = await draft({ kind: 'Barangay', barangay: other });
    for (const id of [mine.id, theirs.id]) assert.equal((await call('POST', `/staff/posts/${id}/publish`, editor)).statusCode, 200);
    const feed = async (h: H = {}) => {
      const ids: string[] = [];
      let cursor: string | null = null;
      do {
        const r: { items: Array<{ id: string }>; next_cursor: string | null } = (
          await call('GET', `/posts?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, h)
        ).json();
        ids.push(...r.items.map((x: { id: string }) => x.id));
        cursor = r.next_cursor;
      } while (cursor);
      return ids;
    };
    const asResident = await feed(perlita);
    assert.ok(asResident.includes(mine.id) && !asResident.includes(theirs.id));
    const asGuest = await feed();
    assert.ok(!asGuest.includes(mine.id) && !asGuest.includes(theirs.id));
    assert.equal((await call('GET', `/posts/${theirs.id}`, perlita)).statusCode, 404);
    assert.equal((await call('GET', `/posts/${mine.id}`)).statusCode, 404, 'guests: not found');
    assert.equal((await call('POST', `/posts/${theirs.id}/comments`, perlita, { body: 'x' })).statusCode, 404);
    // Hidden comment placeholder.
    const c = await call('POST', `/posts/${mine.id}/comments`, perlita, { body: 'Synthetic comment to be hidden' });
    assert.equal(
      (await call('POST', `/staff/comments/${c.json().id}/moderate`, editor, { action: 'hide', reason: 'Synthetic reason' })).statusCode,
      200,
    );
    const list = (await call('GET', `/posts/${mine.id}/comments`, perlita)).json();
    const hidden = list.items.find((x: { id: string }) => x.id === c.json().id);
    assert.deepEqual([hidden.hidden, hidden.body, hidden.author, hidden.mine], [true, '', '', true]); // BE-13: the author is told it was theirs
    const post = (await call('GET', `/posts/${mine.id}`, perlita)).json();
    assert.ok(!JSON.stringify(post).includes('Synthetic comment to be hidden'), 'the hidden text never leaves the server');
    assert.ok(!JSON.stringify(list).includes('Synthetic comment to be hidden'));
  });

  it('BL-34: the notification reads "{kind}: {title}" with the first 90 characters of the text; opt-in unchanged', async () => {
    const n = balitaNotice({ title: 'Road closure', kind: 'Abiso', body: 'x'.repeat(120) });
    assert.deepEqual([n.title, n.body.length], ['Abiso: Road closure', 90]);
    assert.equal(balitaNotice({ title: 'Old event' }).title, 'Old event');
    assert.equal((await call('PUT', '/citizen/notification-preferences', perlita, { channels: { balita: true } })).statusCode, 200);
    const p = await draft({ kind: 'Abiso', title: 'Synthetic water interruption' });
    assert.equal((await call('POST', `/staff/posts/${p.id}/publish`, editor)).statusCode, 200);
    await app.deps.background.drain();
    const userId = (await app.deps.store.repo(C.residentAccounts).all()).find((a) => a.email === PERLITA)!.user_id;
    const notes = (await app.deps.store.repo(C.notifications).all({ user_id: userId! })).filter((x) => x.kind === 'post.published');
    const mine = notes.find((x) => x.title === 'Abiso: Synthetic water interruption');
    assert.ok(mine, JSON.stringify(notes.map((x) => x.title)));
    assert.equal(mine!.body, 'Synthetic text for the Balita tests, long enough to cut at ninety characters for the notif');
  });

  it('BL-30: the export for Publish holders, with Prepared for, audited; the file holds the page figures', async () => {
    assert.equal((await call('POST', '/staff/balita/export', writer, { format: 'xlsx' })).statusCode, 403);
    const refusals = (await app.deps.store.repo(C.auditLog).all()).filter((a) => a.action === 'balita.export_refused');
    assert.equal(refusals.length, 1, 'the refusal is audited');
    assert.equal((await call('POST', '/staff/balita/export', editor, { format: 'pdf', include: [] })).statusCode, 400);
    assert.equal((await call('POST', '/staff/balita/export', editor, { format: 'pdf', prepared_for: 'x'.repeat(121) })).statusCode, 400);
    for (const format of ['pdf', 'xlsx', 'docx'] as const) {
      clock.advance(1000);
      const r = await call('POST', '/staff/balita/export', editor, { format, period: 30, prepared_for: 'Synthetic SB committee' });
      assert.equal(r.statusCode, 200, r.body.slice(0, 200));
      assert.match(String(r.headers['content-disposition']), /filename="milagros-balita-summary-2026-11-11\.(pdf|xlsx|docx)"/);
    }
    const post = (await app.deps.store.repo(C.posts).all({ status: 'Published' })).sort((a, b) =>
      b.published_at!.localeCompare(a.published_at!),
    )[0]!;
    clock.advance(1000);
    const paper = await call('POST', '/staff/balita/export', editor, { format: 'pdf', include: ['published'] });
    const words = pdfTextOf(paper.rawPayload).replace(/\s+/g, ' ');
    assert.ok(words.includes(post.title.split(' ')[0]!));
    assert.match(words, /\d+ comments? · \d+ likes? · \d+ views?/, 'each number has its word');
    assert.doesNotMatch(words, /\b1 (comments|likes|views)\b/);
    clock.advance(1000);
    const x = await call('POST', '/staff/balita/export', editor, { format: 'xlsx', include: ['summary'] });
    const zip = readZip(x.rawPayload);
    const sheets = [...zip.keys()].filter((k) => k.startsWith('xl/worksheets/'));
    assert.equal(sheets.length, 2, 'About and the summary');
    const sheet = zip.get('xl/worksheets/sheet2.xml')!.toString('utf8');
    const live = (await call('GET', '/staff/posts?limit=1', editor)).json().counts.Published;
    assert.ok(sheet.includes('Posts live now'));
    assert.ok(sheet.includes(`<v>${live}</v>`), 'the file holds the page figure');
    clock.advance(1000);
    const all = await call('POST', '/staff/balita/export', editor, { format: 'xlsx', include: ['comments'] });
    const text = [...readZip(all.rawPayload).values()].map((b) => b.toString('utf8')).join(' ');
    assert.ok(!text.includes('Synthetic comment to be hidden'), 'no hidden text');
    assert.ok(!text.includes('Perlita'), 'no resident names');
    const audits = (await app.deps.store.repo(C.auditLog).all()).filter((a) => a.action === 'balita.export');
    assert.equal(audits.length, 6);
    const recent = (await call('GET', '/staff/balita/exports', editor)).json();
    assert.equal(recent.items.length, 3);
    assert.equal(recent.items[0].format, 'xlsx');
    assert.equal((await call('GET', '/staff/balita/exports', viewer)).json().items.length, 0, 'only my own');
  });
});
