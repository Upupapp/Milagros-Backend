/**
 * v1.1.3 patch: Gaston's portal A4 asks. Optimistic concurrency and single-record GETs on posts, events, advisories,
 * resident IDs, banners, posters, welcome screens, hotlines and evacuation centres; opt-in paging on their lists;
 * severity casing; the structured release ID check; app content pictures (draft vs live).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { looksLikeFullId, parseIdCheck } from '../../src/modules/requests/id-check.ts';
import { bearer, buildDemoApp, PERLITA, signIn, reopenDokyu } from '../helpers.ts';
import { caller, type H, staff, uploadAs, verifiedCitizen, withRequiredFiles } from '../request-helpers.ts';

describe('v1.1.3 (A4 portal)', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  let tawad1: H;
  let citizen: H;

  before(async () => {
    app = await buildDemoApp();
    await reopenDokyu(app);
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    tawad1 = bearer(await signIn(app, staff('tawad1')));
    citizen = bearer(await signIn(app, PERLITA));
  });
  after(() => app.close());

  const code = (r: { json: () => { error?: { code: string } } }) => r.json().error?.code;

  describe('1. expected_version on every listed resource (0 is checked too)', () => {
    it('posts and events: PATCH body, publish/archive/delete query', async () => {
      const p = (
        await call('POST', '/staff/posts', sa, { title: 'Version test post', body: 'Checking optimistic concurrency on posts.' })
      ).json();
      assert.equal(typeof p.version, 'number');
      assert.notEqual(p.version, 0);
      assert.equal(
        code(await call('PATCH', `/staff/posts/${p.id}`, sa, { title: 'Stale edit', expected_version: 0 })),
        'VERSION_CONFLICT',
        '0 is not skipped',
      );
      const ok = await call('PATCH', `/staff/posts/${p.id}`, sa, { title: 'Fresh edit', expected_version: p.version });
      assert.equal(ok.statusCode, 200, ok.body);
      const v = ok.json().version;
      assert.equal((await call('POST', `/staff/posts/${p.id}/publish?expected_version=${p.version}`, sa)).statusCode, 409);
      assert.equal((await call('POST', `/staff/posts/${p.id}/publish?expected_version=${v}`, sa)).statusCode, 200);
      const pub = (await call('GET', `/staff/posts/${p.id}`, sa)).json();
      assert.equal(code(await call('POST', `/staff/posts/${p.id}/archive?expected_version=${v}`, sa)), 'VERSION_CONFLICT');
      assert.equal((await call('POST', `/staff/posts/${p.id}/archive?expected_version=${pub.version}`, sa)).statusCode, 200);
      const d = (
        await call('POST', '/staff/posts', sa, { title: 'Draft to delete', body: 'This draft is deleted with a version.' })
      ).json();
      assert.equal(code(await call('DELETE', `/staff/posts/${d.id}?expected_version=${d.version + 1}`, sa)), 'VERSION_CONFLICT');
      assert.equal((await call('DELETE', `/staff/posts/${d.id}?expected_version=${d.version}`, sa)).statusCode, 200);

      const e = (
        await call('POST', '/staff/events', sa, { title: 'Version test event', starts_on: '2026-12-01', venue: 'Municipal Gym' })
      ).json();
      assert.equal(
        code(await call('PATCH', `/staff/events/${e.id}`, sa, { venue: 'Plaza', expected_version: e.version + 5 })),
        'VERSION_CONFLICT',
      );
      const e2 = await call('PATCH', `/staff/events/${e.id}`, sa, { venue: 'Plaza', expected_version: e.version });
      assert.equal(e2.statusCode, 200, e2.body);
      assert.equal(code(await call('POST', `/staff/events/${e.id}/publish?expected_version=${e.version}`, sa)), 'VERSION_CONFLICT');
      assert.equal((await call('POST', `/staff/events/${e.id}/publish?expected_version=${e2.json().version}`, sa)).statusCode, 200);
      assert.equal(code(await call('DELETE', `/staff/events/${e.id}?expected_version=0`, sa)), 'VERSION_CONFLICT');
    });

    it('advisories: PATCH, publish and archive', async () => {
      const a = (
        await call('POST', '/staff/advisories', sa, { title: 'Version advisory', body: 'Checking versions on advisories.' })
      ).json();
      assert.equal(
        code(await call('PATCH', `/staff/advisories/${a.id}`, sa, { title: 'Stale', expected_version: a.version + 1 })),
        'VERSION_CONFLICT',
      );
      const ed = (await call('PATCH', `/staff/advisories/${a.id}`, sa, { title: 'Fresh title', expected_version: a.version })).json();
      assert.equal(code(await call('POST', `/staff/advisories/${a.id}/publish?expected_version=${a.version}`, sa)), 'VERSION_CONFLICT');
      const pub = await call('POST', `/staff/advisories/${a.id}/publish?expected_version=${ed.version}`, sa);
      assert.equal(pub.statusCode, 200, pub.body);
      assert.equal(code(await call('POST', `/staff/advisories/${a.id}/archive?expected_version=${ed.version}`, sa)), 'VERSION_CONFLICT');
      assert.equal((await call('POST', `/staff/advisories/${a.id}/archive?expected_version=${pub.json().version}`, sa)).statusCode, 200);
    });

    it('hotlines and evacuation centres now return version and check it', async () => {
      const hl = (await call('GET', '/staff/hotlines', sa)).json().items;
      assert.ok(hl.every((h: { version: unknown }) => typeof h.version === 'number'));
      const made = (
        await call('POST', '/staff/hotlines', sa, {
          name: 'Version line',
          office: 'MDRRMO',
          number: '0917 000 0099',
          source: 'Test fixture source',
        })
      ).json();
      assert.equal(typeof made.version, 'number');
      assert.equal(
        code(await call('PATCH', `/staff/hotlines/${made.id}`, sa, { name: 'Stale line', expected_version: 0 })),
        'VERSION_CONFLICT',
      );
      const ed = await call('PATCH', `/staff/hotlines/${made.id}`, sa, { name: 'Fresh line', expected_version: made.version });
      assert.equal(ed.statusCode, 200, ed.body);
      assert.equal(code(await call('DELETE', `/staff/hotlines/${made.id}?expected_version=${made.version}`, sa)), 'VERSION_CONFLICT');
      assert.equal((await call('DELETE', `/staff/hotlines/${made.id}?expected_version=${ed.json().version}`, sa)).statusCode, 200);

      const c = (
        await call('POST', '/staff/evacuation-centres', sa, { name: 'Version Gym', barangay: 'Matanglad', total_capacity: 100 })
      ).json();
      assert.equal(typeof c.version, 'number');
      assert.ok((await call('GET', '/evacuation-centres')).json().items.every((x: { version: unknown }) => typeof x.version === 'number'));
      assert.equal(
        code(await call('PATCH', `/staff/evacuation-centres/${c.id}`, sa, { current_occupancy: 5, expected_version: c.version + 1 })),
        'VERSION_CONFLICT',
      );
      const c2 = await call('PATCH', `/staff/evacuation-centres/${c.id}`, sa, {
        current_occupancy: 0,
        status: 'Open',
        expected_version: c.version,
      });
      assert.equal(c2.statusCode, 200, c2.body);
      assert.equal(code(await call('DELETE', `/staff/evacuation-centres/${c.id}?expected_version=${c.version}`, sa)), 'VERSION_CONFLICT');
      assert.equal((await call('DELETE', `/staff/evacuation-centres/${c.id}?expected_version=${c2.json().version}`, sa)).statusCode, 200);
    });

    it('resident IDs: reissue and suspend (body), reinstate (query)', async () => {
      const id = (await call('GET', '/staff/resident-ids?status=Active', sa)).json().items[0];
      assert.equal(
        code(
          await call('POST', `/staff/resident-ids/${id.id}/suspend`, sa, {
            reason: 'Reported lost by the resident.',
            expected_version: id.version + 1,
          }),
        ),
        'VERSION_CONFLICT',
      );
      const s = await call('POST', `/staff/resident-ids/${id.id}/suspend`, sa, {
        reason: 'Reported lost by the resident.',
        expected_version: id.version,
      });
      assert.equal(s.statusCode, 200, s.body);
      assert.equal(
        code(await call('POST', `/staff/resident-ids/${id.id}/reinstate?expected_version=${id.version}`, sa)),
        'VERSION_CONFLICT',
      );
      const r = await call('POST', `/staff/resident-ids/${id.id}/reinstate?expected_version=${s.json().version}`, sa);
      assert.equal(r.statusCode, 200, r.body);
      assert.equal(
        code(
          await call('POST', `/staff/resident-ids/${id.id}/reissue`, sa, { years: 3, reason: 'Lost', expected_version: s.json().version }),
        ),
        'VERSION_CONFLICT',
      );
    });

    it('banners, posters and welcome screens: PATCH body, publish/discard/hide/delete query', async () => {
      for (const path of ['banners', 'posters', 'welcome-screens']) {
        const item = (await call('GET', `/staff/${path}`, sa)).json().items[0];
        const patch =
          path === 'banners'
            ? { alt: 'Versioned alt text' }
            : path === 'posters'
              ? { title: 'Versioned title' }
              : { line_a: 'Versioned line' };
        assert.equal(
          code(await call('PATCH', `/staff/${path}/${item.id}`, sa, { ...patch, expected_version: item.version + 1 })),
          'VERSION_CONFLICT',
          path,
        );
        const ed = await call('PATCH', `/staff/${path}/${item.id}`, sa, { ...patch, expected_version: item.version });
        assert.equal(ed.statusCode, 200, ed.body);
        assert.equal(
          code(await call('POST', `/staff/${path}/${item.id}/discard?expected_version=${item.version}`, sa)),
          'VERSION_CONFLICT',
          path,
        );
        assert.equal(
          code(await call('POST', `/staff/${path}/${item.id}/publish?expected_version=${item.version}`, sa)),
          'VERSION_CONFLICT',
          path,
        );
        assert.equal(
          (await call('POST', `/staff/${path}/${item.id}/publish?expected_version=${ed.json().version}`, sa)).statusCode,
          200,
          path,
        );
      }
      const b = (await call('POST', '/staff/banners', sa, { alt: 'Banner to remove' })).json();
      assert.equal(code(await call('DELETE', `/staff/banners/${b.id}?expected_version=${b.version + 1}`, sa)), 'VERSION_CONFLICT');
      assert.equal((await call('DELETE', `/staff/banners/${b.id}?expected_version=${b.version}`, sa)).statusCode, 200);
      const live = (await call('GET', '/staff/banners', sa)).json().items.find((x: { status: string }) => x.status === 'Live');
      assert.equal(code(await call('POST', `/staff/banners/${live.id}/hide?expected_version=${live.version + 1}`, sa)), 'VERSION_CONFLICT');
    });
  });

  describe('2. single-record GETs', () => {
    it('each resource answers GET /staff/…/:id with the list shape; unknown → 404; no access → 403', async () => {
      for (const path of [
        'posts',
        'events',
        'advisories',
        'hotlines',
        'evacuation-centres',
        'resident-ids',
        'banners',
        'posters',
        'welcome-screens',
      ]) {
        const items = (await call('GET', `/staff/${path}`, sa)).json().items;
        assert.ok(items.length > 0, path);
        const one = await call('GET', `/staff/${path}/${items[0].id}`, sa);
        assert.equal(one.statusCode, 200, `${path}: ${one.body}`);
        assert.equal(one.json().id, items[0].id, path);
        assert.equal(one.json().version, items[0].version, path);
        assert.equal((await call('GET', `/staff/${path}/no-such-id`, sa)).statusCode, 404, path);
      }
      const centre = (await call('GET', '/staff/evacuation-centres', sa)).json().items[0];
      assert.equal((await call('GET', `/staff/evacuation-centres/${centre.id}`, tawad1)).statusCode, 403, 'no Evacuation centres page');
      const hotline = (await call('GET', '/staff/hotlines', sa)).json().items[0];
      assert.equal((await call('GET', `/staff/hotlines/${hotline.id}`, citizen)).statusCode, 403);
      // Banners and welcome screens also open by key.
      assert.equal((await call('GET', '/staff/welcome-screens/2', sa)).json().key, '2');
    });
  });

  describe('3. opt-in paging (limit + cursor → next_cursor)', () => {
    it('each list pages with limit and returns the whole list without it', async () => {
      await call('POST', '/staff/advisories', sa, { title: 'Paging advisory', body: 'A second advisory for paging.' });
      for (const path of [
        'posts',
        'events',
        'advisories',
        'hotlines',
        'evacuation-centres',
        'resident-ids',
        'banners',
        'posters',
        'welcome-screens',
      ]) {
        const all = (await call('GET', `/staff/${path}`, sa)).json();
        assert.equal(all.next_cursor, null, path);
        assert.ok(all.items.length >= 2, `${path} has ${all.items.length}`);
        const p1 = (await call('GET', `/staff/${path}?limit=1`, sa)).json();
        assert.equal(p1.items.length, 1, path);
        assert.equal(p1.items[0].id, all.items[0].id, path);
        assert.ok(p1.next_cursor, path);
        const p2 = (await call('GET', `/staff/${path}?limit=1&cursor=${encodeURIComponent(p1.next_cursor)}`, sa)).json();
        assert.equal(p2.items[0].id, all.items[1].id, path);
        const rest = (await call('GET', `/staff/${path}?limit=200`, sa)).json();
        assert.equal(rest.items.length, all.items.length, path);
        assert.equal(rest.next_cursor, null, path);
        assert.equal((await call('GET', `/staff/${path}?cursor=bogus`, sa)).statusCode, 400, path);
      }
    });
  });

  describe('4. severity casing', () => {
    it('incident severity and advisory level accept any casing and answer lowercase', async () => {
      const r = await call('POST', '/citizen/incidents', citizen, {
        client_uuid: randomUUID(),
        type: 'flood',
        severity: ' HIGH ',
        description: 'Water is rising near the bridge.',
      });
      assert.equal(r.statusCode, 201, r.body);
      assert.equal(r.json().severity, 'high');
      const m = await call('POST', '/citizen/incidents', citizen, {
        client_uuid: randomUUID(),
        type: 'flood',
        severity: 'Medium',
        description: 'Water is rising near the school.',
      });
      assert.equal(m.json().severity, 'medium');
      assert.equal(
        (
          await call('POST', '/citizen/incidents', citizen, {
            client_uuid: randomUUID(),
            type: 'flood',
            severity: 'severe',
            description: 'Not a known severity value.',
          })
        ).statusCode,
        400,
      );
      const a = await call('POST', '/staff/advisories', sa, {
        title: 'Casing advisory',
        body: 'Level casing is normalised.',
        level: 'Warning',
      });
      assert.equal(a.statusCode, 201, a.body);
      assert.equal(a.json().level, 'warning');
      const ed = await call('PATCH', `/staff/advisories/${a.json().id}`, sa, { level: 'DANGER' });
      assert.equal(ed.json().level, 'danger');
    });
  });

  describe('5. structured release ID check', () => {
    it('looksLikeFullId and parseIdCheck', () => {
      for (const s of ['1234-5678-9012-3456', 'SSS 34-1234567-8', 'licence A12-34-567890', 'passport P1234567A', '123456'])
        assert.equal(looksLikeFullId(s), true, s);
      for (const s of ['Checked her PhilSys ID at the counter.', 'ending 1234', 'released 2026-10-04 at 3pm'])
        assert.equal(looksLikeFullId(s), false, s);
      assert.deepEqual(parseIdCheck('philsys', '12-34'), { id_type: 'philsys', last4: '1234' });
      assert.throws(() => parseIdCheck('philsys', '1234 5678 9012'), /full ID number/);
      assert.throws(() => parseIdCheck('philsys', 'ab12'), /exactly the last 4/);
      assert.throws(() => parseIdCheck(undefined, '1234'), /ID type/);
    });

    it('release takes id_type + last4, refuses full numbers, still accepts the deprecated free-text check', async () => {
      const ben = await verifiedCitizen(app, { first: 'Idcheck', last: 'Release', mobile: '09171230301', barangay: 'Tawad' });
      const toRelease = async (purpose: string) => {
        const r = (
          await call(
            'POST',
            '/citizen/requests',
            ben.h,
            await withRequiredFiles(app, ben.h, { client_uuid: randomUUID(), service_key: 'dokyu_indigency', form_fields: { purpose } }),
          )
        ).json();
        for (const req of [
          'One (1) valid government-issued ID',
          'Barangay Certification of Indigency',
          'Brief interview / case assessment with the Municipal Social Welfare and Development Office',
        ]) {
          await call('POST', `/staff/requests/${r.id}/requirements`, tawad1, { requirement: req, received: true });
        }
        assert.equal((await call('POST', `/staff/requests/${r.id}/transition`, tawad1, { to: 'Under Verification' })).statusCode, 200);
        assert.equal((await call('POST', `/staff/requests/${r.id}/transition`, sa, { to: 'Approved' })).statusCode, 200);
        assert.equal((await call('POST', `/staff/requests/${r.id}/transition`, tawad1, { to: 'Mark to Release' })).statusCode, 200);
        return r.id as string;
      };
      const rel = (id: string, body: Record<string, unknown>) =>
        call('POST', `/staff/requests/${id}/transition`, tawad1, { to: 'Released', released_to: 'Idcheck Release', ...body });
      const id = await toRelease('Medical Assistance');
      assert.equal(code(await rel(id, {})), 'CLAIM_CODE_REQUIRED', 'neither a code nor an ID check');
      assert.equal(code(await rel(id, { id_type: 'philsys' })), 'VALIDATION_FAILED');
      assert.equal(code(await rel(id, { last4: '1234' })), 'VALIDATION_FAILED');
      assert.equal(code(await rel(id, { id_type: 'philsys', last4: '1234-5678-9012-3456' })), 'FULL_ID_NOT_ALLOWED');
      assert.equal(
        code(await rel(id, { id_type: 'philsys', last4: '3456', remarks: 'PhilSys 1234 5678 9012 3456' })),
        'FULL_ID_NOT_ALLOWED',
      );
      assert.equal(code(await rel(id, { id_checked: true, remarks: 'Checked PhilSys 1234-5678-9012-3456' })), 'FULL_ID_NOT_ALLOWED');
      assert.equal(code(await rel(id, { id_checked: true, remarks: 'short' })), 'CLAIM_CODE_REQUIRED');
      assert.equal((await rel(id, { id_type: 'national', last4: '3456' })).statusCode, 400, 'unknown id_type');
      const ok = await rel(id, { id_type: 'philsys', last4: '3456' });
      assert.equal(ok.statusCode, 200, ok.body);
      assert.equal(ok.json().release.method, 'id_checked');
      assert.deepEqual(ok.json().release.id_check, { id_type: 'philsys', last4: '3456', label: 'PhilSys National ID ending 3456' });
      assert.match(ok.json().history.at(-1).remarks, /PhilSys National ID ending 3456/);
      const row = await app.deps.store.repo(C.requests).get(id);
      assert.deepEqual(row!.release!.id_check, { id_type: 'philsys', last4: '3456' });

      const legacy = await toRelease('Financial Assistance');
      const old = await rel(legacy, { id_checked: true, remarks: 'Checked her PhilSys ID at the counter.' });
      assert.equal(old.statusCode, 200, old.body);
      assert.equal(old.json().release.method, 'id_checked');
      assert.equal(old.json().release.id_check, null);
    });
  });

  describe('7. app content pictures', () => {
    it('welcome_screen purpose; draft pictures are signed and staff-only; live pictures are public paths', async () => {
      const fileId = await uploadAs(app, sa, 'welcome_screen');
      const w = await call('PATCH', '/staff/welcome-screens/3', sa, { photo_file_id: fileId });
      assert.equal(w.statusCode, 200, w.body);
      const item = w.json();
      assert.equal(item.draft.photo_file_id, fileId);
      assert.equal(item.photo.draft.file_id, fileId);
      assert.match(item.photo.draft.url, /\/api\/v1\/files\/.+\/raw\?exp=\d+&sig=/);
      assert.ok(item.photo.draft.expires_at);
      assert.equal(item.photo.live, null);
      // A draft picture is not public: residents cannot read it, app-content staff can.
      assert.equal((await call('GET', `/files/${fileId}/url`, citizen)).statusCode, 403);
      assert.equal((await call('GET', `/files/${fileId}/url`, sa)).statusCode, 200);
      assert.equal((await call('GET', `/public-files/${fileId}`)).statusCode, 404);
      const raw = await app.inject({ method: 'GET', url: item.photo.draft.url.replace(/^https?:\/\/[^/]+/, '') });
      assert.equal(raw.statusCode, 200);
      assert.equal(raw.headers['content-type'], 'image/png');

      const pub = (await call('POST', `/staff/welcome-screens/3/publish?expected_version=${item.version}`, sa)).json();
      assert.deepEqual(pub.photo.live, { file_id: fileId, url: `/api/v1/public-files/${fileId}`, expires_at: null });
      assert.equal(pub.photo.draft, null);
      assert.equal((await call('GET', `/files/${fileId}/url`, citizen)).statusCode, 200, 'live pictures stay public');
      assert.equal((await call('GET', `/public-files/${fileId}`)).statusCode, 200);
      const bundle = (await call('GET', '/app-content')).json();
      assert.equal(bundle.welcome_screens.find((x: { key: string }) => x.key === '3').photo_url, `/api/v1/public-files/${fileId}`);
    });

    it('banner and poster purposes still work; hidden items sign the live picture; texts have no photo', async () => {
      const bf = await uploadAs(app, sa, 'banner');
      const b = (await call('POST', '/staff/banners', sa, { alt: 'Banner with a picture', photo_file_id: bf })).json();
      assert.equal(b.photo.draft.file_id, bf);
      const live = (await call('POST', `/staff/banners/${b.id}/publish`, sa)).json();
      assert.equal(live.photo.live.url, `/api/v1/public-files/${bf}`);
      const hidden = (await call('POST', `/staff/banners/${b.id}/hide`, sa)).json();
      assert.match(hidden.photo.live.url, /\/raw\?exp=/);
      assert.equal((await call('GET', `/files/${bf}/url`, citizen)).statusCode, 403, 'a hidden picture is not public');
      const pf = await uploadAs(app, sa, 'poster');
      const p = await call('PATCH', '/staff/posters/home', sa, { photo_file_id: pf });
      assert.equal(p.statusCode, 200, p.body);
      // Welcome screens accept the old banner purpose too.
      // v1.1.4: only in the welcome shape (attach-time aspect check, see v114.test.ts); this one predates the upload check.
      const old = await uploadAs(app, sa, 'banner');
      await app.deps.store.repo(C.files).update(old, { width: 554, height: 1200 });
      assert.equal((await call('PATCH', '/staff/welcome-screens/1', sa, { photo_file_id: old })).statusCode, 200);
      assert.equal((await call('GET', '/staff/app-texts', sa)).json().items[0].photo, null);
      // Residents cannot upload app content pictures.
      const mp = await app.inject({ method: 'POST', url: '/api/v1/files', headers: citizen });
      assert.ok(mp.statusCode >= 400);
    });
  });
});
