import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, uploadAs, type H } from '../request-helpers.ts';

describe('app content CMS (Sprint 23)', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let editor: H;
  let drafter: H;
  let viewer: H;

  before(async () => {
    app = await buildDemoApp();
    call = caller(app);
    // BE-13: the Publish holder is the Information office head (mio1); the sample editor1 holds no Publish since portal FE-21.
    editor = bearer(await signIn(app, staff('mio1')));
    viewer = bearer(await signIn(app, staff('viewer')));
    const sa = bearer(await signIn(app, staff('sa')));
    const cur = (await call('GET', '/staff/users/mswdo2', sa)).json().person;
    const subs = ['home-banners', 'tab-pop-up-posters', 'welcome-screens', 'app-text-and-labels'];
    const items = Object.fromEntries(
      ['Home banners', 'Tab pop-up posters', 'Welcome screens', 'App text & labels'].map((i) => [i, ['View', 'Edit']]),
    );
    const g = await call('PUT', '/staff/users/mswdo2/grants', sa, { tabs: { ...cur.tabs, 'app-content': { subs, items } } });
    assert.equal(g.statusCode, 200, g.body);
    drafter = bearer(await signIn(app, staff('mswdo2')));
  });
  after(async () => app.close());

  it('serves the seeded bundle with an ETag and 304 on a match', async () => {
    const r = await call('GET', '/app-content');
    assert.equal(r.statusCode, 200, r.body);
    const b = r.json();
    assert.equal(b.banners.length, 3);
    assert.equal(b.posters.length, 5);
    assert.ok(!b.posters.some((p: { tab: string }) => p.tab === 'sakuna'));
    assert.deepEqual(
      b.welcome_screens.map((w: { line_a: string }) => w.line_a),
      ['One Town. One Heart.', 'Serbisyo sa isang tap.', 'Urupod kita mabangon.'],
    );
    assert.equal(b.texts.app_name.English, 'Milagros');
    const etag = r.headers.etag as string;
    assert.ok(etag);
    const again = await app.inject({ method: 'GET', url: '/api/v1/app-content', headers: { 'if-none-match': etag } });
    assert.equal(again.statusCode, 304);
  });

  it('keeps edits in a draft until someone with Publish publishes them', async () => {
    const etag = (await call('GET', '/app-content')).headers.etag as string;
    // v1.1.4: a welcome screen picture must be 9:19.5 (a 16:9 banner upload is refused at attach time).
    const photo = await uploadAs(app, editor, 'welcome_screen');
    const e = await call('PATCH', '/staff/welcome-screens/2', drafter, { line_a: 'Serbisyo, isang tap lang.', photo_file_id: photo });
    assert.equal(e.statusCode, 200, e.body);
    assert.equal(e.json().has_unpublished, true);
    assert.equal(e.json().live.line_a, 'Serbisyo sa isang tap.');
    // Residents still see the live copy and the ETag is unchanged.
    assert.equal((await app.inject({ method: 'GET', url: '/api/v1/app-content', headers: { 'if-none-match': etag } })).statusCode, 304);
    assert.equal((await call('POST', '/staff/welcome-screens/2/publish', drafter)).statusCode, 403);
    assert.equal((await call('PATCH', '/staff/welcome-screens/2', viewer, { line_a: 'x' })).statusCode, 403);
    assert.equal((await call('PATCH', '/staff/welcome-screens/2', drafter, { n: 3 })).statusCode, 400);
    const p = await call('POST', '/staff/welcome-screens/2/publish', editor);
    assert.equal(p.statusCode, 200, p.body);
    assert.equal(p.json().draft, null);
    const r = await app.inject({ method: 'GET', url: '/api/v1/app-content', headers: { 'if-none-match': etag } });
    assert.equal(r.statusCode, 200);
    const w2 = r.json().welcome_screens[1];
    assert.equal(w2.line_a, 'Serbisyo, isang tap lang.');
    assert.equal(w2.photo_url, `/api/v1/public-files/${photo}`);
    const img = await app.inject({ method: 'GET', url: w2.photo_url });
    assert.equal(img.statusCode, 200);
    assert.equal(img.headers['content-type'], 'image/png');
    assert.equal((await call('POST', '/staff/welcome-screens', editor, { n: 1, line_a: 'a', line_b: 'b' })).statusCode, 404);
    assert.equal((await call('DELETE', '/staff/welcome-screens/1', editor)).statusCode, 404);
  });

  it('creates, publishes, hides and deletes banners; draft photos stay private', async () => {
    const photo = await uploadAs(app, editor, 'banner');
    const c = await call('POST', '/staff/banners', drafter, { alt: 'Pagdangan Festival', caption: 'Pagdangan 2027', photo_file_id: photo });
    assert.equal(c.statusCode, 201, c.body);
    assert.equal(c.json().key, '4');
    assert.equal(c.json().status, 'Draft');
    assert.equal((await app.inject({ method: 'GET', url: `/api/v1/public-files/${photo}` })).statusCode, 404);
    assert.equal((await call('GET', '/app-content')).json().banners.length, 3);
    assert.equal((await call('POST', `/staff/banners/${c.json().id}/discard`, drafter)).json().error.code, 'NEVER_PUBLISHED');
    assert.equal((await call('POST', `/staff/banners/${c.json().id}/publish`, editor)).statusCode, 200);
    assert.equal((await call('GET', '/app-content')).json().banners.length, 4);
    assert.equal((await app.inject({ method: 'GET', url: `/api/v1/public-files/${photo}` })).statusCode, 200);
    assert.equal((await call('POST', `/staff/banners/${c.json().id}/hide`, drafter)).statusCode, 403);
    assert.equal((await call('POST', `/staff/banners/${c.json().id}/hide`, editor)).json().status, 'Hidden');
    assert.equal((await call('GET', '/app-content')).json().banners.length, 3);
    assert.equal((await app.inject({ method: 'GET', url: `/api/v1/public-files/${photo}` })).statusCode, 404);
    assert.equal((await call('POST', `/staff/banners/${c.json().id}/publish`, editor)).json().status, 'Live');
    assert.equal((await call('DELETE', `/staff/banners/${c.json().id}`, editor)).statusCode, 200);
    const audits = await app.deps.store.repo(C.auditLog).all({ entity_id: c.json().id });
    assert.equal(audits.length, 5); // create, publish, hide, publish, delete
  });

  it('validates posters (no Sakuna poster, one per tab) and app texts', async () => {
    assert.equal((await call('POST', '/staff/posters', editor, { tab: 'sakuna', title: 'Nope' })).statusCode, 400);
    assert.equal((await call('POST', '/staff/posters', editor, { tab: 'balita', title: 'Again' })).json().error.code, 'DUPLICATE');
    // BE-13 (QA-03 M2): the app has no Profile or Services tab.
    for (const tab of ['profile', 'services']) {
      const pr = await call('POST', '/staff/posters', editor, {
        tab,
        title: 'Ikaw ang Milagros',
        chips: ['Profile'],
        audience: 'everyone',
      });
      assert.equal(pr.statusCode, 400, pr.body);
      assert.equal(pr.json().error.code, 'VALIDATION_FAILED');
    }
    const t = await call('POST', '/staff/app-texts', drafter, {
      where: 'emergency_strip',
      lang: 'Filipino',
      text: 'Sa emerhensiya, tumawag sa 911.',
    });
    assert.equal(t.statusCode, 201, t.body);
    await call('POST', `/staff/app-texts/${t.json().id}/publish`, editor);
    assert.equal((await call('GET', '/app-content')).json().texts.emergency_strip.Filipino, 'Sa emerhensiya, tumawag sa 911.');
    const ed = await call('PATCH', '/staff/app-texts/app_name:English', drafter, { text: 'Milagros App' });
    assert.equal(ed.statusCode, 200, ed.body);
    assert.equal((await call('POST', '/staff/app-texts/app_name:English/discard', drafter)).json().draft, null);
    assert.equal((await call('POST', '/staff/app-texts/app_name:English/publish', editor)).json().error.code, 'NOTHING_TO_PUBLISH');
    assert.equal((await call('POST', '/staff/app-texts', editor, { where: 'Bad Key', lang: 'English', text: 'x' })).statusCode, 400);
  });
});
