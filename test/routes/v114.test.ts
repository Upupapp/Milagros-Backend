/**
 * v1.1.4: pickup barangay scope, program window VERSION_CONFLICT, id_checked deprecation in the contract, draft media
 * for posts/events, aspect ratios per upload purpose (+ the `welcome` alias), and the advisory audience count.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { C } from '../../src/data/collections.ts';
import { bearer, buildDemoApp, multipart, PERLITA, signIn } from '../helpers.ts';
import { caller, type H, staff, uploadAs } from '../request-helpers.ts';

describe('v1.1.4', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  let tawad1: H;
  let editor: H;
  let citizen: H;

  before(async () => {
    app = await buildDemoApp();
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    tawad1 = bearer(await signIn(app, staff('tawad1')));
    editor = bearer(await signIn(app, staff('editor1')));
    citizen = bearer(await signIn(app, PERLITA));
  });
  after(() => app.close());

  const code = (r: { json: () => { error?: { code: string } } }) => r.json().error?.code;
  const upload = async (purpose: string, w: number, h: number, as: H = sa) => {
    const png = await sharp({ create: { width: w, height: h, channels: 3, background: '#4a7' } })
      .png()
      .toBuffer();
    const mp = multipart({ purpose }, { data: png, contentType: 'image/png', filename: 'x.png' });
    return app.inject({ method: 'POST', url: '/api/v1/files', headers: { ...as, ...mp.headers }, payload: mp.payload });
  };

  describe('a. pickup barangay filter is scope-checked', () => {
    it('a barangay outside your scope is 403 OUT_OF_SCOPE (was an empty list); in scope still filters', async () => {
      const ok = await call('GET', '/staff/pickup?kind=dokyu&status=all&barangay=Tawad', tawad1);
      assert.equal(ok.statusCode, 200, ok.body);
      assert.ok(ok.json().items.every((x: { barangay: string }) => x.barangay === 'Tawad'));
      const out = await call('GET', '/staff/pickup?kind=dokyu&barangay=Matanglad', tawad1);
      assert.equal(out.statusCode, 403);
      assert.equal(code(out), 'OUT_OF_SCOPE');
      const b = (await app.deps.store.repo(C.barangays).findOne({ name: 'Matanglad' }))!;
      assert.equal(code(await call('GET', `/staff/pickup?kind=dokyu&barangay_id=${b.id}`, tawad1)), 'OUT_OF_SCOPE');
      assert.equal((await call('GET', '/staff/pickup?kind=dokyu&barangay=Matanglad', sa)).statusCode, 200, 'LGU-wide staff');
      assert.equal((await call('GET', '/staff/pickup?kind=dokyu&barangay=Nowhere', sa)).statusCode, 400);
    });
  });

  describe('b. program window conflicts', () => {
    it('a stale window version is 409 VERSION_CONFLICT with expected/actual', async () => {
      const w0 = (await call('GET', '/staff/programs/tulong_medical/window', sa)).json();
      const r = await call('PUT', '/staff/programs/tulong_medical/window', sa, {
        open: false,
        reason: 'Budget used up',
        expected_version: w0.version + 7,
      });
      assert.equal(r.statusCode, 409);
      assert.equal(code(r), 'VERSION_CONFLICT');
      assert.deepEqual(
        { e: r.json().error.details.expected, a: r.json().error.details.actual, v: r.json().error.details.version },
        { e: w0.version + 7, a: w0.version, v: w0.version },
      );
    });
  });

  describe('c. id_checked is deprecated in the contract', () => {
    it('OpenAPI marks id_checked deprecated, to be removed in v1.2.0 (transition and payouts)', async () => {
      const doc = (await app.inject({ method: 'GET', url: '/openapi.json' })).json();
      const props: Array<{ deprecated?: boolean; description?: string }> = [];
      const walk = (n: unknown): void => {
        if (!n || typeof n !== 'object') return;
        const o = n as Record<string, unknown>;
        const p = o['properties'] as Record<string, { deprecated?: boolean; description?: string }> | undefined;
        if (p?.['id_checked']) props.push(p['id_checked']);
        for (const v of Object.values(o)) walk(v);
      };
      walk(doc.paths);
      assert.ok(props.length >= 2, 'transition + payouts');
      for (const p of props) {
        assert.equal(p.deprecated, true);
        assert.match(p.description ?? '', /removed in v1\.2\.0/);
      }
    });
  });

  describe('d. draft media for Balita posts and events', () => {
    it('post media: staff and the uploader only until the post is published', async () => {
      const media = await uploadAs(app, sa, 'post_media');
      assert.equal((await call('GET', `/files/${media}/url`, citizen)).statusCode, 403, 'unattached upload');
      const d = await call('POST', '/staff/posts', sa, {
        title: 'Draft media check',
        body: 'This draft has a picture that is not public yet.',
        media: [{ file_id: media }],
      });
      assert.equal(d.statusCode, 201, d.body);
      assert.equal((await call('GET', `/files/${media}/url`, citizen)).statusCode, 403, 'draft post');
      assert.equal((await call('GET', `/public-files/${media}`)).statusCode, 404);
      assert.equal((await call('GET', `/files/${media}/url`, sa)).statusCode, 200, 'the uploader');
      assert.equal((await call('GET', `/files/${media}/url`, editor)).statusCode, 200, 'Balita staff');
      assert.equal((await call('POST', `/staff/posts/${d.json().id}/publish`, sa)).statusCode, 200);
      assert.equal((await call('GET', `/files/${media}/url`, citizen)).statusCode, 200, 'published');
      assert.equal((await call('GET', `/public-files/${media}`)).statusCode, 200);
    });
    it('event image: staff and the uploader only until the event is published', async () => {
      const img = await uploadAs(app, sa, 'post_media');
      const e = await call('POST', '/staff/events', sa, {
        title: 'Draft event image',
        starts_on: '2026-12-01',
        venue: 'Municipal Gym',
        image_file_id: img,
      });
      assert.equal(e.statusCode, 201, e.body);
      assert.equal((await call('GET', `/files/${img}/url`, citizen)).statusCode, 403);
      assert.equal((await call('GET', `/files/${img}/url`, editor)).statusCode, 200);
      assert.equal((await call('POST', `/staff/events/${e.json().id}/publish`, sa)).statusCode, 200);
      assert.equal((await call('GET', `/files/${img}/url`, citizen)).statusCode, 200);
    });
  });

  describe('e. aspect ratio per upload purpose; `welcome` alias', () => {
    it('banner 16:9, poster 3:4, welcome_screen 9:19.5 within ±3%; 422 IMAGE_ASPECT_RATIO with expected/actual', async () => {
      assert.equal((await upload('banner', 1600, 900)).statusCode, 201);
      assert.equal((await upload('banner', 1600, 920)).statusCode, 201, 'within 3%');
      const bad = await upload('banner', 1000, 1000);
      assert.equal(bad.statusCode, 422);
      assert.equal(code(bad), 'IMAGE_ASPECT_RATIO');
      const d = bad.json().error.details;
      assert.deepEqual(
        {
          purpose: d.purpose,
          expected: d.expected,
          expected_ratio: d.expected_ratio,
          actual_ratio: d.actual_ratio,
          width: d.width,
          height: d.height,
          tolerance: d.tolerance,
        },
        { purpose: 'banner', expected: '16:9', expected_ratio: 1.778, actual_ratio: 1, width: 1000, height: 1000, tolerance: 0.03 },
      );
      assert.equal((await upload('poster', 900, 1200)).statusCode, 201);
      assert.equal(code(await upload('poster', 1200, 900)), 'IMAGE_ASPECT_RATIO');
      assert.equal((await upload('welcome_screen', 540, 1170)).statusCode, 201);
      assert.equal(code(await upload('welcome_screen', 540, 960)), 'IMAGE_ASPECT_RATIO', '9:16 is not 9:19.5');
      // Checked after normalisation: a big image downscaled to 1200 px keeps its ratio.
      const big = await upload('banner', 3200, 1800);
      assert.equal(big.statusCode, 201);
      assert.deepEqual([big.json().width, big.json().height], [1200, 675]);
      assert.equal((await upload('portrait', 1000, 1000)).statusCode, 201, 'other purposes have no ratio');
    });
    it('`welcome` is accepted as an alias (body field or query) and stored as welcome_screen', async () => {
      const r = await upload('welcome', 540, 1170);
      assert.equal(r.statusCode, 201, r.body);
      assert.equal(r.json().purpose, 'welcome_screen');
      assert.equal(code(await upload('welcome', 1600, 900)), 'IMAGE_ASPECT_RATIO');
      const png = await sharp({ create: { width: 18, height: 39, channels: 3, background: '#4a7' } })
        .png()
        .toBuffer();
      const mp = multipart({}, { data: png, contentType: 'image/png', filename: 'w.png' });
      const q = await app.inject({
        method: 'POST',
        url: '/api/v1/files?purpose=welcome',
        headers: { ...sa, ...mp.headers },
        payload: mp.payload,
      });
      assert.equal(q.statusCode, 201, q.body);
      assert.equal(q.json().purpose, 'welcome_screen');
      const w = await call('PATCH', '/staff/welcome-screens/2', sa, { photo_file_id: r.json().id });
      assert.equal(w.statusCode, 200, w.body);
      assert.equal(w.json().photo.draft.file_id, r.json().id, 'the 1.1.3 photo field stays');
      assert.equal(code(await upload('welcome_screens', 540, 1170)), 'UNKNOWN_PURPOSE');
    });
    it('banner files on welcome screens: still accepted, but checked against 9:19.5 at attach time', async () => {
      const banner = await uploadAs(app, sa, 'banner');
      const r = await call('PATCH', '/staff/welcome-screens/1', sa, { photo_file_id: banner });
      assert.equal(r.statusCode, 422);
      assert.equal(code(r), 'IMAGE_ASPECT_RATIO');
      assert.deepEqual(
        { f: r.json().error.details.field, e: r.json().error.details.expected, p: r.json().error.details.file_purpose },
        { f: 'photo_file_id', e: '9:19.5', p: 'banner' },
      );
      assert.equal((await app.deps.store.repo(C.files).get(banner))!.attached_to, null, 'nothing attached on refusal');
      // A banner-purpose file in the welcome shape (uploaded before v1.1.4) still attaches.
      const legacy = await uploadAs(app, sa, 'banner');
      await app.deps.store.repo(C.files).update(legacy, { width: 554, height: 1200 });
      assert.equal((await call('PATCH', '/staff/welcome-screens/1', sa, { photo_file_id: legacy })).statusCode, 200);
      // A poster file on a banner is checked against 16:9 too.
      const poster = await uploadAs(app, sa, 'poster');
      assert.equal(
        code(await call('POST', '/staff/banners', sa, { alt: 'Poster on a banner', photo_file_id: poster })),
        'IMAGE_ASPECT_RATIO',
      );
    });
    it('the tolerance is configurable (IMAGE_ASPECT_TOLERANCE)', async () => {
      const loose = await buildDemoApp({ IMAGE_ASPECT_TOLERANCE: 0.5 });
      try {
        const h = bearer(await signIn(loose, staff('sa')));
        assert.ok(await uploadAs(loose, h, 'banner', [32, 24]), '4:3 passes at ±50%');
      } finally {
        await loose.close();
      }
    });
  });

  describe('f. advisory audience count', () => {
    it('counts residents, push recipients and devices for a level and barangays (scope-checked)', async () => {
      const tawad = (await app.deps.store.repo(C.residentAccounts).find({ in: { barangay: ['Tawad'] } })).filter((a) => !a.blocked);
      assert.ok(tawad.length >= 2);
      const [muted, withDevice] = [tawad[0]!, tawad[1]!];
      await app.deps.store.run(async (tx) => {
        const existing = await tx.repo(C.notificationPreferences).findOne({ user_id: muted.user_id! });
        const channels = {
          requests: true,
          balita: false,
          events: false,
          general_advisories: false,
          emergency_advisories: true,
          account: true,
        };
        if (existing) await tx.repo(C.notificationPreferences).update(existing.id, { channels });
        else
          await tx
            .repo(C.notificationPreferences)
            .insert({ user_id: muted.user_id, channels, quiet_hours: { enabled: false, start: '22:00', end: '06:00' } } as never);
        await tx.repo(C.devices).insert({
          user_id: withDevice.user_id,
          push_token: `tok-${randomUUID()}`,
          platform: 'android',
          app_version: null,
          last_seen_at: new Date().toISOString(),
        } as never);
      });
      const info = await call('GET', '/staff/advisories/audience-count?level=Info&barangays=Tawad', sa);
      assert.equal(info.statusCode, 200, info.body);
      const i = info.json();
      assert.deepEqual(i.audience_barangays, ['Tawad']);
      assert.equal(i.level, 'info');
      assert.equal(i.residents, tawad.length);
      assert.equal(i.inbox, tawad.length);
      assert.equal(i.muted, 1);
      assert.equal(i.push_recipients, tawad.length - 1);
      assert.ok(i.devices >= 1);
      assert.equal(i.emergency, false);
      const danger = (await call('GET', '/staff/advisories/audience-count?level=danger&barangays=Tawad', sa)).json();
      assert.equal(danger.emergency, true);
      assert.equal(danger.push_recipients, tawad.length, 'Emergency is always on');
      assert.equal(danger.muted, 0);
      const all = (await call('GET', '/staff/advisories/audience-count', sa)).json();
      assert.equal(all.audience, 'All barangays');
      assert.ok(all.residents > i.residents);
      assert.equal((await call('GET', '/staff/advisories/audience-count?barangays=Nowhere', sa)).statusCode, 400);
      assert.equal((await call('GET', '/staff/advisories/audience-count?barangays=Tawad', tawad1)).statusCode, 403);
      assert.equal((await call('GET', '/staff/advisories/audience-count?level=severe', sa)).statusCode, 400);
      assert.equal((await call('GET', '/staff/advisories/audience-count', citizen)).statusCode, 403);
    });
  });
});
