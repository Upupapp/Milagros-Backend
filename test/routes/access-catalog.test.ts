import assert from 'node:assert/strict';
import { ACTION_LABELS, SUB_DISPLAY, itemLabel, tabLabel } from '../../src/modules/access/section-permissions.ts';
import { it } from 'node:test';
import { buildDemoApp } from '../helpers.ts';
import { C } from '../../src/data/collections.ts';
import { TABS, TAB_ITEMS } from '../../src/modules/access/engine.ts';

it('normal catalogue preserves full registered grants, current authority and discovery separation', async () => {
  const app = await buildDemoApp();
  const login = async (identifier: string) => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/sign-in',
      payload: { method: 'password', identifier, password: 'demo' },
    });
    assert.equal(r.statusCode, 200);
    return { authorization: 'Bearer ' + r.json().token };
  };
  try {
    const path = '/api/v1/staff/access/catalog';
    assert.equal((await app.inject({ url: path })).statusCode, 401);
    const citizen = await login('perlita.quiambao@example.com');
    assert.equal((await app.inject({ url: path, headers: citizen })).statusCode, 403);
    const sa = await login('sa@milagros-admin.test'),
      viewer = await login('viewer@milagros-admin.test');
    assert.equal((await app.inject({ url: path, headers: viewer })).statusCode, 403);
    const firstPlace = (await app.deps.store.repo(C.barangays).find({ limit: 1 }))[0]!;
    const grant = async (actions: string[]) => {
      const r = await app.inject({
        method: 'PUT',
        url: '/api/v1/staff/users/viewer/grants',
        headers: sa,
        payload: {
          scope: [firstPlace.name],
          tabs: actions.length ? { access: { subs: ['permissions'], items: { Permissions: actions } } } : {},
        },
      });
      assert.equal(r.statusCode, 200, r.body);
    };
    await grant(['View']);
    let response = await app.inject({ url: path, headers: viewer });
    assert.equal(response.statusCode, 200, response.body);
    const catalog = response.json();
    assert.equal(catalog.schema_version, 1);
    assert(Number.isFinite(Date.parse(catalog.server_time)));
    assert.deepEqual(catalog.capabilities, { grant: false, revoke: false });
    assert.deepEqual(
      catalog.tabs,
      TABS.map((t) => ({
        key: t.key,
        label: t.label,
        display_label: tabLabel(t.key),
        cluster: t.cluster,
        lgu_only: t.lguOnly,
        subs: t.subs.map((x) => ({ ...x, display_label: SUB_DISPLAY[x.slug] ?? x.label })),
        actions: t.actions,
        action_labels: Object.fromEntries(t.actions.filter((x) => ACTION_LABELS[x]).map((x) => [x, ACTION_LABELS[x]!])),
        item_groups: TAB_ITEMS[t.key] ?? [],
        item_labels: Object.fromEntries(
          (TAB_ITEMS[t.key] ?? []).flatMap((g) => g.items).flatMap((i) => (itemLabel(i) !== i ? [[i, itemLabel(i)]] : [])),
        ),
      })),
    );
    // Standards batch 3: the Digital ID tab and the Milagros Resident ID item read "Resident ID"; the keys stay.
    const digital = catalog.tabs.find((t: { key: string }) => t.key === 'digital-id');
    assert.equal(digital.label, 'Resident ID');
    assert.equal(digital.display_label, 'Resident ID');
    assert.deepEqual(
      catalog.tabs.find((t: { key: string }) => t.key === 'sakuna').subs.find((x: { slug: string }) => x.slug === 'evacuation-centres'),
      { label: 'Evacuation centres', slug: 'evacuation-centres', display_label: 'Evacuation centers' },
    );
    assert(catalog.tabs.find((t: { key: string }) => t.key === 'sakuna').actions.includes('Declare opening stock'));
    const places = await app.deps.store.repo(C.barangays).find({ limit: 501 });
    assert.deepEqual(catalog.barangays.map((b: { id: string }) => b.id).sort(), places.map((b) => b.id).sort());
    assert(catalog.barangays.length > 1, 'narrow actor still receives complete reference catalogue');
    assert.equal((await app.inject({ url: '/api/v1/staff/users?include=access', headers: viewer })).statusCode, 403);
    await grant(['Grant']);
    response = await app.inject({ url: path, headers: viewer });
    assert.deepEqual(response.json().capabilities, { grant: true, revoke: false });
    await grant(['Revoke']);
    response = await app.inject({ url: path, headers: viewer });
    assert.deepEqual(response.json().capabilities, { grant: false, revoke: true });
    const asViewer = await app.inject({ url: path, headers: { ...sa, 'x-view-as': 'viewer' } });
    assert.deepEqual(asViewer.json().capabilities, { grant: false, revoke: false });
    await grant([]);
    assert.equal((await app.inject({ url: path, headers: viewer })).statusCode, 403);
  } finally {
    await app.close();
  }
});

it('reference overflow refuses a partial catalogue', async () => {
  const app = await buildDemoApp();
  try {
    const existing = await app.deps.store.repo(C.barangays).find({ limit: 501 });
    const template = existing[0]!;
    for (let i = existing.length; i < 501; i++)
      await app.deps.store.repo(C.barangays).insert({
        code: 'generated-' + i,
        name: 'Generated reference ' + i,
        alt_name: null,
        population_2020: template.population_2020,
        hall_address: null,
      });
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/sign-in',
      payload: { method: 'password', identifier: 'sa@milagros-admin.test', password: 'demo' },
    });
    const r = await app.inject({ url: '/api/v1/staff/access/catalog', headers: { authorization: 'Bearer ' + login.json().token } });
    assert.equal(r.statusCode, 503);
    assert.equal(r.json().error.code, 'ACCESS_REFERENCE_LIMIT');
    assert.equal(r.json().tabs, undefined);
  } finally {
    await app.close();
  }
});
