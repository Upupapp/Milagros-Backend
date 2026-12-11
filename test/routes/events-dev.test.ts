import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { PERLITA, bearer, buildDemoApp, buildTestApp, multipart, signIn } from '../helpers.ts';

const reg = {
  first_name: 'Juana',
  last_name: 'Dela Prueba',
  birthdate: '1995-03-12',
  sex: 'Female',
  mobile: '09175550199',
  email: 'juana.events@example.com',
  barangay: 'Tawad',
  password: 'Correct-Horse1',
  terms_accepted: true,
};

describe('domain events → mock notifications (Sprint 7)', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00.000Z');
  before(async () => {
    app = await buildDemoApp({ FILES_ORPHAN_HOURS: 1 }, { clock });
  });
  after(() => app.close());

  it('registration emits account.registered; the welcome push shows up in /dev/notifications/sent as an FCM message', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/v1/citizen/register', payload: reg });
    assert.equal(r.statusCode, 201, r.body);
    const token = r.json().token;
    await app.inject({
      method: 'POST',
      url: '/api/v1/devices',
      headers: bearer(token),
      payload: { push_token: 'fcm-juana-1', platform: 'android' },
    });
    const ev = await app.deps.store.repo(C.outboxEvents).all({ type: 'account.registered' });
    assert.equal(ev.length, 1);
    const sent = (await app.inject({ method: 'GET', url: '/api/v1/dev/notifications/sent?identifier=juana.events@example.com' })).json()
      .items;
    assert.equal(sent.length, 1);
    assert.equal(sent[0].status, 'sent');
    assert.equal(sent[0].to, 'fcm-juana-1');
    assert.equal(sent[0].payload.token, 'fcm-juana-1');
    assert.equal(sent[0].payload.notification.title, 'Welcome to Milagros');
    assert.match(sent[0].payload.notification.body, /MM-RES-2026-\d{4}/);
    assert.equal(sent[0].payload.data.kind, 'account.welcome');
    assert.equal(sent[0].payload.android.priority, 'high');
    const inbox = await app.deps.store.repo(C.notifications).all({ user_id: sent[0].user_id });
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0]!.level, 'info');
  });

  it('a failed registration emits nothing', async () => {
    const before = await app.deps.store.repo(C.outboxEvents).count();
    const dup = await app.inject({ method: 'POST', url: '/api/v1/citizen/register', payload: { ...reg, email: 'other@example.com' } });
    assert.equal(dup.statusCode, 409);
    assert.equal(await app.deps.store.repo(C.outboxEvents).count(), before);
  });

  it('/dev/clock reads, advances, sets and resets the injected clock', async () => {
    const t0 = (await app.inject({ method: 'GET', url: '/api/v1/dev/clock' })).json();
    assert.equal(t0.adjustable, true);
    const adv = (await app.inject({ method: 'POST', url: '/api/v1/dev/clock', payload: { advance: '2h' } })).json();
    assert.equal(new Date(adv.now).getTime() - new Date(t0.now).getTime(), 2 * 3600_000);
    const set = (await app.inject({ method: 'POST', url: '/api/v1/dev/clock', payload: { set: '2026-12-25T00:00:00+08:00' } })).json();
    assert.equal(set.now, '2026-12-24T16:00:00.000Z');
    const reset = (await app.inject({ method: 'POST', url: '/api/v1/dev/clock', payload: { reset: true } })).json();
    assert.equal(reset.offset_ms, 0);
    for (const bad of [{}, { advance: 'soon' }, { advance: '1d', reset: true }]) {
      assert.equal((await app.inject({ method: 'POST', url: '/api/v1/dev/clock', payload: bad })).statusCode, 400);
    }
  });

  it('time travel runs recurring jobs: the hourly orphan cleanup removes stale uploads', async () => {
    const h = bearer(await signIn(app, PERLITA));
    const png = await sharp({ create: { width: 10, height: 10, channels: 3, background: '#000' } })
      .png()
      .toBuffer();
    const mp = multipart({ purpose: 'selfie' }, { data: png, contentType: 'image/png' });
    const f = (await app.inject({ method: 'POST', url: '/api/v1/files', headers: { ...h, ...mp.headers }, payload: mp.payload })).json();
    const res = (await app.inject({ method: 'POST', url: '/api/v1/dev/clock', payload: { advance: '3h' } })).json();
    assert.ok(res.drained.jobs >= 1);
    assert.ok((await app.deps.store.repo(C.files).get(f.id))!.deleted_at);
    const job = (await app.deps.store.repo(C.jobs).all({ name: 'files.cleanup' }))[0]!;
    assert.equal(job.status, 'done');
  });

  it('/dev/jobs/run drains on demand', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/v1/dev/jobs/run' });
    assert.equal(r.statusCode, 200);
    assert.deepEqual(Object.keys(r.json()).sort(), ['events', 'jobs']);
  });
});

describe('dev clock and notification routes are mock-only', () => {
  it('do not exist when AUTH_PROVIDER is not mock', async () => {
    const app = await buildTestApp({ AUTH_PROVIDER: 'none' });
    try {
      for (const [m, u] of [
        ['GET', '/api/v1/dev/clock'],
        ['POST', '/api/v1/dev/clock'],
        ['GET', '/api/v1/dev/notifications/sent'],
        ['POST', '/api/v1/dev/jobs/run'],
      ] as const) {
        assert.equal((await app.inject({ method: m, url: u, payload: m === 'POST' ? {} : undefined })).statusCode, 404, u);
      }
    } finally {
      await app.close();
    }
  });
});
