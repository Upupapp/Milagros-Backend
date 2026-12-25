import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { remindEvents } from '../../src/modules/notifications/service.ts';
import { NICANOR, PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, verifiedCitizen, type H } from '../request-helpers.ts';

describe('notifications (Sprint 25)', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00.000Z'); // 09:00 Manila
  let call: ReturnType<typeof caller>;
  let perlita: H;
  let nicanor: H;
  let sa: H;
  let viewer: H;

  const drain = () => app.deps.background.drain();
  const notes = (userId: string) => app.deps.store.repo(C.notifications).all({ user_id: userId });
  const logsFor = async (noteId: string) =>
    (await app.deps.store.repo(C.deliveryLog).all({ notification_id: noteId })).map((l) => l.status);
  const userIdOf = async (h: H) => (await call('GET', '/auth/me', h)).json().user.id as string;

  before(async () => {
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    perlita = bearer(await signIn(app, PERLITA));
    nicanor = bearer(await signIn(app, NICANOR));
    sa = bearer(await signIn(app, staff('sa')));
    viewer = bearer(await signIn(app, staff('viewer')));
  });
  after(async () => app.close());

  it('serves the inbox with unread counts per channel and read / read-all', async () => {
    const b = await call('POST', '/staff/broadcasts', sa, {
      title: 'Water interruption',
      body: 'No water in Matanglad from 1 PM to 5 PM today.',
      audience_barangays: ['Matanglad'],
    });
    assert.equal(b.statusCode, 201, b.body);
    assert.equal(b.json().status, 'Scheduled');
    await drain();
    const inbox = await call('GET', '/citizen/notifications?channel=advisories', perlita);
    assert.equal(inbox.statusCode, 200, inbox.body);
    const item = inbox.json().items.find((i: { kind: string }) => i.kind === 'broadcast');
    assert.ok(item, inbox.body);
    assert.equal(item.read, false);
    assert.equal(item.data.broadcast_id, b.json().id);
    const before = inbox.json().unread;
    assert.ok(before.advisories >= 1 && before.all >= before.advisories);
    assert.equal((await call('POST', `/citizen/notifications/${item.id}/read`, nicanor)).statusCode, 404);
    const r = await call('POST', `/citizen/notifications/${item.id}/read`, perlita);
    assert.equal(r.json().read, true);
    assert.equal((await call('GET', '/citizen/notifications', perlita)).json().unread.advisories, before.advisories - 1);
    const all = await call('POST', '/citizen/notifications/read-all', perlita, {});
    assert.equal(all.statusCode, 200);
    assert.equal((await call('GET', '/citizen/notifications?unread=true', perlita)).json().items.length, 0);
    // Cursor paging.
    const p1 = (await call('GET', '/citizen/notifications?limit=1', perlita)).json();
    assert.equal(p1.items.length, 1);
    if (p1.next_cursor)
      assert.notEqual(
        (await call('GET', `/citizen/notifications?limit=1&cursor=${p1.next_cursor}`, perlita)).json().items[0].id,
        p1.items[0].id,
      );
    assert.equal((await app.deps.store.repo(C.broadcasts).get(b.json().id))!.status, 'Sent');
  });

  it('keeps Emergency on, mutes other channels and sends opt-in Balita only to residents who asked', async () => {
    const d = (await call('GET', '/citizen/notification-preferences', perlita)).json();
    assert.equal(d.channels.balita, false);
    assert.equal(d.channels.emergency_advisories, true);
    assert.deepEqual(d.locked, ['emergency_advisories']);
    assert.equal(
      (await call('PUT', '/citizen/notification-preferences', perlita, { channels: { emergency_advisories: false } })).json().error.code,
      'EMERGENCY_LOCKED',
    );
    assert.equal(
      (await call('PUT', '/citizen/notification-preferences', perlita, { quiet_hours: { enabled: true, start: '22:00', end: '22:00' } }))
        .statusCode,
      400,
    );
    const x = await verifiedCitizen(app, { first: 'Rosario', last: 'Bacolodnon', mobile: '09175550101', barangay: 'Bacolod' });
    const put = await call('PUT', '/citizen/notification-preferences', x.h, { channels: { general_advisories: false, balita: true } });
    assert.equal(put.statusCode, 200, put.body);
    assert.equal(put.json().channels.balita, true);
    const b = await call('POST', '/staff/broadcasts', sa, {
      title: 'Bacolod clean-up',
      body: 'Clean-up drive on Saturday morning.',
      audience_barangays: ['Bacolod'],
    });
    await drain();
    const note = (await notes(x.userId)).find((n) => n.data['broadcast_id'] === b.json().id)!;
    assert.ok(note, 'muted channels still keep the inbox item');
    assert.deepEqual(await logsFor(note.id), ['muted']);
    const log = (await call('GET', `/staff/delivery-log?broadcast_id=${b.json().id}`, sa)).json();
    assert.ok(log.summary.muted >= 1);
    assert.equal(
      (await call('GET', '/staff/broadcasts', sa)).json().items.find((i: { id: string }) => i.id === b.json().id).delivery.muted >= 1,
      true,
    );

    const post = await call('POST', '/staff/posts', sa, { title: 'Municipal fiesta schedule', body: 'The fiesta programme is out.' });
    assert.equal(post.statusCode, 201, post.body);
    assert.equal((await call('POST', `/staff/posts/${post.json().id}/publish`, sa)).statusCode, 200);
    await drain();
    assert.ok((await notes(x.userId)).some((n) => n.kind === 'post.published'));
    assert.ok(!(await notes(await userIdOf(perlita))).some((n) => n.kind === 'post.published'));
  });

  it('silences pushes during quiet hours, except Emergency', async () => {
    const y = await verifiedCitizen(app, { first: 'Teodora', last: 'Tawadnon', mobile: '09175550102', barangay: 'Tawad' });
    assert.equal((await call('POST', '/devices', y.h, { push_token: 'tok-teodora-0001', platform: 'android' })).statusCode, 201);
    assert.equal(
      (await call('PUT', '/citizen/notification-preferences', y.h, { quiet_hours: { enabled: true, start: '08:00', end: '10:00' } }))
        .statusCode,
      200,
    );
    // An Emergency (urgent) advisory notice. The older advisory route no longer notifies (BE-14, QA-04 H6); S04 danger
    // advisories reach residents as urgent notices like this one.
    await app.deps.store.run((tx) =>
      app.deps.notifier.notify(tx, {
        user_id: y.userId,
        category: 'advisories',
        kind: 'alert.published',
        level: 'urgent',
        title: 'Evacuate now',
        body: 'Pre-emptive evacuation for low-lying Tawad.',
        deep_link: 'milagros://advisories',
        data: {},
        dedupe_key: 'quiet-hours-urgent',
      }),
    );
    await drain();
    const urgent = (await notes(y.userId)).find((n) => n.kind === 'alert.published')!;
    assert.equal(urgent.level, 'urgent');
    assert.deepEqual(await logsFor(urgent.id), ['sent']);
    const sent = (await app.deps.store.repo(C.deliveryLog).all({ notification_id: urgent.id }))[0]!;
    assert.equal((sent.payload as { android: { notification: { channel_id: string } } }).android.notification.channel_id, 'emergency');

    const b = await call('POST', '/staff/broadcasts', sa, {
      title: 'Tawad assembly',
      body: 'Barangay assembly at 3 PM.',
      audience_barangays: ['Tawad'],
    });
    await drain();
    const quiet = (await notes(y.userId)).find((n) => n.data['broadcast_id'] === b.json().id)!;
    const ql = (await app.deps.store.repo(C.deliveryLog).all({ notification_id: quiet.id }))[0]!;
    assert.equal(ql.status, 'sent');
    const qp = ql.payload as { data: Record<string, string>; apns: { payload: { aps: Record<string, unknown> } } };
    assert.equal(qp.data['quiet'], 'true', 'quiet hours: delivered without sound');
    assert.equal('sound' in qp.apns.payload.aps, false);
    assert.equal(
      'sound' in (sent.payload as { apns: { payload: { aps: Record<string, unknown> } } }).apns.payload.aps,
      true,
      'Emergency still rings',
    );
    clock.advance(61 * 60_000);
    const b2 = await call('POST', '/staff/broadcasts', sa, {
      title: 'Tawad assembly moved',
      body: 'Assembly moved to 4 PM.',
      audience_barangays: ['Tawad'],
    });
    await drain();
    const loud = (await notes(y.userId)).find((n) => n.data['broadcast_id'] === b2.json().id)!;
    assert.equal(
      ((await app.deps.store.repo(C.deliveryLog).all({ notification_id: loud.id }))[0]!.payload as { data: Record<string, string> }).data[
        'quiet'
      ],
      undefined,
    );
  });

  it('lets template edits reword messages and pauses stop the push', async () => {
    sa = bearer(await signIn(app, staff('sa')));
    viewer = bearer(await signIn(app, staff('viewer')));
    const list = (await call('GET', '/staff/notification-templates', sa)).json();
    assert.equal(list.items.length, 13, "the portal's 12 + verification.info_requested (v1.1.1)");
    assert.equal((await call('PATCH', '/staff/notification-templates/verification.approved', viewer, { title: 'x' })).statusCode, 403);
    assert.equal((await call('PATCH', '/staff/notification-templates/nope', sa, { title: 'x' })).statusCode, 404);
    const t = await call('PATCH', '/staff/notification-templates/verification.approved', sa, {
      title: 'Welcome, verified resident! {title}',
    });
    assert.equal(t.statusCode, 200, t.body);
    assert.equal(t.json().edited_by, 'Super Admin');
    const v = await verifiedCitizen(app, { first: 'Lourdes', last: 'Tempo', mobile: '09175550103', barangay: 'Matanglad' });
    await drain();
    const n = (await notes(v.userId)).find((x) => x.kind === 'verification.approved')!;
    assert.equal(n.title, 'Welcome, verified resident! You are verified');
    await call('PATCH', '/staff/notification-templates/verification.approved', sa, { status: 'Paused' });
    const w = await verifiedCitizen(app, { first: 'Milagros', last: 'Pausa', mobile: '09175550104', barangay: 'Matanglad' });
    await drain();
    const m = (await notes(w.userId)).find((x) => x.kind === 'verification.approved')!;
    assert.deepEqual(await logsFor(m.id), ['paused']);
  });

  it('keeps broadcasts inside the sender scope, schedules and cancels them', async () => {
    const cur = (await call('GET', '/staff/users/mswdo2', sa)).json().person;
    const g = await call('PUT', '/staff/users/mswdo2/grants', sa, {
      tabs: {
        ...cur.tabs,
        notifications: { subs: ['broadcasts', 'delivery-log'], items: { Broadcasts: ['View', 'Send'], 'Delivery log': ['View'] } },
      },
    });
    assert.equal(g.statusCode, 200, g.body);
    const m = bearer(await signIn(app, staff('mswdo2')));
    assert.equal(
      (await call('POST', '/staff/broadcasts', m, { title: 'Everyone', body: 'Whole LGU message' })).json().error.code,
      'OUT_OF_SCOPE',
    );
    assert.equal(
      (await call('POST', '/staff/broadcasts', m, { title: 'Matanglad', body: 'Not mine', audience_barangays: ['Matanglad'] })).statusCode,
      403,
    );
    assert.equal(
      (await call('POST', '/staff/broadcasts', viewer, { title: 'Nope', body: 'View only', audience_barangays: ['Tawad'] })).statusCode,
      403,
    );
    const later = new Date(clock.now().getTime() + 2 * 3600_000).toISOString();
    const s = await call('POST', '/staff/broadcasts', m, {
      title: 'AICS payout',
      body: 'Payout at the barangay hall tomorrow.',
      audience_barangays: ['Tawad', 'Bacolod'],
      scheduled_at: later,
    });
    assert.equal(s.statusCode, 201, s.body);
    const c = await call('POST', '/staff/broadcasts', m, {
      title: 'Cancelled one',
      body: 'This will not go.',
      audience_barangays: ['Tawad'],
      scheduled_at: later,
    });
    assert.equal((await call('POST', `/staff/broadcasts/${c.json().id}/cancel`, m)).json().status, 'Cancelled');
    assert.equal((await call('POST', `/staff/broadcasts/${c.json().id}/cancel`, m)).json().error.code, 'NOT_SCHEDULED');
    await drain();
    assert.equal((await app.deps.store.repo(C.broadcasts).get(s.json().id))!.status, 'Scheduled');
    const mine = (await call('GET', '/staff/broadcasts', m)).json().items;
    assert.ok(mine.every((i: { audience_barangays: string[] }) => i.audience_barangays.some((x) => x === 'Tawad' || x === 'Bacolod')));
    clock.advance(2 * 3600_000 + 60_000);
    await drain();
    const sent = (await app.deps.store.repo(C.broadcasts).get(s.json().id))!;
    assert.equal(sent.status, 'Sent');
    const audience = (await app.deps.store.repo(C.residentAccounts).all()).filter(
      (a) => !a.blocked && ['Tawad', 'Bacolod'].includes(a.barangay),
    ).length;
    assert.equal(sent.recipients, audience);
    assert.equal((await app.deps.store.repo(C.broadcasts).get(c.json().id))!.status, 'Cancelled');
    const m2 = bearer(await signIn(app, staff('mswdo2')));
    const log = (await call('GET', '/staff/delivery-log', m2)).json();
    assert.ok(log.items.every((i: { barangay: string | null }) => i.barangay === 'Tawad' || i.barangay === 'Bacolod'));
  });

  it('reminds Interested residents the day before an event, once', async () => {
    sa = bearer(await signIn(app, staff('sa')));
    perlita = bearer(await signIn(app, PERLITA));
    const tomorrow = new Date(clock.now().getTime() + 8 * 3600_000 + 86_400_000).toISOString().slice(0, 10);
    const e = await call('POST', '/staff/events', sa, {
      title: 'Medical mission',
      starts_on: tomorrow,
      venue: 'Municipal gym',
      time_label: '8:00 AM',
    });
    assert.equal(e.statusCode, 201, e.body);
    assert.equal((await call('POST', `/staff/events/${e.json().id}/publish`, sa)).statusCode, 200);
    assert.equal((await call('POST', `/events/${e.json().id}/interest`, perlita)).statusCode, 200);
    await remindEvents(app.deps);
    await remindEvents(app.deps);
    const uid = await userIdOf(perlita);
    const r = (await notes(uid)).filter((n) => n.kind === 'event.reminder');
    assert.equal(r.length, 1);
    assert.match(r[0]!.body, /Medical mission is tomorrow/);
    // Events is opt-in: Perlita did not opt in, so the publish itself did not notify her.
    await drain();
    assert.ok(!(await notes(uid)).some((n) => n.kind === 'event.published'));
  });
});
