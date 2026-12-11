// Owner, 7 Dec 2026: Dokyu's Services catalogue and Requirements & forms are one sub function, services-catalogue, shown
// as "Services". The retired slug is still accepted on writes and read as services-catalogue (retired-subs.ts). These
// tests hold before and after the vendored nav.ts drops "Requirements & forms".
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { normaliseGrantTree } from '../../src/modules/access/grants.ts';
import { canOpenSub, sidebar } from '../../src/modules/access/engine.ts';
import { tabByKey } from '../../src/modules/access/portal/nav.ts';
import { currentSubSlug, normaliseRetiredSubs, withCurrentSubs } from '../../src/modules/access/retired-subs.ts';
import { SUB_DISPLAY, registerSectionPermissions } from '../../src/modules/access/section-permissions.ts';
import { DEMO_STAFF } from '../../src/seed/demo-staff.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';

const OLD = 'requirements-and-forms';
const NEW = 'services-catalogue';
const items = { 'Live Birth copy': ['View', 'Process'] };
type H = Record<string, string>;

describe('retired sub functions: the mapping', () => {
  it('reads the retired slug and label as services-catalogue; other subs and tabs stay', () => {
    assert.equal(currentSubSlug('dokyu', OLD), NEW);
    assert.equal(currentSubSlug('dokyu', 'Requirements & forms'), NEW);
    assert.equal(currentSubSlug('dokyu', 'fees'), 'fees');
    assert.equal(currentSubSlug('tulong', OLD), OLD, 'only the Dokyu page is retired');
  });

  it('maps a grant tree in place, without duplicates, and leaves a tree without retired subs as it is', () => {
    const mapped = withCurrentSubs({ dokyu: { subs: ['request-queue', OLD, 'release-and-pickup'], items } });
    assert.deepEqual(mapped.dokyu!.subs, ['request-queue', NEW, 'release-and-pickup']);
    assert.deepEqual(mapped.dokyu!.items, items);
    const both = withCurrentSubs({ dokyu: { subs: ['request-queue', NEW, OLD], items } });
    assert.deepEqual(both.dokyu!.subs, ['request-queue', NEW]);
    const plain = { dokyu: { subs: ['request-queue', NEW], items } };
    assert.equal(withCurrentSubs(plain), plain);
  });

  it('an item keyed by the retired page label joins the new page item (tabs granted per page)', () => {
    const mapped = withCurrentSubs({
      dokyu: { subs: [OLD], items: { 'Requirements & forms': ['View', 'Process'], 'Services catalogue': ['View', 'Approve'] } },
    });
    assert.deepEqual(mapped.dokyu!.items, { 'Services catalogue': ['View', 'Approve', 'Process'] });
  });

  it('a write naming the retired sub (slug or label) is stored as services-catalogue, once', () => {
    for (const subs of [[OLD], ['Requirements & forms'], [OLD, NEW], [NEW, OLD]]) {
      const out = normaliseGrantTree({ dokyu: { subs: ['request-queue', ...subs], items } });
      assert.deepEqual(out['dokyu']!.subs, ['request-queue', NEW], subs.join());
    }
  });

  it('access checks and the sidebar read the retired sub as services-catalogue; the live tab list drops it', () => {
    registerSectionPermissions();
    assert.equal(
      tabByKey('dokyu')!.subs.some((s) => s.slug === OLD),
      false,
    );
    assert.ok(tabByKey('dokyu')!.subs.some((s) => s.slug === NEW));
    const p = {
      id: 'x',
      name: 'Sample',
      role: 'Sample',
      superAdmin: false,
      scope: 'lgu' as const,
      tabs: { dokyu: { subs: [NEW], items } },
    };
    assert.equal(canOpenSub(p, 'dokyu', OLD), true);
    const sa = { ...p, superAdmin: true, tabs: {} };
    const dokyu = sidebar(sa).find((t) => t.key === 'dokyu')!;
    assert.deepEqual(
      dokyu.subs.map((s) => s.slug),
      ['request-queue', NEW, 'fees', 'release-and-pickup'],
    );
    assert.equal(SUB_DISPLAY[NEW], 'Services');
  });

  it('the demo staff never carry the retired sub', () => {
    for (const p of DEMO_STAFF) assert.equal(p.tabs['dokyu']?.subs.includes(OLD) ?? false, false, p.id);
    const mcr = DEMO_STAFF.find((p) => p.id === 'mcr1')!;
    assert.ok(mcr.tabs['dokyu']!.subs.includes(NEW), 'the Civil Registrar keeps the merged page');
  });
});

