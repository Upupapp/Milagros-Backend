// Balita redesign B0 (BL-01 to BL-04; BALITA-SPEC §11, API-BALITA.md). Synthetic sample posts and demo residents only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

type Post = {
  id: string;
  status: string;
  published_at: string | null;
  updated_at: string;
  kind: string;
  barangay: string | null;
  category: string | null;
  comment_count: number;
  like_count: number;
  view_count: number;
  allow_comments: boolean;
  scheduled_at: string | null;
  scheduled_by: string | null;
  created_at: string;
};

describe('Balita B0: filters, counts, summary, comments, audience', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  const clock = new ManualClock('2026-11-11T02:00:00.000Z');
  let editor: H, viewer: H, perlita: H, events: H;
  const get = async (path: string, h: H = editor) => {
    const r = await call('GET', path, h);
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };
  const all = async (q = '') => (await get(`/staff/posts?limit=50${q}`)).items as Post[];

  before(async () => {
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    // BE-13: the Publish holder is the Information office head (mio1); the sample editor1 holds no Publish since portal FE-21.
    editor = bearer(await signIn(app, staff('mio1')));
    viewer = bearer(await signIn(app, staff('viewer')));
    perlita = bearer(await signIn(app, PERLITA));
    // A Balita View holder without Events (for the denied card): Balita posts View only.
    const sa = bearer(await signIn(app, staff('sa')));
    const cur = (await call('GET', '/staff/users/mswdo2', sa)).json().person;
    const g = await call('PUT', '/staff/users/mswdo2/grants', sa, {
      tabs: { ...cur.tabs, balita: { subs: ['balita-posts'], items: { 'Balita posts': ['View'] } } },
    });
    assert.equal(g.statusCode, 200, g.body);
    events = bearer(await signIn(app, staff('mswdo2')));
    // Synthetic activity: a barangay draft, a comment and a like on a live post.
    const d = await call('POST', '/staff/posts', editor, {
      kind: 'Barangay',
      title: 'Synthetic barangay notice',
      body: 'Synthetic text for the B0 tests.',
      barangay: 'Tawad',
    });
    assert.equal(d.statusCode, 201, d.body);
    const live = (await all('&status=Published'))[0]!;
    clock.advance(60_000);
    assert.equal((await call('POST', `/posts/${live.id}/comments`, perlita, { body: 'Synthetic comment one' })).statusCode, 201);
    clock.advance(60_000);
    assert.equal((await call('POST', `/posts/${live.id}/comments`, perlita, { body: 'Synthetic comment two' })).statusCode, 201);
    await call('POST', `/posts/${live.id}/like`, perlita, {});
  });
  after(() => app.close());

  it('BL-01: each filter alone and combined; counts follow the filters; the counts on a post equal its comments', async () => {
    const every = await all();
    const tawad = await get('/staff/posts?limit=50&barangay=Tawad');
    assert.ok(tawad.items.length >= 1);
    assert.ok(tawad.items.every((p: Post) => p.barangay === 'Tawad'));
    const whole = await get('/staff/posts?limit=50&barangay=whole_lgu');
    assert.ok(whole.items.every((p: Post) => p.barangay === null));
    for (const kind of ['Abiso', 'Programa', 'Barangay']) {
      const r = await get(`/staff/posts?limit=50&kind=${kind}`);
      assert.equal(r.items.length, every.filter((p) => p.kind === kind).length, kind);
      assert.equal(r.counts.Draft + r.counts.Published + r.counts.Archived, r.items.length, `${kind}: the tab counts follow the filter`);
    }
    const cat = every.find((p) => p.category)!.category!;
    const byCat = await get(`/staff/posts?limit=50&category=${cat}`);
    assert.ok(byCat.items.length >= 1 && byCat.items.every((p: Post) => p.category === cat));
    const none = await get('/staff/posts?limit=50&category=none');
    assert.ok(none.items.every((p: Post) => p.category === null));
    const combined = await get('/staff/posts?limit=50&barangay=Tawad&kind=Barangay&status=Draft');
    assert.deepEqual(
      combined.items.map((p: Post) => p.status),
      ['Draft'],
    );
    assert.equal(combined.counts.Draft, 1);
    assert.equal(combined.total, 1);
    // The counts on each post.
    for (const p of every) {
      const visible = await app.deps.store.repo(C.postComments).count({ post_id: p.id, status: 'Visible' });
      assert.equal(p.comment_count, visible, p.id);
      assert.equal(p.like_count, await app.deps.store.repo(C.postLikes).count({ post_id: p.id }));
      assert.equal(p.allow_comments, true);
      assert.equal(p.scheduled_at, null);
    }
    assert.ok(every.some((p) => p.comment_count === 2 && p.like_count === 1));
    const created = (await get('/staff/posts?limit=50&sort=created')).items.map((p: Post) =>
      p.status === 'Published' ? p.published_at : p.updated_at,
    );
    assert.deepEqual(created, [...created].sort().reverse(), 'sort=created is newest first by the date each row shows');
    assert.equal((await call('GET', '/staff/posts?barangay=Atlantis', editor)).statusCode, 400);
    assert.equal((await call('GET', '/staff/posts?category=nope', editor)).statusCode, 400);
  });

  it('BL-02: each figure equals its list; past days are rebuilt from stored times; denied gives no number', async () => {
    const s = await get('/staff/balita/summary');
    assert.equal(s.contract, 'balita-summary-v1');
    const list = await get('/staff/posts?limit=1');
    assert.equal(s.published.data.now, list.counts.Published);
    assert.equal(s.drafts.data.now, list.counts.Draft);
    assert.equal(s.published.data.daily.length, 30);
    assert.equal(s.published.data.daily.at(-1).value, s.published.data.now, 'today ends with the figure now');
    assert.equal(s.drafts.data.daily.at(-1).value, s.drafts.data.now);
    assert.equal(s.comments.data.last_24h, 2);
    assert.equal(s.comments.data.daily.at(-1).value, 2);
    assert.equal(
      s.by_category.data.reduce((t: number, c: { count: number }) => t + c.count, 0),
      list.counts.Published,
    );
    // A post archived today was live yesterday: the rebuild keeps it on the earlier days.
    const live = (await all('&status=Published'))[0]!;
    clock.advance(60_000);
    assert.equal((await call('POST', `/staff/posts/${live.id}/archive`, editor)).statusCode, 200);
    const after = await get('/staff/balita/summary');
    assert.equal(after.published.data.now, s.published.data.now - 1);
    assert.equal(after.published.data.daily.at(-2).value, s.published.data.daily.at(-2).value, 'yesterday is unchanged');
    // A deleted draft still counted on the days it existed.
    const d = await call('POST', '/staff/posts', editor, { title: 'Synthetic short-lived draft', body: 'Synthetic.' });
    clock.advance(86_400_000);
    // A day later the sign-ins have expired: sign in again.
    editor = bearer(await signIn(app, staff('mio1')));
    viewer = bearer(await signIn(app, staff('viewer')));
    perlita = bearer(await signIn(app, PERLITA));
    events = bearer(await signIn(app, staff('mswdo2')));
    assert.equal((await call('DELETE', `/staff/posts/${d.json().id}`, editor)).statusCode, 200);
    const later = await get('/staff/balita/summary');
    assert.equal(later.drafts.data.daily.at(-2).value, later.drafts.data.daily.at(-1).value + 1, 'the deleted draft is in yesterday');
    // Filters apply; Upcoming events ignores Kind and is denied without Events View.
    const tawad = await get('/staff/balita/summary?barangay=Tawad&kind=Barangay');
    assert.equal(tawad.drafts.data.now, 1);
    assert.equal(tawad.upcoming_events.data.kind_filter_applies, false);
    const noEvents = await get('/staff/balita/summary', events);
    assert.deepEqual([noEvents.upcoming_events.status, noEvents.upcoming_events.data], ['denied', null]);
    const ev = await get('/staff/events?limit=50');
    const today = '2026-11-12';
    assert.equal(
      later.upcoming_events.data.now,
      ev.items.filter(
        (e: { status: string; starts_on: string; ends_on: string | null }) =>
          e.status === 'Published' && (e.ends_on ?? e.starts_on) >= today,
      ).length,
    );
  });

  it('BL-03: comments newest first, paged with a stable cursor, since exact, with the post status', async () => {
    const full = await get('/staff/comments');
    assert.ok(full.items.length >= 2);
    assert.equal(full.next_cursor, null, 'without limit: everything, as before');
    const first = await get('/staff/comments?limit=1');
    assert.equal(first.items.length, 1);
    assert.equal(first.items[0].id, full.items[0].id);
    assert.ok(['Published', 'Draft', 'Archived'].includes(first.items[0].post_status));
    // A new comment arrives: the next page still continues where the first ended.
    const live = (await all('&status=Published'))[0]!;
    clock.advance(60_000);
    assert.equal((await call('POST', `/posts/${live.id}/comments`, perlita, { body: 'Synthetic comment three' })).statusCode, 201);
    const second = await get(`/staff/comments?limit=1&cursor=${encodeURIComponent(first.next_cursor)}`);
    assert.equal(second.items[0].id, full.items[1].id);
    const since = full.items[0].created_at as string;
    const s = await get(`/staff/comments?since=${encodeURIComponent(since)}`);
    assert.ok(s.items.every((c: { created_at: string }) => c.created_at >= since));
    assert.ok(
      s.items.some((c: { id: string }) => c.id === full.items[0].id),
      'since is inclusive',
    );
    assert.equal((await call('GET', '/staff/comments?limit=51', editor)).statusCode, 400);
  });

  it('BL-04: the audience equals the registered residents and the opted-in count; it needs Write', async () => {
    const accounts = (await app.deps.store.repo(C.residentAccounts).all()).filter((a) => !a.blocked);
    const a = await get('/staff/posts/audience');
    assert.deepEqual([a.scope, a.registered], ['whole_lgu', accounts.length]);
    const tawad = await get('/staff/posts/audience?barangay=Tawad');
    assert.equal(tawad.registered, accounts.filter((x) => x.barangay === 'Tawad').length);
    const before = tawad.notify_on;
    const perlitaAccount = accounts.find((x) => x.email === PERLITA)!;
    assert.equal((await call('PUT', '/citizen/notification-preferences', perlita, { channels: { balita: true } })).statusCode, 200);
    const mine = await get(`/staff/posts/audience?barangay=${encodeURIComponent(perlitaAccount.barangay)}`);
    const prefs = await app.deps.store.repo(C.notificationPreferences).all();
    const on = new Set(prefs.filter((p) => p.channels?.balita === true).map((p) => p.user_id));
    assert.equal(mine.notify_on, accounts.filter((x) => x.barangay === perlitaAccount.barangay && on.has(x.user_id!)).length);
    if (perlitaAccount.barangay === 'Tawad') assert.equal(mine.notify_on, before + 1);
    assert.equal((await call('GET', '/staff/posts/audience', viewer)).statusCode, 403, 'View only: no audience');
    assert.ok(randomUUID());
  });
});
