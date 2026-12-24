import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MockAuthProvider } from '../../src/adapters/auth/mock/mock-auth.ts';
import { MemoryEngine } from '../../src/adapters/data/memory/engine.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { SequentialIdGen } from '../../src/ports/idgen.ts';
import { PEOPLE } from '../../src/modules/access/portal/people.ts';
import { seedAll } from '../../src/seed/index.ts';
import { seedDemoUsers } from '../../src/seed/demo.ts';
import { seedReference } from '../../src/seed/reference.ts';

function fresh() {
  const clock = new ManualClock();
  const ids = new SequentialIdGen();
  const store = new MemoryEngine(clock, ids);
  return { store, auth: new MockAuthProvider(store, clock, ids, 's'.repeat(40), 3600) };
}

describe('demo seed', () => {
  it('loads 11 synthetic citizens and the 8 portal sample staff (MSWDO Head since portal 7799c6d; MDRRMO Head and Staff 1 since a446300, approved by the owner, 19 Nov 2026) plus 2 Treasurers (v1.1.6), a Civil Registrar staff (BE-12) and head (25 Dec 2026), the Information office head and staff (BE-13) and an MPDC head (Sakuna step 7), idempotently', async () => {
    const { store, auth } = fresh();
    const first = await seedAll(store, auth);
    assert.deepEqual(first.demo_users, { citizens: 11, staff: 15, staff_synced: 0 }); // 25 Dec 2026: + mcr-head; BE-13: + mio1, miostaff1; BE-14 (approved by the owner, 19 Nov 2026): + mdrrmo-head, mdrrmo1; Sakuna step 7: + mpdc1
    const second = await seedAll(store, auth);
    assert.deepEqual(second.demo_users, { citizens: 0, staff: 0, staff_synced: 0 });
    assert.equal(await store.repo(C.users).count({ kind: 'staff' }), 15);
    assert.equal(await store.repo(C.residentAccounts).count(), 11);
    for (const u of await store.repo(C.users).all()) assert.match(u.email!, /@(example\.com|milagros-admin\.test)$/);
  });

  it('P1-PRE-02: an untouched sample gains access the vendored sample gained (ERPAT); customised staff are left alone', async () => {
    const { store, auth } = fresh();
    await seedReference(store);
    await seedDemoUsers(store, auth);
    const profileOf = async (id: string) => (await store.repo(C.staffProfiles).findOne({ person_id: id }))!;
    const rowOf = async (id: string, tab: string) =>
      (await store.repo(C.staffGrants).findOne({ staff_id: (await profileOf(id)).id, tab }))!;
    /** Rewrites a seeded grant row as a fresh row, the way an older seed would have stored it (still version 1). */
    const reseedRow = async (id: string, tab: string, items: Record<string, string[]>, subs?: string[]) => {
      const row = await rowOf(id, tab);
      await store.repo(C.staffGrants).delete(row.id);
      await store.repo(C.staffGrants).insert({ staff_id: row.staff_id, tab, subs: subs ?? row.subs, items });
    };
    const withoutErpat = async (id: string) => {
      const { ERPAT: _gone, ...rest } = (await rowOf(id, 'tulong')).items;
      return rest;
    };

    // viewer: as seeded before the re-vendor (no ERPAT), never edited → synced.
    await reseedRow('viewer', 'tulong', await withoutErpat('viewer'));
    // tawad1: a sample whose access was edited through the API (profile version bumped) → left alone.
    await reseedRow('tawad1', 'dokyu', { Residency: ['View'] });
    const tawad = await profileOf('tawad1');
    await store.repo(C.staffProfiles).update(tawad.id, {}, tawad.version);
    // mswdo2: a sample given a service-builder grant (an item the sample lacks) → left alone.
    await reseedRow('mswdo2', 'tulong', { ...(await rowOf('mswdo2', 'tulong')).items, 'Solo Parent': ['View', 'Process'] });
    // editor1: a sample whose grant row was updated in place (service builder staff step) → left alone.
    const ed = await rowOf('editor1', 'balita');
    await store.repo(C.staffGrants).update(ed.id, { items: { 'Balita posts': ['View'] } });

    const before = {
      tawad1: (await rowOf('tawad1', 'dokyu')).items,
      mswdo2: (await rowOf('mswdo2', 'tulong')).items,
      editor1: (await rowOf('editor1', 'balita')).items,
    };
    assert.deepEqual((await seedDemoUsers(store, auth)).staff_synced, 1);
    const viewer = PEOPLE.find((p) => p.id === 'viewer')!;
    assert.deepEqual((await rowOf('viewer', 'tulong')).items, viewer.tabs['tulong']!.items);
    assert.deepEqual((await rowOf('viewer', 'tulong')).items['ERPAT'], ['View']);
    assert.equal((await profileOf('viewer')).version, 1, 'the profile is not touched, so later syncs still apply');
    assert.deepEqual((await rowOf('tawad1', 'dokyu')).items, before.tawad1);
    assert.deepEqual((await rowOf('mswdo2', 'tulong')).items, before.mswdo2);
    assert.deepEqual((await rowOf('editor1', 'balita')).items, before.editor1);
    // Nothing left to do on the next boot.
    assert.deepEqual((await seedDemoUsers(store, auth)).staff_synced, 0);
  });
});
