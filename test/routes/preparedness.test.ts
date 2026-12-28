import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { z } from 'zod';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import type { CitizenBundle, StaffBundle } from '../../src/modules/preparedness/schemas.ts';
import { bearer, buildDemoApp, PERLITA, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';

type S = z.infer<typeof StaffBundle>;
type B = z.infer<typeof CitizenBundle>;
const TASKS = { contact: 'done', support: 'done', plan: 'done', essentials: 'done', centre: 'done' };

describe('BE-S02 preparedness contracts', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let citizen: H;
  let sa: H;
  let viewer: H;
  /** E2E 10 Dec 2026: validation needs someone other than the recorder (the Super Admin here), so a second staff member validates. */
  let reviewer: H;
  let clock: ManualClock;
  let barangay: string;
  beforeEach(async () => {
    clock = new ManualClock('2026-10-15T00:00:00.000Z');
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    citizen = bearer(await signIn(app, PERLITA));
    sa = bearer(await signIn(app, staff('sa')));
    viewer = bearer(await signIn(app, staff('viewer')));
    barangay = (await app.deps.store.repo(C.barangays).findOne({ name: 'Matanglad' }))!.id;
    reviewer = await preparednessReviewer();
  });
  async function preparednessReviewer(): Promise<H> {
    const g = await call('PUT', '/staff/users/editor1/grants', sa, {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['barangay-preparedness'], items: { 'Barangay preparedness': ['View', 'Edit', 'Publish'] } } },
    });
    assert.equal(g.statusCode, 200, g.body);
    return bearer(await signIn(app, staff('editor1')));
  }
  afterEach(() => app.close());
  const path = (id = barangay) => `/staff/barangays/${id}/preparedness`;
  async function own(): Promise<B> {
    const r = await call('GET', '/citizen/preparedness', citizen);
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  }
  async function get(id = barangay): Promise<S> {
    const r = await call('GET', path(id), sa);
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  }
  async function edit(s: S, payload: object, h = sa): Promise<S> {
    const r = await call('PATCH', path(s.assessment.barangay_id), h, { expected_version: s.assessment.version, ...payload });
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  }
  async function assessed(id = barangay, risk = 'high', validate = true) {
    let s = await get(id);
    s = await edit(s, {
      fields: {
        hazard: 'Synthetic hazard',
        risk,
        source: 'Synthetic assessment source',
        assessed_on: '2026-10-15',
        method: 'Synthetic recorded category',
        expires_on: '2026-10-31',
      },
    });
    if (validate) s = await edit(s, { validation: { state: 'validated', source: 'Synthetic authorized review' } }, reviewer);
    return s;
  }
  async function publish(s: S) {
    const r = await call('PATCH', `${path(s.assessment.barangay_id)}/publication`, sa, {
      expected_version: s.assessment.version,
      published: true,
    });
    assert.equal(r.statusCode, 200, r.body);
    return r.json() as S;
  }
  async function saveTasks(b: B, tasks: object) {
    const r = await call('PATCH', '/citizen/preparedness/checklist', citizen, { expected_version: b.checklist.version, tasks });
    assert.equal(r.statusCode, 200, r.body);
    return r.json() as B;
  }
  async function grant(actions: string[], scope: 'lgu' | string[] = 'lgu') {
    const r = await call('PUT', '/staff/users/viewer/grants', sa, {
      scope,
      tabs: { sakuna: { subs: ['barangay-preparedness'], items: { 'Barangay preparedness': actions } } },
    });
    assert.equal(r.statusCode, 200, r.body);
  }

  it('initializes canonical unknown records and separate own tasks without invented counts or risks', async () => {
    const b = await own();
    const s = await get();
    assert.equal(s.assessment.barangay_id, barangay);
    assert.equal(s.assessment.exposed_households, null);
    assert.equal(s.assessment.capacity, null);
    assert.equal(s.group, 'unassessed');
    assert.equal(s.planning_only, true);
    assert.equal(s.assessment.actions.length, 5);
    assert.ok(s.assessment.actions.every((a) => a.status === 'unknown' && !a.confirmed));
    assert.ok(Object.values(b.checklist.tasks).every((v) => v === 'unknown'));
    assert.equal(b.public_risk.risk, null);
    assert.equal(b.public_risk.state, 'unavailable');
    const household = (await call('GET', '/citizen/household', citizen)).json();
    assert.equal(b.checklist.family_id, household.family.familyId);
  });

  it('enforces dedicated grants, Edit vs Publish, scope, citizen field whitelists and no automatic role access', async () => {
    const s = await get();
    assert.equal((await call('GET', path(), viewer)).statusCode, 403);
    assert.equal((await call('GET', path(), citizen)).statusCode, 403);
    assert.equal((await call('GET', '/citizen/preparedness')).statusCode, 401);
    await grant(['View']);
    assert.equal((await call('GET', path(), viewer)).statusCode, 200);
    assert.equal(
      (await call('PATCH', path(), viewer, { expected_version: s.assessment.version, fields: { gaps: 'Denied' } })).statusCode,
      403,
    );
    await grant(['Edit']);
    assert.equal(
      (await call('PATCH', path(), viewer, { expected_version: s.assessment.version, validation: { state: 'pending', source: 'Denied' } }))
        .statusCode,
      403,
    );
    assert.equal(
      (await call('PATCH', `${path()}/publication`, viewer, { expected_version: s.assessment.version, published: true })).statusCode,
      403,
    );
    await grant(['Edit', 'Publish'], ['Tawad']);
    assert.equal((await call('GET', path(), viewer)).statusCode, 403);
    const scoped = await call('GET', '/staff/barangay-preparedness', viewer);
    assert.equal(scoped.statusCode, 200, scoped.body);
    assert.equal(scoped.json().total, 1);
    assert.equal(scoped.json().items[0].assessment.barangay, 'Tawad');
    const b = await own();
    for (const extra of [{ owner_account_id: 'other' }, { family_id: 'other' }, { fields: {} }, { published: true }])
      assert.equal(
        (await call('PATCH', '/citizen/preparedness/checklist', citizen, { expected_version: b.checklist.version, tasks: {}, ...extra }))
          .statusCode,
        400,
      );
  });

  it('requires current complete provenance and explicit validation before publication', async () => {
    const s = await get();
    let r = await call('PATCH', path(), sa, {
      expected_version: s.assessment.version,
      validation: { state: 'validated', source: 'Insufficient' },
    });
    assert.equal(r.statusCode, 409);
    for (const fields of [
      { assessed_on: '2026-10-16' },
      { assessed_on: '2026-10-15', expires_on: '2026-10-14' },
      { exposed_households: -1 },
      { capacity: -1 },
      { exposed_households: 10_000_001 },
      { capacity: 10_000_001 },
      { household_refs: ['fixture-id'] },
    ]) {
      r = await call('PATCH', path(), sa, { expected_version: s.assessment.version, fields });
      assert.equal(r.statusCode, 400, r.body);
    }
    const pending = await assessed(barangay, 'high', false);
    r = await call('PATCH', `${path()}/publication`, sa, { expected_version: pending.assessment.version, published: true });
    assert.equal(r.statusCode, 409, r.body);
    r = await call('PATCH', path(), sa, {
      expected_version: pending.assessment.version,
      fields: { source: 'Changed evidence' },
      validation: { state: 'validated', source: 'Cannot reconfirm same edit' },
    });
    assert.equal(r.statusCode, 409);
  });

  it('E2E 10 Dec 2026: the person who recorded the evidence cannot validate it; someone else (not viewing as) can', async () => {
    const validate = (s: S, h: H, extra: Record<string, string> = {}) =>
      call(
        'PATCH',
        path(),
        { ...h, ...extra },
        { expected_version: s.assessment.version, validation: { state: 'validated', source: 'Synthetic review' } },
      );
    let s = await assessed(barangay, 'high', false);
    assert.equal(s.assessment.recorded_by_user_id, (await app.deps.store.repo(C.users).findOne({ email: staff('sa') }))!.id);
    let r = await validate(s, sa);
    assert.equal(r.statusCode, 403, r.body);
    assert.equal(r.json().error.code, 'INDEPENDENT_VALIDATION_REQUIRED');
    assert.match(r.json().error.message, /You recorded this assessment, so someone else must validate it/);
    // Whoever recorded it reads who validates it, and is never one of them (28 Dec 2026).
    const next = await call('GET', `/staff/who-can/preparedness/${s.assessment.barangay_id}`, sa),
      [me, other] = await Promise.all([sa, reviewer].map(async (h) => (await call('GET', '/staff/me', h)).json().person.name));
    assert.equal(next.statusCode, 200, next.body);
    assert.equal(next.json().mine, true);
    assert.ok(!next.json().people.some((p: { name: string }) => p.name === me));
    if (next.json().waiting) assert.ok(next.json().people.some((p: { name: string }) => p.name === other));
    // The Super Admin viewing as the reviewer is still the Super Admin, and only looks.
    r = await validate(s, sa, { 'x-view-as': 'editor1' });
    assert.equal(r.statusCode, 403, r.body);
    assert.equal(r.json().error.code, 'VIEW_AS_READ_ONLY');
    assert.equal((await get()).assessment.validation.state, 'pending');
    // Planning checks are not evidence: completing them does not make the reviewer the recorder.
    s = await edit(
      s,
      { actions: [{ id: s.assessment.actions[0]!.id, owner: 'Synthetic owner', evidence: 'Synthetic', status: 'complete' }] },
      reviewer,
    );
    r = await validate(s, reviewer);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().assessment.validation.state, 'validated');
    // Now the reviewer records new evidence: the Super Admin may validate it, the reviewer may not.
    s = await edit(r.json(), { fields: { gaps: 'Synthetic gap' } }, reviewer);
    assert.equal((await validate(s, reviewer)).statusCode, 403);
    assert.equal((await validate(s, sa)).statusCode, 200);
  });

  it('28 Dec 2026: a check that waits again after a validation asks again on the same day; several saves in between ask once', async () => {
    const other = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'editor1' }))!.user_id,
      asked = async () =>
        (await app.deps.store.repo(C.staffNotices).find({ where: { user_id: other } })).filter((n) =>
          n.dedupe_key.includes(':to-validate:'),
        ).length;
    let s = await assessed(barangay, 'high', false);
    assert.equal(await asked(), 1);
    s = await edit(s, { fields: { gaps: 'Sample gap' } });
    assert.equal(await asked(), 1, 'saved in two steps: one notice');
    s = await edit(s, { validation: { state: 'validated', source: 'Synthetic review' } }, reviewer);
    s = await edit(s, { fields: { gaps: 'Another gap' } });
    assert.equal(await asked(), 2, 'it waits again: they hear about that too');
    await edit(s, { fields: { gaps: 'One more gap' } });
    assert.equal(await asked(), 2);
  });

  it('28 Dec 2026: validating needs Edit as well as Publish, so nobody without Edit is named', async () => {
    const s = await assessed(barangay, 'high', false),
      named = async () =>
        ((await call('GET', `/staff/who-can/preparedness/${s.assessment.barangay_id}`, sa)).json().people as { name: string }[]).map(
          (p) => p.name,
        ),
      other = (await call('GET', '/staff/me', reviewer)).json().person.name as string;
    assert.ok((await named()).includes(other));
    const g = await call('PUT', '/staff/users/editor1/grants', sa, {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['barangay-preparedness'], items: { 'Barangay preparedness': ['View', 'Publish'] } } },
    });
    assert.equal(g.statusCode, 200, g.body);
    assert.ok(!(await named()).includes(other));
  });

  it('E2E 10 Dec 2026: an assessment recorded before recorded_by_user_id existed reads its recorder from the history', async () => {
    const s = await assessed(barangay, 'high', false);
    await app.deps.store.repo(C.preparednessAssessments).update(s.assessment.id, { recorded_by_user_id: undefined });
    const fresh = await get();
    assert.equal(fresh.assessment.recorded_by_user_id, undefined);
    const body = (v: number) => ({ expected_version: v, validation: { state: 'validated', source: 'Synthetic review' } });
    const mine = await call('PATCH', path(), sa, body(fresh.assessment.version));
    assert.equal(mine.statusCode, 403, mine.body);
    assert.equal(mine.json().error.code, 'INDEPENDENT_VALIDATION_REQUIRED');
    assert.equal((await call('PATCH', path(), reviewer, body(fresh.assessment.version))).statusCode, 200);
  });

  it('E2E 10 Dec 2026: the history is newest first, names who acted with their role then, and says validate:<state>', async () => {
    type Row = { id: string; reason: string; actor_name: string | null; actor_role: string | null };
    const history = async (h: H, query = '') => {
      const r = await call('GET', `${path()}/history${query}`, h);
      assert.equal(r.statusCode, 200, r.body);
      return r.json() as { items: Row[]; next_cursor: string | null };
    };
    const who = async (personId: string) => {
      const p = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: personId }))!;
      return [p.display_name, p.role_title];
    };
    let s = await assessed(barangay, 'high', false);
    clock.advance(60_000);
    s = await edit(s, { actions: [{ id: s.assessment.actions[0]!.id, owner: 'Synthetic owner', evidence: 'Synthetic', status: 'open' }] });
    clock.advance(60_000);
    s = await edit(s, { validation: { state: 'validated', source: 'Synthetic authorized review' } }, reviewer);
    clock.advance(60_000);
    await publish(s);
    const all = (await history(sa)).items;
    assert.deepEqual(
      all.map((h) => h.reason),
      [
        'publish',
        'validate:validated',
        'edit::reopened:',
        'edit:hazard,risk,source,assessed_on,method,expires_on:reopened:assistance,response,centres,relief,communication',
      ],
      'newest first; a validation is validate:<state>, not edit::reopened:',
    );
    const admin = await who('sa');
    const editor = await who('editor1');
    assert.deepEqual(
      all.map((h) => [h.actor_name, h.actor_role]),
      [admin, editor, admin, admin],
    );
    // The role at the time: a later change to the reviewer's role leaves the row as it was.
    const profile = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'editor1' }))!;
    await app.deps.store.repo(C.staffProfiles).update(profile.id, { role_title: 'Synthetic later role' });
    assert.deepEqual((await history(sa)).items[1]!.actor_role, editor[1]);
    // Keyset pages walk the same order without repeats.
    const seen: string[] = [];
    let page = await history(sa, '?limit=1');
    for (;;) {
      seen.push(...page.items.map((h) => h.id));
      if (!page.next_cursor) break;
      page = await history(sa, `?limit=1&cursor=${encodeURIComponent(page.next_cursor)}`);
    }
    assert.deepEqual(
      seen,
      all.map((h) => h.id),
    );
    // A pending or draft validation with no evidence edit says its own state.
    clock.advance(60_000);
    await grant(['View', 'Edit', 'Publish']);
    const current = await get();
    const r = await call('PATCH', path(), viewer, {
      expected_version: current.assessment.version,
      validation: { state: 'pending', source: 'Synthetic second look' },
    });
    assert.equal(r.statusCode, 200, r.body);
    const latest = (await history(sa)).items[0]!;
    assert.equal(latest.reason, 'validate:pending');
    assert.deepEqual([latest.actor_name, latest.actor_role], await who('viewer'));
    // A row written before the names were kept reads null, never a guess.
    clock.advance(60_000);
    await app.deps.store.repo(C.preparednessHistory).insert({
      entity: 'assessment',
      entity_id: current.assessment.id,
      actor_user_id: null,
      request_id: null,
      reason: 'edit::reopened:',
      before: {},
      after: {},
    });
    const older = (await history(sa)).items[0]!;
    assert.deepEqual([older.actor_name, older.actor_role], [null, null]);
  });

  it('E2E 10 Dec 2026: the history refuses a bad cursor, a person without the page, a barangay out of scope and no sign-in', async () => {
    await get();
    let r = await call('GET', `${path()}/history?cursor=${Buffer.from('no separator').toString('base64url')}`, sa);
    assert.equal(r.statusCode, 400, r.body);
    assert.equal(r.json().error.code, 'INVALID_CURSOR');
    r = await call('GET', `${path()}/history?limit=0`, sa);
    assert.equal(r.statusCode, 400, r.body);
    assert.equal((await call('GET', `${path()}/history`, viewer)).statusCode, 403);
    assert.equal((await call('GET', `${path()}/history`)).statusCode, 401);
    await grant(['View'], ['Tawad']);
    r = await call('GET', `${path()}/history`, viewer);
    assert.equal(r.statusCode, 403, r.body);
    assert.equal(r.json().error.code, 'OUT_OF_SCOPE');
  });

  it('projects only explicitly published current risk for the registered barangay, without private fields', async () => {
    let s = await assessed();
    assert.equal((await own()).public_risk.state, 'unavailable');
    s = await edit(s, {
      fields: {
        exposed_households: 0,
        vulnerable_groups: 'Synthetic internal planning group',
        assets: 'Synthetic private asset proposal',
        capacity: 0,
        capacity_source: 'Synthetic capacity estimate',
      },
    });
    s = await edit(s, { validation: { state: 'validated', source: 'Synthetic final source review' } }, reviewer);
    s = await publish(s);
    const b = await own();
    assert.equal(b.public_risk.risk, 'high');
    assert.equal(b.public_risk.revision, s.assessment.publication!.revision);
    assert.equal(b.public_risk.freshness, 'current');
    assert.ok(!JSON.stringify(b).includes('Synthetic private asset'));
    assert.ok(!('exposed_households' in b.public_risk));
    assert.ok(!('actions' in b.public_risk));
    const other = bearer(await signIn(app, 'nicanor.sarmiento@example.com'));
    const theirs = (await call('GET', '/citizen/preparedness', other)).json();
    assert.equal(theirs.public_risk.risk, null);
    assert.notEqual(theirs.checklist.family_id, b.checklist.family_id);
  });

  it('invalidates changed assessment evidence/publication and never restores on reverting values', async () => {
    let s = await publish(await assessed());
    s = await edit(s, {
      actions: s.assessment.actions.map((a) => ({
        id: a.id,
        owner: 'Synthetic owner',
        evidence: 'Synthetic planning evidence',
        status: 'complete',
      })),
    });
    assert.ok(s.assessment.actions.every((a) => a.status === 'complete'));
    const stable = await edit(s, { fields: { source: s.assessment.source } });
    assert.equal(stable.assessment.version, s.assessment.version);
    assert.ok(stable.assessment.publication);
    s = await edit(s, { fields: { method: 'Changed synthetic method' } });
    assert.equal(s.assessment.validation.state, 'pending');
    assert.equal(s.assessment.publication, null);
    assert.ok(s.assessment.actions.every((a) => a.status === 'open'));
    s = await edit(s, { fields: { method: 'Synthetic recorded category' } });
    assert.ok(s.assessment.actions.every((a) => a.status === 'open'));
    assert.equal((await own()).public_risk.state, 'unavailable');
    const history = await call('GET', `${path()}/history`, sa);
    assert.equal(history.statusCode, 200, history.body);
    assert.ok(history.json().items.some((h: { reason: string }) => h.reason.includes('reopened:assistance')));
  });

  it('preserves independent planning domains and reopens only changed owners/evidence or dependencies', async () => {
    let s = await assessed();
    const first = s.assessment.actions[0]!;
    assert.equal(
      (await call('PATCH', path(), sa, { expected_version: s.assessment.version, actions: [{ id: first.id, status: 'complete' }] }))
        .statusCode,
      400,
    );
    assert.equal(
      (await call('PATCH', path(), sa, { expected_version: s.assessment.version, actions: [{ id: 'foreign', status: 'open' }] }))
        .statusCode,
      400,
    );
    s = await edit(s, {
      actions: s.assessment.actions.map((a) => ({
        id: a.id,
        owner: 'Synthetic owner',
        evidence: 'Review only, not resources',
        status: 'complete',
      })),
    });
    s = await edit(s, { fields: { capacity: 0, capacity_source: 'Synthetic centre planning source' } });
    assert.equal(s.assessment.actions.find((a) => a.domain === 'centres')!.status, 'open');
    assert.equal(s.assessment.actions.find((a) => a.domain === 'response')!.status, 'complete');
    const response = s.assessment.actions.find((a) => a.domain === 'response')!;
    s = await edit(s, { actions: [{ id: response.id, owner: 'Changed synthetic owner', status: 'complete' }] });
    assert.equal(s.assessment.actions.find((a) => a.domain === 'response')!.status, 'open');
    assert.equal(s.assessment.actions.find((a) => a.domain === 'relief')!.status, 'complete');
    s = await edit(s, { actions: [{ id: response.id, status: 'complete' }] });
    assert.equal(s.assessment.actions.find((a) => a.domain === 'response')!.status, 'complete');
  });

  it('lists risk profiles: readiness counts Complete checks of a validated current review only; parts without access are null', async () => {
    type P = {
      barangay: string;
      group: string;
      readiness: { counted: boolean; complete: number; open: number; unknown: number };
      people: unknown;
      incidents_12mo: number | null;
    };
    const s = await assessed();
    await edit(s, {
      actions: s.assessment.actions
        .slice(0, 3)
        .map((a) => ({ id: a.id, owner: 'Synthetic owner', evidence: 'Review only', status: 'complete' })),
    });
    const tawad = (await app.deps.store.repo(C.barangays).findOne({ name: 'Tawad' }))!.id;
    await assessed(tawad, 'high', false);
    const list = await call('GET', '/staff/barangay-risk-profiles', sa);
    assert.equal(list.statusCode, 200, list.body);
    const body = list.json();
    assert.equal(body.items.length, 27);
    assert.deepEqual(body.access, { people: true, incidents: true });
    assert.equal(body.trend, null);
    assert.equal(body.detail, null, 'the lower row is for one barangay only');
    const row = (name: string) => body.items.find((r: P) => r.barangay === name) as P;
    const m = row('Matanglad');
    assert.equal(m.readiness.complete, 3);
    assert.equal(m.readiness.counted, m.group === 'validated');
    assert.equal(m.readiness.complete + m.readiness.open + m.readiness.unknown, 5);
    assert.equal(row('Tawad').group, 'pending');
    assert.equal(row('Tawad').readiness.counted, false);
    assert.ok(body.items.every((r: P) => r.people !== null && typeof r.incidents_12mo === 'number'));
    clock.set('2026-11-05T00:00:00.000Z');
    sa = bearer(await signIn(app, staff('sa')));
    viewer = bearer(await signIn(app, staff('viewer')));
    const one = await call('GET', `/staff/barangay-risk-profiles?barangay_id=${barangay}`, sa);
    assert.equal(one.statusCode, 200, one.body);
    const later = one.json();
    assert.equal(later.items.length, 1);
    assert.equal(later.items[0].readiness.counted, false, 'a review past its date is not counted');
    assert.equal(later.trend.bucket, 'month');
    assert.ok(later.trend.points.length <= 12);
    const d = later.detail;
    assert.ok(Array.isArray(d.disasters) && Array.isArray(d.centres) && Array.isArray(d.teams), JSON.stringify(d));
    assert.ok(d.incidents.located <= d.incidents.total && d.incidents.pins.length === d.incidents.located);
    assert.equal(typeof d.contacts, 'number');
    assert.ok(
      d.disasters.every((x: { evacuated: unknown }) => x.evacuated === null),
      'evacuations are not tied to a barangay yet',
    );
    await grant(['View'], ['Tawad']);
    const scoped = await call('GET', '/staff/barangay-risk-profiles', viewer);
    assert.equal(scoped.statusCode, 200, scoped.body);
    assert.deepEqual(scoped.json().access, { people: false, incidents: false });
    assert.deepEqual(
      scoped.json().items.map((r: P) => [r.barangay, r.people, r.incidents_12mo]),
      [['Tawad', null, null]],
    );
    const own = await call('GET', `/staff/barangay-risk-profiles?barangay_id=${tawad}`, viewer);
    assert.equal(own.statusCode, 200, own.body);
    assert.deepEqual(own.json().detail, { disasters: null, centres: null, teams: null, contacts: null, incidents: null });
    assert.equal((await call('GET', `/staff/barangay-risk-profiles?barangay_id=${barangay}`, viewer)).statusCode, 403);
    assert.equal((await call('GET', '/staff/barangay-risk-profiles?barangay_id=00000000-0000-4000-8000-000000000000', sa)).statusCode, 404);
    const other = await call('PUT', '/staff/users/viewer/grants', sa, {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['incident-reports'], items: {} } },
    });
    assert.equal(other.statusCode, 200, other.body);
    assert.equal((await call('GET', '/staff/barangay-risk-profiles', viewer)).statusCode, 403);
  });

  it('ranks validated recorded categories ahead of pending, preserves deterministic ties and filters before paging', async () => {
    const ids = [];
    for (const name of ['Bacolod', 'Matanglad', 'Tawad', 'Jamorawon'])
      ids.push((await app.deps.store.repo(C.barangays).findOne({ name }))!.id);
    await assessed(ids[0], 'high');
    await assessed(ids[1], 'high');
    await assessed(ids[2], 'low');
    await assessed(ids[3], 'high', false);
    const r = await call('GET', '/staff/barangay-preparedness?limit=2', sa);
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(
      r.json().items.map((s: S) => s.assessment.barangay),
      ['Bacolod', 'Matanglad'],
    );
    assert.equal(r.json().groups.validated, 3);
    assert.equal(r.json().groups.pending, 1);
    const next = await call('GET', `/staff/barangay-preparedness?limit=2&cursor=${r.json().next_cursor}`, sa);
    assert.equal(next.statusCode, 200, next.body);
    assert.deepEqual(
      next.json().items.map((s: S) => s.assessment.barangay),
      ['Tawad', 'Jamorawon'],
    );
    const filtered = await call('GET', '/staff/barangay-preparedness?risk=high&validation=pending&q=Jamorawon', sa);
    assert.equal(filtered.json().total, 1);
    assert.equal(filtered.json().items[0].group, 'pending');
  });

  it('requires explicit own-checklist save, separates accounts and rejects stale/concurrent edits and duplicate retries', async () => {
    let b = await own();
    await call('GET', '/citizen/profile', citizen);
    assert.deepEqual((await own()).checklist.tasks, b.checklist.tasks);
    const body = { expected_version: b.checklist.version, tasks: { contact: 'done' } };
    const replies = await Promise.all([
      call('PATCH', '/citizen/preparedness/checklist', citizen, body),
      call('PATCH', '/citizen/preparedness/checklist', citizen, body),
    ]);
    assert.deepEqual(replies.map((r) => r.statusCode).sort(), [200, 409]);
    b = await own();
    assert.equal((await saveTasks(b, { contact: 'done' })).checklist.version, b.checklist.version);
    const other = bearer(await signIn(app, 'nicanor.sarmiento@example.com'));
    const theirs = (await call('GET', '/citizen/preparedness', other)).json();
    assert.equal(theirs.checklist.tasks.contact, 'unknown');
    const s = await get();
    const changes = await Promise.all([
      call('PATCH', path(), sa, { expected_version: s.assessment.version, fields: { gaps: 'Synthetic A' } }),
      call('PATCH', path(), sa, { expected_version: s.assessment.version, fields: { gaps: 'Synthetic B' } }),
    ]);
    assert.deepEqual(changes.map((r) => r.statusCode).sort(), [200, 409]);
  });

  it('scopes and filters independent planning checks before search, unresolved and eight-card pagination', async () => {
    let s = await assessed();
    const centres = s.assessment.actions.find((a) => a.domain === 'centres')!;
    s = await edit(s, {
      actions: [{ id: centres.id, owner: 'Synthetic centre reviewer', evidence: 'Recorded planning review', status: 'open' }],
    });
    const r = await call('GET', '/staff/preparedness-actions?domain=centres&status=open&unresolved=true&q=Synthetic', sa);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().total, 1);
    assert.equal(r.json().items[0].assessment_version, s.assessment.version);
    const all = await call('GET', '/staff/preparedness-actions', sa);
    assert.equal(all.statusCode, 200, all.body);
    assert.equal(all.json().items.length, 8);
    assert.equal(all.json().total, 135);
    assert.ok(all.json().next_cursor);
    await grant(['View'], ['Tawad']);
    const scoped = await call('GET', '/staff/preparedness-actions?domain=centres', viewer);
    assert.equal(scoped.statusCode, 200, scoped.body);
    assert.equal(scoped.json().total, 1);
    assert.equal(scoped.json().items[0].barangay, 'Tawad');
    assert.equal((await call('GET', '/staff/preparedness-actions?domain=centres&q=Synthetic', viewer)).json().total, 0);
  });

  it('reopens own relevant tasks on contact, member, S01 support/plan and location writes without restoring on revert', async () => {
    await saveTasks(await own(), TASKS);
    let r = await call('PATCH', '/citizen/profile', citizen, {
      emergencyContact: { name: 'Synthetic check contact', relationship: 'Relative', number: '09190009004' },
    });
    assert.equal(r.statusCode, 200, r.body);
    let b = await own();
    assert.equal(b.checklist.tasks.contact, 'todo');
    assert.equal(b.checklist.tasks.essentials, 'done');
    r = await call('POST', '/citizen/family-members', citizen, { full_name: 'Synthetic planning child', relationship_to_head: 'Son' });
    assert.equal(r.statusCode, 201, r.body);
    b = await own();
    assert.equal(b.checklist.tasks.support, 'todo');
    assert.equal(b.checklist.tasks.plan, 'todo');
    await saveTasks(b, TASKS);
    const v = (await call('GET', '/citizen/household/vulnerability', citizen)).json();
    r = await call('PATCH', '/citizen/household/vulnerability', citizen, {
      expected_version: v.state.version,
      preferences: { centre: 'Changed synthetic preference' },
    });
    assert.equal(r.statusCode, 200, r.body);
    b = await own();
    assert.equal(b.checklist.tasks.centre, 'todo');
    assert.equal(b.checklist.tasks.plan, 'todo');
    await saveTasks(b, TASKS);
    r = await call('PUT', '/citizen/household', citizen, { household: { complete_address: 'Synthetic new context' } });
    assert.equal(r.statusCode, 200, r.body);
    b = await own();
    assert.equal(b.checklist.tasks.plan, 'todo');
    assert.equal(b.checklist.tasks.centre, 'todo');
    assert.equal(b.checklist.tasks.contact, 'done');
    const same = await call('PUT', '/citizen/household', citizen, { household: { complete_address: 'Synthetic new context' } });
    assert.equal(same.statusCode, 200, same.body);
    assert.equal((await own()).checklist.version, b.checklist.version, 'unchanged effective context preserves checklist version');
    const reverted = await call('PUT', '/citizen/household', citizen, { household: { complete_address: v.location.address } });
    assert.equal(reverted.statusCode, 200, reverted.body);
    assert.equal((await own()).checklist.tasks.plan, 'todo');
  });

  it('withholds stale risk and reopens risk-dependent tasks when publication/currentness changes, without fan-out', async () => {
    await publish(await assessed());
    await saveTasks(await own(), TASKS);
    clock.set('2026-11-01T00:00:00.000Z');
    // Demo access token was issued before the time jump: sign in again, no stale-token workaround.
    citizen = bearer(await signIn(app, PERLITA));
    sa = bearer(await signIn(app, staff('sa')));
    const b = await own();
    assert.equal(b.public_risk.state, 'stale');
    assert.equal(b.public_risk.hazard, null);
    assert.equal(b.public_risk.risk, null);
    assert.equal(b.checklist.tasks.plan, 'todo');
    assert.equal(b.checklist.tasks.centre, 'todo');
    assert.equal(b.checklist.tasks.essentials, 'done');
    assert.equal((await get()).group, 'stale');
  });

  it('persists self-checks and public approved context across a fresh OS process', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'milagros-s02-'));
    await app.close();
    try {
      app = await buildDemoApp({ DATA_ADAPTER: 'file', DATA_DIR: dir }, { clock });
      call = caller(app);
      citizen = bearer(await signIn(app, PERLITA));
      sa = bearer(await signIn(app, staff('sa')));
      reviewer = await preparednessReviewer();
      await publish(await assessed());
      const b = await saveTasks(await own(), TASKS);
      await app.close();
      const result = spawnSync(
        process.execPath,
        [
          '--import',
          'tsx',
          '--input-type=module',
          '-e',
          `
        import { buildDemoApp, bearer, signIn, PERLITA } from './test/helpers.ts';
        import { ManualClock } from './src/ports/clock.ts';
        const app = await buildDemoApp({ DATA_ADAPTER:'file', DATA_DIR:process.env.S02_DATA_DIR }, {clock:new ManualClock('2026-10-15T00:00:00.000Z')});
        try { const r = await app.inject({method:'GET',url:'/api/v1/citizen/preparedness',headers:bearer(await signIn(app,PERLITA))}); if(r.statusCode!==200)throw new Error(r.body); console.log(JSON.stringify(r.json())); } finally {await app.close();}
      `,
        ],
        { encoding: 'utf8', env: { ...process.env, S02_DATA_DIR: dir }, timeout: CHILD_TIMEOUT_MS },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), b);
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
