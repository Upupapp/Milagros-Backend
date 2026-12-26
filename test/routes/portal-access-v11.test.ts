/**
 * v1.1 portal asks (Gaston A1/A5): `GET /staff/users?include=access`, X-View-As through CORS, role CRUD, optimistic
 * concurrency on apply-role / remove, and the production sign-in shape for staff and citizens.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { seedReference } from '../../src/seed/reference.ts';
import { PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

describe('v1.1 portal access APIs', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  before(async () => {
    app = await buildDemoApp();
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
  });
  after(() => app.close());

  it('production sign-in returns { token, expires_at, user: { kind, … } } for staff and citizens', async () => {
    for (const [identifier, kind] of [
      [staff('mswdo2'), 'staff'],
      [PERLITA, 'citizen'],
    ] as const) {
      const r = await call('POST', '/auth/sign-in', {}, { method: 'password', identifier, password: 'demo' });
      assert.equal(r.statusCode, 200, r.body);
      const b = r.json();
      assert.ok(b.token && b.expires_at && b.refresh_token);
      assert.equal(b.user.kind, kind);
      assert.ok(b.user.id && b.user.display_name);
      if (kind === 'staff') assert.equal(b.user.person_id, 'mswdo2');
    }
  });

  it('GET /staff/users?include=access embeds each person (same shape as GET /staff/users/:id); the default is unchanged', async () => {
    const plain = await call('GET', '/staff/users?limit=500', sa);
    assert.equal(plain.statusCode, 200);
    assert.ok(plain.json().items.length >= 5);
    assert.ok(
      plain.json().items.every((u: Record<string, unknown>) => !('person' in u)),
      'no person without include',
    );
    const rich = await call('GET', '/staff/users?limit=500&include=access', sa);
    assert.equal(rich.statusCode, 200);
    const items = rich.json().items as Array<Record<string, unknown> & { person_id: string; person: unknown }>;
    assert.equal(items.length, plain.json().items.length);
    for (const u of items.slice(0, 6)) {
      const detail = (await call('GET', `/staff/users/${u.person_id}`, sa)).json();
      assert.deepEqual(u.person, detail.person, `${u.person_id} person matches the detail endpoint`);
      const { person: _p, ...rest } = u;
      assert.deepEqual(
        rest,
        plain.json().items.find((x: { person_id: string }) => x.person_id === u.person_id),
      );
    }
    assert.equal((await call('GET', '/staff/users?include=everything', sa)).statusCode, 400);
  });

  it('include=access is batched: a fixed number of reads per page, not one per user', async () => {
    const store = app.deps.store;
    const counts = { all: 0, find: 0, get: 0, findOne: 0 };
    const orig = store.repo.bind(store);
    (store as { repo: typeof store.repo }).repo = ((spec: Parameters<typeof store.repo>[0]) => {
      const r = orig(spec);
      if (spec.name !== C.staffGrants.name && spec.name !== C.users.name) return r;
      return new Proxy(r, {
        get: (t, k) => {
          if (typeof k === 'string' && k in counts) counts[k as keyof typeof counts]++;
          const v = (t as never)[k];
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
        },
      });
    }) as typeof store.repo;
    try {
      const r = await call('GET', '/staff/users?limit=500&include=access', sa);
      assert.equal(r.statusCode, 200);
      const n = r.json().items.length;
      assert.ok(n >= 5);
      // Auth guard (1 users lookup + 1 grants for the caller) + 1 users find + 1 grants find for the page.
      assert.ok(counts.find === 2 && counts.all + counts.get + counts.findOne <= 3, JSON.stringify({ n, ...counts }));
    } finally {
      (store as { repo: typeof store.repo }).repo = orig;
    }
  });

  it('include=access stays behind the Admin users guard', async () => {
    const citizen = bearer(await signIn(app, PERLITA));
    assert.equal((await call('GET', '/staff/users?include=access', citizen)).statusCode, 403);
    const nobody = bearer(await signIn(app, staff('tawad1')));
    const r = await call('GET', '/staff/users?include=access', nobody);
    assert.equal(r.statusCode, 403);
  });

  it('CORS lets the portal send X-View-As and read the rate-limit headers', async () => {
    const pre = await app.inject({
      method: 'OPTIONS',
      url: '/api/v1/staff/me',
      headers: {
        origin: 'http://localhost:4200',
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'authorization,x-view-as',
      },
    });
    assert.ok(pre.statusCode === 204 || pre.statusCode === 200, String(pre.statusCode));
    assert.match(String(pre.headers['access-control-allow-headers']), /x-view-as/i);
    const get = await app.inject({ method: 'GET', url: '/api/v1/health/live', headers: { origin: 'http://localhost:4200' } });
    assert.match(String(get.headers['access-control-expose-headers']), /retry-after/i);
    assert.match(String(get.headers['access-control-expose-headers']), /x-request-id/i);
    assert.match(String(get.headers['access-control-expose-headers']), /(^|, )date(,|$)/i);
  });

  it('roles keep which emergency contacts they give (owner, 18 Dec 2026): set, read back, change, clear, checked', async () => {
    const office = (await app.deps.store.repo(C.offices).all({}))[0]!;
    const brgy = (await app.deps.store.repo(C.barangays).all({}))[0]!;
    const created = await call('POST', '/staff/roles', sa, {
      title: 'Contacts Clerk (Pilot)',
      scope: 'lgu',
      grant: {},
      contacts: { lgu: false, office_ids: [office.id, office.id], barangay_ids: [brgy.id] },
    });
    assert.equal(created.statusCode, 201, created.body);
    assert.deepEqual(created.json().contacts, { lgu: false, office_ids: [office.id], barangay_ids: [brgy.id] });
    const listed = (await call('GET', '/staff/roles', sa)).json().items.find((r: { key: string }) => r.key === 'contacts-clerk-pilot');
    assert.deepEqual(listed.contacts, { lgu: false, office_ids: [office.id], barangay_ids: [brgy.id] });
    const all = await call('PATCH', '/staff/roles/contacts-clerk-pilot', sa, {
      contacts: { lgu: true, office_ids: [], barangay_ids: [] },
      expected_version: listed.version,
    });
    assert.equal(all.statusCode, 200, all.body);
    assert.equal(all.json().contacts.lgu, true);
    const cleared = await call('PATCH', '/staff/roles/contacts-clerk-pilot', sa, { contacts: null, expected_version: all.json().version });
    assert.equal(cleared.json().contacts, null);
    const nothing = await call('PATCH', '/staff/roles/contacts-clerk-pilot', sa, {
      contacts: { lgu: false, office_ids: [], barangay_ids: [] },
    });
    assert.equal(nothing.json().error.code, 'VALIDATION_FAILED');
    const unknown = await call('PATCH', '/staff/roles/contacts-clerk-pilot', sa, {
      contacts: { lgu: false, office_ids: ['00000000-0000-4000-8000-000000000000'], barangay_ids: [] },
    });
    assert.equal(unknown.json().error.code, 'VALIDATION_FAILED');
    // A built-in role without contacts reads as null (not set).
    assert.equal((await call('GET', '/staff/roles', sa)).json().items.find((r: { built_in: boolean }) => r.built_in).contacts, null);
  });

  it('roles: create → edit (versioned) → apply → delete is refused while held → delete; all audited', async () => {
    const someRole = (await call('GET', '/staff/roles', sa))
      .json()
      .items.find((r: { scope: string; grant: object }) => r.scope === 'lgu' && Object.keys(r.grant).length > 0);
    const created = await call('POST', '/staff/roles', sa, { title: 'Records Clerk (Pilot)', scope: 'lgu', grant: someRole.grant });
    assert.equal(created.statusCode, 201, created.body);
    const role = created.json();
    assert.equal(role.key, 'records-clerk-pilot');
    assert.equal(role.built_in, false);
    assert.equal(
      (await call('POST', '/staff/roles', sa, { key: 'records-clerk-pilot', title: 'Again', scope: 'lgu', grant: {} })).json().error.code,
      'DUPLICATE',
    );
    assert.equal(
      (await call('POST', '/staff/roles', sa, { title: 'Bad', scope: 'lgu', grant: { nope: { subs: [], items: {} } } })).json().error.code,
      'INVALID_GRANT',
    );

    const edited = await call('PATCH', '/staff/roles/records-clerk-pilot', sa, { note: 'Pilot in Tawad', expected_version: role.version });
    assert.equal(edited.statusCode, 200, edited.body);
    assert.equal(edited.json().note, 'Pilot in Tawad');
    const stale = await call('PATCH', '/staff/roles/records-clerk-pilot', sa, { note: 'Lost update', expected_version: role.version });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().error.code, 'VERSION_CONFLICT');

    const target = (await call('GET', '/staff/users/editor1', sa)).json();
    const applied = await call('POST', '/staff/users/editor1/apply-role', sa, {
      role_key: 'records-clerk-pilot',
      expected_version: target.version,
    });
    assert.equal(applied.statusCode, 200, applied.body);
    assert.equal(
      (
        await call('POST', '/staff/users/editor1/apply-role', sa, { role_key: 'records-clerk-pilot', expected_version: target.version })
      ).json().error.code,
      'VERSION_CONFLICT',
    );
    const inUse = await call('DELETE', '/staff/roles/records-clerk-pilot', sa);
    assert.equal(inUse.json().error.code, 'ROLE_IN_USE');
    assert.deepEqual(inUse.json().error.details.holders, ['editor1']);

    await call('POST', `/staff/users/editor1/apply-role`, sa, { role_key: someRole.key });
    const fresh = (await call('GET', '/staff/roles', sa)).json().items.find((r: { key: string }) => r.key === 'records-clerk-pilot');
    assert.equal((await call('DELETE', `/staff/roles/records-clerk-pilot?expected_version=${fresh.version - 1}`, sa)).statusCode, 409);
    assert.equal((await call('DELETE', `/staff/roles/records-clerk-pilot?expected_version=${fresh.version}`, sa)).statusCode, 204);
    const actions = (await app.deps.store.repo(C.auditLog).all({ entity: 'role', entity_id: 'records-clerk-pilot' }))
      .map((a) => a.action)
      .sort();
    assert.deepEqual(actions, ['role.create', 'role.delete', 'role.update']);
  });

  it('edited built-in roles survive the boot-time reference reseed', async () => {
    const r = (await call('GET', '/staff/roles', sa)).json().items[0];
    const e = await call('PATCH', `/staff/roles/${r.key}`, sa, { note: 'Edited by the LGU' });
    assert.equal(e.statusCode, 200, e.body);
    assert.ok(e.json().customized_at);
    await seedReference(app.deps.store);
    assert.equal(
      (await call('GET', '/staff/roles', sa)).json().items.find((x: { key: string }) => x.key === r.key).note,
      'Edited by the LGU',
    );
  });

  it('owner, 19 Dec 2026: a built-in role can be deleted once nobody holds it, stays removed after a restart, and can be restored', async () => {
    const list = async (q = '') =>
      (await call('GET', '/staff/roles' + q, sa)).json().items as {
        key: string;
        holders: string[];
        built_in: boolean;
        deleted_at: string | null;
        version: number;
      }[];
    const held = (await list()).find((r) => r.built_in && r.holders.length)!;
    const inUse = await call('DELETE', `/staff/roles/${held.key}`, sa);
    assert.equal(inUse.json().error.code, 'ROLE_IN_USE');
    const free = (await list()).find((r) => r.built_in && !r.holders.length)!;
    assert.equal((await call('DELETE', `/staff/roles/${free.key}?expected_version=${free.version}`, sa)).statusCode, 204);
    assert.equal(
      (await list()).some((r) => r.key === free.key),
      false,
    );
    const removed = (await list('?removed=true')).find((r) => r.key === free.key)!;
    assert.ok(removed.deleted_at);
    assert.equal((await call('GET', `/staff/roles/${free.key}`, sa)).statusCode, 404);
    assert.equal((await call('POST', '/staff/users/editor1/apply-role', sa, { role_key: free.key })).statusCode, 404);
    const again = await call('POST', '/staff/roles', sa, { key: free.key, title: 'Again', scope: 'lgu', grant: {} });
    assert.equal(again.statusCode, 409);
    assert.match(again.json().error.message, /restore it/);
    // A restart reseeds the built-in roles; a removed one stays removed.
    await seedReference(app.deps.store);
    assert.equal(
      (await list()).some((r) => r.key === free.key),
      false,
    );
    const viewer = bearer(await signIn(app, staff('viewer')));
    assert.equal((await call('POST', `/staff/roles/${free.key}/restore`, viewer)).statusCode, 403);
    const back = await call('POST', `/staff/roles/${free.key}/restore`, sa);
    assert.equal(back.statusCode, 200, back.body);
    assert.equal(back.json().deleted_at, null);
    assert.equal(
      (await list()).some((r) => r.key === free.key),
      true,
    );
    assert.equal((await call('POST', `/staff/roles/${free.key}/restore`, sa)).statusCode, 404);
    const actions = (await app.deps.store.repo(C.auditLog).all({ entity: 'role', entity_id: free.key })).map((a) => a.action).sort();
    assert.deepEqual(actions, ['role.delete', 'role.restore']);
  });

  it('owner, 19 Dec 2026 (option A): a role keeps whose records its people see, per Sakuna section', async () => {
    const office = (await app.deps.store.repo(C.offices).find({ limit: 1 }))[0]!;
    const bad = await call('POST', '/staff/roles', sa, {
      title: 'Offices role bad',
      scope: 'lgu',
      grant: {},
      offices: { relief: { mode: 'list', office_ids: [] } },
    });
    assert.equal(bad.statusCode, 400);
    const made = await call('POST', '/staff/roles', sa, {
      title: 'Offices role',
      scope: 'lgu',
      grant: {},
      offices: {
        command: { mode: 'own', office_ids: [office.id] },
        damage: { mode: 'all', office_ids: [] },
        relief: { mode: 'list', office_ids: [office.id, office.id] },
      },
    });
    assert.equal(made.statusCode, 201, made.body);
    assert.deepEqual(made.json().offices, {
      command: { mode: 'own', office_ids: [] },
      damage: { mode: 'all', office_ids: [] },
      relief: { mode: 'list', office_ids: [office.id] },
    });
    const edited = await call('PATCH', '/staff/roles/offices-role', sa, {
      offices: { alert: { mode: 'none', office_ids: [] } },
      expected_version: made.json().version,
    });
    assert.equal(edited.statusCode, 200, edited.body);
    assert.deepEqual(edited.json().offices, { alert: { mode: 'none', office_ids: [] } });
    const viewer = bearer(await signIn(app, staff('viewer')));
    assert.equal((await call('PATCH', '/staff/roles/offices-role', viewer, { offices: null })).statusCode, 403);
    assert.equal((await call('GET', '/staff/roles/offices-role', sa)).json().offices.alert.mode, 'none');
  });

  it('owner, 19 Dec 2026: a role that sets no offices shows the offices the rulings give its people', async () => {
    const roles = (await call('GET', '/staff/roles', sa)).json().items as { key: string; offices: unknown }[];
    const of = (key: string) => roles.find((r) => r.key === key)!.offices;
    assert.deepEqual(of('mdrrmo'), {
      alert: { mode: 'own', office_ids: [] },
      command: { mode: 'own', office_ids: [] },
      evacuation: { mode: 'own', office_ids: [] },
      damage: { mode: 'all', office_ids: [] },
      report: { mode: 'own', office_ids: [] },
      relief: { mode: 'own', office_ids: [] },
    });
    assert.deepEqual(of('mdrrmo-staff'), of('mdrrmo'), 'what apply-role gives MDRRMO staff (ruling mdrrmo_full_sakuna)');
    assert.deepEqual(of('mswdo'), { relief: { mode: 'own', office_ids: [] } }, 'its own relief operations (26 Dec 2026)');
    assert.equal(of('mswdo-staff'), null, 'a role no ruling gives offices to sets none');
    assert.deepEqual((await call('GET', '/staff/roles/mdrrmo', sa)).json().offices, of('mdrrmo'));
  });

  it("owner, 19 Dec 2026: a title that is not the held role's title means they no longer hold the role", async () => {
    const made = await call('POST', '/staff/roles', sa, { title: 'Retitle role', scope: 'lgu', grant: {} });
    assert.equal(made.statusCode, 201, made.body);
    const person = (await call('GET', '/staff/users', sa)).json().items.find((u: { id: string }) => u.id === 'tawad1') ?? { id: 'tawad1' };
    const applied = await call('POST', `/staff/users/${person.id}/apply-role`, sa, { role_key: 'retitle-role' });
    assert.equal(applied.statusCode, 200, applied.body);
    const held = (await call('GET', `/staff/users/${person.id}`, sa)).json();
    assert.equal(held.role_key, 'retitle-role');
    const same = await call('PATCH', `/staff/users/${person.id}`, sa, { role_title: 'Retitle role' });
    assert.equal(same.statusCode, 200, same.body);
    assert.equal((await call('GET', `/staff/users/${person.id}`, sa)).json().role_key, 'retitle-role', 'the same title keeps the role');
    const other = await call('PATCH', `/staff/users/${person.id}`, sa, { role_title: 'Sample acting secretary' });
    assert.equal(other.statusCode, 200, other.body);
    const after = (await call('GET', `/staff/users/${person.id}`, sa)).json();
    assert.equal(after.role_key, null);
    assert.equal(after.role, 'Sample acting secretary');
    const role = (await call('GET', '/staff/roles/retitle-role', sa)).json();
    assert.ok(
      !(role.holders ?? []).some((h: { id?: string; person_id?: string }) => (h.id ?? h.person_id) === person.id),
      'no longer listed as a holder',
    );
  });

  it('read-only staff cannot create, edit or delete roles', async () => {
    const viewer = bearer(await signIn(app, staff('viewer')));
    for (const [m, url, body] of [
      ['POST', '/staff/roles', { title: 'X', scope: 'lgu', grant: {} }],
      ['PATCH', '/staff/roles/x', { note: 'n' }],
      ['DELETE', '/staff/roles/x', undefined],
    ] as const) {
      const r = await call(m, url, viewer, body);
      assert.equal(r.statusCode, 403, `${m} ${url}: ${r.body}`);
    }
  });

  it('removing a staff user honours expected_version', async () => {
    const created = await call('POST', '/staff/users', sa, { name: 'Temp Admin V11', email: 'temp.v11@milagros-admin.test' });
    assert.equal(created.statusCode, 201, created.body);
    const u = created.json();
    assert.equal((await call('DELETE', `/staff/users/${u.person_id}?expected_version=${u.version + 5}`, sa)).statusCode, 409);
    assert.equal((await call('DELETE', `/staff/users/${u.person_id}?expected_version=${u.version}`, sa)).statusCode, 204);
  });
});
