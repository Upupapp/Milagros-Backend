// Dashboards DB-40, Q-47: the Merged dashboard's additions to /staff/dashboard and the urgent-task candidates, ranked
// safety → overdue → pickup → oldest open from the person's own sources only. Synthetic records only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C, type RequestRow } from '../../src/data/collections.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';
import { commandFixture } from '../command-fixtures.ts';

type Clock = { set(iso: string): void };
const Z = (d: string, h = 1) => `${d}T${String(h).padStart(2, '0')}:00:00.000Z`;

describe('Dashboards: main dashboard additions and urgent candidates (DB-40, Q-47)', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  beforeEach(async () => {
    app = await buildDemoApp({ SEED_DEMO_REQUESTS: 'true' });
    call = caller(app);
    (app.deps.clock as unknown as Clock).set('2026-10-16T02:00:00.000Z');
    sa = bearer(await signIn(app, staff('sa')));
  });
  afterEach(() => app.close());
  const get = async (path: string, h: H, status = 200) => {
    const r = await call('GET', path, h);
    assert.equal(r.statusCode, status, r.body);
    return r.json();
  };

  /** Replaces every Dokyu request with synthetic ones: one overdue, one at Mark to Release, one fresh. */
  async function dokyu() {
    const repo = app.deps.store.repo(C.requests);
    const all = await repo.find({});
    const tpl = all.find((r) => r.kind === 'dokyu')!;
    for (const r of all) await repo.delete(r.id);
    const { id: _i, version: _v, created_at: _c, updated_at: _u, ...base } = tpl;
    const make = async (submitted: string, steps: Array<[string, string]>, extra: Partial<RequestRow> = {}) => {
      const history = [
        { status: 'Submitted', at: submitted, remarks: null, actor: 'Synthetic', by_user_id: null },
        ...steps.map(([status, at]) => ({ status, at, remarks: null, actor: 'Synthetic', by_user_id: null })),
      ];
      return repo.insert({
        ...base,
        client_uuid: randomUUID(),
        reference_no: `SYN-${randomUUID().slice(0, 8)}`,
        status: history.at(-1)!.status,
        status_history: history,
        submitted_at: submitted,
        flagged_requirements: [],
        appeal: null,
        release: null,
        ...extra,
      });
    };
    const overdue = await make(Z('2026-10-01'), [['Under Verification', Z('2026-10-02')]]);
    const pickup = await make(
      Z('2026-10-14'),
      [
        ['Under Verification', Z('2026-10-14', 3)],
        ['Approved', Z('2026-10-15')],
        ['Mark to Release', Z('2026-10-15', 3)],
      ],
      {
        release: {
          claim_code: 'SYN0-SYN0',
          marked_at: Z('2026-10-15', 3),
          released_at: null,
          released_by: null,
          released_to: null,
          pickup: 'Barangay hall',
          method: null,
          expires_at: null,
        },
      },
    );
    const fresh = await make(Z('2026-10-15'), []);
    return { tpl, overdue, pickup, fresh };
  }

  it('ranks safety, then overdue, then pickup, then the oldest open item, with plain-words reasons; cards gain oldest waiting', async () => {
    const { tpl, overdue, pickup } = await dokyu();
    assert.equal((await call('PUT', `/staff/services/${tpl.service_key}/processing-days`, sa, { processing_days_max: 3 })).statusCode, 200);
    // The demo seed's sample incident report (owner, 23 Nov 2026, incident chat) is filed at boot, after the dates this
    // test sets: take it out, as dokyu() takes out the seeded requests, so the synthetic report is the only one waiting.
    for (const c of (await app.deps.store.repo(C.commandCases).find({})).filter((x) => x.ref === 'IR-2026-0001'))
      await app.deps.store.repo(C.commandCases).delete(c.id);
    const f = await commandFixture(app, sa);
    const body = await get('/staff/dashboard', sa);
    const u = body.urgent;
    assert.equal(u.state, 'has_tasks');
    assert.deepEqual(u.sources, { safety: 'available', overdue: 'available', pickup: 'available', oldest_open: 'available' });
    const order = u.candidates.map((c: { category: string }) => c.category);
    const firstOf = (cat: string) => order.indexOf(cat);
    assert.equal(order[0], 'safety');
    assert.ok(
      firstOf('safety') < firstOf('overdue') && firstOf('overdue') < firstOf('pickup') && firstOf('pickup') < firstOf('oldest_open'),
      order.join(),
    );
    assert.deepEqual(
      u.candidates.map((c: { rank: number }) => c.rank),
      u.candidates.map((_: unknown, i: number) => i + 1),
    );
    const top = u.candidates[0];
    assert.equal(top.id, f.bundle.incident.id);
    assert.equal(top.why, 'An emergency report has not been validated yet.');
    const late = u.candidates.find((c: { category: string }) => c.category === 'overdue');
    assert.equal(late.ref, overdue.reference_no);
    assert.equal(late.why, 'This request is past its published processing time of 3 working days.');
    assert.equal(u.candidates.find((c: { category: string }) => c.category === 'pickup').ref, pickup.reference_no);
    assert.equal(
      u.candidates.filter((c: { id: string }) => c.id === overdue.id).length,
      1,
      'an item appears once, under its highest category',
    );
    assert.ok(u.candidates.length <= 10);
    // DB-40 fields equal their lists.
    const k = body.requests.dokyu;
    assert.equal(k.mark_to_release, (await get(`/staff/requests?kind=dokyu&status=${encodeURIComponent('Mark to Release')}`, sa)).total);
    assert.deepEqual([k.overdue.count, k.overdue.oldest.ref], [1, overdue.reference_no]);
    assert.equal(k.oldest_open.ref, overdue.reference_no);
    const card = body.cards.find((c: { tab: string; key: string }) => c.tab === 'dokyu' && c.key === 'mark_to_release');
    assert.equal(card.value, 1);
    assert.equal(card.oldest_waiting_days, k.oldest_mark_to_release.days_waiting);
    assert.equal(card.oldest_waiting_hours, k.oldest_mark_to_release.hours_waiting);
    assert.equal(
      body.cards.find((c: { tab: string; key: string }) => c.tab === 'dokyu' && c.key === 'open').oldest_waiting_days,
      k.oldest_open.days_waiting,
    );
    assert.equal(body.incidents.oldest_unvalidated.id, f.bundle.incident.id);
    assert.equal(body.incidents.newest_unvalidated.id, f.bundle.incident.id);
    // Existing cards are unchanged in shape and value.
    assert.ok(body.cards.every((c: Record<string, unknown>) => 'tab' in c && 'key' in c && 'label' in c && typeof c['value'] === 'number'));
    assert.equal(body.figures, 'live');
    // Reviewed as not actionable, it waits to be closed: no longer a report nobody has validated.
    await f.request('POST', `${f.path}/verify`, {
      client_uuid: randomUUID(),
      expected_version: f.bundle.incident.version,
      triage: { ...f.triage, decision: 'not_actionable', requirements: [] },
    });
    const reviewed = await get('/staff/dashboard', sa);
    assert.equal(reviewed.incidents.oldest_unvalidated, null);
    assert.ok(
      reviewed.urgent.candidates.every((c: { id: string; category: string }) => c.id !== f.bundle.incident.id || c.category !== 'safety'),
    );
  });

  it('a Dokyu-only person never gets an incident; without a target there is no overdue figure; nothing open is the all-clear', async () => {
    const { tpl } = await dokyu();
    await commandFixture(app, sa);
    await call('PUT', '/staff/users/viewer/grants', sa, {
      scope: 'lgu',
      tabs: {
        dashboard: { subs: ['overview'], items: { Overview: ['View'] } },
        dokyu: { subs: ['request-queue'], items: { [tpl.item]: ['View'] } },
      },
    });
    const v = await get('/staff/dashboard', bearer(await signIn(app, staff('viewer'))));
    assert.equal(v.urgent.sources.safety, 'denied');
    assert.equal(v.incidents, null);
    assert.ok(!v.urgent.candidates.some((c: { kind: string }) => c.kind.includes('incident')));
    assert.equal(v.requests.dokyu.overdue.count, null);
    assert.equal(v.requests.dokyu.overdue.reason, 'NO_PUBLISHED_TIME');
    assert.equal(v.requests.dokyu.mark_to_release, null, 'no Release & pickup page: null, not 0');
    assert.ok(!v.cards.some((c: { key: string }) => c.key === 'mark_to_release'));
    assert.ok(v.urgent.candidates.every((c: { category: string }) => c.category === 'oldest_open'));
    // Nothing open: the all-clear state.
    for (const r of await app.deps.store.repo(C.requests).find({})) await app.deps.store.repo(C.requests).delete(r.id);
    const clear = await get('/staff/dashboard', bearer(await signIn(app, staff('viewer'))));
    assert.equal(clear.urgent.state, 'all_clear');
    assert.deepEqual(clear.urgent.candidates, []);
    // A person with no source that feeds the banner: no_sources (the banner is left out).
    await call('PUT', '/staff/users/viewer/grants', sa, {
      scope: 'lgu',
      tabs: { dashboard: { subs: ['overview'], items: { Overview: ['View'] } } },
    });
    const none = await get('/staff/dashboard', bearer(await signIn(app, staff('viewer'))));
    assert.equal(none.urgent.state, 'no_sources');
  });

  it('a barangay-scoped person ranks only their barangay', async () => {
    const { tpl, overdue } = await dokyu();
    const other = tpl.barangay === 'Matanglad' ? 'Tawad' : 'Matanglad';
    const b = (await app.deps.store.repo(C.barangays).findOne({ name: other }))!;
    await app.deps.store.repo(C.requests).update(overdue.id, { barangay: other, barangay_id: b.id });
    // A temporary synthetic grant in this throwaway app: the dashboard and the Dokyu queue, scoped to one barangay.
    await call('PUT', '/staff/users/viewer/grants', sa, {
      scope: [other],
      tabs: {
        dashboard: { subs: ['overview'], items: { Overview: ['View'] } },
        dokyu: { subs: ['request-queue'], items: { [tpl.item]: ['View'] } },
      },
    });
    const t = await get('/staff/dashboard', bearer(await signIn(app, staff('viewer'))));
    assert.deepEqual(
      t.urgent.candidates.map((c: { ref: string }) => c.ref),
      [overdue.reference_no],
    );
    assert.ok(t.urgent.candidates.every((c: { barangay: string }) => c.barangay === other));
  });
});
