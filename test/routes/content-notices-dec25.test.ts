// Balita, Events, App content and Notifications fixes from the full test (25 Dec 2026): event dates in words, alerts to
// Interested residents, comment notices, banner links, audit names, message codes and the delivery log.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { SAMPLE_REFERENCE } from '../../src/modules/notifications/template-help.ts';
import { remindEvents } from '../../src/modules/notifications/service.ts';
import { NICANOR, PERLITA, bearer, buildDemoApp, reopenDokyu, signIn } from '../helpers.ts';
import { caller, staff, withRequiredFiles, type H } from '../request-helpers.ts';

describe('content and notification fixes (25 Dec 2026)', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-12-20T01:00:00.000Z');
  let call: ReturnType<typeof caller>;
  let perlita: H, nicanor: H, sa: H;
  let perlitaId = '';

  const drain = () => app.deps.background.drain();
  const mine = async (kind: string) =>
    (await app.deps.store.repo(C.notifications).all({ user_id: perlitaId })).filter((n) => n.kind === kind);
  const ok = async (method: string, url: string, h: H, body?: unknown) => {
    const r = await call(method, url, h, body);
    assert.ok(r.statusCode < 300, `${method} ${url}: ${r.body}`);
    return r.json();
  };
  const lastAudit = async (entity_id: string) =>
    (await app.deps.store.repo(C.auditLog).all({ entity_id })).sort((a, b) => b.created_at.localeCompare(a.created_at))[0]!;
  const newEvent = async (extra: Record<string, unknown> = {}) => {
    const e = await ok('POST', '/staff/events', sa, {
      title: 'TEST checkup',
      starts_on: '2026-12-24',
      ends_on: '2026-12-26',
      time_label: '8:00 AM',
      venue: 'TEST venue',
      ...extra,
    });
    return ok('POST', `/staff/events/${e.id}/publish`, sa);
  };

  before(async () => {
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    perlita = bearer(await signIn(app, PERLITA));
    nicanor = bearer(await signIn(app, NICANOR));
    sa = bearer(await signIn(app, staff('sa')));
    perlitaId = (await ok('GET', '/auth/me', perlita)).user.id;
  });
  after(async () => app.close());

  it('content-01, 02: the date in words always follows the dates, on create, edit and read', async () => {
    const e = await newEvent({ date_label: 'Some other day' });
    assert.equal(e.date_label, '24–26 Dec 2026');
    assert.equal((await ok('GET', `/events/${e.id}`, {})).date, '24–26 Dec 2026');
    const moved = await ok('PATCH', `/staff/events/${e.id}`, sa, { starts_on: '2027-03-05', ends_on: '2027-03-07' });
    assert.equal(moved.date_label, '5–7 Mar 2027');
    // A row stored with an old label reads right without a migration.
    await app.deps.store.repo(C.calendarEvents).update(e.id, { date_label: '1 Dec 2026' });
    assert.equal((await ok('GET', `/events/${e.id}`, {})).date, '5–7 Mar 2027');
    assert.equal((await ok('GET', `/staff/events/${e.id}`, sa)).date_label, '5–7 Mar 2027');
  });

  it('content-09, 14: events are found by title or venue; a wrong end date names its field and reason', async () => {
    await newEvent({ title: 'TEST zumba', venue: 'TEST plaza' });
    const find = async (q: string) =>
      (await ok('GET', `/staff/events?q=${encodeURIComponent(q)}`, sa)).items.map((e: { title: string }) => e.title);
    assert.deepEqual(await find('ZUMBA'), ['TEST zumba']);
    assert.deepEqual(await find('test plaza'), ['TEST zumba']);
    assert.deepEqual(await find('zzzz'), []);
    const bad = await call('POST', '/staff/events', sa, {
      title: 'TEST bad',
      starts_on: '2027-01-10',
      ends_on: '2027-01-08',
      venue: 'TEST venue',
    });
    assert.equal(bad.statusCode, 400);
    assert.deepEqual(bad.json().error.details, [{ path: '/ends_on', message: 'The end date is before the start date. Check the dates.' }]);
  });

  it('content-11, 30: an Interested resident hears once when an event moves or is removed; a new event says when and where', async () => {
    await drain();
    await ok('PUT', '/citizen/notification-preferences', perlita, { channels: { events: true } });
    const e = await newEvent({ title: 'TEST liga' });
    await drain();
    assert.equal((await mine('event.published')).at(-1)!.body, 'TEST liga, 24–26 Dec 2026, 8:00 AM, TEST venue');
    // Interested is enough: the reminder and these reach a resident whose Events alerts are off.
    await ok('PUT', '/citizen/notification-preferences', perlita, { channels: { events: false } });
    await ok('POST', `/events/${e.id}/interest`, perlita);
    await ok('PATCH', `/staff/events/${e.id}`, sa, { summary: 'TEST words only' });
    await drain();
    assert.equal((await mine('event.changed')).length, 0, 'other words are not a change of date, time or place');
    await ok('PATCH', `/staff/events/${e.id}`, sa, { starts_on: '2027-03-05', ends_on: '2027-03-07', venue: 'TEST new venue' });
    await drain();
    const [n, ...more] = await mine('event.changed');
    assert.equal(more.length, 0);
    assert.deepEqual([n!.title, n!.body], ['Event changed', 'TEST liga is now on 5–7 Mar 2027, 8:00 AM, TEST new venue.']);
    assert.equal(n!.deep_link, `milagros://events/${e.id}`);
    await ok('POST', `/staff/events/${e.id}/archive`, sa);
    await drain();
    const gone = await mine('event.removed');
    assert.deepEqual(
      gone.map((x) => [x.title, x.body]),
      [['Event removed', 'TEST liga is no longer in Events. Please check with the office before you go.']],
    );
    const nicanorId = (await ok('GET', '/auth/me', nicanor)).user.id;
    const his = await app.deps.store.repo(C.notifications).all({ user_id: nicanorId });
    assert.ok(!his.some((x) => x.kind === 'event.changed' || x.kind === 'event.removed'), 'only residents marked Interested');
    // An event that is over is archived in silence.
    const over = await newEvent({ title: 'TEST over' });
    await ok('POST', `/events/${over.id}/interest`, perlita);
    await app.deps.store.repo(C.calendarEvents).update(over.id, { starts_on: '2026-12-01', ends_on: null });
    await ok('POST', `/staff/events/${over.id}/archive`, sa);
    await drain();
    assert.equal((await mine('event.removed')).length, 1);
  });

  it('content-20: staff who can hide comments get one unread notice per post, linked to it', async () => {
    const post = (await ok('GET', '/posts?limit=1', {})).items[0];
    const link = `/balita/balita-posts/${post.id}`;
    const notices = async (h: H) => (await ok('GET', '/staff/notices', h)).items.filter((n: { link: string }) => n.link === link);
    const mio = bearer(await signIn(app, staff('mio1')));
    const viewer = bearer(await signIn(app, staff('viewer')));
    for (const body of ['TEST comment one', 'TEST comment two']) await ok('POST', `/posts/${post.id}/comments`, perlita, { body });
    await drain();
    const [n, ...more] = await notices(mio);
    assert.equal(more.length, 0, 'not repeated while unread');
    assert.equal(n.title, `New comments on ${post.title}`);
    assert.ok(!JSON.stringify(n).includes('Perlita'), 'never names the resident');
    assert.equal((await notices(viewer)).length, 0);
    await ok('POST', `/staff/notices/${n.id}/read`, mio);
    await ok('POST', `/posts/${post.id}/comments`, perlita, { body: 'TEST comment three' });
    await drain();
    assert.equal((await notices(mio)).length, 2, 'told again after reading');
  });

  it('content-22: a category cannot be renamed to a name in use', async () => {
    const c = await ok('POST', '/staff/categories', sa, { name: 'TEST Kategorya' });
    const dup = await call('PATCH', `/staff/categories/${c.id}`, sa, { name: ' health ' });
    assert.equal(dup.statusCode, 409);
    assert.equal(dup.json().error.code, 'DUPLICATE');
    assert.equal((await ok('PATCH', `/staff/categories/${c.id}`, sa, { name: 'TEST kategorya' })).name, 'TEST kategorya');
    // And a name taken by a rename cannot be added again.
    await ok('PATCH', `/staff/categories/${c.id}`, sa, { name: 'TEST Palaro' });
    assert.equal((await call('POST', '/staff/categories', sa, { name: 'Test palaro' })).statusCode, 409);
    const symbols = await call('PATCH', `/staff/categories/${c.id}`, sa, { name: '!!!' });
    assert.deepEqual(symbols.json().error.details, [{ path: '/name', message: 'Use letters or numbers in the name.' }]);
  });

  it('content-13: a banner link is an https address or an app screen', async () => {
    const save = (link: string | null) => call('POST', '/staff/banners', sa, { alt: 'TEST banner', link });
    for (const bad of [
      'example.com',
      'http://example.com',
      'https://example',
      'javascript:alert(1)',
      'milagros://nowhere',
      'milagros://events/../x',
    ]) {
      const r = await save(bad);
      assert.equal(r.statusCode, 400, bad);
      assert.match(JSON.stringify(r.json().error.details), /starts with https/);
    }
    for (const good of ['https://example.com/page?x=1', 'milagros://tulong', 'milagros://events/abc-1', '', null])
      assert.equal((await save(good)).statusCode, 201, String(good));
  });

  it('content-14, 21: audit lines name the item with old and new words; a poster says why its tab is fixed', async () => {
    const before = (await ok('GET', '/staff/welcome-screens/2', sa)).live;
    const w = await ok('PATCH', '/staff/welcome-screens/2', sa, { line_a: 'TEST line' });
    let a = await lastAudit(w.id);
    assert.equal((a.after as { name: string }).name, 'Welcome screen 2');
    assert.equal((a.before as { draft: { line_a: string } }).draft.line_a, before.line_a);
    assert.equal((a.after as { draft: { line_a: string } }).draft.line_a, 'TEST line');
    const poster = await ok('GET', '/staff/posters/balita', sa);
    const tab = await call('PATCH', '/staff/posters/balita', sa, { tab: 'home' });
    assert.deepEqual(tab.json().error.details, [
      { path: '/tab', message: 'A poster stays on its tab. Edit the poster of the other tab instead.' },
    ]);
    await ok('POST', '/staff/posters/balita/hide', sa);
    a = await lastAudit(poster.id);
    assert.equal((a.after as { name: string }).name, poster.live.title);
    const p = await ok('POST', '/staff/posts', sa, { title: 'TEST audit post', body: 'TEST' });
    await ok('POST', `/staff/posts/${p.id}/publish`, sa);
    clock.advance(1000);
    await ok('POST', `/staff/posts/${p.id}/archive`, sa);
    a = await lastAudit(p.id);
    assert.deepEqual(
      [a.before, a.after],
      [
        { title: 'TEST audit post', status: 'Published' },
        { title: 'TEST audit post', status: 'Archived' },
      ],
    );
  });

  it('content-X04: published posts are listed by the published date shown', async () => {
    const at = (await ok('GET', '/staff/posts?status=Published&sort=created&limit=50', sa)).items.map(
      (p: { published_at: string }) => p.published_at,
    );
    assert.ok(at.length > 3);
    assert.deepEqual(at, [...at].sort().reverse());
  });

  it('dash-08, 12: a code the message does not know is refused; each template shows its codes and standard wording', async () => {
    const items = (await ok('GET', '/staff/notification-templates', sa)).items as {
      key: string;
      placeholders: string[];
      example: { title: string; body: string };
    }[];
    const of = (key: string) => items.find((t) => t.key === key)!;
    assert.deepEqual(of('request.approved').placeholders, ['title', 'body', 'reference']);
    assert.deepEqual(of('verification.approved').placeholders, ['title', 'body']);
    assert.ok(items.every((t) => t.example.title && t.example.body));
    const url = '/staff/notification-templates/request.approved';
    const bad = await call('PATCH', url, sa, { body: 'Hello {name}, your request is approved. Go to {office}.' });
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.json().error.code, 'UNKNOWN_PLACEHOLDER');
    assert.equal(bad.json().error.message, '{name}, {office} will not work in this message. Use only {title}, {body}, {reference}.');
    await ok('PATCH', url, sa, { body: '{body} Keep {reference}.' });
    await ok('PATCH', url, sa, { body: '{body}' });
    // A template stored with a wrong code before this check can still be paused as it is.
    const row = (await app.deps.store.repo(C.notificationTemplates).findOne({ key: 'request.released' }))!;
    await app.deps.store.repo(C.notificationTemplates).update(row.id, { body: 'Hi {name}' });
    await ok('PATCH', '/staff/notification-templates/request.released', sa, { body: 'Hi {name}', status: 'Paused' });
    await ok('PATCH', '/staff/notification-templates/request.released', sa, { body: '{body}', status: 'Active' });

    // The examples are the wording really sent: every notice, sent with the same sample values.
    const req = { reference: SAMPLE_REFERENCE, type_name: 'Sample document', kind: 'dokyu' };
    const status = (s: string, extra: object = {}) => ['request.status_changed', { ...req, status: s, ...extra }] as const;
    const sent: Record<string, readonly [string, object]> = {
      'verification.approved': ['verification.approved', { resident_no: 'MM-RES-2026-0001' }],
      'verification.rejected': [
        'verification.rejected',
        { reason: 'The ID photo is not clear.', fixes: 'Take a new photo in good light.' },
      ],
      'verification.info_requested': [
        'verification.info_requested',
        { reason: 'The address needs checking.', message: 'Tell us your purok.' },
      ],
      'request.submitted': ['request.submitted', req],
      'request.flagged': status('Under Review', { flag: 'The photo is not clear' }),
      'request.ready': status('Mark to Release', { claim_code: '123456' }),
      'request.approved': status('Approved'),
      'request.released': status('Released'),
      'request.rejected': status('Rejected', {
        remarks: 'The details do not match.',
        guidance: 'Send a new request with the right details.',
      }),
      'request.appeal_granted': status('Under Verification', { remarks: 'Appeal granted: The new document is accepted.' }),
      'payment.paid': ['payment.paid', { amount: '₱100.00', method: 'GCash', request_ref: SAMPLE_REFERENCE, ref: 'PAY-2026-0001' }],
    };
    for (const [key, [type, payload]] of Object.entries(sent)) {
      await app.deps.store.run((tx) =>
        app.deps.events.emit(
          tx,
          { type, entity: 'request', entity_id: `sample-${key}`, payload: { ...payload, user_id: perlitaId } },
          { actor_user_id: null },
        ),
      );
      await drain();
      const n = (await mine(key)).at(-1);
      assert.deepEqual({ title: n?.title, body: n?.body }, of(key).example, key);
    }
    const e = await newEvent({ title: 'Sample event', starts_on: '2026-12-21', ends_on: null, venue: 'Sample venue' });
    await ok('POST', `/events/${e.id}/interest`, perlita);
    await remindEvents(app.deps);
    const r = (await mine('event.reminder')).at(-1)!;
    assert.deepEqual({ title: r.title, body: r.body }, of('event.reminder').example);
    assert.deepEqual(items.map((t) => t.key).sort(), [...Object.keys(sent), 'event.reminder', 'advisory.published'].sort());
  });

  it('dash-X03: the delivery log counts every row, and names and finds the resident only for registry staff', async () => {
    const other = (await ok('GET', '/auth/me', nicanor)).user.id;
    await app.deps.store.run((tx) =>
      app.deps.notifier.notify(tx, { user_id: other, category: 'account', kind: 'test', level: 'info', title: 'TEST', body: 'TEST' }),
    );
    await drain();
    const all = await ok('GET', '/staff/delivery-log?limit=2', sa);
    assert.equal(all.items.length, 2);
    assert.equal(all.total, await app.deps.store.repo(C.deliveryLog).count());
    const byName = await ok('GET', '/staff/delivery-log?q=perlita', sa);
    assert.ok(byName.total > 0 && byName.total < all.total);
    assert.ok(byName.items.every((i: { person: string }) => i.person.startsWith('Perlita')));
    assert.ok(byName.items.some((i: { reference: string | null }) => i.reference === SAMPLE_REFERENCE));
    // As the lists write a name, with a comma (2 Jan 2027).
    const byListedName = await ok('GET', `/staff/delivery-log?q=${encodeURIComponent('Quiambao, Perlita')}`, sa);
    assert.equal(byListedName.total, byName.total);
    assert.equal((await ok('GET', '/staff/delivery-log?q=no%20such%20person', sa)).total, 0);

    await reopenDokyu(app);
    const { referenceNumber } = await ok(
      'POST',
      '/citizen/requests',
      perlita,
      await withRequiredFiles(app, perlita, {
        client_uuid: randomUUID(),
        service_key: 'dokyu_cedula',
        form_fields: {},
        payment_method: 'Onsite',
      }),
    );
    await drain();
    const byRef = await ok('GET', `/staff/delivery-log?q=${referenceNumber.toLowerCase()}`, sa);
    assert.ok(byRef.items.length > 0);
    assert.ok(byRef.items.every((i: { reference: string }) => i.reference === referenceNumber));

    const cur = (await ok('GET', '/staff/users/mswdo2', sa)).person;
    const { residents: _r, ...tabs } = cur.tabs;
    await ok('PUT', '/staff/users/mswdo2/grants', sa, {
      tabs: { ...tabs, notifications: { subs: ['delivery-log'], items: { 'Delivery log': ['View'] } } },
    });
    const m = bearer(await signIn(app, staff('mswdo2')));
    const log = await ok('GET', '/staff/delivery-log', m);
    assert.ok(log.items.every((i: { person: unknown; reference: unknown }) => i.person === null && i.reference === null));
    assert.equal((await call('GET', '/staff/delivery-log?q=perlita', m)).statusCode, 403);

    // Registry staff of other barangays see her rows without her name, and cannot find them by searching for her.
    const away = (await app.deps.store.repo(C.barangays).all()).find((b) => b.name !== byName.items[0].barangay)!;
    await ok('PUT', '/staff/users/mswdo2/grants', sa, {
      scope: [away.name],
      tabs: {
        residents: { subs: ['resident-registry'], items: { 'Resident registry': ['View'] } },
        notifications: { subs: ['delivery-log'], items: { 'Delivery log': ['View'] } },
      },
    });
    const far = await ok('GET', '/staff/delivery-log?limit=500', m);
    assert.ok(!JSON.stringify(far).includes('Perlita'));
    for (const q of ['perlita', referenceNumber]) assert.equal((await ok('GET', `/staff/delivery-log?q=${q}`, m)).total, 0, q);
  });
});
