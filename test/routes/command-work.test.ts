import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';
import { commandFixture } from '../command-fixtures.ts';

type Card = { tab: string; key: string; value: number };
type Item = {
  kind: string;
  id: string;
  ref: string;
  title: string;
  who: string | null;
  barangay: string | null;
  status: string;
  since: string;
  action: string;
  link: string;
};

// Phase 1 task 2: app-submitted incidents are command cases; the dashboard and work queue show them to staff who may
// view Command & response, scoped like GET /staff/command-incidents, without touching the legacy incident cards/items.
describe('command cases in the staff dashboard and work queue', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  beforeEach(async () => {
    app = await buildDemoApp();
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
  });
  afterEach(() => app.close());

  const cards = async (h: H) => {
    const r = await call('GET', '/staff/dashboard', h);
    assert.equal(r.statusCode, 200, r.body);
    return r.json().cards as Card[];
  };
  const card = (cs: Card[], key: string) => cs.find((c) => c.tab === 'sakuna' && c.key === key)?.value;
  const queue = async (h: H) => {
    const r = await call('GET', '/staff/work-queue', h);
    assert.equal(r.statusCode, 200, r.body);
    return r.json() as { total: number; counts: Record<string, number>; items: Item[] };
  };
  /** Gives viewer (no Command & response by default) the dashboard plus the given command actions, keeping other tabs. */
  async function viewerWith(actions: string[] | null, officeIds: string[] | null) {
    const cur = (await call('GET', '/staff/users/viewer', sa)).json().person;
    const tabs = {
      ...cur.tabs,
      dashboard: { subs: ['overview', 'my-work-queue'], items: { Overview: ['View'], 'My work queue': ['View'] } },
      sakuna: actions ? { subs: ['command-and-response'], items: { 'Command & response': actions } } : cur.tabs.sakuna,
    };
    assert.equal((await call('PUT', '/staff/users/viewer/grants', sa, { scope: 'lgu', tabs })).statusCode, 200);
    if (officeIds) {
      const old = await app.deps.store.repo(C.commandAccess).findOne({ person_id: 'viewer' });
      assert.equal(
        (await call('PUT', '/staff/command-office-access/viewer', sa, { expected_version: old?.version ?? 0, office_ids: officeIds }))
          .statusCode,
        200,
      );
    }
    return bearer(await signIn(app, staff('viewer')));
  }

  it('lists a received app report for the Super Admin with the command case id and portal route', async () => {
    const before = await cards(sa);
    const f = await commandFixture(app, sa);
    const after = await cards(sa);
    assert.equal(card(after, 'command_received'), (card(before, 'command_received') ?? 0) + 1);
    assert.equal(card(after, 'command_active'), (card(before, 'command_active') ?? 0) + 1);
    assert.equal(card(after, 'new_incidents'), card(before, 'new_incidents'), 'legacy incident cards are unchanged');
    const q = await queue(sa);
    const mine = q.items.filter((i) => i.id === f.own.id);
    assert.deepEqual(mine, [
      {
        kind: 'command_incident',
        id: f.own.id,
        ref: f.bundle.incident.ref,
        title: 'Synthetic response exercise',
        who: f.bundle.incident.reporter,
        barangay: f.bundle.incident.barangay,
        status: 'received',
        since: f.bundle.incident.updated_at,
        action: 'Verify',
        link: `/sakuna/command-and-response/incident/${f.own.id}`,
        waiting_for: 'staff',
      },
    ]);
    assert.equal(q.counts['command_incident'], q.items.filter((i) => i.kind === 'command_incident').length);
    assert.ok(!q.items.some((i) => i.kind === 'incident' && i.id === f.own.id), 'not also listed as a legacy incident');
  });

  it('"New command reports" counts only received cases nobody has triaged; triaged ones stay active', async () => {
    const counts = async () => {
      const cs = await cards(sa);
      return { received: card(cs, 'command_received') ?? 0, active: card(cs, 'command_active') ?? 0 };
    };
    const start = await counts();
    const fresh = await commandFixture(app, sa);
    const duplicate = await commandFixture(app, sa);
    const notActionable = await commandFixture(app, sa);
    const moreInfo = await commandFixture(app, sa);
    assert.deepEqual(await counts(), { received: start.received + 4, active: start.active + 4 });
    for (const [f, decision] of [
      [duplicate, 'duplicate'],
      [notActionable, 'not_actionable'],
      [moreInfo, 'needs_information'],
    ] as const) {
      const triage = { ...f.triage, decision, requirements: [], duplicate_of: decision === 'duplicate' ? fresh.own.id : null };
      const saved = await f.request('POST', `${f.path}/verify`, {
        client_uuid: randomUUID(),
        expected_version: f.bundle.incident.version,
        triage,
      });
      assert.equal(saved.incident.phase, 'received', `${decision} keeps the case in received`);
    }
    // Only the untriaged report is new; the three triaged ones still wait on staff (active).
    assert.deepEqual(await counts(), { received: start.received + 1, active: start.active + 4 });
    assert.equal((await queue(sa)).items.find((i) => i.id === fresh.own.id)?.action, 'Verify');
  });

  it('names the next action per phase and drops closed cases', async () => {
    const action = async (id: string) => (await queue(sa)).items.find((i) => i.id === id)?.action;
    const validated = await commandFixture(app, sa, 'validated');
    assert.equal(await action(validated.own.id), 'Dispatch');
    const responding = await commandFixture(app, sa, 'responding');
    assert.equal(await action(responding.own.id), 'Respond');
    const review = await commandFixture(app, sa, 'closure_review');
    assert.equal(await action(review.own.id), 'Close');
    const before = card(await cards(sa), 'command_active');
    const closed = await commandFixture(app, sa, 'closed');
    assert.equal(await action(closed.own.id), undefined);
    assert.equal(card(await cards(sa), 'command_active'), before, 'a closed case is not active');
    // A not-actionable triage waits on a closure proposal (Respond), not on another triage.
    const na = await commandFixture(app, sa);
    await na.request('POST', `${na.path}/verify`, {
      client_uuid: randomUUID(),
      expected_version: na.bundle.incident.version,
      triage: { ...na.triage, decision: 'not_actionable', requirements: [] },
    });
    assert.equal(await action(na.own.id), 'Respond');
  });

  it('shows nothing to staff without Command & response, and respects actions and office assignment', async () => {
    const f = await commandFixture(app, sa);
    // Default Sakuna grant: no role has Command & response, so no command cards or items.
    let viewer = await viewerWith(null, null);
    assert.equal(card(await cards(viewer), 'command_received'), undefined);
    assert.ok(!(await queue(viewer)).items.some((i) => i.kind === 'command_incident'));
    // View without an office assignment: cards appear but count nothing; no items.
    viewer = await viewerWith(['View'], null);
    assert.equal(card(await cards(viewer), 'command_received'), 0);
    // View with the office: counted, but View alone is nothing to act on.
    viewer = await viewerWith(['View'], [f.office.id]);
    assert.ok((card(await cards(viewer), 'command_received') ?? 0) >= 1);
    assert.ok(!(await queue(viewer)).items.some((i) => i.kind === 'command_incident'));
    // Verify with the office: the received case waits on them; once validated it waits on Dispatch, which they lack.
    viewer = await viewerWith(['View', 'Verify'], [f.office.id]);
    assert.ok((await queue(viewer)).items.some((i) => i.id === f.own.id && i.action === 'Verify'));
    await f.request('POST', `${f.path}/verify`, {
      client_uuid: randomUUID(),
      expected_version: f.bundle.incident.version,
      triage: f.triage,
    });
    assert.ok(!(await queue(viewer)).items.some((i) => i.id === f.own.id));
  });
});
