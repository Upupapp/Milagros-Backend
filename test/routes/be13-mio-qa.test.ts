// BE-13: the backend findings of QA-03 (Municipal Information Office). Synthetic posts, sample staff and demo residents only.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { roleByKey } from '../../src/modules/access/portal/roles.ts';
import { seedAppContent } from '../../src/modules/appcontent/service.ts';
import { seedDirectory } from '../../src/modules/directory/service.ts';
import { DEMO_STAFF } from '../../src/seed/demo-staff.ts';
import { NICANOR, PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

const LGU = 'Milagros, Masbate LGU';
// The portal's officeSource (FE-21 balita-data.ts): a listed LGU-wide office, else the LGU. The Information office is not listed.
const MCR_OFFICE = roleByKey('civil-registrar-staff')!.office;
const OFFICIALS_SOURCE = 'LGU website (milagrosmasbate.gov.ph/elected-officials)';

describe('BE-13: QA-03 MIO backend fixes', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H, head: H, mioStaff: H, mcr: H, perlita: H, nicanor: H;

  before(async () => {
    app = await buildDemoApp();
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    head = bearer(await signIn(app, staff('mio1')));
    mioStaff = bearer(await signIn(app, staff('miostaff1')));
    perlita = bearer(await signIn(app, PERLITA));
    nicanor = bearer(await signIn(app, NICANOR));
    // The Civil Registrar staff sample (a listed office) is lent Balita Write for the source tests.
    const cur = (await call('GET', '/staff/users/mcr1', sa)).json().person;
    assert.equal(
      (
        await call('PUT', '/staff/users/mcr1/grants', sa, {
          tabs: { ...cur.tabs, balita: { subs: ['balita-posts'], items: { 'Balita posts': ['View', 'Write'] } } },
        })
      ).statusCode,
      200,
    );
    mcr = bearer(await signIn(app, staff('mcr1')));
  });
  after(() => app.close());

  describe('demo MIO accounts', () => {
    it('seeds the Information office head and staff with exactly their roles (password demo, mock auth)', async () => {
      for (const [id, key, name] of [
        ['mio1', 'information', 'Municipal Information Officer 1'],
        ['miostaff1', 'information-staff', 'Content Editor 2'],
      ] as const) {
        const p = DEMO_STAFF.find((x) => x.id === id)!;
        assert.deepEqual([p.name, p.roleKey, p.scope, p.superAdmin], [name, key, 'lgu', false]);
        assert.deepEqual(p.tabs, roleByKey(key)!.grant);
      }
      const me = (await call('GET', '/staff/me', head)).json();
      assert.deepEqual([me.person.id, me.person.roleKey], ['mio1', 'information']);
      assert.deepEqual(me.person.tabs.balita.items['Balita posts'], ['View', 'Write', 'Publish']);
      const st = (await call('GET', '/staff/me', mioStaff)).json();
      assert.deepEqual([st.person.id, st.person.roleKey], ['miostaff1', 'information-staff']);
      assert.ok(!st.person.tabs.balita.items['Balita posts'].includes('Publish'), 'MIO staff cannot publish');
    });
  });

  describe('tab pop-up posters (M2)', () => {
    it("accepts only the app's tabs; services and profile are 400 VALIDATION_FAILED on create and edit", async () => {
      for (const tab of ['services', 'profile']) {
        const r = await call('POST', '/staff/posters', head, { tab, title: 'Synthetic poster' });
        assert.deepEqual([r.statusCode, r.json().error.code], [400, 'VALIDATION_FAILED'], r.body);
        const e = await call('PATCH', '/staff/posters/home', head, { tab });
        assert.deepEqual([e.statusCode, e.json().error.code], [400, 'VALIDATION_FAILED'], e.body);
      }
      const tabs = (await call('GET', '/staff/posters', head))
        .json()
        .items.map((x: { key: string }) => x.key)
        .sort();
      assert.deepEqual(tabs, ['balita', 'dokyu', 'events', 'home', 'tulong']);
    });

    it('a stored poster for a removed tab is never served or listed, and does not break the bundle', async () => {
      const store = app.deps.store;
      const stale = await store.repo(C.appContent).insert({
        kind: 'poster',
        key: 'profile',
        live: { tab: 'profile', title: 'Synthetic old poster', audience: 'everyone', photo_file_id: null },
        draft: null,
        status: 'Live',
        sort: 9,
        edited_by: 'Synthetic',
        edited_at: null,
        published_by: 'Synthetic',
        published_at: '2026-10-04T00:00:00.000Z',
      });
      const b = await call('GET', '/app-content');
      assert.equal(b.statusCode, 200, b.body);
      assert.deepEqual(
        b
          .json()
          .posters.map((p: { tab: string }) => p.tab)
          .sort(),
        ['balita', 'dokyu', 'events', 'home', 'tulong'],
      );
      assert.ok(!(await call('GET', '/staff/posters', head)).json().items.some((x: { id: string }) => x.id === stale.id));
      // Still reachable by id, so an administrator can remove it.
      assert.equal((await call('GET', `/staff/posters/${stale.id}`, head)).statusCode, 200);
      assert.equal((await call('DELETE', `/staff/posters/${stale.id}`, head)).statusCode, 200);
    });

    it("the seeded bottom-bar text names the app's real tabs, and an untouched old seed row is corrected", async () => {
      assert.equal((await call('GET', '/app-content')).json().texts.bottom_bar.English, 'Home, Tulong, Balita, Events, Menu');
      const repo = app.deps.store.repo(C.appContent);
      const bar = (await repo.findOne({ kind: 'text', key: 'bottom_bar:English' }))!;
      await repo.update(bar.id, { live: { ...bar.live, text: 'Home, Services, Balita, Events, Profile' } });
      await seedAppContent(app.deps.store);
      assert.equal((await call('GET', '/app-content')).json().texts.bottom_bar.English, 'Home, Tulong, Balita, Events, Menu');
      // A staff edit is left alone.
      const edited = (await repo.findOne({ kind: 'text', key: 'bottom_bar:English' }))!;
      await repo.update(edited.id, {
        edited_by: 'Content Editor 2',
        live: { ...edited.live, text: 'Home, Services, Balita, Events, Profile' },
      });
      await seedAppContent(app.deps.store);
      assert.equal(
        (await repo.findOne({ kind: 'text', key: 'bottom_bar:English' }))!.live!['text'],
        'Home, Services, Balita, Events, Profile',
      );
    });
  });

  describe('Balita post source (M4)', () => {
    const create = async (h: H, extra: Record<string, unknown>) => {
      const r = await call('POST', '/staff/posts', h, { title: 'Synthetic MIO post', body: 'Synthetic text.', ...extra });
      assert.equal(r.statusCode, 201, r.body);
      return r.json() as { id: string; official: string; author: string };
    };
    const live = async (id: string) => {
      assert.equal((await call('POST', `/staff/posts/${id}/publish`, head)).statusCode, 200);
      return (await call('GET', `/posts/${id}`, perlita)).json() as { official: string; author: string };
    };

    it("MIO: the portal's old own-name author becomes the LGU; an empty official stays empty; residents never see the name", async () => {
      assert.equal(roleByKey('information')!.listed, false);
      const p = await create(mioStaff, { official: '', author: 'Content Editor 2' });
      assert.deepEqual([p.official, p.author], ['', LGU]);
      const pub = await live(p.id);
      assert.deepEqual([pub.official, pub.author], ['', LGU]);
      assert.ok(!JSON.stringify(pub).includes('Content Editor 2'));
      const bare = await create(head, {});
      assert.deepEqual([bare.official, bare.author], [LGU, LGU]);
    });

    it('a listed office: its name when nothing (or an empty author) is sent; the Super Admin: the LGU; explicit values are kept', async () => {
      const bare = await create(mcr, {});
      assert.deepEqual([bare.official, bare.author], [MCR_OFFICE, MCR_OFFICE]);
      const blank = await create(mcr, { official: '', author: '' });
      assert.deepEqual([blank.official, blank.author], ['', MCR_OFFICE]);
      const own = await create(mcr, { official: 'Civil Registrar Staff 1' });
      assert.deepEqual([own.official, own.author], [MCR_OFFICE, MCR_OFFICE]);
      const bySa = await create(sa, { author: 'Super Admin' });
      assert.deepEqual([bySa.official, bySa.author], [LGU, LGU]);
      const explicit = await create(head, { official: 'Office of the Mayor', author: 'Synthetic byline' });
      assert.deepEqual([explicit.official, explicit.author], ['Office of the Mayor', 'Synthetic byline']);
      const pub = await live(explicit.id);
      assert.deepEqual([pub.official, pub.author], ['Office of the Mayor', 'Synthetic byline']);
    });

    it("an edit that puts in the editor's name gets the office source; an emptied author falls back to the official", async () => {
      const p = await create(head, { official: 'Office of the Mayor' });
      const e = await call('PATCH', `/staff/posts/${p.id}`, head, { official: 'Municipal Information Officer 1', author: '' });
      assert.equal(e.statusCode, 200, e.body);
      assert.deepEqual([e.json().official, e.json().author], [LGU, LGU]);
      const m = await call('PATCH', `/staff/posts/${p.id}`, head, { official: 'Office of the Mayor', author: ' ' });
      assert.deepEqual([m.json().official, m.json().author], ['Office of the Mayor', 'Office of the Mayor']);
    });

    it("a post saved before BE-13 with a staff member's name shows residents the LGU, not the name", async () => {
      const old = await app.deps.store.repo(C.posts).insert({
        kind: 'Abiso',
        title: 'Synthetic older post',
        body: 'Synthetic.',
        official: '',
        author: 'Content Editor 1',
        barangay: null,
        category_key: null,
        media: [],
        status: 'Published',
        published_at: '2026-11-01T00:00:00.000Z',
        published_by: 'Content Editor 1',
        created_by: 'Content Editor 1',
        is_sample: false,
      });
      const pub = (await call('GET', `/posts/${old.id}`)).json();
      assert.deepEqual([pub.official, pub.author], ['', LGU]);
      const feed = (await call('GET', '/posts?limit=50', perlita)).json().items.find((x: { id: string }) => x.id === old.id);
      assert.deepEqual([feed.official, feed.author], ['', LGU]);
      // Staff still see what is stored.
      assert.equal((await call('GET', `/staff/posts/${old.id}`, head)).json().author, 'Content Editor 1');
    });
  });

  describe('hidden comments (L10)', () => {
    it('the author sees their own hidden comment as theirs (mine: true); others and guests do not; no text leaves the server', async () => {
      const p = (await call('POST', '/staff/posts', head, { title: 'Synthetic comments post', body: 'Synthetic.' })).json();
      assert.equal((await call('POST', `/staff/posts/${p.id}/publish`, head)).statusCode, 200);
      const c = await call('POST', `/posts/${p.id}/comments`, perlita, { body: 'Synthetic words to hide' });
      assert.equal(c.statusCode, 201, c.body);
      assert.equal(
        (await call('POST', `/staff/comments/${c.json().id}/moderate`, head, { action: 'hide', reason: 'Synthetic reason' })).statusCode,
        200,
      );
      const as = async (h: H) => {
        const list = await call('GET', `/posts/${p.id}/comments`, h);
        assert.ok(!list.body.includes('Synthetic words to hide') && !list.body.includes('Synthetic reason'));
        const x = list.json().items.find((i: { id: string }) => i.id === c.json().id);
        return [x.hidden, x.author, x.body, x.mine];
      };
      assert.deepEqual(await as(perlita), [true, '', '', true]);
      assert.deepEqual(await as(nicanor), [true, '', '', false]);
      assert.deepEqual(await as({}), [true, '', '', false]);
    });
  });

  describe('elected officials source (L5)', () => {
    it('points at the LGU page the names come from, not the app; an old seeded source is moved, an edited one kept', async () => {
      const rows = (await call('GET', '/staff/directory/officials', sa)).json().items as Array<{ id: string; source: string }>;
      assert.ok(rows.length >= 12);
      assert.ok(
        rows.every((r) => r.source === OFFICIALS_SOURCE),
        JSON.stringify(rows.map((r) => r.source)),
      );
      const repo = app.deps.store.repo(C.officials);
      const [a, b] = rows;
      await repo.update(a!.id, { source: 'App directory (discovery_catalog.dart), as listed by the LGU' });
      await repo.update(b!.id, { source: 'Synthetic staff-entered source' });
      await seedDirectory(app.deps.store);
      assert.equal((await repo.get(a!.id))!.source, OFFICIALS_SOURCE);
      assert.equal((await repo.get(b!.id))!.source, 'Synthetic staff-entered source');
    });
  });
});
