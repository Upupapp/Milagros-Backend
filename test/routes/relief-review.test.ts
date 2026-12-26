import assert from 'node:assert/strict';
import { it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { buildDemoApp } from '../helpers.ts';
import { reliefFixture } from '../relief-fixtures.ts';
import { C } from '../../src/data/collections.ts';
import { MemoryEngine } from '../../src/adapters/data/memory/engine.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { randomIdGen } from '../../src/ports/idgen.ts';
import { safeReliefExport } from '../../src/modules/relief/service.ts';
class FaultStore extends MemoryEngine {
  protected override readonly persistsRows = true;
  fail = false;
  protected override async persist() {
    if (this.fail) throw Error('Generated review commit failure');
  }
}
async function setup() {
  const clock = new ManualClock('2026-10-17T00:00:00Z'),
    store = new FaultStore(clock, randomIdGen),
    app = await buildDemoApp({}, { clock, store }),
    f = await reliefFixture(app);
  const grant = async (actions: string[]) => {
    const r = await f.call('PUT', '/staff/users/viewer/grants', f.sa, {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['relief-and-logistics'], items: { 'Relief & logistics': actions } } },
    });
    assert.equal(r.statusCode, 200, r.body);
  };
  await grant(['View', 'Approve relief']);
  const profile = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' }))!;
  const scope = async (ids: string[], version = 0) => {
    const r = await f.call('PUT', '/staff/relief-access/' + profile.id, f.sa, {
      expected_version: version,
      office_ids: [f.office.id],
      warehouse_ids: ids,
    });
    assert.equal(r.statusCode, 200, r.body);
    return r.json().version;
  };
  await scope([f.w.id]);
  const login = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/sign-in',
    payload: { method: 'password', identifier: 'viewer@milagros-admin.test', password: 'demo' },
  });
  assert.equal(login.statusCode, 200);
  const reviewer = { authorization: 'Bearer ' + login.json().token };
  const d = await f.draft('Generated private staff draft note');
  const body = (requestVersion = 1, reviewVersion = 0) => ({
    client_uuid: randomUUID(),
    expected_request_version: requestVersion,
    expected_review_version: reviewVersion,
    disposition: 'recommendation',
    reason: 'Generated private review reason',
    source: 'Generated review source',
  });
  const write = (b: unknown, h = reviewer) => f.call('POST', d.path + '/reviews', h, b);
  return { app, f, store, clock, grant, scope, d, body, write, reviewer };
}
it('review is immutable/exactly replayable and never edits draft or stock; citizen projections stay private', async () => {
  const x = await setup();
  const { app, f, d, body, write, reviewer } = x;
  try {
    const before = await app.deps.store.repo(C.reliefRequests).require(d.receipt.entity_id),
      lotBefore = await app.deps.store.repo(C.reliefLots).require(f.lot.id);
    const b = body(),
      r = await write(b);
    assert.equal(r.statusCode, 200, r.body);
    const out = r.json();
    assert.equal(out.original.review_version, 1);
    assert.equal(out.original.reviewed_request_version, 1);
    assert.equal(out.original.acting_person_id, 'viewer');
    assert.notEqual(out.original.actor_user_id, 'viewer');
    assert.equal(out.current.request.phase, 'draft');
    assert.equal(out.current.request.private_note, '');
    assert.deepEqual(await app.deps.store.repo(C.reliefRequests).require(before.id), before);
    assert.deepEqual(await app.deps.store.repo(C.reliefLots).require(f.lot.id), lotBefore);
    assert.deepEqual((await write(b)).json().original, out.original);
    const recovery = await f.call('GET', '/staff/relief-review-commands/' + b.client_uuid, reviewer);
    assert.equal(recovery.statusCode, 200);
    assert.deepEqual(recovery.json().original, out.original);
    const history = await f.call('GET', d.path + '/reviews', reviewer);
    assert.equal(history.json().items.length, 1);
    assert.match(String(history.headers['cache-control']), /no-store/);
    const own = await f.call('GET', '/citizen/own-relief-drafts/' + before.id, f.citizen);
    assert.equal(own.statusCode, 200);
    assert(!own.body.includes(b.reason));
    assert(!own.body.includes('review_version'));
    assert(!JSON.stringify(await safeReliefExport(app.deps.store, before.owner_user_id!)).includes(b.reason));
    assert.equal((await f.call('GET', d.path + '/review', f.citizen)).statusCode, 403);
    assert.equal((await f.call('GET', '/staff/relief-review-commands/' + b.client_uuid, f.sa)).statusCode, 404);
    assert.equal(await app.deps.store.repo(C.reliefReviews).count(), 1);
    assert.equal(await app.deps.store.repo(C.reliefStockMovements).count(), 0);
  } finally {
    await app.close();
  }
});
it('exact body/namespace binding, concurrent independent review versions and stale request versions', async () => {
  const { app, f, d, body, write, reviewer } = await setup();
  try {
    const one = body(),
      two = body();
    const pair = await Promise.all([write(one), write(two)]);
    assert.deepEqual(pair.map((r) => r.statusCode).sort(), [200, 409]);
    assert.equal(await app.deps.store.repo(C.reliefReviews).count(), 1);
    const winner = pair[0]!.statusCode === 200 ? one : two;
    const changed = await write({ ...winner, reason: winner.reason + ' ' });
    assert.equal(changed.statusCode, 409);
    assert.equal(changed.json().error.code, 'IDEMPOTENCY_CONFLICT');
    const namespace = await write({ ...body(1, 1), client_uuid: d.body.client_uuid }, f.sa);
    assert.equal(namespace.statusCode, 409);
    const edit = await f.call('PATCH', d.path, f.sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      fields: { ...f.fields, quantity: '2' },
      private_note: 'Generated private staff draft note',
    });
    assert.equal(edit.statusCode, 200, edit.body);
    const stale = await write(body(1, 1));
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().error.code, 'VERSION_CONFLICT');
    const detail = await f.call('GET', d.path + '/review', reviewer);
    assert.equal(detail.json().request.version, 2);
    assert.equal(detail.json().latest_review.reviewed_request_version, 1);
    const replay = await write(winner);
    assert.equal(replay.statusCode, 200);
    assert.equal(replay.json().current.request.version, 2);
    assert.equal((await f.call('GET', '/staff/relief-review-queue?review_status=stale', reviewer)).json().items.length, 1);
    const next = await write(body(2, 1));
    assert.equal(next.statusCode, 200);
    assert.equal(next.json().original.review_version, 2);
  } finally {
    await app.close();
  }
});
it('current fine authority, actual actor, explicit warehouse scope and historical scope are rechecked', async () => {
  const { app, f, d, body, write, reviewer, grant, scope } = await setup();
  try {
    const b = body();
    assert.equal((await write(b)).statusCode, 200);
    const viewAs = { ...f.sa, 'x-view-as': 'viewer' };
    assert.equal((await write(body(1, 1), viewAs)).statusCode, 403);
    assert.equal((await f.call('GET', '/staff/relief-review-commands/' + b.client_uuid, viewAs)).statusCode, 403);
    await grant(['View']);
    assert.equal((await write(body(1, 1))).statusCode, 403);
    assert.equal((await f.call('GET', '/staff/relief-review-commands/' + b.client_uuid, reviewer)).statusCode, 403);
    assert.equal((await f.call('GET', d.path + '/review', reviewer)).json().capabilities.record_review, false);
    await grant(['View', 'Approve relief']);
    const alt = await f.call('POST', '/staff/relief-warehouses', f.sa, {
      client_uuid: randomUUID(),
      data: { ...f.warehouseData, name: 'Generated second warehouse' },
    });
    assert.equal(alt.statusCode, 200);
    const edit = await f.call('PATCH', d.path, f.sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      fields: { ...f.fields, warehouse_id: alt.json().id },
      private_note: 'Generated private staff draft note',
    });
    assert.equal(edit.statusCode, 200);
    await scope([alt.json().id], 1);
    assert.equal((await f.call('GET', d.path + '/review', reviewer)).statusCode, 403);
    assert.equal((await f.call('GET', d.path + '/reviews', reviewer)).statusCode, 403);
    assert.equal((await f.call('GET', '/staff/relief-review-commands/' + b.client_uuid, reviewer)).statusCode, 403);
    assert.equal((await f.call('GET', '/staff/relief-review-queue', reviewer)).json().items.length, 0);
  } finally {
    await app.close();
  }
});
it('queue filters/search/paging bind context and history remains independent of edits', async () => {
  const { app, f, d, body, write, reviewer } = await setup();
  try {
    await f.draft();
    await f.draft();
    assert.equal((await write({ ...body(), disposition: 'needs_information' })).statusCode, 200);
    const first = await f.call('GET', '/staff/relief-review-queue?limit=1', reviewer);
    assert.equal(first.statusCode, 200);
    assert(first.json().next_cursor);
    const second = await f.call(
      'GET',
      '/staff/relief-review-queue?limit=1&cursor=' + encodeURIComponent(first.json().next_cursor),
      reviewer,
    );
    assert.equal(second.statusCode, 200);
    assert.notEqual(first.json().items[0].id, second.json().items[0].id);
    assert.equal((await f.call('GET', '/staff/relief-review-queue?review_status=unreviewed', reviewer)).json().items.length, 2);
    assert.equal((await f.call('GET', '/staff/relief-review-queue?review_status=needs_information', reviewer)).json().items.length, 1);
    assert.equal((await f.call('GET', '/staff/relief-review-queue?query=' + d.receipt.entity_id, reviewer)).json().items.length, 1);
    assert.equal(
      (
        await f.call(
          'GET',
          '/staff/relief-review-queue?review_status=unreviewed&cursor=' + encodeURIComponent(first.json().next_cursor),
          reviewer,
        )
      ).statusCode,
      400,
    );
    assert.equal((await f.call('GET', '/staff/relief-review-queue?limit=21', reviewer)).statusCode, 400);
  } finally {
    await app.close();
  }
});
it('identity revisions and expired provenance fail closed, and failed durable commit leaves all review state absent', async () => {
  const { app, f, d, body, write, reviewer, store, clock } = await setup();
  try {
    const counts = async () => Promise.all([app.deps.store.repo(C.reliefCommands).count(), app.deps.store.repo(C.auditLog).count()]);
    const before = await counts();
    store.fail = true;
    assert.equal((await write(body())).statusCode, 500);
    store.fail = false;
    assert.equal(await app.deps.store.repo(C.reliefReviews).count(), 0);
    assert.deepEqual(await counts(), before);
    assert.equal((await write({ ...body(), reason: '  ' })).statusCode, 400);
    // Generated fault fixture bumps canonical identity revision without changing recipient ownership.
    await app.deps.store.repo(C.families).update(f.identity.family_id, {});
    const bad = await write(body());
    assert.equal(bad.statusCode, 409);
    assert.equal(bad.json().error.code, 'RELIEF_IDENTITY_CHANGED');
    const edit = await f.call('PATCH', d.path, f.sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      fields: f.fields,
      private_note: 'Generated private staff draft note',
    });
    assert.equal(edit.statusCode, 200);
    clock.advance(3600001);
    // Decided 26 Dec 2026: the warehouse, item and operation are past "Check again by"; that is a reminder and stops nothing.
    const past = await f.call('GET', d.path + '/review', reviewer);
    assert.equal(past.statusCode, 200, past.body);
  } finally {
    await app.close();
  }
});
it('candidate overflow explicitly rejects instead of silently truncating the queue', async () => {
  const { app, f, d, reviewer } = await setup();
  try {
    const original = await app.deps.store.repo(C.reliefRequests).require(d.receipt.entity_id);
    await app.deps.store.run(async (tx) => {
      for (let n = 0; n < 500; n++) await tx.repo(C.reliefRequests).insert({ ...original, id: randomUUID() });
    });
    const r = await f.call('GET', '/staff/relief-review-queue', reviewer);
    assert.equal(r.statusCode, 409);
    assert.equal(r.json().error.code, 'RELIEF_LOCAL_LIMIT');
  } finally {
    await app.close();
  }
});
