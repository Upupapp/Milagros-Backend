// Server item 10 (25 Dec 2026): opening one resident read every resident of the municipality from the sign-up service each
// time, which made "Add and check in" slow at a crowded desk. It now reads that one, with the same answers and access.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { Firestore } from 'firebase-admin/firestore';
import { MemoryEngine } from '../../src/adapters/data/memory/engine.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { randomIdGen } from '../../src/ports/idgen.ts';
import { CitizenOnboarding } from '../../src/wiring/citizen-onboarding.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, verifiedCitizen, type H } from '../request-helpers.ts';

describe('GET /staff/residents/:id reads only that resident from the sign-up service', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H, tawad: H;
  let ana: Awaited<ReturnType<typeof verifiedCitizen>>, ben: Awaited<ReturnType<typeof verifiedCitizen>>;
  const clock = new ManualClock('2026-12-25T02:00:00.000Z'),
    // The sign-up service writes to the engine itself; app.deps.store wraps it.
    engine = new MemoryEngine(clock, randomIdGen);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const cloud = new Map<string, any>();
  let reads: string[] = [];
  const at = (row: unknown, path: string) => path.split('.').reduce((o, k) => (o as Record<string, unknown>)[k], row);
  /** The two Firestore reads the projection uses, over the map above; every read is noted. No network, no SDK. */
  const db = {
    collection: () => ({
      doc: (uid: string) => ({
        get: async () => {
          reads.push('one');
          return { exists: cloud.has(uid), data: () => structuredClone(cloud.get(uid)) };
        },
      }),
      where: (field: string, _op: string, value: string) => ({
        limit: (max: number) => ({
          get: async () => {
            reads.push(field);
            const docs = [...cloud]
              .filter(([, row]) => at(row, field) === value)
              .slice(0, max)
              .map(([id, row]) => ({ id, data: () => structuredClone(row) }));
            return { size: docs.length, docs };
          },
        }),
      }),
    }),
  };
  async function putInCloud(accountId: string) {
    const { store } = app.deps;
    const account = await store.repo(C.residentAccounts).require(accountId);
    const user = await store.repo(C.users).update(account.user_id!, { demo: false, record_authority: 'firestore_onboarding_v1' });
    const now = clock.now().toISOString();
    cloud.set(user.auth_uid, {
      schema: 2,
      revision: 1,
      operation: randomUUID(),
      user,
      account,
      individual: (await store.repo(C.individuals).findOne({ account_id: accountId }))!,
      history: await store.repo(C.profileChanges).all({ account_id: accountId }),
      registrationEvent: {
        id: randomUUID(),
        version: 1,
        created_at: now,
        updated_at: now,
        type: 'account.registered',
        entity: 'resident_account',
        entity_id: accountId,
        payload: { user_id: user.id, resident_no: account.resident_no },
        actor_user_id: user.id,
        request_id: null,
        dispatched_at: null,
      },
    });
    return user.auth_uid;
  }
  /** A resident who signed up through another server: in the cloud only. */
  function elsewhere(from: string, n: number, barangay: string) {
    const row = structuredClone(cloud.get(from)),
      userId = randomUUID(),
      accountId = randomUUID(),
      uid = `elsewhere-${n}`,
      resident_no = `MM-RES-2026-9${n}00`;
    Object.assign(row.user, { id: userId, auth_uid: uid, email: `sample.elsewhere${n}@example.com`, mobile: null });
    Object.assign(row.account, { id: accountId, user_id: userId, resident_no, barangay, email: row.user.email, mobile: null });
    Object.assign(row.individual, { id: randomUUID(), account_id: accountId, user_id: userId, barangay });
    row.history = [];
    row.registrationEvent = {
      ...row.registrationEvent,
      id: randomUUID(),
      entity_id: accountId,
      actor_user_id: userId,
      payload: { user_id: userId, resident_no },
    };
    cloud.set(uid, row);
    return { accountId, resident_no };
  }
  const open = async (id: string, who: H = sa) => {
    reads = [];
    return call('GET', `/staff/residents/${id}`, who);
  };

  before(async () => {
    app = await buildDemoApp({}, { clock, store: engine });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    tawad = bearer(await signIn(app, staff('tawad1')));
    ana = await verifiedCitizen(app, { first: 'Ana', last: 'Bautista', mobile: '09171230101', barangay: 'Tawad' });
    ben = await verifiedCitizen(app, { first: 'Ben', last: 'Santos', mobile: '09171230102', barangay: 'Matanglad' });
    await putInCloud(ana.accountId);
    await putInCloud(ben.accountId);
    (app.deps as { onboarding?: unknown }).onboarding = new CitizenOnboarding(
      engine,
      'local-test',
      'unused',
      'any',
      db as unknown as Firestore,
    );
  });
  after(async () => {
    await app.close();
    await engine.close();
  });

  it('the first opening after a start reads the barangays once; after that only the resident opened', async () => {
    const barangays = await app.deps.store.repo(C.barangays).count();
    const first = await open(ana.accountId);
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(reads.length, barangays);
    const second = await open(ana.accountId);
    assert.deepEqual(reads, ['one']);
    assert.deepEqual(second.json(), first.json());
    const byNumber = await open(ana.residentNo);
    assert.deepEqual(reads, ['one']);
    assert.deepEqual(byNumber.json(), first.json());
  });

  it('shows what changed in the cloud since', async () => {
    const [uid, row] = [...cloud].find(([, r]) => r.account.id === ana.accountId)!;
    cloud.set(uid, {
      ...row,
      revision: row.revision + 1,
      individual: { ...row.individual, occupation: 'Sample Fisher', version: row.individual.version + 1 },
    });
    const r = await open(ana.accountId);
    assert.equal(r.statusCode, 200, r.body);
    assert.match(r.body, /Sample Fisher/);
  });

  it('a walk-in resident, or a sample one, needs no cloud read', async () => {
    const local = (await app.deps.store.repo(C.residentAccounts).find({ limit: 50 })).find(
      (a) => ![ana.accountId, ben.accountId].includes(a.id),
    )!;
    assert.equal((await open(local.id)).statusCode, 200);
    assert.deepEqual(reads, []);
  });

  it('finds someone who signed up through another server, by id or number; no one is 404', async () => {
    const from = [...cloud.keys()][0]!;
    const a = elsewhere(from, 1, 'Tawad'),
      b = elsewhere(from, 2, 'Tawad');
    assert.equal((await open(a.accountId)).statusCode, 200);
    assert.deepEqual(reads, ['account.id']);
    assert.equal((await open(b.resident_no)).statusCode, 200);
    assert.deepEqual(reads, ['account.id', 'account.resident_no']);
    assert.equal((await open('MM-RES-2026-0999')).statusCode, 404);
  });

  it('barangay staff: their own barangay only, as before', async () => {
    assert.equal((await open(ana.accountId, tawad)).statusCode, 200);
    assert.equal((await open(ben.accountId, tawad)).statusCode, 403);
    const other = elsewhere([...cloud.keys()][0]!, 3, 'Matanglad');
    assert.equal((await open(other.accountId, tawad)).statusCode, 404, 'not read into this server for them');
    assert.equal(await app.deps.store.repo(C.residentAccounts).get(other.accountId), null);
    assert.equal((await open(other.accountId)).statusCode, 200, 'town-wide staff');
  });
});
