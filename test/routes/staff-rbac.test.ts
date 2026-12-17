import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { C } from '../../src/data/collections.ts';
import { PEOPLE } from '../../src/modules/access/portal/people.ts';
import { withBackendRulings } from '../../src/modules/access/role-rulings.ts';
import { withCurrentSubs } from '../../src/modules/access/retired-subs.ts';
import { assertCan, assertInScope, loadPerson, requireStaff, scopeList, staffGuard } from '../../src/modules/access/service.ts';
import { NICANOR, PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';

const staff = (id: string) => `${id}@milagros-admin.test`;

const ROWS = [
  { id: 'r1', barangay: 'Tawad', item: 'Medical AICS' },
  { id: 'r2', barangay: 'Bacolod', item: 'Burial AICS' },
  { id: 'r3', barangay: 'Bara', item: 'Medical AICS' },
  { id: 'r4', barangay: 'Tawad', item: 'Food AICS' },
];

describe('staff RBAC (Sprint 4)', () => {
  let app: FastifyInstance;
  before(async () => {
    app = await buildDemoApp({}, {}, (a) => {
      // Test-only routes exercising the guard and scope helpers the real Sprint 8+ routes use.
      a.get('/test/tulong', { preHandler: staffGuard({ tab: 'tulong', sub: 'Applications' }) }, async (req) => {
        const ctx = await requireStaff(req);
        return {
          ids: scopeList(
            ctx.person,
            'tulong',
            ROWS,
            (r) => r.barangay,
            (r) => r.item,
          ).map((r) => r.id),
        };
      });
      a.get('/test/tulong/:id', { schema: { params: z.object({ id: z.string() }) } }, async (req) => {
        const ctx = await requireStaff(req);
        const row = ROWS.find((r) => r.id === (req.params as { id: string }).id)!;
        assertInScope(ctx.person, 'tulong', row.barangay);
        assertCan(ctx.person, 'tulong', row.item, 'Approve');
        return { ok: row.id };
      });
      a.get('/test/directory/:brgy', async (req) => {
        const ctx = await requireStaff(req);
        assertInScope(ctx.person, 'directory', (req.params as { brgy: string }).brgy);
        return { ok: true };
      });
    });
  });
  after(() => app.close());

  it('seeded staff load back exactly as the portal PEOPLE', async () => {
    for (const p of PEOPLE) {
      const profile = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: p.id }))!;
      // Owner, 7 Dec 2026: a retired sub function (Requirements & forms) reads as the page it merged into (retired-subs.ts).
      // Owner, 17 Dec 2026: the MDRRMO people also hold what the backend's own ruling adds (role-rulings.ts, backendOnly).
      const tabs = withBackendRulings(p.roleKey, withCurrentSubs(p.tabs));
      assert.deepEqual(await loadPerson(app.deps.store, profile), { ...p, tabs }, p.id);
    }
  });

  it('roles from core/roles.ts are seeded', async () => {
    assert.ok((await app.deps.store.repo(C.roles).count()) > 30);
    assert.ok(await app.deps.store.repo(C.roles).findOne({ key: 'barangay-secretary' }));
  });

  it('GET /staff/me returns the portal Person shape and the server sidebar', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/staff/me', headers: bearer(await signIn(app, staff('mswdo2'))) });
    assert.equal(res.statusCode, 200, res.body);
    const me = res.json();
    assert.deepEqual(
      me.person,
      PEOPLE.find((p) => p.id === 'mswdo2'),
    );
    assert.deepEqual(
      me.sidebar.map((t: { key: string }) => t.key),
      ['dashboard', 'residents', 'dokyu', 'tulong'],
    );
    assert.deepEqual(me.sidebar.find((t: { key: string }) => t.key === 'tulong').visible_barangays, ['Tawad', 'Bacolod']);
    assert.equal(me.viewing_as, null);
  });

  it('super admin sees all 14 tabs; citizens and guests are refused', async () => {
    const sa = (await app.inject({ method: 'GET', url: '/api/v1/staff/me', headers: bearer(await signIn(app, staff('sa'))) })).json();
    assert.equal(sa.sidebar.length, 14);
    const cit = await app.inject({ method: 'GET', url: '/api/v1/staff/me', headers: bearer(await signIn(app, PERLITA)) });
    assert.equal(cit.statusCode, 403);
    assert.equal(cit.json().error.code, 'STAFF_ONLY');
    assert.equal((await app.inject({ method: 'GET', url: '/api/v1/staff/me' })).statusCode, 401);
  });

  it('barangay-scoped staff get filtered lists (barangay AND item)', async () => {
    const res = await app.inject({ method: 'GET', url: '/test/tulong', headers: bearer(await signIn(app, staff('mswdo2'))) });
    assert.deepEqual(res.json().ids, ['r1', 'r2'], 'Bara is out of scope, Food AICS is not granted');
    const sa = await app.inject({ method: 'GET', url: '/test/tulong', headers: bearer(await signIn(app, staff('sa'))) });
    assert.deepEqual(sa.json().ids, ['r1', 'r2', 'r3', 'r4']);
  });

  it('out of scope → 403 OUT_OF_SCOPE; missing action → 403 naming it', async () => {
    const h = bearer(await signIn(app, staff('mswdo2')));
    assert.equal((await app.inject({ method: 'GET', url: '/test/tulong/r1', headers: h })).statusCode, 200);
    const out = await app.inject({ method: 'GET', url: '/test/tulong/r3', headers: h });
    assert.equal(out.statusCode, 403);
    assert.equal(out.json().error.code, 'OUT_OF_SCOPE');
    const missing = await app.inject({ method: 'GET', url: '/test/tulong/r4', headers: h });
    assert.equal(missing.json().error.code, 'MISSING_ACTION');
    assert.equal(missing.json().error.message, 'Needs the Approve action on Food AICS');
    assert.deepEqual(missing.json().error.details, { tab: 'tulong', item: 'Food AICS', action: 'Approve' });
  });

  it('guard: a tab or sub function not granted → 403 NO_ACCESS', async () => {
    const res = await app.inject({ method: 'GET', url: '/test/tulong', headers: bearer(await signIn(app, staff('tawad1'))) });
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().error.code, 'NO_ACCESS');
    const cit = await app.inject({ method: 'GET', url: '/test/tulong', headers: bearer(await signIn(app, NICANOR)) });
    assert.equal(cit.json().error.code, 'STAFF_ONLY');
  });

  it('LGU-only tabs ignore a barangay scope', async () => {
    const res = await app.inject({ method: 'GET', url: '/test/directory/Bara', headers: bearer(await signIn(app, staff('tawad1'))) });
    assert.equal(res.statusCode, 200);
  });

  it('X-View-As: only the Super Admin; the viewed person’s access applies', async () => {
    const sa = bearer(await signIn(app, staff('sa')));
    const as = await app.inject({ method: 'GET', url: '/api/v1/staff/me', headers: { ...sa, 'x-view-as': 'tawad1' } });
    assert.equal(as.json().person.id, 'tawad1');
    assert.deepEqual(as.json().viewing_as, { person_id: 'tawad1', name: 'Brgy. Tawad Staff 1' });
    assert.deepEqual(as.json().actor, { person_id: 'sa', name: 'Super Admin' });
    const scoped = await app.inject({ method: 'GET', url: '/test/tulong/r3', headers: { ...sa, 'x-view-as': 'mswdo2' } });
    assert.equal(scoped.json().error.code, 'OUT_OF_SCOPE', 'viewing as applies their scope');
    const notSa = await app.inject({
      method: 'GET',
      url: '/api/v1/staff/me',
      headers: { ...bearer(await signIn(app, staff('mswdo2'))), 'x-view-as': 'sa' },
    });
    assert.equal(notSa.json().error.code, 'VIEW_AS_FORBIDDEN');
    const ghost = await app.inject({ method: 'GET', url: '/api/v1/staff/me', headers: { ...sa, 'x-view-as': 'ghost' } });
    assert.equal(ghost.statusCode, 404);
  });
});
