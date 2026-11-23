/**
 * v1.1.5 portal asks (Gaston, A5): signed file links work cross-site from CORS_ORIGINS only; expected_version on
 * directory, FAQ, notification template and retention writes; single-record GETs for directory items; broadcast
 * fan-out progress.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { recordFailedBroadcastChunk, sendBroadcast, sendBroadcastChunk } from '../../src/modules/notifications/service.ts';
import { bearer, buildDemoApp, PERLITA, signIn } from '../helpers.ts';
import { caller, type H, staff, uploadAs } from '../request-helpers.ts';

const PORTAL = 'http://localhost:4200';
const EVIL = 'https://evil.example';

describe('v1.1.5 portal (A5)', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T02:00:00.000Z');
  let call: ReturnType<typeof caller>;
  let sa: H;
  let citizen: H;

  before(async () => {
    app = await buildDemoApp({ CORS_ORIGINS: `${PORTAL},https://portal.milagros.example` }, { clock });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    citizen = bearer(await signIn(app, PERLITA));
  });
  after(() => app.close());

  const code = (r: { json: () => { error?: { code: string } } }) => r.json().error?.code;

  describe('6. signed file links cross-site', () => {
    it('loads from an allowed portal origin (img/fetch/frame), not from another site; expiry and signature still hold', async () => {
      const id = await uploadAs(app, citizen);
      // Preflight for GET /files/:id/url (Authorization header) from the portal: allowed; from another site: no CORS grant.
      const pre = await app.inject({
        method: 'OPTIONS',
        url: `/api/v1/files/${id}/url`,
        headers: { origin: PORTAL, 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' },
      });
      assert.ok(pre.statusCode < 300 && pre.headers['access-control-allow-origin'] === PORTAL, String(pre.statusCode));
      const preBad = await app.inject({
        method: 'OPTIONS',
        url: `/api/v1/files/${id}/url`,
        headers: { origin: EVIL, 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' },
      });
      assert.equal(preBad.headers['access-control-allow-origin'], undefined);

      const signed = await app.inject({ method: 'GET', url: `/api/v1/files/${id}/url`, headers: { ...sa, origin: PORTAL } });
      assert.equal(signed.statusCode, 200, signed.body);
      assert.equal(signed.headers['access-control-allow-origin'], PORTAL);
      const { url, path } = signed.json() as { url: string; path: string };
      assert.match(url, /^http:\/\/[^/]+\/api\/v1\/files\/[^/]+\/raw\?exp=\d+&sig=/, 'absolute, API origin');

      // fetch() from the portal: CORS grant, and CORP lets the bytes cross sites; no credentials needed (signature in the URL).
      const fromPortal = await app.inject({ method: 'GET', url: path, headers: { origin: PORTAL } });
      assert.equal(fromPortal.statusCode, 200);
      assert.equal(fromPortal.headers['access-control-allow-origin'], PORTAL);
      assert.equal(fromPortal.headers['access-control-allow-credentials'], undefined);
      assert.equal(fromPortal.headers['cross-origin-resource-policy'], 'cross-origin');
      assert.equal(fromPortal.headers['x-frame-options'], undefined, 'PDF preview in a portal frame');
      assert.match(
        String(fromPortal.headers['content-security-policy']),
        new RegExp(`frame-ancestors ${PORTAL} https://portal\\.milagros\\.example`),
      );
      assert.match(String(fromPortal.headers['vary']), /Origin/);
      assert.equal(fromPortal.headers['cache-control'], 'private, max-age=60');
      // <img> from the portal page (no Origin, Referer = the portal page).
      const img = await app.inject({ method: 'GET', url: path, headers: { referer: 'https://portal.milagros.example/requests/123' } });
      assert.equal(img.headers['cross-origin-resource-policy'], 'cross-origin');
      // Opening the link directly (download, new tab): no Origin or Referer.
      assert.equal((await app.inject({ method: 'GET', url: path })).headers['cross-origin-resource-policy'], 'cross-origin');

      // Another site: no CORS grant, CORP stays same-site (the browser refuses the bytes), not frameable by it.
      const fromEvil = await app.inject({ method: 'GET', url: path, headers: { origin: EVIL } });
      assert.equal(fromEvil.headers['access-control-allow-origin'], undefined);
      assert.equal(fromEvil.headers['cross-origin-resource-policy'], 'same-site');
      assert.doesNotMatch(String(fromEvil.headers['content-security-policy']), /evil/);
      const imgEvil = await app.inject({ method: 'GET', url: path, headers: { referer: `${EVIL}/page` } });
      assert.equal(imgEvil.headers['cross-origin-resource-policy'], 'same-site');
      const opaque = await app.inject({ method: 'GET', url: path, headers: { origin: 'null' } });
      assert.equal(opaque.headers['cross-origin-resource-policy'], 'same-site');

      // Other API responses keep CORP same-site and frame DENY.
      const meta = await app.inject({ method: 'GET', url: `/api/v1/files/${id}`, headers: { ...sa, origin: PORTAL } });
      assert.equal(meta.headers['cross-origin-resource-policy'], 'same-site');
      assert.equal(meta.headers['x-frame-options'], 'DENY');

      // Still private: a tampered signature and an expired link are refused; no token is not enough to mint one.
      assert.equal(
        code(await app.inject({ method: 'GET', url: path.replace(/sig=.{4}/, 'sig=AAAA'), headers: { origin: PORTAL } })),
        'BAD_SIGNATURE',
      );
      assert.equal((await app.inject({ method: 'GET', url: `/api/v1/files/${id}/url`, headers: { origin: PORTAL } })).statusCode, 401);
      clock.advance(app.config.FILES_URL_TTL_S * 1000 + 1000);
      assert.equal(code(await app.inject({ method: 'GET', url: path, headers: { origin: PORTAL } })), 'URL_EXPIRED');
    });

    it('signs URLs on PUBLIC_BASE_URL (the public API origin), not the internal host', async () => {
      const app2 = await buildDemoApp({ PUBLIC_BASE_URL: 'https://api.milagros.example/' });
      try {
        const c = bearer(await signIn(app2, PERLITA));
        const id = await uploadAs(app2, c);
        const r = (await app2.inject({ method: 'GET', url: `/api/v1/files/${id}/url`, headers: { ...c, host: '10.0.0.7:8080' } })).json();
        assert.ok(r.url.startsWith('https://api.milagros.example/api/v1/files/'), r.url);
        assert.equal((await app2.inject({ method: 'GET', url: r.path })).statusCode, 200);
      } finally {
        await app2.close();
      }
    });
  });

  describe('7. expected_version on settings-type writes (0 is checked too)', () => {
    const conflict = (
      r: { statusCode: number; json: () => { error?: { code: string; details?: Record<string, unknown> } } },
      expected: number,
    ) => {
      assert.equal(r.statusCode, 409);
      assert.equal(code(r), 'VERSION_CONFLICT');
      assert.equal(r.json().error?.details?.['expected'], expected);
    };

    it('offices and officials (PATCH and DELETE)', async () => {
      const off = (await call('POST', '/staff/directory/offices', sa, { key: 'v115-office', name: 'Test Office' })).json();
      assert.equal(typeof off.version, 'number');
      conflict(
        await call('PATCH', `/staff/directory/offices/${off.id}`, sa, { name: 'Stale', expected_version: off.version + 1 }),
        off.version + 1,
      );
      if (off.version !== 0)
        conflict(await call('PATCH', `/staff/directory/offices/${off.id}`, sa, { name: 'Zero', expected_version: 0 }), 0);
      const ok = await call('PATCH', `/staff/directory/offices/v115-office`, sa, { name: 'Renamed Office', expected_version: off.version });
      assert.equal(ok.statusCode, 200, ok.body);
      assert.equal(ok.json().version, off.version + 1);
      conflict(await call('DELETE', `/staff/directory/offices/${off.id}?expected_version=${off.version}`, sa), off.version);
      assert.equal((await call('DELETE', `/staff/directory/offices/${off.id}?expected_version=${off.version + 1}`, sa)).statusCode, 200);

      const o = (
        await call('POST', '/staff/directory/officials', sa, {
          name: 'Hon. Test Person',
          position: 'Kagawad',
          kind: 'sb_member',
          source: 'Synthetic test row',
        })
      ).json();
      conflict(
        await call('PATCH', `/staff/directory/officials/${o.id}`, sa, { term: '2025-2028', expected_version: o.version + 5 }),
        o.version + 5,
      );
      assert.equal(
        (await call('PATCH', `/staff/directory/officials/${o.id}`, sa, { term: '2025-2028', expected_version: o.version })).json().version,
        o.version + 1,
      );
      assert.equal((await call('DELETE', `/staff/directory/officials/${o.id}?expected_version=${o.version + 1}`, sa)).statusCode, 200);
    });

    it('barangay halls and office hours (week version)', async () => {
      const hall = (await call('GET', '/staff/directory/halls/Tawad', sa)).json();
      conflict(
        await call('PATCH', `/staff/directory/halls/${hall.id}`, sa, { captain: 'Kap. Test', expected_version: hall.version + 1 }),
        hall.version + 1,
      );
      const h2 = await call('PATCH', '/staff/directory/halls/Tawad', sa, { captain: 'Kap. Test', expected_version: hall.version });
      assert.equal(h2.json().version, hall.version + 1);

      const hours = (await call('GET', '/staff/directory/hours', sa)).json();
      const v = hours.versions.standard as number;
      const week = (await call('GET', '/staff/directory/hours/standard', sa)).json();
      assert.equal(week.version, v);
      const days = week.days.map((d: { day: string; open: string | null; close: string | null }) => ({
        day: d.day,
        open: d.open,
        close: d.close,
      }));
      days[4] = { day: 'Friday', open: '08:00', close: '12:00' };
      conflict(await call('PUT', '/staff/directory/hours/standard', sa, { days, expected_version: v - 1 }), v - 1);
      const put = await call('PUT', '/staff/directory/hours/standard', sa, { days, expected_version: v });
      assert.equal(put.statusCode, 200, put.body);
      assert.ok(put.json().version > v);
      conflict(await call('PUT', '/staff/directory/hours/standard', sa, { days, expected_version: v }), v);
      const same = await call('PUT', '/staff/directory/hours/standard', sa, { days, expected_version: put.json().version });
      assert.equal(same.json().version, put.json().version, 'a no-op keeps the version');
    });

    it('FAQ, notification templates and retention rules', async () => {
      const f = (
        await call('POST', '/staff/faq', sa, { section: 'Testing', question: 'Is this a test question?', answer: 'Yes, a synthetic one.' })
      ).json();
      assert.equal(typeof f.version, 'number');
      conflict(await call('PATCH', `/staff/faq/${f.id}`, sa, { status: 'Published', expected_version: f.version + 1 }), f.version + 1);
      const fp = await call('PATCH', `/staff/faq/${f.id}`, sa, { status: 'Published', expected_version: f.version });
      assert.equal(fp.json().version, f.version + 1);
      conflict(await call('DELETE', `/staff/faq/${f.id}?expected_version=${f.version}`, sa), f.version);
      assert.equal((await call('DELETE', `/staff/faq/${f.id}?expected_version=${f.version + 1}`, sa)).statusCode, 200);

      const t = (await call('GET', '/staff/notification-templates', sa)).json().items[0];
      assert.equal(typeof t.version, 'number');
      conflict(
        await call('PATCH', `/staff/notification-templates/${t.key}`, sa, { status: 'Paused', expected_version: t.version + 1 }),
        t.version + 1,
      );
      const tp = await call('PATCH', `/staff/notification-templates/${t.key}`, sa, {
        status: t.status === 'Paused' ? 'Active' : 'Paused',
        expected_version: t.version,
      });
      assert.equal(tp.json().version, t.version + 1);

      const rule = (await call('GET', '/staff/settings/retention', sa))
        .json()
        .items.find((r: { record: string }) => r.record === 'payments');
      assert.equal(rule.version, 0, 'never set');
      conflict(
        await call('PUT', '/staff/settings/retention/payments', sa, {
          keep_days: 3650,
          action: 'archive',
          basis: 'COA rules, synthetic test',
          expected_version: 1,
        }),
        1,
      );
      const r1 = await call('PUT', '/staff/settings/retention/payments', sa, {
        keep_days: 3650,
        action: 'archive',
        basis: 'COA rules, synthetic test',
        expected_version: 0,
      });
      assert.equal(r1.json().version, 1);
      conflict(
        await call('PUT', '/staff/settings/retention/payments', sa, {
          keep_days: 1825,
          action: 'archive',
          basis: 'COA rules, synthetic test',
          expected_version: 0,
        }),
        0,
      );
      assert.equal(
        (
          await call('PUT', '/staff/settings/retention/payments', sa, {
            keep_days: 1825,
            action: 'archive',
            basis: 'COA rules, synthetic test',
            expected_version: 1,
          })
        ).json().version,
        2,
      );
      // Without expected_version the write still works (last write wins, as before).
      assert.equal(
        (
          await call('PUT', '/staff/settings/retention/payments', sa, {
            keep_days: 1825,
            action: 'keep',
            basis: 'COA rules, synthetic test',
          })
        ).statusCode,
        200,
      );
    });
  });

  describe('8. single-record GETs for directory items', () => {
    it('office (id or key), official, hall (id or barangay), week; 404 for unknown', async () => {
      const off = (await call('GET', '/staff/directory/offices/mswdo', sa)).json();
      assert.equal(off.key, 'mswdo');
      assert.equal((await call('GET', `/staff/directory/offices/${off.id}`, sa)).json().key, 'mswdo');
      const anyOfficial = (await call('GET', '/staff/directory/officials', sa)).json().items[0];
      assert.deepEqual((await call('GET', `/staff/directory/officials/${anyOfficial.id}`, sa)).json(), anyOfficial);
      const hall = (await call('GET', '/staff/directory/halls/tawad', sa)).json();
      assert.equal(hall.barangay, 'Tawad');
      assert.equal((await call('GET', `/staff/directory/halls/${hall.id}`, sa)).json().id, hall.id);
      assert.equal((await call('GET', '/staff/directory/hours/five_day', sa)).json().days.length, 7);
      assert.equal(code(await call('GET', '/staff/directory/offices/nope', sa)), 'NOT_FOUND');
      assert.equal(code(await call('GET', '/staff/directory/halls/nowhere', sa)), 'NOT_FOUND');
      assert.equal((await call('GET', '/staff/directory/offices/mswdo', citizen)).statusCode, 403);
    });
  });

  describe('9. broadcast progress', () => {
    const progress = async (id: string) => (await call('GET', `/staff/broadcasts/${id}`, sa)).json().progress;
    const schedule = async () => {
      const r = await call('POST', '/staff/broadcasts', sa, {
        title: 'Progress test',
        body: 'Synthetic.',
        audience_barangays: ['Tawad'],
        scheduled_at: new Date(clock.now().getTime() + 3600_000).toISOString(),
      });
      assert.equal(r.statusCode, 201, r.body);
      return r.json() as { id: string; progress: Record<string, unknown> };
    };

    it('queued → sending → done, from counters written per chunk; on the list too', async () => {
      const b = await schedule();
      assert.deepEqual(b.progress, {
        status: 'queued',
        total: 0,
        sent: 0,
        skipped: 0,
        failed: 0,
        pending: 0,
        chunks_total: 0,
        chunks_done: 0,
        chunks_failed: 0,
        percent: 0,
      });
      await sendBroadcast(app.deps, b.id);
      const audience = (await app.deps.store.repo(C.residentAccounts).all({ barangay: 'Tawad' })).filter((a) => !a.blocked).length;
      assert.ok(audience > 0);
      const mid = await progress(b.id);
      assert.deepEqual(
        { s: mid.status, t: mid.total, p: mid.pending, c: mid.chunks_done },
        { s: 'sending', t: audience, p: audience, c: 0 },
      );
      const jobs = (await app.deps.store.repo(C.jobs).all({ name: 'broadcast.chunk' })).filter((j) => j.payload['broadcast_id'] === b.id);
      for (const j of jobs) await sendBroadcastChunk(app.deps, b.id, j.payload['user_ids'] as string[]);
      const done = await progress(b.id);
      assert.equal(done.status, 'done');
      assert.equal(done.sent + done.skipped + done.failed, audience);
      assert.deepEqual(
        { p: done.pending, pc: done.percent, ct: done.chunks_total, cd: done.chunks_done },
        { p: 0, pc: 100, ct: jobs.length, cd: jobs.length },
      );
      const listed = (await call('GET', '/staff/broadcasts', sa)).json().items.find((x: { id: string }) => x.id === b.id);
      assert.deepEqual(listed.progress, done);
      assert.equal(code(await call('GET', '/staff/broadcasts/nope', sa)), 'NOT_FOUND');
    });

    it('a chunk that fails on its last attempt counts as failed and the broadcast still completes', async () => {
      const b = await schedule();
      await sendBroadcast(app.deps, b.id);
      const job = (await app.deps.store.repo(C.jobs).all({ name: 'broadcast.chunk' })).find((j) => j.payload['broadcast_id'] === b.id)!;
      const n = (job.payload['user_ids'] as string[]).length;
      // Last attempt, and the notifier is down.
      await app.deps.store.repo(C.jobs).update(job.id, { attempts: job.max_attempts - 1 });
      const notifier = app.deps.notifier as { notify: (...a: unknown[]) => unknown };
      const orig = notifier.notify;
      notifier.notify = async () => {
        throw new Error('notifier down (test)');
      };
      try {
        await app.deps.jobs.runDue();
      } finally {
        notifier.notify = orig;
      }
      assert.equal((await app.deps.store.repo(C.jobs).get(job.id))!.status, 'dead');
      const p = await progress(b.id);
      assert.deepEqual({ s: p.status, f: p.failed, cf: p.chunks_failed, sent: p.sent }, { s: 'done', f: n, cf: 1, sent: 0 });
      // Recording again after the broadcast is done changes nothing.
      await recordFailedBroadcastChunk(app.deps, b.id, job.payload['user_ids'] as string[]);
      assert.equal((await progress(b.id)).failed, n);
    });
  });
});
