import assert from 'node:assert/strict';
import { it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { buildDemoApp, bearer, signIn, PERLITA, NICANOR } from '../helpers.ts';
import { caller } from '../request-helpers.ts';
import { ruleFixture } from '../relief-rules-fixtures.ts';
import { dataOf } from '../evacuation-fixtures.ts';
import { canonicalFamily } from '../../src/modules/evacuees/identity.ts';
import { C } from '../../src/data/collections.ts';
import type { FastifyInstance } from 'fastify';
/** Staff assessment audit rows of one intake (item 16 also audits the resident's own writes and staff reads of it). */
const startAudits = async (app: FastifyInstance, id: string) =>
  (await app.deps.store.repo(C.auditLog).all({ entity: 'relief_intake', entity_id: id })).filter(
    (a) => a.action === 'relief_intake.start_assessment',
  ).length;
import { bodyHash } from '../../src/modules/relief-intake/service.ts';
import { INTAKE, OWN, ASSESS, ASSIGN, type IntakeData } from '../../src/modules/relief-intake/schemas.ts';
import { MemoryEngine } from '../../src/adapters/data/memory/engine.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { randomIdGen } from '../../src/ports/idgen.ts';

class FaultStore extends MemoryEngine {
  protected override readonly persistsRows = true;
  fail = false;
  protected override async persist() {
    if (this.fail) throw Error('Generated intake commit failure');
  }
}
const key = (contract = INTAKE) => ({ contract, client_uuid: randomUUID(), attempt_id: randomUUID() });
async function setup() {
  const clock = new ManualClock('2026-10-18T00:00:00Z'),
    store = new FaultStore(clock, randomIdGen),
    app = await buildDemoApp({}, { clock, store }),
    call = caller(app);
  const sa = bearer(await signIn(app, 'sa@milagros-admin.test')),
    citizen = bearer(await signIn(app, PERLITA)),
    other = bearer(await signIn(app, NICANOR));
  assert.equal((await call('GET', '/citizen/household', citizen)).statusCode, 200);
  const grant = async (actions = ['View', 'Approve relief'], scope: 'lgu' | string[] = 'lgu') => {
    const r = await call('PUT', '/staff/users/viewer/grants', sa, {
      scope,
      tabs: { sakuna: { subs: ['relief-and-logistics'], items: { 'Relief & logistics': actions } } },
    });
    assert.equal(r.statusCode, 200, r.body);
  };
  await grant();
  const reviewer = bearer(await signIn(app, 'viewer@milagros-admin.test'));
  const assign = async (active = true, expected_version = 0) => {
    const b = { ...key(ASSIGN), expected_version, scope: { kind: 'tulong_overall' }, active },
      r = await call('PUT', '/staff/relief-intake-assignments/viewer', sa, b);
    assert.equal(r.statusCode, 200, r.body);
    return { body: b, result: r.json() };
  };
  const create = async (program_key: string | null = null) => {
    const b = { ...key(), need: '  Generated family water need  ', program_key, catalogue_choice: null },
      r = await call('POST', '/citizen/relief-intakes', citizen, b);
    assert.equal(r.statusCode, 200, r.body);
    return { body: b, result: r.json(), id: r.json().current.id as string };
  };
  const submit = async (id: string, version = 1) => {
    const b = { ...key(), expected_version: version },
      r = await call('POST', '/citizen/relief-intakes/' + id + '/submit', citizen, b);
    // Relief plan 4.5 (18 Dec 2026): one open request per family. A test that sends several stands for requests sent
    // before that rule, which stay in the data: the later ones are sent the way the app sent them then.
    if (r.statusCode === 409 && r.json().error.code === 'RELIEF_REQUEST_ALREADY_OPEN') {
      const row = await store.repo(C.reliefIntakes).require(id),
        next = await store.repo(C.reliefIntakes).update(id, { stage: 'requested' }, row.version);
      await store.repo(C.reliefIntakeHistory).insert({
        intake_id: id,
        intake_version: next.version,
        stage: 'requested',
        recorded_at: clock.now().toISOString(),
        actor_user_id: row.owner_user_id,
        acting_person_id: null,
      });
      return { body: b, result: { current: { id, version: next.version, stage: 'requested' } } };
    }
    assert.equal(r.statusCode, 200, r.body);
    return { body: b, result: r.json() };
  };
  return { app, store, clock, call, sa, citizen, other, reviewer, grant, assign, create, submit };
}
it('normal citizen need draft/edit/submit → assigned review start → safe own history; no policy or stock prerequisite', async () => {
  const x = await setup();
  const { app, call, citizen, reviewer, sa } = x;
  try {
    const context = await call('GET', '/citizen/relief-intake-context?contract=' + INTAKE, citizen);
    assert.equal(context.statusCode, 200, context.body);
    assert.equal(context.json().can_create, true);
    await x.assign();
    const d = await x.create(),
      path = '/citizen/relief-intakes/' + d.id;
    assert.equal(d.result.current.need, 'Generated family water need');
    assert.equal(d.result.current.stage, 'draft');
    assert.equal((await call('GET', '/staff/relief-intakes/' + d.id + '?contract=' + ASSESS, reviewer)).statusCode, 404);
    assert.equal((await call('GET', '/staff/relief-intakes?contract=' + ASSESS, reviewer)).json().items.length, 0);
    const edit = { ...key(), expected_version: 1, need: 'Generated revised need' },
      edited = await call('PATCH', path, citizen, edit);
    assert.equal(edited.statusCode, 200, edited.body);
    assert.equal(edited.json().current.version, 2);
    assert.equal(
      (await call('PATCH', path, citizen, { ...key(), expected_version: 2, need: 'Generated', program_key: null })).statusCode,
      400,
    );
    await x.submit(d.id, 2);
    const queue = await call('GET', '/staff/relief-intakes?contract=' + ASSESS + '&unassigned_only=true', reviewer);
    assert.equal(queue.statusCode, 200, queue.body);
    assert.equal(queue.json().items.length, 1);
    assert.equal(queue.json().items[0].intake.capabilities.edit, false);
    const start = { ...key(ASSESS), expected_version: 3 },
      started = await call('POST', '/staff/relief-intakes/' + d.id + '/start-assessment', reviewer, start);
    assert.equal(started.statusCode, 200, started.body);
    assert.equal(started.json().original.stage, 'under_review');
    assert.equal(started.json().original.acting_person_id, 'viewer');
    assert.equal(started.json().current.rules_evaluated, false);
    assert.equal(started.json().current.stock_effect, 'none');
    const own = await call('GET', path + '?contract=' + OWN, citizen);
    assert.equal(own.statusCode, 200);
    assert.equal(own.json().version, 4);
    assert.deepEqual(
      own.json().history.map((h: { kind: string }) => h.kind),
      ['draft', 'draft', 'requested', 'under_review'],
    );
    for (const field of ['assignment_id', 'actor_user_id', 'family_name', 'warehouse_id', 'rule_revision', 'acting_person_id'])
      assert(!own.body.includes(field));
    for (const field of ['approved_quantity', 'released_quantity', 'received_quantity', 'decision', 'variance'])
      assert.equal(own.json()[field], null);
    assert.equal((await call('GET', '/staff/relief-intakes/' + d.id + '?contract=' + ASSESS, sa)).statusCode, 403);
    assert.equal(await app.deps.store.repo(C.reliefLots).count(), 0);
    assert.equal(await app.deps.store.repo(C.reliefStockMovements).count(), 0);
    assert.match(String(own.headers['cache-control']), /no-store/);
  } finally {
    await app.close();
  }
});
it('exact UUID/body replay, independently current result, stale proof and GET uncertainty', async () => {
  const x = await setup();
  const { app, call, citizen, reviewer } = x;
  try {
    await x.assign();
    const d = await x.create(),
      path = '/citizen/relief-intakes/' + d.id;
    const replay = await call('POST', '/citizen/relief-intakes', citizen, d.body);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.deepEqual(replay.json().original, d.result.original);
    const normalizedCollision = await call('POST', '/citizen/relief-intakes', citizen, { ...d.body, need: d.body.need.trim() });
    assert.equal(normalizedCollision.statusCode, 409);
    assert(!normalizedCollision.json().error.details?.rejection);
    await x.submit(d.id);
    const recovered = await call('GET', '/citizen/relief-intake-commands/' + d.body.client_uuid + '?contract=' + INTAKE, citizen);
    assert.deepEqual(recovered.json().original, d.result.original);
    assert.equal(recovered.json().current.stage, 'requested');
    const b = { ...key(ASSESS), expected_version: 1 },
      stale = await call('POST', '/staff/relief-intakes/' + d.id + '/start-assessment', reviewer, b);
    assert.equal(stale.statusCode, 409, stale.body);
    const proof = stale.json().error.details.rejection;
    assert.equal(proof.request_hash, bodyHash(b));
    assert.equal(proof.kind, 'start_assessment');
    assert.equal(proof.first_dispatch_only, true);
    const unknown = await call('GET', '/staff/relief-assessment-commands/' + b.client_uuid + '?contract=' + ASSESS, reviewer);
    assert.equal(unknown.statusCode, 404);
    assert.equal(unknown.json().error.code, 'ASSESSMENT_COMMAND_UNRESOLVED');
    assert(!unknown.json().error.details?.rejection);
    const startedBody = { ...key(ASSESS), expected_version: 2 },
      started = await call('POST', '/staff/relief-intakes/' + d.id + '/start-assessment', reviewer, startedBody);
    assert.equal(started.statusCode, 200, started.body);
    const again = await call('POST', '/staff/relief-intakes/' + d.id + '/start-assessment', reviewer, startedBody);
    assert.equal(again.statusCode, 200, again.body);
    assert.deepEqual(again.json().original, started.json().original);
    assert.equal(
      (await call('POST', '/staff/relief-intakes/' + d.id + '/start-assessment', reviewer, { ...key(ASSESS), expected_version: 3 }))
        .statusCode,
      409,
    );
    assert.equal(
      (await call('POST', path + '/submit', citizen, { ...key(), client_uuid: d.body.client_uuid, expected_version: 3 })).statusCode,
      409,
    );
    assert.equal(await app.deps.store.repo(C.reliefIntakeHistory).count({ intake_id: d.id }), 3);
    assert.equal(await startAudits(app, d.id), 1);
  } finally {
    await app.close();
  }
});
it('assignment normal controls, exact versions, revocation, no implicit fine grants and current recovery gates', async () => {
  const x = await setup();
  const { app, call, sa, citizen, reviewer } = x;
  try {
    const grantsBefore = await app.deps.store.repo(C.staffGrants).find({ where: { tab: 'sakuna' } }),
      a = await x.assign();
    assert.deepEqual(await app.deps.store.repo(C.staffGrants).find({ where: { tab: 'sakuna' } }), grantsBefore);
    const replay = await call('PUT', '/staff/relief-intake-assignments/viewer', sa, a.body);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.deepEqual(replay.json().original, a.result.original);
    const d = await x.create();
    await x.submit(d.id);
    const b = { ...key(ASSESS), expected_version: 2 },
      start = await call('POST', '/staff/relief-intakes/' + d.id + '/start-assessment', reviewer, b);
    assert.equal(start.statusCode, 200, start.body);
    await x.assign(false, 1);
    assert.equal(
      (await call('GET', '/staff/relief-assessment-commands/' + b.client_uuid + '?contract=' + ASSESS, reviewer)).statusCode,
      403,
    );
    assert.equal((await call('GET', '/staff/relief-intakes/' + d.id + '?contract=' + ASSESS, reviewer)).statusCode, 403);
    assert.equal(
      (
        await call('PUT', '/staff/relief-intake-assignments/viewer', sa, {
          ...key(ASSIGN),
          expected_version: 1,
          scope: { kind: 'tulong_overall' },
          active: true,
        })
      ).statusCode,
      409,
    );
    await x.assign(true, 2);
    await x.grant(['View']);
    assert.equal((await call('GET', '/staff/relief-intakes/' + d.id + '?contract=' + ASSESS, reviewer)).statusCode, 200);
    assert.equal(
      (await call('GET', '/staff/relief-assessment-commands/' + b.client_uuid + '?contract=' + ASSESS, reviewer)).statusCode,
      403,
    );
    assert.equal(
      (
        await call('PUT', '/staff/relief-intake-assignments/viewer', reviewer, {
          ...key(ASSIGN),
          expected_version: 3,
          scope: { kind: 'tulong_overall' },
          active: false,
        })
      ).statusCode,
      403,
    );
    assert.equal((await call('GET', '/staff/relief-intake-assignments/viewer?contract=' + ASSIGN, citizen)).statusCode, 403);
    assert.equal((await call('GET', '/staff/relief-intake-context?contract=' + ASSESS, { ...sa, 'x-view-as': 'viewer' })).statusCode, 403);
  } finally {
    await app.close();
  }
});
// Owner, 15 Dec 2026: the Super Admin sees and acts on every relief request. They give themselves an ordinary
// overall assignment (the one exception to "nobody edits their own access"), and can revoke it the same way.
it('the Super Admin may give themselves an overall assignment, then sees and opens every submitted request', async () => {
  const x = await setup();
  const { app, call, sa } = x;
  try {
    const d = await x.create();
    await x.submit(d.id);
    assert.equal((await call('GET', '/staff/relief-intakes?contract=' + ASSESS, sa)).statusCode, 403);
    const control = await call('GET', '/staff/relief-intake-assignments/sa?contract=' + ASSIGN, sa);
    assert.equal(control.statusCode, 200, control.body);
    assert.equal(control.json().capabilities.grant.allowed, true);
    const b = { ...key(ASSIGN), expected_version: 0, scope: { kind: 'tulong_overall' }, active: true },
      given = await call('PUT', '/staff/relief-intake-assignments/sa', sa, b);
    assert.equal(given.statusCode, 200, given.body);
    assert.equal(given.json().original.target_person_id, 'sa');
    const queue = await call('GET', '/staff/relief-intakes?contract=' + ASSESS, sa);
    assert.equal(queue.statusCode, 200, queue.body);
    assert(queue.json().items.some((i: { intake: { id: string } }) => i.intake.id === d.id));
    assert.equal((await call('GET', '/staff/relief-intakes/' + d.id + '?contract=' + ASSESS, sa)).statusCode, 200);
    // Every submitted request can be listed for the records, by group; the work queue stays the default.
    const has = async (stage: string) =>
      (await call('GET', '/staff/relief-intakes?contract=' + ASSESS + '&stage=' + stage, sa))
        .json()
        .items.some((i: { intake: { id: string } }) => i.intake.id === d.id);
    assert.equal(await has('all'), true);
    assert.equal(await has('open'), true);
    assert.equal(await has('closed'), false);
    assert.equal(await has('approved'), false);
    assert.equal(await has('given_out'), false);
    assert.equal((await call('GET', '/staff/relief-intakes?contract=' + ASSESS + '&stage=draft', sa)).statusCode, 400);
    const revoked = await call('PUT', '/staff/relief-intake-assignments/sa', sa, {
      ...key(ASSIGN),
      expected_version: 1,
      scope: { kind: 'tulong_overall' },
      active: false,
    });
    assert.equal(revoked.statusCode, 200, revoked.body);
    assert.equal((await call('GET', '/staff/relief-intakes?contract=' + ASSESS, sa)).statusCode, 403);
  } finally {
    await app.close();
  }
});
it('own privacy, programme binding and scope/filter cursor reject stale or foreign access', async () => {
  const x = await setup();
  const { app, call, citizen, other, reviewer, sa } = x;
  try {
    const cat = await call('GET', '/citizen/relief-programs?contract=' + INTAKE, citizen);
    assert.equal(cat.statusCode, 200, cat.body);
    for (const p of cat.json().items) assert.deepEqual(p.choices, []);
    const p = cat.json().items[0];
    assert(p, 'Demo has a published program');
    const ab = { ...key(ASSIGN), expected_version: 0, scope: { kind: 'program', program_key: p.key }, active: true };
    assert.equal((await call('PUT', '/staff/relief-intake-assignments/viewer', sa, ab)).statusCode, 200);
    const d = await x.create(p.key);
    const edited = await call('PATCH', '/citizen/relief-intakes/' + d.id, citizen, {
      ...key(),
      expected_version: 1,
      need: 'Generated need-only edit',
    });
    assert.equal(edited.statusCode, 200);
    assert.equal(edited.json().current.program.key, p.key);
    await x.submit(d.id, 2);
    const unassigned = await x.create();
    await x.submit(unassigned.id);
    assert.equal((await call('GET', '/staff/relief-intakes/' + unassigned.id + '?contract=' + ASSESS, reviewer)).statusCode, 403);
    assert.equal((await call('GET', '/staff/relief-intakes?contract=' + ASSESS + '&unassigned_only=true', reviewer)).statusCode, 403);
    const another = await x.create(p.key);
    await x.submit(another.id);
    const first = await call('GET', '/staff/relief-intakes?contract=' + ASSESS + '&limit=1', reviewer);
    assert.equal(first.statusCode, 200, first.body);
    assert(first.json().next_cursor);
    const cursor = encodeURIComponent(first.json().next_cursor);
    assert.equal(
      (await call('GET', '/staff/relief-intakes?contract=' + ASSESS + '&limit=1&q=changed&cursor=' + cursor, reviewer)).statusCode,
      400,
    );
    assert.equal((await call('GET', '/citizen/relief-intakes/' + d.id + '?contract=' + OWN, other)).statusCode, 404);
    assert.equal(
      (await call('GET', '/citizen/relief-intake-commands/' + d.body.client_uuid + '?contract=' + INTAKE, other)).statusCode,
      404,
    );
    await x.grant(['View', 'Approve relief'], []);
    assert.equal((await call('GET', '/staff/relief-intakes/' + d.id + '?contract=' + ASSESS, reviewer)).statusCode, 403);
    assert.equal((await call('GET', '/staff/relief-intakes?contract=' + ASSESS + '&limit=1&cursor=' + cursor, reviewer)).statusCode, 400);
  } finally {
    await app.close();
  }
});
it("the request list shows each family's barangay and filters by one, within the person's barangays (live test M11)", async () => {
  const x = await setup();
  const { app, call, reviewer } = x;
  try {
    await x.assign();
    const d = await x.create();
    await x.submit(d.id);
    const list = '/staff/relief-intakes?contract=' + ASSESS;
    const all = await call('GET', list, reviewer);
    assert.equal(all.statusCode, 200, all.body);
    const family = all.json().items[0].family as { barangay: string; barangay_id: string };
    assert.ok(family.barangay && family.barangay_id);
    const detail = await call('GET', '/staff/relief-intakes/' + d.id + '?contract=' + ASSESS, reviewer);
    assert.equal(detail.json().family.barangay, family.barangay);
    const elsewhere = family.barangay === 'Tawad' ? 'Bacolod' : 'Tawad';
    const count = async (filter: string) => {
      const r = await call('GET', list + filter, reviewer);
      assert.equal(r.statusCode, 200, r.body);
      return r.json().items.length as number;
    };
    assert.equal(await count('&barangay=' + encodeURIComponent(family.barangay)), 1);
    assert.equal(await count('&barangay_id=' + family.barangay_id), 1);
    assert.equal(await count('&barangay=' + elsewhere), 0);
    assert.equal((await call('GET', list + '&barangay=Nowhere', reviewer)).json().error.code, 'VALIDATION_FAILED');
    // A person kept to another barangay: the family's barangay is refused as a filter and its request isn't listed.
    await x.grant(['View', 'Approve relief'], [elsewhere]);
    const out = await call('GET', list + '&barangay=' + encodeURIComponent(family.barangay), reviewer);
    assert.equal(out.statusCode, 403);
    assert.equal(out.json().error.code, 'OUT_OF_SCOPE');
    assert.equal(await count(''), 0);
    assert.equal(await count('&barangay=' + elsewhere), 0);
  } finally {
    await app.close();
  }
});
/**
 * `n` more sent requests copied from one and inserted directly, so a test can have hundreds quickly (they stand for the
 * requests of other families and other typhoons).
 */
async function copyRequests(x: Awaited<ReturnType<typeof setup>>, id: string, n: number, change: Partial<IntakeData> = {}) {
  return x.store.run(async (tx) => {
    const row = await tx.repo(C.reliefIntakes).require(id);
    const made: string[] = [];
    for (let i = 0; i < n; i++) {
      const copy = await tx.repo(C.reliefIntakes).insert({ ...dataOf(row), stage: 'requested', ...change });
      await tx.repo(C.reliefIntakeHistory).insert({
        intake_id: copy.id,
        intake_version: 1,
        stage: copy.stage,
        recorded_at: x.clock.now().toISOString(),
        actor_user_id: copy.owner_user_id,
        acting_person_id: null,
      });
      made.push(copy.id);
    }
    return made;
  });
}
/** The other demo resident's own family, for a request from another barangay. */
async function otherFamily(x: Awaited<ReturnType<typeof setup>>) {
  const household = await x.call('GET', '/citizen/household', x.other);
  assert.equal(household.statusCode, 200, household.body);
  const family = await canonicalFamily(x.store, household.json().family.familyId);
  const barangay = await x.store.repo(C.barangays).require(family.barangay_id);
  return {
    barangay,
    household_id: family.household_id,
    owner: {
      owner_user_id: family.owner_user_id,
      owner_account_id: family.owner_account_id,
      family_id: family.family_id,
      barangay_id: family.barangay_id,
    },
  };
}
// Edge check X4 (25 Dec 2026): the list read every request of a status group first and refused past 500, for good.
it('the request list opens past 500 requests: every page to the true end, and each filter before the page', async () => {
  const x = await setup();
  const { app, call, reviewer } = x;
  try {
    await x.assign();
    const d = await x.create();
    await x.submit(d.id);
    await copyRequests(x, d.id, 505);
    const far = await otherFamily(x);
    x.clock.advance(1000);
    const last = (await copyRequests(x, d.id, 1, { ...far.owner, need: 'Synthetic roofing sheets, Sitio  Santo Niño' }))[0]!;
    type Page = { items: { intake: { id: string } }[]; next_cursor: string | null };
    const list = async (query: string) => {
      const r = await call('GET', '/staff/relief-intakes?contract=' + ASSESS + query, reviewer);
      assert.equal(r.statusCode, 200, r.body);
      return r.json() as Page;
    };
    const seen: string[] = [];
    let page = await list('&limit=20');
    // The last request of the page is decided while the page is open: the next page still goes on from its place.
    const done = page.items.at(-1)!.intake.id;
    await x.store.repo(C.reliefIntakes).update(done, { stage: 'cancelled' });
    for (;;) {
      seen.push(...page.items.map((i) => i.intake.id));
      if (!page.next_cursor) break;
      assert.equal(page.items.length, 20, 'a page before the last is full');
      page = await list('&limit=20&cursor=' + encodeURIComponent(page.next_cursor));
    }
    assert.equal(seen.length, 507);
    assert.equal(new Set(seen).size, 507);
    assert.equal(seen.at(-1), last, 'oldest first');

    const head = (await x.store.repo(C.individuals).findOne({ account_id: far.owner.owner_account_id }))!;
    const place = encodeURIComponent(far.barangay.name);
    for (const filter of [
      '&barangay=' + place,
      '&barangay_id=' + far.barangay.id,
      '&q=ROOFING',
      '&q=' + encodeURIComponent('  santo NINO'),
      '&q=' + encodeURIComponent('Niñó'),
      '&q=' + encodeURIComponent(head.last_name),
      // 2 Jan 2027: the head's names in any order, also without the middle name.
      '&q=' + encodeURIComponent(`${head.last_name}, ${head.first_name}`),
      '&q=' + encodeURIComponent(`${head.first_name} ${head.last_name}`),
      '&q=' + last,
      '&stage=requested&q=roofing&barangay=' + place,
    ]) {
      const p = await list('&limit=1' + filter);
      assert.deepEqual([p.items.map((i) => i.intake.id), p.next_cursor], [[last], null], filter);
    }
    const none = await list('&q=nobody');
    assert.deepEqual([none.items, none.next_cursor], [[], null]);

    // Someone limited to that barangay reads only its request.
    await x.grant(['View', 'Approve relief'], [far.barangay.name]);
    const own = await list('&limit=1');
    assert.deepEqual([own.items.map((i) => i.intake.id), own.next_cursor], [[last], null]);
  } finally {
    await app.close();
  }
});
// Edge check X5 (25 Dec 2026): one such request made the whole list fail for every reviewer, without saying which.
it('a request whose family record can not be read is marked in the list, and the others stay', async () => {
  const x = await setup();
  const { app, call, reviewer } = x;
  try {
    await x.assign();
    const d = await x.create();
    await x.submit(d.id);
    const far = await otherFamily(x);
    const [mixed] = await copyRequests(x, d.id, 1, { ...far.owner, need: 'Synthetic roofing sheets' });
    const [moved] = await copyRequests(x, d.id, 1, { owner_account_id: far.owner.owner_account_id });
    const elsewhere = (await x.store.repo(C.barangays).findOne({ name: 'Tawad' }))!;
    await x.store.repo(C.households).update(far.household_id, { barangay: elsewhere.name, barangay_id: elsewhere.id });
    const list = async (query = '') => {
      const r = await call('GET', '/staff/relief-intakes?contract=' + ASSESS + query, reviewer);
      assert.equal(r.statusCode, 200, r.body);
      type Item = {
        intake: { id: string; need: string };
        family: { family_name: string; members: unknown[]; barangay: string };
        family_check?: { code: string; message: string };
        capabilities: { start_assessment: { allowed: boolean } };
      };
      return new Map((r.json().items as Item[]).map((i) => [i.intake.id, i]));
    };
    const items = await list();
    assert.equal(items.size, 3);
    assert.equal(items.get(d.id)!.family_check, undefined);
    assert.ok(items.get(d.id)!.family.members.length);
    for (const [id, code] of [
      [mixed!, 'EVAC_IDENTITY_INCONSISTENT'],
      [moved!, 'INTAKE_FAMILY_CHANGED'],
    ] as const) {
      const item = items.get(id)!;
      assert.equal(item.family_check?.code, code);
      assert.ok(item.family_check?.message);
      assert.deepEqual([item.family.family_name, item.family.members], ['Family record needs checking', []]);
      assert.equal(item.capabilities.start_assessment.allowed, false);
      const open = await call('GET', '/staff/relief-intakes/' + id + '?contract=' + ASSESS, reviewer);
      assert.deepEqual([open.statusCode, open.json().error.code], [409, code]);
    }
    assert.equal(items.get(mixed!)!.intake.need, 'Synthetic roofing sheets');
    assert.equal(items.get(mixed!)!.family.barangay, far.barangay.name, 'where the request was sent from');
    assert.deepEqual([...(await list('&barangay=' + encodeURIComponent(far.barangay.name))).keys()], [mixed]);
    // Part of that record names a barangay outside this person's: the request is not listed for them.
    await x.grant(['View', 'Approve relief'], [far.barangay.name]);
    assert.equal((await list()).size, 0);
    await x.grant(['View', 'Approve relief'], [far.barangay.name, elsewhere.name]);
    assert.deepEqual([...(await list()).keys()], [mixed]);
  } finally {
    await app.close();
  }
});
it('concurrent versions and commit failure leave no partial command/history/audit; failed dispatch has no proof', async () => {
  const x = await setup();
  const { app, call, citizen, reviewer, store } = x;
  try {
    await x.assign();
    const d = await x.create();
    await x.submit(d.id);
    const write = (body: unknown) => call('POST', '/staff/relief-intakes/' + d.id + '/start-assessment', reviewer, body);
    const b = { ...key(ASSESS), expected_version: 2 };
    store.fail = true;
    const fail = await write(b);
    store.fail = false;
    assert.equal(fail.statusCode, 500, fail.body);
    assert(!fail.json().error.details?.rejection);
    assert.equal((await app.deps.store.repo(C.reliefIntakes).require(d.id)).stage, 'requested');
    assert.equal(await app.deps.store.repo(C.reliefIntakeHistory).count({ intake_id: d.id }), 2);
    assert.equal(await startAudits(app, d.id), 0);
    assert.equal(
      (await call('GET', '/staff/relief-assessment-commands/' + b.client_uuid + '?contract=' + ASSESS, reviewer)).statusCode,
      404,
    );
    const pair = await Promise.all([write({ ...key(ASSESS), expected_version: 2 }), write({ ...key(ASSESS), expected_version: 2 })]);
    assert.deepEqual(pair.map((r) => r.statusCode).sort(), [200, 409]);
    assert.equal(await app.deps.store.repo(C.reliefIntakeHistory).count({ intake_id: d.id }), 3);
    assert.equal(await startAudits(app, d.id), 1);
    const headers = { ...citizen };
    const out = await call('POST', '/citizen/relief-intakes', headers, {
      ...key(),
      need: 'Generated new',
      program_key: null,
      catalogue_choice: null,
    });
    assert.equal(out.statusCode, 200);
  } finally {
    store.fail = false;
    await app.close();
  }
});
it('all four frozen V6 literal canonical body vectors match and null/whitespace remain distinct', async () => {
  const input = JSON.parse(await readFile(new URL('../fixtures/s07-canonical-body-v6.json', import.meta.url), 'utf8')) as {
    vectors: { body: unknown; sha256: string }[];
  };
  assert.equal(input.vectors.length, 4);
  for (const v of input.vectors) assert.equal(bodyHash(v.body), v.sha256);
  assert.notEqual(bodyHash({ need: 'Generated' }), bodyHash({ need: ' Generated ' }));
  assert.notEqual(bodyHash({ program_key: null }), bodyHash({}));
});
it('missing family stays actionable, malformed/guest writes fail safely and disabled staff loses reads and recovery', async () => {
  const x = await setup();
  const { app, call, sa, other, reviewer, citizen } = x;
  try {
    const context = await call('GET', '/citizen/relief-intake-context?contract=' + INTAKE, other);
    assert.equal(context.statusCode, 200, context.body);
    assert.equal(context.json().availability, 'family_unavailable');
    assert.equal(context.json().can_create, false);
    const noFamily = await call('POST', '/citizen/relief-intakes', other, {
      ...key(),
      need: 'Generated need',
      program_key: null,
      catalogue_choice: null,
    });
    assert.equal(noFamily.statusCode, 409);
    assert.equal(noFamily.json().error.code, 'INTAKE_FAMILY_UNAVAILABLE');
    assert.equal((await app.inject({ method: 'POST', url: '/api/v1/citizen/relief-intakes', headers: citizen })).statusCode, 400);
    assert.equal(
      (await call('POST', '/citizen/relief-intakes', {}, { ...key(), need: 'Generated', program_key: null, catalogue_choice: null }))
        .statusCode,
      401,
    );
    assert.equal(
      (await call('POST', '/citizen/relief-intakes', citizen, { ...key(), need: ' ', program_key: null, catalogue_choice: null }))
        .statusCode,
      400,
    );
    assert.equal((await call('GET', '/citizen/relief-intakes?contract=wrong', citizen)).statusCode, 400);
    await x.assign();
    const d = await x.create();
    await x.submit(d.id);
    const b = { ...key(ASSESS), expected_version: 2 },
      started = await call('POST', '/staff/relief-intakes/' + d.id + '/start-assessment', reviewer, b);
    assert.equal(started.statusCode, 200, started.body);
    assert.equal((await call('PATCH', '/staff/users/viewer', sa, { disabled: true })).statusCode, 200);
    assert.equal(
      (await call('GET', '/staff/relief-assessment-commands/' + b.client_uuid + '?contract=' + ASSESS, reviewer)).statusCode,
      401,
    );
    assert.equal((await call('GET', '/staff/relief-intake-context?contract=' + ASSESS, reviewer)).statusCode, 401);
    const activation = await call('PUT', '/staff/relief-intake-assignments/viewer', sa, {
      ...key(ASSIGN),
      expected_version: 1,
      scope: { kind: 'tulong_overall' },
      active: true,
    });
    assert.equal(activation.statusCode, 409);
    assert.equal(activation.json().error.code, 'ASSIGNMENT_TARGET_DISABLED');
    await x.assign(false, 1);
  } finally {
    await app.close();
  }
});

// 22 Dec 2026: each staff request names the relief operation its current step-2 mapping puts it in (null before it is
// mapped), and the queue can be narrowed to one operation. Sample data only.
it('the queue and the request name the operation of the current mapping, and filter by it with whole pages', async () => {
  const app = await buildDemoApp();
  try {
    const f = await ruleFixture(app);
    await f.save();
    await f.publish();
    const a = await f.intake(),
      b = await f.intake();
    const queue = async (extra = '') => f.okay('GET', '/staff/relief-intakes?contract=' + ASSESS + '&stage=all' + extra, f.reviewer);
    const operationOf = async (id: string) =>
      (await f.okay('GET', '/staff/relief-intakes/' + id + '?contract=' + ASSESS, f.reviewer)).operation;
    const listed = (await queue()).items as { intake: { id: string }; operation: unknown }[];
    assert.ok(listed.length >= 2);
    assert.ok(
      listed.every((i) => 'operation' in i),
      'always present',
    );
    assert.equal(listed.find((i) => i.intake.id === a)?.operation, null);
    assert.equal(await operationOf(a), null);

    // a into the fixture's operation; b into a second one, through that operation's own rule.
    await f.okay('POST', '/staff/relief-operations/' + a + '/mapping', f.reviewer, f.mapBody(await f.operation(a)));
    const now = app.deps.clock.now();
    const second = await f.okay('POST', '/staff/relief-cycles', f.sa, {
      client_uuid: randomUUID(),
      data: {
        office_id: f.office.id,
        code: randomUUID(),
        name: 'Generated second operation',
        opens_at: now.toISOString(),
        closes_at: new Date(now.getTime() + 86400000).toISOString(),
        event_id: null,
        active: true,
        provenance: {
          source: 'Generated reference',
          checked_at: now.toISOString(),
          expires_at: new Date(now.getTime() + 86400000).toISOString(),
        },
      },
    });
    await f.save({ ...f.form, cycle_id: second.id });
    await f.publish();
    await f.okay('POST', '/staff/relief-operations/' + b + '/mapping', f.reviewer, {
      ...f.mapBody(await f.operation(b)),
      cycle_id: second.id,
      expected_cycle_version: second.version,
    });

    const named = (c: { id: string; code: string; name: string }) => ({ id: c.id, code: c.code, name: c.name });
    assert.deepEqual(await operationOf(a), named(f.cycle));
    assert.deepEqual(await operationOf(b), named(second));
    const items = (await queue()).items as { intake: { id: string }; operation: unknown }[];
    assert.deepEqual(items.find((i) => i.intake.id === a)?.operation, named(f.cycle));
    assert.deepEqual(items.find((i) => i.intake.id === b)?.operation, named(second));

    // By operation: only its requests, paged without gaps; a cursor from another filter is refused.
    const ids = async (cycle: string) =>
      ((await queue('&cycle_id=' + cycle)).items as { intake: { id: string } }[]).map((i) => i.intake.id);
    assert.deepEqual(await ids(f.cycle.id), [a]);
    assert.deepEqual(await ids(second.id), [b]);
    assert.deepEqual(await ids(randomUUID()), []);
    assert.equal((await f.call('GET', '/staff/relief-intakes?contract=' + ASSESS + '&cycle_id=nope', f.reviewer)).statusCode, 400);
    const first = await queue('&limit=1');
    assert.ok(first.next_cursor);
    const crossed = await f.call(
      'GET',
      '/staff/relief-intakes?contract=' +
        ASSESS +
        '&stage=all&limit=1&cycle_id=' +
        f.cycle.id +
        '&cursor=' +
        encodeURIComponent(first.next_cursor),
      f.reviewer,
    );
    assert.equal(crossed.statusCode, 400, crossed.body);
    const one = await queue('&limit=1&cycle_id=' + f.cycle.id);
    assert.deepEqual([one.items.length, one.next_cursor], [1, null]);
  } finally {
    await app.close();
  }
});
