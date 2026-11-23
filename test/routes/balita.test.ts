import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { NICANOR, PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, uploadAs, type H } from '../request-helpers.ts';

describe('balita and events (Sprint 22)', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00.000Z');
  let call: ReturnType<typeof caller>;
  let perlita: H;
  let nicanor: H;
  let editor: H;
  let writer: H;
  let viewer: H;
  let postId = '';
  let eventId = '';

  before(async () => {
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    perlita = bearer(await signIn(app, PERLITA));
    nicanor = bearer(await signIn(app, NICANOR));
    // BE-13: the Publish holder is the Information office head (mio1); the sample editor1 holds no Publish since portal FE-21.
    editor = bearer(await signIn(app, staff('mio1')));
    viewer = bearer(await signIn(app, staff('viewer')));
    const sa = bearer(await signIn(app, staff('sa')));
    const cur = (await call('GET', '/staff/users/mswdo2', sa)).json().person;
    const g = await call('PUT', '/staff/users/mswdo2/grants', sa, {
      tabs: {
        ...cur.tabs,
        balita: { subs: ['balita-posts', 'events'], items: { 'Balita posts': ['View', 'Write'], Events: ['View', 'Write'] } },
      },
    });
    assert.equal(g.statusCode, 200, g.body);
    writer = bearer(await signIn(app, staff('mswdo2')));
  });
  after(async () => app.close());

  it('serves the sample feed to guests with a cursor, in the app Announcement keys', async () => {
    const first = await call('GET', '/posts?limit=2');
    assert.equal(first.statusCode, 200, first.body);
    const a = first.json();
    assert.equal(a.items.length, 2);
    assert.equal(a.items[0].title, 'New LGU Milagros ambulance for residents');
    for (const k of [
      'id',
      'official',
      'author',
      'barangay',
      'title',
      'kind',
      'body',
      'time',
      'media',
      'likes',
      'liked',
      'shares',
      'viewCount',
      'sample',
      'commentTotal',
      'comments',
    ])
      assert.ok(k in a.items[0], k);
    assert.ok(a.next_cursor);
    const all: string[] = a.items.map((p: { id: string }) => p.id);
    let cursor = a.next_cursor as string | null;
    while (cursor) {
      const r = (await call('GET', `/posts?limit=2&cursor=${cursor}`)).json();
      all.push(...r.items.map((p: { id: string }) => p.id));
      cursor = r.next_cursor;
    }
    // Q-76 (BL-33): the sample Tawad post reaches only Tawad's signed-in residents, so a guest sees the 4 Whole LGU posts.
    assert.equal(all.length, 4);
    assert.equal(new Set(all).size, 4);
    assert.equal((await call('GET', '/posts?kind=Barangay')).json().items.length, 0);
    assert.equal((await call('GET', '/posts?barangay=Tawad')).json().items.length, 4);
    assert.equal(
      (await call('GET', '/posts?category=Health')).json().items.length,
      1,
      'the Health post for Tawad is not shown to guests (Q-76)',
    );
    assert.equal((await call('GET', '/posts?saved=true')).statusCode, 401);
    assert.equal((await call('GET', '/categories')).json().items.length, 6);
  });

  it('runs Draft → Published → Archived with Write vs Publish, and media as signed URLs', async () => {
    const media = await uploadAs(app, editor, 'post_media');
    const d = await call('POST', '/staff/posts', writer, {
      title: 'Road works on the national road',
      body: 'Expect delays near Bacolod this week.',
      category: 'notice',
      media: [{ file_id: media }],
    });
    assert.equal(d.statusCode, 201, d.body);
    postId = d.json().id;
    assert.equal(d.json().status, 'Draft');
    assert.equal(d.json().media[0].type, 'image');
    assert.equal((await call('GET', `/posts/${postId}`)).statusCode, 404);
    assert.equal((await call('POST', `/staff/posts/${postId}/publish`, writer)).statusCode, 403);
    assert.equal((await call('POST', '/staff/posts', viewer, { title: 'Nope', body: 'Nope' })).statusCode, 403);
    const pub = await call('POST', `/staff/posts/${postId}/publish`, editor);
    assert.equal(pub.statusCode, 200, pub.body);
    assert.equal((await call('PATCH', `/staff/posts/${postId}`, writer, { title: 'Changed title' })).statusCode, 403);
    assert.equal(
      (await call('PATCH', `/staff/posts/${postId}`, editor, { title: 'Road works on the national road (updated)' })).statusCode,
      200,
    );
    const pubPost = (await call('GET', `/posts/${postId}`)).json();
    assert.match(pubPost.media.path, /^\/api\/v1\/public-files\/.+$/);
    const raw = await app.inject({ method: 'GET', url: pubPost.media.path });
    assert.equal(raw.statusCode, 200);
    assert.equal((await call('GET', '/posts?limit=1')).json().items[0].id, postId);
    assert.equal((await call('DELETE', `/staff/posts/${postId}`, editor)).json().error.code, 'NOT_DRAFT');
    const drafts = await call('POST', '/staff/posts', writer, { title: 'Scratch', body: 'To delete' });
    assert.equal((await call('DELETE', `/staff/posts/${drafts.json().id}`, writer)).statusCode, 200);
    const list = (await call('GET', '/staff/posts', viewer)).json();
    assert.equal(list.counts.Published, 6);
  });

  it('lets residents like, save, comment and view; guests read only', async () => {
    assert.equal((await call('POST', `/posts/${postId}/like`)).statusCode, 401);
    assert.equal((await call('POST', `/posts/${postId}/like`, editor)).statusCode, 403);
    assert.deepEqual((await call('POST', `/posts/${postId}/like`, perlita)).json(), { liked: true, likes: 1 });
    assert.deepEqual((await call('POST', `/posts/${postId}/like`, perlita)).json(), { liked: true, likes: 1 });
    assert.deepEqual((await call('POST', `/posts/${postId}/like`, nicanor)).json(), { liked: true, likes: 2 });
    assert.deepEqual((await call('DELETE', `/posts/${postId}/like`, nicanor)).json(), { liked: false, likes: 1 });
    assert.equal((await call('POST', `/posts/${postId}/save`, perlita)).statusCode, 200);
    assert.deepEqual(
      (await call('GET', '/posts?saved=true', perlita)).json().items.map((p: { id: string }) => p.id),
      [postId],
    );
    const c = await call('POST', `/posts/${postId}/comments`, nicanor, { body: 'Salamat sa abiso!' });
    assert.equal(c.statusCode, 201, c.body);
    assert.equal(c.json().author, 'Nicanor Sarmiento');
    assert.equal((await call('POST', `/posts/${postId}/comments`, nicanor, { body: '   ' })).statusCode, 400);
    const v1 = await call('POST', `/posts/${postId}/view`, perlita);
    const v2 = await call('POST', `/posts/${postId}/view`, perlita);
    assert.deepEqual([v1.json().counted, v2.json().counted], [true, false]);
    await call('POST', `/posts/${postId}/view`);
    await call('POST', `/posts/${postId}/view`);
    const mine = (await call('GET', `/posts/${postId}`, perlita)).json();
    assert.equal(mine.liked, true);
    assert.equal(mine.saved, true);
    assert.equal(mine.viewCount, 3);
    assert.equal(mine.commentTotal, 1);
    clock.advance(86_400_000);
    perlita = bearer(await signIn(app, PERLITA));
    nicanor = bearer(await signIn(app, NICANOR));
    assert.equal((await call('POST', `/posts/${postId}/view`, perlita)).json().counted, true);
    // Comments: own delete; others refused.
    const other = await call('POST', `/posts/${postId}/comments`, perlita, { body: 'Okay po' });
    assert.equal((await call('DELETE', `/posts/${postId}/comments/${other.json().id}`, nicanor)).statusCode, 403);
    assert.equal((await call('DELETE', `/posts/${postId}/comments/${other.json().id}`, perlita)).statusCode, 200);
  });

  it('moderates comments (hide with a reason, restore)', async () => {
    editor = bearer(await signIn(app, staff('mio1')));
    viewer = bearer(await signIn(app, staff('viewer')));
    const list = (await call('GET', `/staff/comments?post_id=${postId}`, viewer)).json().items;
    assert.equal(list.length, 1);
    const id = list[0].id;
    assert.equal((await call('POST', `/staff/comments/${id}/moderate`, editor, { action: 'hide' })).json().error.code, 'REASON_REQUIRED');
    assert.equal((await call('POST', `/staff/comments/${id}/moderate`, viewer, { action: 'hide', reason: 'Spam link' })).statusCode, 403);
    const hid = await call('POST', `/staff/comments/${id}/moderate`, editor, { action: 'hide', reason: 'Spam link' });
    assert.equal(hid.statusCode, 200, hid.body);
    // Q-76 (BL-33): the hidden comment keeps its place without its text ("Hidden by the LGU" in the app).
    const after = (await call('GET', `/posts/${postId}/comments`)).json().items;
    assert.deepEqual(
      after.map((c: { hidden: boolean; body: string }) => [c.hidden, c.body]),
      [[true, '']],
    );
    assert.equal((await call('GET', `/posts/${postId}`)).json().commentTotal, 0);
    assert.equal((await call('POST', `/staff/comments/${id}/moderate`, editor, { action: 'restore' })).json().status, 'Visible');
    const audits = await app.deps.store.repo(C.auditLog).all({ entity_id: id });
    assert.equal(audits.length, 2);
  });

  it('lists events with computed upcoming/past and interests', async () => {
    perlita = bearer(await signIn(app, PERLITA));
    const r = await call('GET', '/events');
    assert.equal(r.statusCode, 200);
    const items = r.json().items;
    assert.equal(items.length, 6);
    assert.equal(items[0].title, 'Eye & Hearing Screening');
    assert.equal(items[0].upcoming, true);
    // BE-09: three samples are dated from the seed day (Oct 4 here); the three named dated occasions stay past.
    assert.deepEqual(
      items.filter((e: { upcoming: boolean }) => e.upcoming).map((e: { date: string }) => e.date),
      ['Oct 7, 2026', 'Oct 14–15, 2026', 'Oct 21, 2026'],
    );
    for (const k of [
      'id',
      'title',
      'date',
      'time',
      'venue',
      'imagePath',
      'category',
      'summary',
      'agenda',
      'whereNote',
      'endedDetail',
      'upcoming',
      'isFree',
      'barangay',
      'startsOn',
    ])
      assert.ok(k in items[0], k);
    assert.equal((await call('GET', '/events?when=week')).json().items.length, 1); // 5–11 Oct includes Oct 7 (clock is Oct 5 now)
    assert.equal((await call('GET', '/events?category=festival')).json().items.length, 2);
    eventId = items[0].id;
    assert.deepEqual((await call('POST', `/events/${eventId}/interest`, perlita)).json(), { interested: true, interestedCount: 1 });
    assert.deepEqual(
      (await call('GET', '/events?interested=true', perlita)).json().items.map((e: { id: string }) => e.id),
      [eventId],
    );
    const past = items.find((e: { upcoming: boolean }) => !e.upcoming);
    assert.equal((await call('POST', `/events/${past.id}/interest`, perlita)).json().error.code, 'EVENT_ENDED');
    assert.equal((await call('POST', `/events/${eventId}/interest`)).statusCode, 401);
    clock.advance(3 * 86_400_000);
    assert.equal((await call('GET', `/events/${eventId}`)).json().upcoming, false);
  });

  it('manages events and categories with Write vs Publish', async () => {
    editor = bearer(await signIn(app, staff('mio1')));
    writer = bearer(await signIn(app, staff('mswdo2')));
    viewer = bearer(await signIn(app, staff('viewer')));
    assert.equal(
      (
        await call('POST', '/staff/events', writer, {
          title: 'Parish feast',
          starts_on: '2026-12-08',
          ends_on: '2026-12-07',
          venue: 'Parish church',
        })
      ).statusCode,
      400,
    );
    const d = await call('POST', '/staff/events', writer, {
      title: 'Parish feast',
      starts_on: '2026-12-08',
      venue: 'Parish church',
      category: 'Faith',
      agenda: ['Mass', 'Procession'],
    });
    assert.equal(d.statusCode, 201, d.body);
    assert.equal(d.json().date_label, 'Dec 8, 2026');
    assert.equal((await call('POST', `/staff/events/${d.json().id}/publish`, writer)).statusCode, 403);
    assert.equal((await call('POST', `/staff/events/${d.json().id}/publish`, editor)).statusCode, 200);
    assert.ok((await call('GET', '/events?when=upcoming')).json().items.some((e: { id: string }) => e.id === d.json().id));
    assert.equal((await call('POST', `/staff/events/${d.json().id}/archive`, editor)).statusCode, 200);
    assert.equal((await call('GET', `/events/${d.json().id}`)).statusCode, 404);
    const cat = await call('POST', '/staff/categories', editor, { name: 'Sports', used_for: 'Leagues and fun runs' });
    assert.equal(cat.statusCode, 201, cat.body);
    assert.equal((await call('POST', '/staff/categories', editor, { name: 'sports' })).statusCode, 409);
    assert.equal((await call('POST', '/staff/categories', writer, { name: 'Other' })).statusCode, 403);
    assert.equal((await call('PATCH', `/staff/categories/${cat.json().id}`, editor, { status: 'Hidden' })).json().status, 'Hidden');
    assert.equal((await call('GET', '/categories')).json().items.length, 6);
    const usage = (await call('GET', '/staff/categories', viewer)).json().items.find((c: { key: string }) => c.key === 'faith');
    assert.equal(usage.events, 1);
  });
});
