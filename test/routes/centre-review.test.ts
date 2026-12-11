import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { RepositoryFactory } from '../../src/ports/repository.ts';
import { AppError } from '../../src/lib/errors.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { buildDemoApp } from '../helpers.ts';
import { reviewFixture } from '../review-fixtures.ts';
const clock = new ManualClock('2026-10-16T15:00:00Z');
describe('S05-OP-I bounded synthetic administrative review', () => {
  let app: FastifyInstance, f: Awaited<ReturnType<typeof reviewFixture>>;
  beforeEach(async () => {
    clock.reset();
    app = await buildDemoApp({ CENTRE_REVIEW_SYNTHETIC: 'true' }, { clock });
    f = await reviewFixture(app);
  });
  afterEach(() => app.close());
  async function totals() {
    return Promise.all(
      [C.reviewCases, C.reviewCommands, C.reviewDecisions, C.reviewEvents, C.reviewLineage, C.auditLog].map((s) =>
        app.deps.store.repo(s as typeof C.reviewCases).count(),
      ),
    );
  }
  async function approved() {
    const c = await f.prepare();
    await f.submit(c.id);
    const d = await f.decide(c.id);
    return { c, d };
  }
  it('binds complete immutable inputs, actual distinct reviewer, receipt vs current and unchanged O/OE authority', async () => {
    const { c, d } = await approved();
    const current = await f.call('GET', '/cases/' + c.id, f.B);
    assert.equal(current.statusCode, 200, current.body);
    assert.equal(current.json().applicability.administratively_current, true);
    assert.equal(current.json().operational_authority, 'unavailable');
    assert.equal(current.json().real_policy, 'unavailable');
    assert.equal(current.json().decision.actor_user_id, f.B.user);
    assert.equal(current.json().decision.manifest.configuration_snapshot.version, 4);
    assert.equal(current.json().decision.manifest.evidence[0].original.file_id, f.file);
    const before = await totals();
    assert.deepEqual((await f.call('POST', '/cases/' + c.id + '/decide', f.B, d.body)).json(), d.receipt);
    assert.deepEqual(await totals(), before);
    assert.equal((await f.call('GET', '/commands/' + d.body.client_uuid, f.B)).json().resource_version, 3);
    const old = await f.call('GET', '/cases/' + c.id, f.A);
    assert.equal(old.json().case.version, 3);
    const base = await f.call('GET', '/policy', f.A);
    assert.equal(base.json().policy.fixture_key, 'S05-OP-I-SYNTHETIC-ONLY');
    assert.equal((await f.call('POST', '/cases/' + c.id + '/decide', f.B, { ...d.body, reason: 'changed' })).statusCode, 409);
  });
  it('denies absent policy, SA/view-as, editor/preparer decisions and provenance selfappointment', async () => {
    const c = await f.prepare();
    await f.submit(c.id);
    const b = { client_uuid: randomUUID(), expected_version: 2, outcome: 'administratively_approved', reason: 'SYNTHETIC reason' };
    for (const actor of [f.A, f.E]) assert.equal((await f.call('POST', '/cases/' + c.id + '/decide', actor, b)).statusCode, 403);
    assert.equal((await f.call('GET', '/policy', { ...f.A, headers: f.sa })).statusCode, 403);
    const pv = {
      client_uuid: randomUUID(),
      expected_version: 0,
      source: 'SYNTHETIC source',
      source_revision: 'SYNTHETIC1',
      notes: 'SYNTHETIC notes',
    };
    assert.equal((await f.call('POST', '/provenance', f.E, { ...pv, designations: [] })).statusCode, 400);
    assert.equal((await f.call('POST', '/provenance', f.A, pv)).statusCode, 403);
    assert.equal((await f.call('POST', '/provenance', f.E, pv)).statusCode, 200);
    assert.deepEqual((await app.deps.store.repo(C.reviewTrust).require(f.policy.id)).designations, f.input.designations);
    await app.deps.store.repo(C.reviewTrust).delete(f.policy.id);
    assert.equal((await f.call('GET', '/manifest')).statusCode, 503);
  });
  it('allows only one concurrent reviewer decision and preserves losing UUID as unknown until explicit fence', async () => {
    const c = await f.prepare();
    await f.submit(c.id);
    const bodies = [f.B, f.D].map(() => ({
      client_uuid: randomUUID(),
      expected_version: 2,
      outcome: 'administratively_approved',
      reason: 'SYNTHETIC concurrent decision',
    }));
    const r = await Promise.all([f.B, f.D].map((a, i) => f.call('POST', '/cases/' + c.id + '/decide', a, bodies[i])));
    assert.deepEqual(r.map((q) => q.statusCode).sort(), [200, 409]);
    assert.equal(await app.deps.store.repo(C.reviewDecisions).count(), 1);
    const loser = r.findIndex((q) => q.statusCode === 409),
      actor = [f.B, f.D][loser]!,
      uuid = bodies[loser]!.client_uuid;
    assert.equal((await f.call('GET', '/commands/' + uuid, actor)).statusCode, 404);
    const q = await f.call('POST', '/commands/' + uuid + '/fence', actor, { kind: 'decide' });
    assert.equal(q.json().definitive_no_execution, true);
    assert.equal((await f.call('POST', '/cases/' + c.id + '/decide', actor, bodies[loser])).statusCode, 409);
  });
  it('replacement draft does not supersede; sibling approvals atomically check one lineage head', async () => {
    const { c } = await approved();
    const head = await app.deps.store.repo(C.reviewLineage).findOne({ configuration_id: f.configurationId });
    assert.ok(head);
    const a = await f.prepare(c.id, head.version),
      b = await f.prepare(c.id, head.version);
    await f.submit(a.id);
    await f.submit(b.id);
    assert.equal((await f.call('GET', '/cases/' + c.id)).json().applicability.administratively_current, true);
    const r = await Promise.all(
      [a, b].map((x) =>
        f.call('POST', '/cases/' + x.id + '/decide', f.B, {
          client_uuid: randomUUID(),
          expected_version: 2,
          outcome: 'administratively_approved',
          reason: 'SYNTHETIC replacement',
        }),
      ),
    );
    assert.deepEqual(r.map((q) => q.statusCode).sort(), [200, 409]);
    assert.ok((await f.call('GET', '/cases/' + c.id)).json().applicability.reasons.includes('superseded_or_not_head'));
    assert.equal((await app.deps.store.repo(C.reviewCases).require(c.id)).state, 'administratively_approved');
  });
  it('byte corruption latches one invalidation, restored bytes never revive, revoke needs no readable bytes', async () => {
    const { c, d } = await approved(),
      file = await app.deps.store.repo(C.files).require(f.file);
    await app.deps.storage.put(file.key, Buffer.from('SYNTHETIC CORRUPTION'));
    const before = await totals();
    const r = await Promise.all([1, 2].map(() => f.call('GET', '/cases/' + c.id, f.B)));
    for (const q of r) {
      assert.equal(q.statusCode, 200, q.body);
      assert.equal(q.json().applicability.administratively_current, false);
      assert.ok(q.json().applicability.invalidated_at);
    }
    const after = await totals();
    assert.equal(after[3], before[3]! + 1);
    assert.equal(after[5], before[5]! + 1);
    await app.deps.storage.put(file.key, f.bytes);
    const restored = await f.call('GET', '/cases/' + c.id);
    assert.equal(restored.json().applicability.administratively_current, false);
    assert.deepEqual(await totals(), after);
    await app.deps.storage.put(file.key, Buffer.from('UNAVAILABLE'));
    const q = await f.call('POST', '/cases/' + c.id + '/revoke', f.D, {
      client_uuid: randomUUID(),
      expected_version: 4,
      decision_id: restored.json().decision.id,
      reason: 'SYNTHETIC revoke despite missing bytes',
    });
    assert.equal(q.statusCode, 200, q.body);
    assert.equal((await f.call('GET', '/commands/' + d.body.client_uuid, f.B)).json().resource_version, 3);
    assert.equal((await app.deps.store.repo(C.reviewCases).require(c.id)).state, 'revoked');
  });
  it('denied private/historical scope reads cannot latch or mutate a changed case', async () => {
    const { c } = await approved(),
      file = await app.deps.store.repo(C.files).require(f.file);
    await app.deps.storage.put(file.key, Buffer.from('SYNTHETIC unavailable'));
    const profile = await app.deps.store.repo(C.staffProfiles).findOne({ user_id: f.B.user });
    assert.ok(profile);
    const grants = await app.deps.store.repo(C.staffGrants).find({ where: { staff_id: profile.id, tab: 'sakuna' } });
    for (const g of grants)
      await app.deps.store.repo(C.staffGrants).update(g.id, { items: { ...g.items, 'Centre administrative review': ['View'] } });
    const before = await totals();
    assert.equal((await f.call('GET', '/cases/' + c.id, f.B)).statusCode, 403);
    assert.deepEqual(await totals(), before);
    await app.deps.store.repo(C.staffProfiles).update(profile.id, { scope: ['No matching barangay'] });
    assert.equal((await f.call('GET', '/policy', f.B)).statusCode, 403);
    assert.deepEqual(await totals(), before);
  });
  it('expiry boundary and material change/revert do not resurrect previous administrative results', async () => {
    const { c } = await approved();
    clock.set(f.policy.expires);
    const q = await f.call('GET', '/cases/' + c.id);
    assert.equal(q.json().applicability.administratively_current, false);
    assert.ok(q.json().applicability.invalidated_at);
    clock.advance(-1);
    assert.equal((await f.call('GET', '/cases/' + c.id)).json().applicability.administratively_current, false);
  });
  it('stale manifest submission needs explicit draft recapture and cannot mutate submitted snapshots', async () => {
    const c = await f.prepare();
    await f.call('POST', '/provenance', f.E, {
      client_uuid: randomUUID(),
      expected_version: 0,
      source: 'SYNTHETIC changed',
      source_revision: 'SYNTHETIC2',
      notes: 'SYNTHETIC notes',
    });
    const body = { client_uuid: randomUUID(), expected_version: 1 };
    assert.equal((await f.call('POST', '/cases/' + c.id + '/submit', f.A, body)).statusCode, 409);
    const q = await f.call('POST', '/cases/' + c.id + '/recapture', f.A, {
      client_uuid: randomUUID(),
      expected_version: 1,
      manifest: await f.manifest(),
    });
    assert.equal(q.statusCode, 200, q.body);
    await f.submit(c.id, 2);
    assert.equal(
      (
        await f.call('POST', '/cases/' + c.id + '/recapture', f.A, {
          client_uuid: randomUUID(),
          expected_version: 3,
          manifest: await f.manifest(),
        })
      ).statusCode,
      409,
    );
  });
  it('terminal fence returns recorded result or closes unknown exactUUID, forbidding late execution and namespace borrowing', async () => {
    const c = await f.prepare();
    assert.deepEqual((await f.call('POST', '/commands/' + c.body.client_uuid + '/fence', f.A, { kind: 'prepare' })).json(), c.receipt);
    const uuid = randomUUID(),
      before = await totals(),
      q = await f.call('POST', '/commands/' + uuid + '/fence', f.A, { kind: 'prepare' });
    assert.equal(q.statusCode, 200, q.body);
    assert.equal(q.json().definitive_no_execution, true);
    const counts = await totals();
    assert.deepEqual((await f.call('POST', '/commands/' + uuid + '/fence', f.A, { kind: 'prepare' })).json(), q.json());
    assert.deepEqual(await totals(), counts);
    assert.equal((await f.call('POST', '/cases', f.A, { ...c.body, client_uuid: uuid })).statusCode, 409);
    assert.equal((await f.call('POST', '/commands/' + uuid + '/fence', f.A, { kind: 'submit' })).statusCode, 409);
    assert.equal(counts[0], before[0]);
  });
  it('material inventory edit and value revert permanently differ from bound dependency revisions', async () => {
    const { c } = await approved();
    const saved = await app.deps.store.repo(C.centreConfigurations).require(f.configurationId),
      other = structuredClone(saved.inventory);
    other.rooms[0]!.people = 2;
    for (const inventory of [other, saved.inventory]) {
      const row = await app.deps.store.repo(C.centreConfigurations).require(f.configurationId);
      const q = await f.call('GET', '/policy');
      assert.equal(q.statusCode, 200);
      const result = await f.call('GET', '/cases/' + c.id);
      assert.equal(result.statusCode, 200);
      await app.deps.store.run((tx) =>
        tx.repo(C.centreConfigurations).update(
          row.id,
          {
            inventory,
            dependency_revision: row.dependency_revision + 1,
            inventory_revision: row.inventory_revision + 1,
            proposal_status: 'draft',
          },
          row.version,
        ),
      );
    }
    const q = await f.call('GET', '/cases/' + c.id);
    assert.equal(q.json().applicability.administratively_current, false);
    assert.ok(q.json().case.invalidated_at);
    assert.equal(q.json().decision.manifest.inventory_revision, saved.inventory_revision);
  });
  it('purpose-qualified reviewer revocation/expiry denies decisions; real actor mapping cannot be borrowed', async () => {
    const c = await f.prepare();
    await f.submit(c.id);
    const p = await app.deps.store.repo(C.reviewTrust).require(f.policy.id);
    const values = p.designations.map((d) => (d.user_id === f.B.user ? { ...d, revoked: true } : d));
    await app.deps.store.repo(C.reviewTrust).update(p.id, { designations: values }, p.version);
    const q = await f.call('POST', '/cases/' + c.id + '/decide', f.B, {
      client_uuid: randomUUID(),
      expected_version: 2,
      outcome: 'administratively_approved',
      reason: 'SYNTHETIC decision',
    });
    assert.equal(q.statusCode, 403);
    const before = await totals();
    const alt = await f.call('GET', '/policy', { ...f.B, headers: { ...f.B.headers, 'x-view-as': f.A.person } });
    assert.equal(alt.statusCode, 403);
    assert.deepEqual(await totals(), before);
  });
  it('historical canonical scope denial precedes comparison and invalidation', async () => {
    const { c } = await approved();
    const centre = await app.deps.store.repo(C.evacuationCentres).require(f.id),
      history = await app.deps.store.repo(C.centreHistory).find({ where: { centre_id: f.id } });
    assert.ok(history.length);
    const profile = await app.deps.store.repo(C.staffProfiles).findOne({ user_id: f.A.user });
    assert.ok(profile);
    await app.deps.store.repo(C.staffProfiles).update(profile.id, { scope: [centre.barangay!] });
    const original = history[0]!;
    await app.deps.store
      .repo(C.centreHistory)
      .update(original.id, { snapshot: { ...original.snapshot, barangay: 'SYNTHETIC foreign historic scope' } });
    const before = await totals();
    assert.equal((await f.call('GET', '/cases/' + c.id)).statusCode, 403);
    assert.deepEqual(await totals(), before);
  });
  it('revoked predecessor stays terminal; replacement is a separate exact head decision', async () => {
    const { c } = await approved();
    const old = await f.call('GET', '/cases/' + c.id);
    assert.equal(
      (
        await f.call('POST', '/cases/' + c.id + '/revoke', f.D, {
          client_uuid: randomUUID(),
          expected_version: 3,
          decision_id: old.json().decision.id,
          reason: 'SYNTHETIC terminal revoke',
        })
      ).statusCode,
      200,
    );
    const h = await app.deps.store.repo(C.reviewLineage).findOne({ configuration_id: f.configurationId });
    assert.ok(h);
    const replacement = await f.prepare(c.id, h.version);
    await f.submit(replacement.id);
    await f.decide(replacement.id);
    assert.equal((await f.call('GET', '/cases/' + replacement.id)).json().applicability.administratively_current, true);
    assert.equal((await f.call('GET', '/cases/' + c.id)).json().case.state, 'revoked');
    assert.equal((await app.deps.store.repo(C.reviewDecisions).require(old.json().decision.id)).outcome, 'administratively_approved');
  });
  it('revoke versus prepared replacement serializes on head version without multiple current branches', async () => {
    const { c } = await approved(),
      old = await f.call('GET', '/cases/' + c.id),
      head = old.json().lineage;
    const next = await f.prepare(c.id, head.version);
    await f.submit(next.id);
    const [revoke, replace] = await Promise.all([
      f.call('POST', '/cases/' + c.id + '/revoke', f.D, {
        client_uuid: randomUUID(),
        expected_version: 3,
        decision_id: old.json().decision.id,
        reason: 'SYNTHETIC concurrent revoke',
      }),
      f.call('POST', '/cases/' + next.id + '/decide', f.B, {
        client_uuid: randomUUID(),
        expected_version: 2,
        outcome: 'administratively_approved',
        reason: 'SYNTHETIC concurrent replacement',
      }),
    ]);
    assert.equal(revoke.statusCode, 200, revoke.body);
    assert.equal(replace.statusCode, 409, replace.body);
    assert.equal((await app.deps.store.repo(C.reviewCases).require(c.id)).state, 'revoked');
    assert.equal(await app.deps.store.repo(C.reviewDecisions).count(), 1);
  });
  it('unavailable originals block prepare/submit/decision, never administrative revocation', async () => {
    const c = await f.prepare();
    await f.submit(c.id);
    const file = await app.deps.store.repo(C.files).require(f.file);
    await app.deps.storage.put(file.key, Buffer.from('SYNTHETIC unavailable'));
    const before = await totals();
    assert.equal((await f.call('GET', '/manifest')).statusCode, 503);
    assert.equal(
      (
        await f.call('POST', '/cases/' + c.id + '/decide', f.B, {
          client_uuid: randomUUID(),
          expected_version: 2,
          outcome: 'administratively_approved',
          reason: 'SYNTHETIC decision',
        })
      ).statusCode,
      503,
    );
    assert.deepEqual(await totals(), before);
  });
  it('multi-case invalidation latches once per case and faults roll back case/head/event/audit', async () => {
    const { c } = await approved(),
      head = await app.deps.store.repo(C.reviewLineage).findOne({ configuration_id: f.configurationId });
    assert.ok(head);
    const next = await f.prepare(c.id, head.version);
    await f.submit(next.id);
    await f.decide(next.id);
    const file = await app.deps.store.repo(C.files).require(f.file);
    await app.deps.storage.put(file.key, Buffer.from('SYNTHETIC corrupt'));
    const store = app.deps.store,
      run = store.run.bind(store),
      before = await totals(),
      original = await store.repo(C.reviewCases).require(next.id);
    store.run = (fn) =>
      run(async (tx) =>
        fn({
          repo: (spec) => {
            const repo = tx.repo(spec);
            return spec.name === C.reviewEvents.name
              ? new Proxy(repo, {
                  get(t, k) {
                    if (k === 'insert')
                      return async () => {
                        throw new AppError(409, 'TEST_LATCH_FAULT', 'SYNTHETIC latch fault');
                      };
                    const v = Reflect.get(t, k);
                    return typeof v === 'function' ? v.bind(t) : v;
                  },
                })
              : repo;
          },
        } as RepositoryFactory),
      );
    try {
      assert.equal((await f.call('GET', '/cases/' + next.id)).statusCode, 409);
    } finally {
      store.run = run;
    }
    assert.deepEqual(await totals(), before);
    assert.deepEqual(await store.repo(C.reviewCases).require(next.id), original);
    for (const id of [c.id, next.id, c.id, next.id]) assert.equal((await f.call('GET', '/cases/' + id)).statusCode, 200);
    const after = await totals();
    assert.equal(after[3], before[3]! + 2);
    assert.equal(after[5], before[5]! + 2);
  });
  it('context/history/case listing require explicit private and history actions; default demo grants gain no review access', async () => {
    const c = await f.prepare(),
      ctx = await f.call('GET', '/policy');
    assert.equal(ctx.json().private_fields, 'included');
    assert.equal((await f.call('GET', '/cases')).json().items[0].id, c.id);
    assert.equal((await f.call('GET', '/history')).json().items.length, 1);
    const p = await app.deps.store.repo(C.staffProfiles).findOne({ user_id: f.A.user });
    assert.ok(p);
    const g = await app.deps.store.repo(C.staffGrants).findOne({ staff_id: p.id, tab: 'sakuna' });
    assert.ok(g);
    await app.deps.store.repo(C.staffGrants).update(g.id, { items: { ...g.items, 'Centre administrative review': ['View'] } });
    assert.equal((await f.call('GET', '/policy')).json().private_fields, 'withheld');
    assert.equal((await f.call('GET', '/policy')).json().policy, null);
    assert.equal((await f.call('GET', '/history')).statusCode, 403);
    assert.equal((await f.call('GET', '/cases')).statusCode, 403);
    const unknown = await app.inject({ url: '/api/v1/staff/centre-review-context' });
    assert.equal(unknown.statusCode, 401);
  });
  it('input recorders cannot review their own inputs even when a fixed designated reviewer', async () => {
    const hist = (await app.deps.store.repo(C.centreConfigHistory).find({ where: { configuration_id: f.configurationId } }))[0]!;
    await app.deps.store.repo(C.centreConfigHistory).update(hist.id, { actor_user_id: f.B.user });
    const c = await f.prepare();
    await f.submit(c.id);
    const b = {
      client_uuid: randomUUID(),
      expected_version: 2,
      outcome: 'administratively_approved',
      reason: 'SYNTHETIC author separation',
    };
    assert.equal((await f.call('POST', '/cases/' + c.id + '/decide', f.B, b)).statusCode, 403);
    assert.equal((await f.call('POST', '/cases/' + c.id + '/decide', f.D, { ...b, client_uuid: randomUUID() })).statusCode, 200);
  });
  it('current permission/session loss while reading bytes denies before decision commit with no partial rows', async () => {
    const c = await f.prepare();
    await f.submit(c.id);
    const before = await totals(),
      get = app.deps.storage.get.bind(app.deps.storage);
    let once = true;
    app.deps.storage.get = async (key) => {
      const bytes = await get(key);
      if (once) {
        once = false;
        const user = await app.deps.store.repo(C.users).require(f.B.user);
        await app.deps.store.repo(C.users).update(user.id, { token_version: user.token_version + 1 });
      }
      return bytes;
    };
    try {
      const r = await f.call('POST', '/cases/' + c.id + '/decide', f.B, {
        client_uuid: randomUUID(),
        expected_version: 2,
        outcome: 'administratively_approved',
        reason: 'SYNTHETIC late authority loss',
      });
      assert.equal(r.statusCode, 401, r.body);
    } finally {
      app.deps.storage.get = get;
    }
    assert.deepEqual(await totals(), before);
  });
  it('OP and original UUID terminal fences reject collisions in both directions without churn', async () => {
    const uuid = randomUUID();
    assert.equal((await f.call('POST', '/commands/' + uuid + '/fence', f.A, { kind: 'prepare' })).statusCode, 200);
    const p = await app.deps.store.repo(C.staffProfiles).findOne({ user_id: f.A.user });
    assert.ok(p);
    const g = await app.deps.store.repo(C.staffGrants).findOne({ staff_id: p.id, tab: 'sakuna' });
    assert.ok(g);
    await app.deps.store.repo(C.staffGrants).update(g.id, {
      items: { ...g.items, 'Centre configuration': ['View', 'View private configuration evidence', 'Record configuration evidence'] },
    });
    const root = '/api/v1' + f.configPath + '/evidence/' + f.evidenceId + '/originals/intents/',
      before = await totals();
    const blocked = await app.inject({ method: 'POST', url: root + uuid + '/cancel', headers: f.A.headers, payload: {} });
    assert.equal(blocked.statusCode, 409, blocked.body);
    const other = randomUUID();
    assert.equal((await app.inject({ method: 'POST', url: root + other + '/cancel', headers: f.A.headers, payload: {} })).statusCode, 200);
    const q = await f.call('POST', '/commands/' + other + '/fence', f.A, { kind: 'prepare' });
    assert.equal(q.statusCode, 409, q.body);
    assert.equal((await totals())[1], before[1]);
  });
  it('post-decision history fault rolls back decision, head, case, command and audit in one unit', async () => {
    const c = await f.prepare();
    await f.submit(c.id);
    const store = app.deps.store,
      run = store.run.bind(store),
      before = await totals();
    store.run = (fn) =>
      run(async (tx) =>
        fn({
          repo: (spec) => {
            const repo = tx.repo(spec);
            return spec.name === C.reviewEvents.name
              ? new Proxy(repo, {
                  get(t, k) {
                    if (k === 'insert')
                      return async () => {
                        throw new AppError(409, 'TEST_REVIEW_FAULT', 'SYNTHETIC post-write fault');
                      };
                    const v = Reflect.get(t, k);
                    return typeof v === 'function' ? v.bind(t) : v;
                  },
                })
              : repo;
          },
        } as RepositoryFactory),
      );
    try {
      const q = await f.call('POST', '/cases/' + c.id + '/decide', f.B, {
        client_uuid: randomUUID(),
        expected_version: 2,
        outcome: 'administratively_approved',
        reason: 'SYNTHETIC fault',
      });
      assert.equal(q.statusCode, 409, q.body);
    } finally {
      store.run = run;
    }
    assert.deepEqual(await totals(), before);
    assert.equal((await app.deps.store.repo(C.reviewCases).require(c.id)).state, 'submitted');
  });
  it('a manifest over 50 required originals reads each once in one rerun, and a missing one still fails (QA3 M1)', async () => {
    const store = app.deps.store,
      storage = app.deps.storage,
      strip = <T extends { id: string; version: number; created_at: string; updated_at: string }>({
        id: _i,
        version: _v,
        created_at: _c,
        updated_at: _u,
        ...rest
      }: T) => rest;
    const config = await store.repo(C.centreConfigurations).require(f.configurationId),
      first = config.evidence.find((e) => e.id === f.evidenceId)!;
    const file = await store.repo(C.files).require(f.file),
      bytes = (await storage.get(file.key))!;
    const link = (await store
      .repo(C.centreOriginalLinks)
      .findOne({ configuration_id: f.configurationId, evidence_id: f.evidenceId, active: true }))!;
    const attach = (await store
      .repo(C.centreOriginalEvents)
      .findOne({ configuration_id: f.configurationId, evidence_id: f.evidenceId, file_id: f.file, action: 'attach' }))!;
    const ids = [f.evidenceId],
      evidence = [...config.evidence],
      keys = [file.key];
    for (let i = 1; i < 50; i++) {
      const id = randomUUID(),
        key = file.key.replace(/[0-9a-f-]{36}/, randomUUID());
      ids.push(id);
      evidence.push({ ...structuredClone(first), id });
      keys.push(key);
      await storage.put(key, bytes);
      const copy = await store
        .repo(C.files)
        .insert({ ...strip(file), key, attached_to: { entity: 'centre_configuration_evidence', entity_id: id } });
      await store.repo(C.centreOriginalLinks).insert({ ...strip(link), evidence_id: id, file_id: copy.id });
      await store.repo(C.centreOriginalEvents).insert({ ...strip(attach), evidence_id: id, file_id: copy.id });
    }
    await store.repo(C.centreConfigurations).update(config.id, { evidence }, config.version);
    const policy = await store.repo(C.reviewTrust).require(f.policy.id);
    await store.repo(C.reviewTrust).update(policy.id, { required_evidence_ids: ids }, policy.version);
    const get = storage.get.bind(storage);
    let gets = 0;
    storage.get = async (key) => (gets++, get(key));
    try {
      const q = await f.call('GET', '/manifest');
      assert.equal(q.statusCode, 200, q.body);
      assert.equal(q.json().evidence.filter((e: { original: unknown }) => e.original).length, 50);
      assert.equal(gets, 50, 'each original is read once');
      await storage.delete(keys[41]!);
      const missing = await f.call('GET', '/manifest');
      assert.equal(missing.statusCode, 503, missing.body);
      assert.equal(missing.json().error.code, 'REVIEW_UNAVAILABLE');
    } finally {
      storage.get = get;
    }
  });
});
it('synthetic fixture cannot be enabled in production or nonmock runtime', async () => {
  await assert.rejects(
    () => buildDemoApp({ NODE_ENV: 'production', AUTH_PROVIDER: 'none', CENTRE_REVIEW_SYNTHETIC: 'true' }),
    /Synthetic review/,
  );
});