describe('retired sub functions: the API', () => {
  let app: FastifyInstance;
  let sa: H;
  const call = (method: string, url: string, headers: H, payload?: unknown) =>
    app.inject({
      method: method as 'GET',
      url: `/api/v1${url}`,
      headers,
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
  const staff = async (id: string) => bearer(await signIn(app, `${id}@milagros-admin.test`));
  const profileOf = async (personId: string) => (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: personId }))!;
  const storedDokyu = async (personId: string) =>
    (await app.deps.store.repo(C.staffGrants).findOne({ staff_id: (await profileOf(personId)).id, tab: 'dokyu' }))!;
  /** Writes a Dokyu grant row as an older backend stored it, bypassing every write path. */
  const storeRaw = async (personId: string, subs: string[]) => {
    const row = await storedDokyu(personId);
    await app.deps.store.repo(C.staffGrants).update(row.id, { subs });
  };
  const slugsIn = (tabs: { key: string; subs: { slug: string }[] }[], key: string) =>
    tabs.find((t) => t.key === key)?.subs.map((s) => s.slug) ?? [];

  before(async () => {
    app = await buildDemoApp();
    sa = await staff('sa');
  });
  after(() => app.close());

  it('GET /staff/me: a stored grant naming the retired sub reads as Services, and opens the catalogue page', async () => {
    await storeRaw('mswdo2', ['request-queue', OLD, 'release-and-pickup']);
    const mswdo2 = await staff('mswdo2');
    const me = (await call('GET', '/staff/me', mswdo2)).json();
    assert.deepEqual(me.person.tabs.dokyu.subs, ['request-queue', NEW, 'release-and-pickup']);
    assert.deepEqual(slugsIn(me.sidebar, 'dokyu'), ['request-queue', NEW, 'release-and-pickup']);
    assert.equal((await call('GET', '/staff/services?kind=dokyu', mswdo2)).statusCode, 200);
    // Both stored: one services-catalogue.
    await storeRaw('mswdo2', ['request-queue', NEW, OLD]);
    assert.deepEqual((await call('GET', '/staff/me', mswdo2)).json().person.tabs.dokyu.subs, ['request-queue', NEW]);
    assert.deepEqual((await call('GET', '/staff/users/mswdo2', sa)).json().person.tabs.dokyu.subs, ['request-queue', NEW]);
    await call('POST', '/staff/access/reset', sa);
  });

  it('GET /staff/me and the access catalogue never list the retired sub; Services is the display name', async () => {
    const me = (await call('GET', '/staff/me', sa)).json();
    assert.deepEqual(slugsIn(me.sidebar, 'dokyu'), ['request-queue', NEW, 'fees', 'release-and-pickup']);
    const catalog = (await call('GET', '/staff/access/catalog', sa)).json();
    const dokyu = catalog.tabs.find((t: { key: string }) => t.key === 'dokyu');
    assert.deepEqual(
      dokyu.subs.map((s: { slug: string }) => s.slug),
      ['request-queue', NEW, 'fees', 'release-and-pickup'],
    );
    assert.deepEqual(
      dokyu.subs.find((s: { slug: string }) => s.slug === NEW),
      { label: 'Services catalogue', slug: NEW, display_label: 'Services' },
    );
    const mcr1 = (await call('GET', '/staff/me', await staff('mcr1'))).json();
    assert.ok(mcr1.person.tabs.dokyu.subs.includes(NEW), 'the Civil Registrar staff keep the merged page');
    assert.ok(!JSON.stringify(mcr1).includes(OLD));
  });

  it('a person without the page is told "No access to Services"', async () => {
    const res = await call('GET', '/staff/services?kind=dokyu', await staff('tawad1'));
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().error.message, 'No access to Services');
  });

  it('PUT grants: the retired slug is accepted and stored as services-catalogue, without duplicates', async () => {
    for (const subs of [
      ['request-queue', OLD],
      ['request-queue', OLD, NEW],
    ]) {
      const res = await call('PUT', '/staff/users/mswdo2/grants', sa, { tabs: { dokyu: { subs, items } } });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(res.json().person.tabs.dokyu.subs, ['request-queue', NEW]);
      assert.deepEqual((await storedDokyu('mswdo2')).subs, ['request-queue', NEW]);
    }
    // The same access again, sent with the retired slug, changes nothing.
    const version = (await profileOf('mswdo2')).version;
    const again = await call('PUT', '/staff/users/mswdo2/grants', sa, { tabs: { dokyu: { subs: ['request-queue', OLD], items } } });
    assert.equal(again.statusCode, 200, again.body);
    assert.equal((await profileOf('mswdo2')).version, version);
    await call('POST', '/staff/access/reset', sa);
  });

  it('roles: a stored role naming the retired sub reads as Services; a role edit sending it stores services-catalogue', async () => {
    const role = (await app.deps.store.repo(C.roles).findOne({ key: 'civil-registrar' }))!;
    const raw = { ...role.grant, dokyu: { ...role.grant['dokyu']!, subs: ['request-queue', OLD, 'release-and-pickup'] } };
    await app.deps.store.repo(C.roles).update(role.id, { grant: raw });
    const read = (await call('GET', '/staff/roles/civil-registrar', sa)).json();
    assert.deepEqual(read.grant.dokyu.subs, ['request-queue', NEW, 'release-and-pickup']);
    const listed = (await call('GET', '/staff/roles', sa)).json().items.find((r: { key: string }) => r.key === 'civil-registrar');
    assert.deepEqual(listed.grant.dokyu.subs, ['request-queue', NEW, 'release-and-pickup']);
    const patched = await call('PATCH', '/staff/roles/civil-registrar', sa, { grant: raw });
    assert.equal(patched.statusCode, 200, patched.body);
    assert.deepEqual(patched.json().grant.dokyu.subs, ['request-queue', NEW, 'release-and-pickup']);
    const stored = (await app.deps.store.repo(C.roles).findOne({ key: 'civil-registrar' }))!;
    assert.deepEqual(stored.grant['dokyu']!.subs, ['request-queue', NEW, 'release-and-pickup']);
  });

  it('at boot, stored grants and roles naming the retired sub are rewritten once, with one system audit row', async () => {
    await storeRaw('mswdo2', ['request-queue', OLD, 'release-and-pickup']);
    const role = (await app.deps.store.repo(C.roles).findOne({ key: 'treasurer' }))!;
    await app.deps.store.repo(C.roles).update(role.id, { grant: { ...role.grant, dokyu: { subs: [OLD], items: {} } } });
    const first = await normaliseRetiredSubs(app.deps.store);
    assert.deepEqual(first, { roles: ['treasurer'], staff: ['mswdo2'] });
    assert.deepEqual((await storedDokyu('mswdo2')).subs, ['request-queue', NEW, 'release-and-pickup']);
    assert.equal((await storedDokyu('mswdo2')).version, 1, 'written fresh, as the sample sync does');
    assert.deepEqual((await app.deps.store.repo(C.roles).findOne({ key: 'treasurer' }))!.grant['dokyu']!.subs, [NEW]);
    const audit = (await app.deps.store.repo(C.auditLog).all()).filter((a) => a.action === 'access.retired_subs.normalise');
    assert.equal(audit.length, 1);
    assert.equal(audit[0]!.actor_name, 'system');
    assert.deepEqual(await normaliseRetiredSubs(app.deps.store), { roles: [], staff: [] }, 'idempotent');
    assert.equal((await app.deps.store.repo(C.auditLog).all()).filter((a) => a.action === 'access.retired_subs.normalise').length, 1);
    assert.equal(JSON.stringify(await app.deps.store.repo(C.staffGrants).all()).includes(OLD), false);
    assert.equal(JSON.stringify(await app.deps.store.repo(C.roles).all()).includes(OLD), false);
  });
});
