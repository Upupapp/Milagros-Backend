// Staff notices (owner, 27 Nov 2026): each staff person's own system notices (the portal bell's System view), the
// events that write them, idempotency per event and the 90-day retention.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { LocalSandboxAlertTransport } from '../../src/adapters/alerts/local-sandbox.ts';
import { C, type StaffNoticeRow } from '../../src/data/collections.ts';
import { loadPerson } from '../../src/modules/access/service.ts';
import { canReadDisasters } from '../../src/modules/disasters/access.ts';
import { recordFailedBroadcastChunk, sendBroadcast } from '../../src/modules/notifications/service.ts';
import { runExport } from '../../src/modules/reports/service.ts';
import { retentionSweep } from '../../src/modules/retention/sweep.ts';
import { noticeAccessChanged, notifyStaff, type StaffNotice } from '../../src/modules/staff-notices/service.ts';
import type { AlertTransport } from '../../src/ports/alerts.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import type { CollectionSpec, Row } from '../../src/ports/repository.ts';
import { alertFixture } from '../alert-fixtures.ts';
import { NICANOR, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

const MINUTE = 60_000;
const DAY = 86_400_000;
const ROW_KEYS = ['category', 'created_at', 'detail', 'id', 'level', 'link', 'link_label', 'read_at', 'title'];
const COUNT_KEYS = ['access', 'advisories', 'exports', 'imports', 'requests', 'sakuna', 'system'];

/** Helpers shared by every app below. */
function kit(app: FastifyInstance) {
  const store = app.deps.store;
  const userId = async (personId: string) => (await store.repo(C.staffProfiles).findOne({ person_id: personId }))!.user_id;
  const noticesOf = async (personId: string) => store.repo(C.staffNotices).find({ where: { user_id: await userId(personId) } });
  const write = async (personId: string, n: StaffNotice) => store.run(async (tx) => notifyStaff(tx, [await userId(personId)], n));
  /** Runs a request with its own request id and counts the audit rows it left. */
  const withAudit = async (method: string, url: string, headers: H, payload?: unknown) => {
    const rid = `sn-${randomUUID()}`;
    const res = await app.inject({
      method: method as 'POST',
      url: '/api/v1' + url,
      headers: { ...headers, 'x-request-id': rid },
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
    return { res, audits: (await store.repo(C.auditLog).all({ request_id: rid })).length };
  };
  return { store, userId, noticesOf, write, withAudit };
}

describe('staff notices: the routes', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let k: ReturnType<typeof kit>;
  const clock = new ManualClock('2026-11-27T01:00:00.000Z');
  let sa: H, mswdo2: H, mdrrmo1: H, citizen: H;
  const ids: string[] = [];

  before(async () => {
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    k = kit(app);
    sa = bearer(await signIn(app, staff('sa')));
    mswdo2 = bearer(await signIn(app, staff('mswdo2')));
    mdrrmo1 = bearer(await signIn(app, staff('mdrrmo1')));
    citizen = bearer(await signIn(app, NICANOR));
    // Five notices for MSWDO Staff 2, a minute apart (oldest first), and one for MDRRMO Staff 1.
    const five: StaffNotice[] = [
      {
        category: 'imports',
        level: 'warning',
        title: 'Import IMP-2026-0004 finished',
        detail: '118 rows saved · 2 need fixing',
        link: '/residents/imports/x',
        link_label: 'Open the import',
        key: 't:1',
      },
      { category: 'exports', level: 'success', title: 'Residents export is ready', detail: '3 rows · CSV', key: 't:2' },
      { category: 'access', level: 'info', title: 'Your access changed', detail: 'Changed by Super Admin.', key: 't:3' },
      { category: 'sakuna', level: 'info', title: 'Disaster started: Sample typhoon', key: 't:4' },
      { category: 'system', level: 'info', title: 'Planned maintenance', detail: 'Saturday evening (sample)', key: 't:5' },
    ];
    for (const n of five) {
      clock.advance(MINUTE);
      await k.write('mswdo2', n);
    }
    await k.write('mdrrmo1', { category: 'system', level: 'info', title: 'For MDRRMO Staff 1 only', key: 't:6' });
    const mine = await k.noticesOf('mswdo2');
    ids.push(...mine.sort((a, b) => b.created_at.localeCompare(a.created_at)).map((n) => n.id));
  });
  after(() => app.close());

  it('lists only my own notices, newest first, in the contract shape, with unread counts per category', async () => {
    const r = await call('GET', '/staff/notices', mswdo2);
    assert.equal(r.statusCode, 200, r.body);
    const body = r.json();
    assert.deepEqual(
      body.items.map((n: { id: string }) => n.id),
      ids,
      'newest first, nobody else’s',
    );
    assert.deepEqual(Object.keys(body.items[0]).sort(), ROW_KEYS);
    assert.deepEqual(Object.keys(body.counts).sort(), COUNT_KEYS);
    assert.deepEqual(body.counts, { imports: 1, exports: 1, advisories: 0, access: 1, sakuna: 1, requests: 0, system: 1 });
    assert.equal(body.unread, 5);
    assert.equal(body.next_cursor, null);
    const imp = body.items.find((n: { category: string }) => n.category === 'imports');
    assert.deepEqual(
      [imp.level, imp.title, imp.detail, imp.link, imp.link_label, imp.read_at],
      ['warning', 'Import IMP-2026-0004 finished', '118 rows saved · 2 need fixing', '/residents/imports/x', 'Open the import', null],
    );
    const exp = body.items.find((n: { category: string }) => n.category === 'exports');
    assert.deepEqual([exp.link, exp.link_label], [null, null], 'no link, no label');
    const other = (await call('GET', '/staff/notices', mdrrmo1)).json();
    assert.deepEqual(
      other.items.map((n: { title: string }) => n.title),
      ['For MDRRMO Staff 1 only'],
    );
    assert.equal((await call('GET', '/staff/notices', sa)).json().items.length, 0, 'the Super Admin sees only their own too');
    assert.equal((await call('GET', '/staff/notices', citizen)).statusCode, 403);
    assert.equal((await call('GET', '/staff/notices')).statusCode, 401);
  });

  it('filters by category, unread, words and time; the counts ignore the category and the words', async () => {
    const all = (await call('GET', '/staff/notices', mswdo2)).json();
    const cat = (await call('GET', '/staff/notices?category=imports', mswdo2)).json();
    assert.deepEqual(
      cat.items.map((n: { category: string }) => n.category),
      ['imports'],
    );
    assert.deepEqual(cat.counts, all.counts);
    assert.equal(cat.unread, 5);
    const words = (await call('GET', '/staff/notices?q=NEED%20FIXING', mswdo2)).json();
    assert.deepEqual(
      words.items.map((n: { title: string }) => n.title),
      ['Import IMP-2026-0004 finished'],
      'any case, title or detail',
    );
    assert.deepEqual(words.counts, all.counts);
    assert.equal((await call('GET', '/staff/notices?q=nothing-like-this', mswdo2)).json().items.length, 0);
    const third = all.items[2].created_at as string;
    const since = (await call('GET', `/staff/notices?since=${encodeURIComponent(third)}`, mswdo2)).json();
    assert.deepEqual(
      since.items.map((n: { id: string }) => n.id),
      ids.slice(0, 3),
      'at or after the time',
    );
    assert.equal((await call('GET', '/staff/notices?category=nope', mswdo2)).statusCode, 400);
    assert.equal((await call('GET', '/staff/notices?since=yesterday', mswdo2)).statusCode, 400);
    assert.equal((await call('GET', '/staff/notices?limit=101', mswdo2)).statusCode, 400);
    assert.equal((await call('GET', '/staff/notices?limit=0', mswdo2)).statusCode, 400);
  });

  it('pages newest first with an opaque cursor; a cursor it did not issue is 400 INVALID_CURSOR', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    const sizes: number[] = [];
    do {
      const url: string = `/staff/notices?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const page = (await call('GET', url, mswdo2)).json();
      sizes.push(page.items.length);
      seen.push(...page.items.map((n: { id: string }) => n.id));
      cursor = page.next_cursor;
    } while (cursor);
    assert.deepEqual(sizes, [2, 2, 1]);
    assert.deepEqual(seen, ids);
    const filtered = (await call('GET', '/staff/notices?limit=1&q=a', mswdo2)).json();
    assert.equal(filtered.items.length, 1);
    assert.ok(filtered.next_cursor, 'a search pages too');
    const bad = await call('GET', '/staff/notices?cursor=bm9wZQ', mswdo2);
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.json().error.code, 'INVALID_CURSOR');
  });

  it('marks one read (idempotent, not audited); someone else’s is 404 NOT_FOUND', async () => {
    const id = ids[4]!;
    const theirs = await call('POST', `/staff/notices/${id}/read`, mdrrmo1);
    assert.equal(theirs.statusCode, 404);
    assert.equal(theirs.json().error.code, 'NOT_FOUND');
    assert.equal((await call('POST', `/staff/notices/${randomUUID()}/read`, mswdo2)).statusCode, 404);
    const first = await k.withAudit('POST', `/staff/notices/${id}/read`, mswdo2);
    assert.equal(first.res.statusCode, 200, first.res.body);
    assert.equal(first.audits, 0, 'a read marker leaves no audit row');
    const notice = first.res.json().notice;
    assert.equal(notice.id, id);
    assert.equal(notice.read_at, clock.now().toISOString());
    clock.advance(MINUTE);
    const again = (await call('POST', `/staff/notices/${id}/read`, mswdo2)).json().notice;
    assert.equal(again.read_at, notice.read_at, 'the first read time stays');
    const list = (await call('GET', '/staff/notices', mswdo2)).json();
    assert.equal(list.unread, 4);
    assert.equal(list.counts.imports, 0);
    const unread = (await call('GET', '/staff/notices?unread=true', mswdo2)).json();
    assert.deepEqual(
      unread.items.map((n: { id: string }) => n.id),
      ids.slice(0, 4),
    );
  });

  it('marks all read, one category or every one, and says how many', async () => {
    const one = await k.withAudit('POST', '/staff/notices/read-all', mswdo2, { category: 'access' });
    assert.equal(one.res.statusCode, 200, one.res.body);
    assert.deepEqual(one.res.json(), { updated: 1 });
    assert.equal(one.audits, 0);
    assert.deepEqual((await call('POST', '/staff/notices/read-all', mswdo2, { category: 'access' })).json(), { updated: 0 });
    assert.equal((await call('POST', '/staff/notices/read-all', mswdo2, { category: 'nope' })).statusCode, 400);
    const rest = await app.inject({ method: 'POST', url: '/api/v1/staff/notices/read-all', headers: mswdo2 });
    assert.equal(rest.statusCode, 200, rest.body);
    assert.deepEqual(rest.json(), { updated: 3 }, 'no body: every category');
    const list = (await call('GET', '/staff/notices', mswdo2)).json();
    assert.equal(list.unread, 0);
    assert.deepEqual(list.counts, { imports: 0, exports: 0, advisories: 0, access: 0, sakuna: 0, requests: 0, system: 0 });
    assert.equal((await call('GET', '/staff/notices', mdrrmo1)).json().unread, 1, 'nobody else’s');
  });

  it('announce: Super Admin only (403 FORBIDDEN otherwise); one system notice per active staff person, once', async () => {
    const body = {
      title: 'Planned maintenance on Saturday',
      detail: 'The portal is off from 8 to 9 PM (sample).',
      link: '/dashboard/overview',
      link_label: 'Open the dashboard',
      client_uuid: randomUUID(),
    };
    const refused = await call('POST', '/staff/notices/announce', mswdo2, body);
    assert.equal(refused.statusCode, 403);
    assert.equal(refused.json().error.code, 'FORBIDDEN');
    const viewing = await call('POST', '/staff/notices/announce', { ...sa, 'x-view-as': 'mswdo2' }, body);
    assert.equal(viewing.statusCode, 403, 'not while viewing as someone');
    assert.equal(viewing.json().error.code, 'VIEW_AS_READ_ONLY');
    for (const bad of [
      { ...body, link: 'https://example.com/x' },
      { ...body, link: '//example.com/x' },
      { ...body, link: undefined },
      { ...body, title: '' },
    ])
      assert.equal((await call('POST', '/staff/notices/announce', sa, bad)).statusCode, 400, JSON.stringify(bad));
    // A turned-off account gets nothing.
    assert.equal((await call('PATCH', '/staff/users/tawad1', sa, { disabled: true })).statusCode, 200);
    const profiles = await k.store.repo(C.staffProfiles).all();
    const users = await k.store.repo(C.users).find({ in: { id: profiles.map((p) => p.user_id) } });
    const active = users.filter((u) => !u.disabled_at).map((u) => u.id);
    const first = await k.withAudit('POST', '/staff/notices/announce', sa, body);
    assert.equal(first.res.statusCode, 200, first.res.body);
    assert.deepEqual(first.res.json(), { sent: active.length });
    assert.equal(first.audits, 1);
    const written = (await k.store.repo(C.staffNotices).find({ where: { category: 'system' } })).filter((n) => n.title === body.title);
    assert.deepEqual(written.map((n) => n.user_id).sort(), [...active].sort(), 'every active staff person, the Super Admin included');
    assert.ok(!written.some((n) => n.user_id === users.find((u) => u.disabled_at)!.id));
    assert.deepEqual(
      [written[0]!.level, written[0]!.detail, written[0]!.link, written[0]!.link_label],
      ['info', body.detail, body.link, body.link_label],
    );
    const again = await k.withAudit('POST', '/staff/notices/announce', sa, body);
    assert.deepEqual(again.res.json(), { sent: active.length }, 'the same announcement again');
    assert.equal(again.audits, 0);
    assert.equal(
      (await k.store.repo(C.staffNotices).find({ where: { category: 'system' } })).filter((n) => n.title === body.title).length,
      active.length,
      'nobody gets it twice',
    );
    const plain = await call('POST', '/staff/notices/announce', sa, { title: 'Short note' });
    assert.deepEqual(plain.json(), { sent: active.length });
    const note = (await call('GET', '/staff/notices?category=system&q=short%20note', mswdo2)).json().items[0];
    assert.deepEqual([note.detail, note.link, note.link_label], ['', null, null]);
  });
});

describe('staff notices: what writes them', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let k: ReturnType<typeof kit>;
  const clock = new ManualClock('2026-11-27T01:00:00.000Z');
  let sa: H;

  before(async () => {
    app = await buildDemoApp({}, { clock });
    const raw = caller(app);
    // A second passes before each request, so the notices of one test sort by when they were written.
    call = (...args) => {
      clock.advance(1000);
      return raw(...args);
    };
    k = kit(app);
    sa = bearer(await signIn(app, staff('sa')));
  });
  after(() => app.close());
  const of = async (personId: string, category: StaffNoticeRow['category']) =>
    (await k.noticesOf(personId)).filter((n) => n.category === category).sort((a, b) => a.created_at.localeCompare(b.created_at));

  it('access: the person whose grants, role or offices someone else changed hears what and by whom; never the actor', async () => {
    const g = await call('PUT', '/staff/users/mswdo2/grants', sa, {
      tabs: { residents: { subs: ['resident-registry'], items: { 'Resident registry': ['View'] } } },
    });
    assert.equal(g.statusCode, 200, g.body);
    let mine = await of('mswdo2', 'access');
    assert.equal(mine.length, 1);
    assert.deepEqual([mine[0]!.title, mine[0]!.level, mine[0]!.link], ['Your access changed', 'info', null]);
    // By the names in the menu and in its order; at most three, then how many more.
    assert.equal(
      mine[0]!.detail,
      'You can no longer open Dashboard › Overview, Dashboard › My work queue, Residents › Households and 2 more. Changed by Super Admin.',
    );
    // The same grants again change nothing: no second notice.
    await call('PUT', '/staff/users/mswdo2/grants', sa, {
      tabs: { residents: { subs: ['resident-registry'], items: { 'Resident registry': ['View'] } } },
    });
    assert.equal((await of('mswdo2', 'access')).length, 1);
    const scope = await call('PUT', '/staff/users/mswdo2/grants', sa, {
      scope: ['Tawad'],
      tabs: { residents: { subs: ['resident-registry'], items: { 'Resident registry': ['View'] } } },
    });
    assert.equal(scope.statusCode, 200, scope.body);
    mine = await of('mswdo2', 'access');
    assert.equal(mine.length, 2);
    assert.equal(mine[1]!.detail, 'Barangays: Tawad. Changed by Super Admin.');
    const role = await call('POST', '/staff/users/mswdo2/apply-role', sa, { role_key: 'auditor' });
    assert.equal(role.statusCode, 200, role.body);
    mine = await of('mswdo2', 'access');
    assert.equal(mine[2]!.detail, 'Your role is now View-only auditor. It replaces what you could do before. Changed by Super Admin.');
    const title = await call('PATCH', '/staff/users/mswdo2', sa, { role_title: 'MSWDO staff' });
    assert.equal(title.statusCode, 200, title.body);
    assert.equal((await of('mswdo2', 'access'))[3]!.detail, 'Your role is now called MSWDO staff. Changed by Super Admin.');
    await call('PATCH', '/staff/users/mswdo2', sa, { name: 'MSWDO Staff 2' });
    assert.equal((await of('mswdo2', 'access')).length, 4, 'a name alone is not an access change');

    // Content Editor 1 holds no office assignment: each one the Super Admin gives names the offices.
    const office = (await k.store.repo(C.offices).findOne({ key: 'mdrrmo' }))!;
    const versionOf = async <T extends Row & { person_id: string }>(spec: CollectionSpec<T>, personId: string) =>
      (await k.store.repo(spec).findOne({ person_id: personId } as Partial<T>))?.version ?? 0;
    const assign = async <T extends Row & { person_id: string }>(path: string, spec: CollectionSpec<T>) => {
      const r = await call('PUT', `/staff/${path}/editor1`, sa, {
        expected_version: await versionOf(spec, 'editor1'),
        office_ids: [office.id],
      });
      assert.equal(r.statusCode, 200, r.body);
    };
    await assign('damage-office-access', C.damageAccess);
    await assign('command-office-access', C.commandAccess);
    await assign('alert-office-access', C.alertAccess);
    await assign('report-office-access', C.reportAccess);
    assert.deepEqual(
      (await of('editor1', 'access')).map((n) => n.detail),
      ['Damage & needs', 'Incident reports', 'Advisories & alerts', 'Reports'].map(
        (area) => `Offices for ${area}: ${office.name}. Changed by Super Admin.`,
      ),
    );
    // The same offices again: nothing changed, no second notice.
    await assign('damage-office-access', C.damageAccess);
    assert.equal((await of('editor1', 'access')).length, 4);
    const profile = (await k.store.repo(C.staffProfiles).findOne({ person_id: 'editor1' }))!;
    const evac = await call('PUT', `/staff/evacuation-office-access/${profile.id}`, sa, {
      expected_version: await versionOf(C.evacuationAccess, 'editor1'),
      office_ids: [office.id],
      receiving_centre_ids: [],
    });
    assert.equal(evac.statusCode, 200, evac.body);
    assert.equal((await of('editor1', 'access'))[4]!.detail, `Offices for Evacuees: ${office.name}. Changed by Super Admin.`);
    // The Super Admin may hold an evacuation scope; giving it to oneself writes no notice.
    const own = (await k.store.repo(C.staffProfiles).findOne({ person_id: 'sa' }))!;
    const self = await call('PUT', `/staff/evacuation-office-access/${own.id}`, sa, {
      expected_version: await versionOf(C.evacuationAccess, 'sa'),
      office_ids: [office.id],
      receiving_centre_ids: [],
    });
    assert.equal(self.statusCode, 200, self.body);
    assert.equal((await of('sa', 'access')).length, 0, 'no notice for changing your own access');
    const saId = await k.userId('sa');
    assert.equal(
      await k.store.run((tx) =>
        noticeAccessChanged(tx, { user_id: saId, by: { user_id: saId, role: 'Super Admin' }, what: 'X.', key: 'k' }),
      ),
      0,
    );
  });

  it('access: relief scope, contact scope and relief intake assignments made by the Super Admin tell the person', async () => {
    const office = (await k.store.repo(C.offices).findOne({ key: 'mdrrmo' }))!;
    const profile = (await k.store.repo(C.staffProfiles).findOne({ person_id: 'tawad1' }))!;
    const relief = await call('PUT', `/staff/relief-access/${profile.id}`, sa, {
      expected_version: (await k.store.repo(C.reliefAccess).findOne({ person_id: 'tawad1' }))?.version ?? 0,
      office_ids: [office.id],
      warehouse_ids: [],
    });
    assert.equal(relief.statusCode, 200, relief.body);
    const coordination = await call('PUT', '/staff/coordination-access/tawad1', sa, {
      expected_version: (await k.store.repo(C.directoryAccess).findOne({ person_id: 'tawad1' }))?.version ?? 0,
      lgu: true,
      office_ids: [],
      barangay_ids: [],
      event_ids: [],
      centre_ids: [],
    });
    assert.equal(coordination.statusCode, 200, coordination.body);
    const grants = await call('PUT', '/staff/users/tawad1/grants', sa, {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['relief-and-logistics'], items: { 'Relief & logistics': ['View', 'Approve relief'] } } },
    });
    assert.equal(grants.statusCode, 200, grants.body);
    const intake = await call('PUT', '/staff/relief-intake-assignments/tawad1', sa, {
      contract: 'S07-INTAKE-ASSIGNMENTS-1',
      client_uuid: randomUUID(),
      attempt_id: randomUUID(),
      expected_version:
        (await k.store.repo(C.reliefIntakeAssignments).findOne({ person_id: 'tawad1', scope_key: 'overall' }))?.version ?? 0,
      scope: { kind: 'tulong_overall' },
      active: true,
    });
    assert.equal(intake.statusCode, 200, intake.body);
    const details = (await of('tawad1', 'access')).map((n) => n.detail);
    assert.equal(details.length, 4, details.join(' | '));
    assert.equal(details[0], `Offices for Relief & logistics: ${office.name}. Changed by Super Admin.`);
    assert.equal(details[1], 'Emergency contacts: the whole LGU. Changed by Super Admin.');
    assert.match(
      details[2]!,
      /^You can now open Sakuna › Relief & logistics\. You can no longer open Dashboard › Overview, Dashboard › My work queue, Residents › Resident registry and \d+ more\. Barangays: the whole LGU\. Changed by Super Admin\.$/,
    );
    assert.equal(details[3], 'Relief reviews: all programs added. Changed by Super Admin.');
    assert.equal((await of('sa', 'access')).length, 0);
  });

  it('access: the notice says what changed by the names of the pages (B13, P27); a first role takes nothing away (N29)', async () => {
    const made = await call('POST', '/staff/users', sa, { name: 'Sample Clerk 1', email: 'clerk1@milagros-admin.test' });
    assert.equal(made.statusCode, 201, made.body);
    const id = made.json().person.id as string;
    const last = async () => (await of(id, 'access')).at(-1)!.detail.replace(/ Changed by Super Admin\.$/, '');
    const given = await call('POST', `/staff/users/${id}/apply-role`, sa, { role_key: 'mswdo-staff' });
    assert.equal(given.statusCode, 200, given.body);
    assert.equal(await last(), 'Your role is MSWDO staff.');

    const tabs = given.json().person.tabs;
    const save = async (change: object) => {
      Object.assign(tabs, structuredClone(change));
      const r = await call('PUT', `/staff/users/${id}/grants`, sa, { tabs });
      assert.equal(r.statusCode, 200, r.body);
      return last();
    };
    assert.equal(
      await save({ payments: { subs: ['transactions'], items: { Transactions: ['View'] } } }),
      'You can now open Payments › Transactions.',
    );
    assert.equal(
      await save({ payments: { subs: ['transactions'], items: { Transactions: ['View', 'Refund'] } } }),
      'What you can do changed on Transactions.',
    );
    assert.equal(
      await save({
        payments: { subs: ['reconciliation'], items: { Reconciliation: ['View'] } },
        notifications: {
          subs: ['broadcasts', 'templates', 'delivery-log'],
          items: { Broadcasts: ['View'], Templates: ['View'], 'Delivery log': ['View'] },
        },
      }),
      'You can now open Payments › Reconciliation, Notifications › Broadcasts, Notifications › Templates and 1 more. You can no longer open Payments › Transactions.',
    );
    assert.equal(
      await save({ sakuna: { subs: ['centre-readiness'], items: { 'Centre readiness': ['View'] } } }),
      'You can now open Sakuna › Center readiness.',
    );
    assert.equal(
      await save({ sakuna: { subs: ['centre-readiness'], items: { 'Centre readiness': ['View', 'View readiness private'] } } }),
      'What you can do changed on Center readiness.',
    );

    const offices = (await k.store.repo(C.offices).find({ limit: 2 })).map((o) => o.id);
    const barangay = (await k.store.repo(C.barangays).findOne({ name: 'Tawad' }))!;
    const contacts = async (body: object) => {
      const r = await call('PUT', `/staff/coordination-access/${id}`, sa, {
        expected_version: (await k.store.repo(C.directoryAccess).findOne({ person_id: id }))?.version ?? 0,
        lgu: false,
        office_ids: [],
        barangay_ids: [],
        event_ids: [],
        centre_ids: [],
        ...body,
      });
      assert.equal(r.statusCode, 200, r.body);
      return last();
    };
    assert.equal(await contacts({ office_ids: offices, barangay_ids: [barangay.id] }), 'Emergency contacts: 2 offices, 1 barangay.');
    // A look at what they see leaves no line in the audit log.
    const lines = await k.store.repo(C.auditLog).count();
    assert.equal((await call('GET', `/staff/coordination-access/${id}`, sa)).json().scope.office_ids.length, 2);
    assert.equal(await k.store.repo(C.auditLog).count(), lines);
  });

  it('imports: finished and undone tell the person who ran it, with the counts and a link; once each', async () => {
    // Only the Super Admin imports residents in the sample roles: the auditor is given the action for this test.
    const g = await call('PUT', '/staff/users/viewer/grants', sa, {
      tabs: { residents: { subs: ['resident-registry'], items: { 'Resident registry': ['View', 'Import residents'] } } },
    });
    assert.equal(g.statusCode, 200, g.body);
    const viewer = bearer(await signIn(app, staff('viewer')));
    const s = await call('POST', '/staff/imports', viewer, {
      client_uuid: randomUUID(),
      kind: 'residents',
      filename: 'sample-registry.csv',
      columns: ['Last', 'First', 'Born', 'Barangay'],
      mapping: { fields: { last_name: 0, first_name: 1, birthdate: 2, barangay: 3 } },
    });
    assert.equal(s.statusCode, 201, s.body);
    const imp = s.json();
    const rows = await call('POST', `/staff/imports/${imp.id}/rows`, viewer, {
      rows: [
        { row_no: 2, values: ['Noticeson', 'Ana', '1980-01-02', 'Tawad'] },
        { row_no: 3, values: ['Noticeson', '', '1981-03-04', 'Tawad'] },
      ],
    });
    assert.equal(rows.statusCode, 200, rows.body);
    assert.equal((await of('viewer', 'imports')).length, 0, 'nothing until it finishes');
    const fin = await call('POST', `/staff/imports/${imp.id}/finish`, viewer, {});
    assert.equal(fin.statusCode, 200, fin.body);
    assert.deepEqual(fin.json().counts, { created: 1, linked: 0, duplicate: 0, failed: 1, skipped: 0 });
    let mine = await of('viewer', 'imports');
    assert.equal(mine.length, 1);
    assert.deepEqual(
      [mine[0]!.title, mine[0]!.level, mine[0]!.detail, mine[0]!.link, mine[0]!.link_label],
      [`Import ${imp.ref} finished`, 'warning', '1 row saved · 1 needs fixing', `/residents/imports/${imp.id}`, 'Open the import'],
    );
    assert.equal((await call('POST', `/staff/imports/${imp.id}/finish`, viewer, {})).statusCode, 200);
    assert.equal((await of('viewer', 'imports')).length, 1, 'finishing again writes nothing');
    const undo = await call('POST', `/staff/imports/${imp.id}/undo`, sa, { reason: 'Wrong file for this test' });
    assert.equal(undo.statusCode, 200, undo.body);
    mine = await of('viewer', 'imports');
    assert.equal(mine.length, 2);
    assert.deepEqual(
      [mine[1]!.title, mine[1]!.level, mine[1]!.detail, mine[1]!.link],
      [`Import ${imp.ref} was undone`, 'info', '1 record removed · Undone by Super Admin', `/residents/imports/${imp.id}`],
    );
    assert.equal((await of('sa', 'imports')).length, 0, 'the one who undid it is not told');
  });

  it('exports: a background export tells its requester it is ready; a retried job writes once', async () => {
    const before = (await of('sa', 'exports')).length;
    const exp = await call('POST', '/staff/exports', sa, { dataset: 'incidents' });
    assert.equal(exp.statusCode, 202, exp.body);
    assert.equal((await of('sa', 'exports')).length, before, 'not before the file exists');
    await app.deps.background.drain();
    const row = (await k.store.repo(C.staffExports).require(exp.json().id))!;
    assert.equal(row.status, 'Ready');
    let mine = await of('sa', 'exports');
    assert.equal(mine.length, before + 1);
    const n = mine.at(-1)!;
    assert.deepEqual(
      [n.title, n.level, n.detail, n.link, n.link_label],
      [
        'Incident reports export is ready',
        'success',
        `${row.rows} ${row.rows === 1 ? 'row' : 'rows'} · CSV, kept for 7 days`,
        '/dashboard/reports-and-exports',
        'Open Reports & exports',
      ],
    );
    // The job runs again for the same export (a retry after a lost acknowledgement): still one notice.
    await k.store.repo(C.staffExports).update(row.id, { status: 'Queued' });
    await runExport(app.deps, row.id);
    mine = await of('sa', 'exports');
    assert.equal(mine.length, before + 1);
  });

  it('broadcasts: a scheduled one sent, and one that could not reach everyone, tell the sender once', async () => {
    const later = new Date(clock.now().getTime() + 2 * 3600_000).toISOString();
    const scheduled = await call('POST', '/staff/broadcasts', sa, {
      title: 'Sample water interruption',
      body: 'No water in Matanglad this afternoon (sample).',
      audience_barangays: ['Matanglad'],
      scheduled_at: later,
    });
    assert.equal(scheduled.statusCode, 201, scheduled.body);
    await app.deps.background.drain();
    assert.equal((await of('sa', 'advisories')).length, 0, 'not before it is sent');
    clock.advance(2 * 3600_000 + MINUTE);
    await app.deps.background.drain();
    const b = (await k.store.repo(C.broadcasts).require(scheduled.json().id))!;
    assert.equal(b.status, 'Sent');
    let mine = await of('sa', 'advisories');
    assert.equal(mine.length, 1);
    assert.deepEqual(
      [mine[0]!.title, mine[0]!.level, mine[0]!.link, mine[0]!.link_label],
      ['Scheduled broadcast sent', 'success', '/notifications/broadcasts', 'Open broadcasts'],
    );
    assert.equal(
      mine[0]!.detail,
      `“Sample water interruption” · ${b.recipients} ${b.recipients === 1 ? 'resident' : 'residents'} notified`,
    );
    // Sent straight away and all delivered: the sender watched it go, so no notice.
    const now = await call('POST', '/staff/broadcasts', sa, { title: 'Sample notice now', body: 'Sample text for everyone.' });
    assert.equal(now.statusCode, 201, now.body);
    await app.deps.background.drain();
    assert.equal((await of('sa', 'advisories')).length, 1);
    // A chunk that failed for good: the sender hears how many could not be reached (the job's last attempt, twice).
    const failing = await call('POST', '/staff/broadcasts', sa, {
      title: 'Sample road closure',
      body: 'The road is closed (sample).',
      audience_barangays: ['Matanglad'],
    });
    const id = failing.json().id as string;
    await sendBroadcast(app.deps, id);
    const split = (await k.store.repo(C.broadcasts).require(id))!;
    assert.equal(split.chunks_total, 1);
    await recordFailedBroadcastChunk(app.deps, id, ['r1', 'r2']);
    await recordFailedBroadcastChunk(app.deps, id, ['r1', 'r2']);
    await app.deps.background.drain();
    mine = await of('sa', 'advisories');
    assert.equal(mine.length, 2, 'once');
    assert.deepEqual(
      [mine[1]!.title, mine[1]!.level, mine[1]!.detail, mine[1]!.link, mine[1]!.link_label],
      [
        'Broadcast sent: 2 could not be delivered',
        'warning',
        '“Sample road closure” · 0 residents notified · 2 could not be delivered',
        '/notifications/delivery-log',
        'Open the delivery log',
      ],
    );
  });

  it('sakuna: a disaster started tells everyone who can open Sakuna › Disasters, except the starter; once', async () => {
    const body = {
      client_uuid: randomUUID(),
      name: 'Sample typhoon for notices',
      hazard: 'typhoon',
      level: 'signal_2',
      state: 'active',
      started_on: '2026-11-26',
    };
    const r = await call('POST', '/staff/disasters', sa, body);
    assert.equal(r.statusCode, 201, r.body);
    assert.equal((await call('POST', '/staff/disasters', sa, body)).statusCode, 201, 'the same request again');
    const d = r.json();
    const rows = (await k.store.repo(C.staffNotices).find({ where: { category: 'sakuna' } })).filter(
      (n) => n.link === `/sakuna/disasters/${d.id}`,
    );
    const expected: string[] = [];
    const notExpected: string[] = [];
    for (const p of await k.store.repo(C.staffProfiles).all()) {
      const user = (await k.store.repo(C.users).require(p.user_id))!;
      const reads = canReadDisasters(await loadPerson(k.store, p));
      (reads && p.person_id !== 'sa' && !user.disabled_at ? expected : notExpected).push(p.user_id);
    }
    assert.ok(expected.length > 0 && notExpected.length > 1, 'some staff open Disasters and some do not');
    assert.deepEqual(rows.map((n) => n.user_id).sort(), expected.sort(), 'each reader once; not the starter, not the others');
    assert.deepEqual(
      [rows[0]!.title, rows[0]!.level, rows[0]!.detail, rows[0]!.link_label],
      ['Disaster started: Sample typhoon for notices', 'info', 'Started 26 Nov 2026 · recorded by Super Admin', 'Open the disaster'],
    );
  });

  it('sakuna: a disaster event recorded from Damage & needs tells the same readers', async () => {
    const r = await call('POST', '/staff/damage-events', sa, {
      client_uuid: randomUUID(),
      name: 'Sample flood for notices',
      started_on: '2026-11-25',
      source: 'Sample source',
    });
    assert.equal(r.statusCode, 201, r.body);
    const rows = (await k.store.repo(C.staffNotices).find({ where: { category: 'sakuna' } })).filter(
      (n) => n.link === `/sakuna/disasters/${r.json().id}`,
    );
    assert.ok(rows.length > 0);
    const saId = await k.userId('sa');
    assert.ok(!rows.some((n) => n.user_id === saId), 'not the one who recorded it');
    assert.equal(rows[0]!.title, 'Disaster started: Sample flood for notices');
    const disasterReaders = (await k.store.repo(C.staffNotices).find({ where: { category: 'sakuna' } }))
      .filter((n) => n.title === 'Disaster started: Sample typhoon for notices')
      .map((n) => n.user_id)
      .sort();
    assert.deepEqual(rows.map((n) => n.user_id).sort(), disasterReaders);
  });

  it('every write is idempotent per event, and a notice links only to a portal path', async () => {
    const id = await k.userId('mdrrmo1');
    const n: StaffNotice = { category: 'system', level: 'info', title: 'Once', key: 'idem:1' };
    assert.equal(await k.store.run((tx) => notifyStaff(tx, [id, id], n)), 1);
    assert.equal(await k.store.run((tx) => notifyStaff(tx, [id], { ...n, title: 'Twice?' })), 0);
    assert.equal((await k.store.repo(C.staffNotices).find({ where: { user_id: id, dedupe_key: 'idem:1' } })).length, 1);
    for (const link of ['https://example.com', '//example.com', 'residents', 'javascript:alert(1)', '/a b'])
      await assert.rejects(
        k.store.run((tx) => notifyStaff(tx, [id], { ...n, key: 'idem:' + link, link })),
        /in-portal path/,
      );
  });
});

describe('staff notices: advisory deliveries that fail', () => {
  let app: FastifyInstance;
  let sa: H;
  beforeEach(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-11-27T01:00:00.000Z') });
    sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
  });
  afterEach(() => app.close());

  it('tells the sender how many could not be delivered, once per send; a retry that goes through adds nothing', async () => {
    class PartialSandbox extends LocalSandboxAlertTransport {
      fail = true;
      override async send(input: Parameters<AlertTransport['send']>[0]): ReturnType<AlertTransport['send']> {
        if (input.channel === 'sms' && this.fail)
          return { state: 'failed', provider_ref: null, error: 'Synthetic rejection before acceptance', retry_safe: true };
        return super.send(input);
      }
    }
    const transport = new PartialSandbox(Buffer.alloc(32, 72));
    app.deps.alertTransport = transport;
    const f = await alertFixture(app, sa, 'Published');
    await f.request('POST', '/devices', { push_token: 'notice-device-' + randomUUID(), platform: 'web' }, f.citizen, 201);
    const queued = await f.request('POST', f.path + '/send', {
      client_uuid: randomUUID(),
      expected_version: f.bundle.advisory.version,
      channels: ['push', 'sms'],
    });
    assert.equal(queued.deliveries.length, 2);
    const k = kit(app);
    const mine = async () => (await k.noticesOf('sa')).filter((n) => n.category === 'advisories');
    await app.deps.background.drain();
    let notes = await mine();
    assert.equal(notes.length, 1);
    assert.deepEqual(
      [notes[0]!.title, notes[0]!.level, notes[0]!.detail, notes[0]!.link, notes[0]!.link_label],
      [
        '1 message could not be delivered',
        'warning',
        '“Synthetic advisory exercise” · 1 of 2 went through. Check the attempts and retry the safe ones.',
        `/sakuna/advisories-and-alerts/review/${f.bundle.advisory.id}`,
        'Open the advisory',
      ],
    );
    const failed = (await k.store.repo(C.alertDeliveries).find({ where: { advisory_id: f.bundle.advisory.id } })).find(
      (d) => d.state === 'failed',
    )!;
    transport.fail = false;
    await f.request('POST', f.path + '/retry', {
      client_uuid: randomUUID(),
      expected_version: queued.advisory_version,
      channels: ['sms'],
      delivery_ids: [failed.id],
    });
    await app.deps.background.drain();
    notes = await mine();
    assert.equal(notes.length, 1, 'the retry went through: nothing new');
    assert.equal((await k.noticesOf('mdrrmo1')).length, 0, 'only the sender');
  });
});

describe('staff notices: retention', () => {
  it('the retention sweep removes notices older than 90 days and keeps the rest, whatever the Settings rules', async () => {
    const clock = new ManualClock('2026-08-01T01:00:00.000Z');
    const app = await buildDemoApp({}, { clock });
    try {
      const k = kit(app);
      for (let i = 0; i < 3; i++) await k.write('mswdo2', { category: 'system', level: 'info', title: `Old ${i}`, key: `old:${i}` });
      clock.advance(60 * DAY);
      await k.write('mswdo2', { category: 'system', level: 'info', title: 'Newer', key: 'new:1' });
      clock.advance(30 * DAY);
      const inside = await retentionSweep(app.deps);
      assert.equal(inside.staff_notices_removed, 0, '90 days exactly are still kept');
      clock.advance(DAY);
      const r = await retentionSweep(app.deps, { batch: 2 });
      assert.equal(r.staff_notices_removed, 3);
      assert.deepEqual(
        (await k.noticesOf('mswdo2')).map((n) => n.title),
        ['Newer'],
      );
      assert.deepEqual(r.deleted, {}, 'no Settings rule was needed or touched');
      assert.equal((await retentionSweep(app.deps)).staff_notices_removed, 0);
      const sa = bearer(await signIn(app, staff('sa')));
      const last = (await caller(app)('GET', '/staff/settings/retention', sa)).json().last_sweep;
      assert.equal(last.staff_notices_removed, 0);
    } finally {
      await app.close();
    }
  });
});
