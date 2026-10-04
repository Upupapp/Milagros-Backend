import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MockAuthProvider } from '../../src/adapters/auth/mock/mock-auth.ts';
import { MemoryEngine } from '../../src/adapters/data/memory/engine.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { SequentialIdGen } from '../../src/ports/idgen.ts';
import { seedAll } from '../../src/seed/index.ts';

describe('demo seed', () => {
  it('loads 11 synthetic citizens and the 5 portal sample staff plus 2 Treasurers (v1.1.6), idempotently', async () => {
    const clock = new ManualClock();
    const ids = new SequentialIdGen();
    const store = new MemoryEngine(clock, ids);
    const auth = new MockAuthProvider(store, clock, ids, 's'.repeat(40), 3600);
    const first = await seedAll(store, auth);
    assert.deepEqual(first.demo_users, { citizens: 11, staff: 7 });
    const second = await seedAll(store, auth);
    assert.deepEqual(second.demo_users, { citizens: 0, staff: 0 });
    assert.equal(await store.repo(C.users).count({ kind: 'staff' }), 7);
    assert.equal(await store.repo(C.residentAccounts).count(), 11);
    for (const u of await store.repo(C.users).all()) assert.match(u.email!, /@(example\.com|milagros-admin\.test)$/);
  });
});
