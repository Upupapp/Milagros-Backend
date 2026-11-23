/**
 * v1.1.2 patch: Gaston's portal A3 asks (walk-in form access with Process, no-op staff edits, resident info-request and
 * duplicate flags, appeal filter, catalogue expected_version, program window version 0, payments barangay filter) and
 * the coverage fill-ins (payouts filters and paging, pickup and payments paging, reconciliation notes).
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C, type RequestRow } from '../../src/data/collections.ts';
import { subSlug } from '../../src/modules/access/portal/nav.ts';
import { bearer, buildDemoApp, signIn, reopenDokyu } from '../helpers.ts';
import { verifiedCitizen } from '../request-helpers.ts';

type H = Record<string, string>;
const staff = (id: string) => `${id}@milagros-admin.test`;

describe('v1.1.2 (A3 portal)', () => {
  let app: FastifyInstance;
  let sa: H;
  let tawad1: H;
  let mswdo2: H;
  const call = (method: string, url: string, headers: H, payload?: unknown) =>
    app.inject({
      method: method as 'GET',
      url: `/api/v1${url}`,
      headers,
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
  const audits = async (rid: string) => (await app.deps.store.repo(C.auditLog).all({ request_id: rid })).length;

  before(async () => {
    app = await buildDemoApp();
    await reopenDokyu(app);
    sa = bearer(await signIn(app, staff('sa')));
    tawad1 = bearer(await signIn(app, staff('tawad1')));
    mswdo2 = bearer(await signIn(app, staff('mswdo2')));
  });
  after(() => app.close());

  describe('1. walk-in form access with Process', () => {
    it('staff without the catalogue page but with Process on the item load the live form (access walk_in)', async () => {
      // mswdo2: Tulong Applications + Process on Medical AICS, no Programs page.
      const r = await call('GET', '/staff/services/tulong_medical', mswdo2);
      assert.equal(r.statusCode, 200, r.body);
      const s = r.json();
      assert.equal(s.access, 'walk_in');
      assert.equal(s.can_manage, false);
      assert.equal(s.draft, null);
      assert.equal(s.draft_version, null);
      assert.ok(s.live && (s.live as { formSpec: unknown }).formSpec, 'the live form');
      assert.equal(typeof s.version, 'number');
      // tawad1: Request queue + Process on the barangay services, no Services catalogue page.
      const d = await call('GET', '/staff/services/dokyu_indigency', tawad1);
      assert.equal(d.statusCode, 200, d.body);
      assert.equal(d.json().access, 'walk_in');
    });
    it('View alone is still not enough, and the catalogue list stays behind its page', async () => {
      // The Tawad Barangay Treasurer has View (no Process) on Indigency. (mswdo2 had it until portal 7799c6d, BE-12.)
      const tawadtreas = bearer(await signIn(app, staff('tawadtreas')));
      assert.equal((await call('GET', '/staff/services/dokyu_indigency', tawadtreas)).statusCode, 403);
      // No View or Process on Educational AICS: the service stays hidden (404, as before).
      assert.equal((await call('GET', '/staff/services/tulong_educational', mswdo2)).statusCode, 404);
      assert.equal((await call('GET', '/staff/services?kind=tulong', mswdo2)).statusCode, 403);
    });
    it('catalogue staff still get the full record (access catalogue)', async () => {
      const s = (await call('GET', '/staff/services/tulong_medical', sa)).json();
      assert.equal(s.access, 'catalogue');
      assert.equal(s.can_manage, true);
    });
  });

  describe('2. no-change staff edits', () => {
    it('a household member PATCH with no changes is a 200 no-op (no version bump, no audit row)', async () => {
      const a = (await app.deps.store.repo(C.residentAccounts).findOne({ resident_no: 'MM-RES-2024-9101' }))!;
      const h = (await app.deps.store.repo(C.households).findOne({ owner_account_id: a.id }))!;
      const before = (await call('GET', `/staff/households/${h.id}`, sa)).json();
      const m = before.families[0].members[0];
      for (const body of [{}, { full_name: m.fullName ?? m.full_name }, { expected_version: m.version }]) {
        const r = await call(
          'PATCH',
          `/staff/households/${h.id}/members/${m.id}`,
          { ...sa, 'x-request-id': `noop-${Math.random()}` },
          body,
        );
        assert.equal(r.statusCode, 200, r.body);
        const after = r.json();
        assert.equal(after.version, before.version);
        assert.equal(after.families[0].members[0].version, m.version);
      }
      const rid = 'noop-member-audit';
      await call('PATCH', `/staff/households/${h.id}/members/${m.id}`, { ...sa, 'x-request-id': rid }, {});
      assert.equal(await audits(rid), 0);
      // A stale expected_version is still a 409, even when nothing would change.
      const stale = await call('PATCH', `/staff/households/${h.id}/members/${m.id}`, sa, { expected_version: m.version + 5 });
      assert.equal(stale.statusCode, 409);
    });
  });

  describe('3. resident rows and detail: info request and duplicate flags', () => {
    it('rows carry info_requested and has_open_duplicate; the detail has the full objects', async () => {
      const list = (await call('GET', '/staff/residents?barangay=Tawad&limit=200', sa)).json();
      const row = (no: string) => list.items.find((r: { residentNo: string }) => r.residentNo === no);
      assert.equal(row('MM-RES-2024-9103').has_open_duplicate, true);
      assert.equal(row('MM-RES-2024-9101').has_open_duplicate, false);
      assert.equal(row('MM-RES-2024-9102').info_requested, false);
      const detail = (await call('GET', '/staff/residents/MM-RES-2024-9103', sa)).json();
      assert.equal(detail.duplicate_status, 'open');
      assert.ok(detail.duplicate_id);
      assert.equal((await call('GET', `/staff/duplicates/${detail.duplicate_id}`, sa)).statusCode, 200);
      // Ask Danilo (pending) for more information.
      const danilo = (await call('GET', '/staff/residents/MM-RES-2024-9102', sa)).json();
      assert.equal(danilo.info_request, null);
      assert.equal(danilo.duplicate_status, null);
      const dec = await call('POST', `/staff/verification/${danilo.latest_verification_id}/decision`, sa, {
        decision: 'request_info',
        reason: 'Blurry ID photo',
        message: 'Please send a clearer photo of your ID.',
      });
      assert.equal(dec.statusCode, 200, dec.body);
      const after = (await call('GET', '/staff/residents/MM-RES-2024-9102', sa)).json();
      assert.equal(after.info_requested, true);
      assert.equal(after.info_request.reason, 'Blurry ID photo');
      assert.equal(after.info_request.message, 'Please send a clearer photo of your ID.');
      assert.ok(after.info_request.requested_at && after.info_request.requested_by);
      const rows = (await call('GET', '/staff/residents?q=9102', sa)).json();
      assert.equal(rows.items[0].info_requested, true);
      // Same shape as the citizen side.
      const citizen = (await call('GET', '/citizen/verification', bearer(await signIn(app, 'danilo.villanueva@example.com')))).json();
      assert.deepEqual(citizen.info_request, after.info_request);
    });
  });

  describe('4. appeal filter on /staff/requests', () => {
    it('appeal=open|decided|any|none (all statuses unless status is given)', async () => {
      const resident = (await verifiedCitizen(app, { first: 'Appeal', last: 'Filter', mobile: '09171230101', barangay: 'Tawad' }))
        .residentNo;
      for (let i = 0; i < 3; i++) {
        const w = await call('POST', '/staff/requests/walk-in', sa, {
          resident_id: resident,
          service_key: 'dokyu_indigency',
          form_fields: { purpose: ['Medical Assistance', 'Financial Assistance', 'Burial Assistance'][i] },
        });
        assert.equal(w.statusCode, 201, w.body);
      }
      const reqs = (await app.deps.store.repo(C.requests).all({ kind: 'dokyu' })).slice(0, 3);
      assert.equal(reqs.length, 3);
      const appeal = (state: 'open' | 'denied'): RequestRow['appeal'] => ({
        grounds: 'Audit grounds for appeal',
        filed_at: '2026-10-01T00:00:00.000Z',
        state,
        decision: state === 'open' ? null : 'No',
        decided_at: state === 'open' ? null : '2026-10-02T00:00:00.000Z',
        decided_by: state === 'open' ? null : 'X',
        filed_by: 'Citizen',
        rejected_by: 'Y',
        rejected_by_user_id: null,
      });
      await app.deps.store.run(async (tx) => {
        await tx.repo(C.requests).update(reqs[0]!.id, { appeal: appeal('open'), status: 'Under Review' });
        await tx.repo(C.requests).update(reqs[1]!.id, { appeal: appeal('denied'), status: 'Rejected' });
      });
      const ids = async (q: string) =>
        (await call('GET', `/staff/requests?kind=dokyu&limit=200${q}`, sa)).json().items.map((r: { id: string }) => r.id) as string[];
      assert.deepEqual(await ids('&appeal=open'), [reqs[0]!.id]);
      assert.deepEqual(await ids('&appeal=decided'), [reqs[1]!.id]);
      assert.deepEqual((await ids('&appeal=any')).sort(), [reqs[0]!.id, reqs[1]!.id].sort());
      const none = await ids('&appeal=none');
      assert.ok(none.includes(reqs[2]!.id) && !none.includes(reqs[0]!.id) && !none.includes(reqs[1]!.id));
      assert.deepEqual(await ids('&appeal=decided&status=open'), [], 'status still applies when given');
      assert.equal((await call('GET', '/staff/requests?kind=dokyu&appeal=maybe', sa)).statusCode, 400);
    });
  });

  describe('5. catalogue writes take expected_version', () => {
    it('saves, publishes, pauses and deletes only at the version read (409 otherwise; 0 is checked too)', async () => {
      const s0 = (await call('GET', '/staff/services/dokyu_cedula', sa)).json();
      const stale = await call('PUT', '/staff/services/dokyu_cedula/draft', sa, {
        definition: { days: '3 working days' },
        expected_version: s0.version + 1,
      });
      assert.equal(stale.statusCode, 409);
      assert.equal(stale.json().error.code, 'VERSION_CONFLICT');
      assert.equal(
        (await call('PUT', '/staff/services/dokyu_cedula/draft', sa, { definition: { days: '3 working days' }, expected_version: 0 }))
          .statusCode,
        409,
      );
      const s1 = await call('PUT', '/staff/services/dokyu_cedula/draft', sa, {
        definition: { days: '3 working days' },
        expected_version: s0.version,
      });
      assert.equal(s1.statusCode, 200, s1.body);
      assert.ok(s1.json().version > s0.version);
      assert.equal((await call('POST', `/staff/services/dokyu_cedula/publish?expected_version=${s0.version}`, sa)).statusCode, 409);
      const p = await call('POST', `/staff/services/dokyu_cedula/publish?expected_version=${s1.json().version}`, sa);
      assert.equal(p.statusCode, 200, p.body);
      assert.equal((await call('POST', `/staff/services/dokyu_cedula/pause?expected_version=${s1.json().version}`, sa)).statusCode, 409);
      assert.equal((await call('POST', `/staff/services/dokyu_cedula/pause?expected_version=${p.json().version}`, sa)).statusCode, 200);
      // Without expected_version nothing changes (optional, as before).
      assert.equal((await call('POST', '/staff/services/dokyu_cedula/resume', sa)).statusCode, 200);
      // Copy (a new draft), then delete it at its version.
      const copy = (await call('POST', '/staff/services/dokyu_cedula/copy', sa)).json();
      assert.equal((await call('DELETE', `/staff/services/${copy.key}?expected_version=${copy.version + 1}`, sa)).statusCode, 409);
      assert.equal((await call('DELETE', `/staff/services/${copy.key}?expected_version=${copy.version}`, sa)).statusCode, 204);
      // Saving the same draft again is a no-op.
      const live = (await call('GET', '/staff/services/dokyu_cedula', sa)).json();
      const again = await call('PUT', '/staff/services/dokyu_cedula/draft', { ...sa, 'x-request-id': 'noop-draft' }, { definition: {} });
      assert.equal(again.statusCode, 200);
      assert.equal(again.json().version, live.version);
      assert.equal(again.json().draft_version, null);
      assert.equal(await audits('noop-draft'), 0);
    });
  });

  describe('6. program window version 0', () => {
    it('a never-edited program (version 0) is version-checked on its first change', async () => {
      const w0 = (await call('GET', '/staff/programs/tulong_burial/window', sa)).json();
      assert.equal(w0.version, 0);
      const stale = await call('PUT', '/staff/programs/tulong_burial/window', sa, { open: false, reason: 'Budget used up', version: 3 });
      assert.equal(stale.statusCode, 409);
      const first = await call('PUT', '/staff/programs/tulong_burial/window', sa, { open: false, reason: 'Budget used up', version: 0 });
      assert.equal(first.statusCode, 200, first.body);
      assert.ok(first.json().version > 0);
      // Version 0 again is now stale (it used to be skipped).
      const zero = await call('PUT', '/staff/programs/tulong_burial/window', sa, { open: true, version: 0 });
      assert.equal(zero.statusCode, 409);
      assert.equal(zero.json().error.code, 'VERSION_CONFLICT'); // v1.1.4: was STALE
      // expected_version is an alias.
      assert.equal((await call('PUT', '/staff/programs/tulong_burial/window', sa, { open: true, expected_version: 0 })).statusCode, 409);
      assert.equal(
        (await call('PUT', '/staff/programs/tulong_burial/window', sa, { open: true, expected_version: first.json().version })).statusCode,
        200,
      );
      // A no-change edit on a program with no window row creates nothing.
      const before = await app.deps.store.repo(C.programWindows).findOne({ service_key: 'tulong_solo_parent' });
      const noop = await call(
        'PUT',
        '/staff/programs/tulong_solo_parent/window',
        { ...sa, 'x-request-id': 'noop-window' },
        { open: true, version: 0 },
      );
      if (!before && noop.statusCode === 200) {
        assert.equal(noop.json().version, 0);
        assert.equal(await app.deps.store.repo(C.programWindows).findOne({ service_key: 'tulong_solo_parent' }), null);
        assert.equal(await audits('noop-window'), 0);
      }
    });
  });

  describe('7 and coverage: payments, payouts, pickup, reconciliation', () => {
    async function grantMswdo(extra: Record<string, { subs: string[]; items: Record<string, string[]> }>) {
      const p = (await call('GET', '/staff/users/mswdo2', sa)).json().person;
      const r = await call('PUT', '/staff/users/mswdo2/grants', sa, { tabs: { ...p.tabs, ...extra } });
      assert.equal(r.statusCode, 200, r.body);
      mswdo2 = bearer(await signIn(app, staff('mswdo2')));
    }
    it('payments: barangay filter (403 outside scope), opt-in paging', async () => {
      const at = app.deps.clock.now().toISOString();
      const other = { barangay: 'Matanglad' };
      await app.deps.store.run(async (tx) => {
        for (const [ref, barangay] of [
          ['PAY-A3-T', 'Tawad'],
          ['PAY-A3-O', 'Matanglad'],
          ['PAY-A3-B', 'Bacolod'],
        ] as const) {
          const b = (await tx.repo(C.barangays).findOne({ name: barangay }))!;
          await tx.repo(C.payments).insert({
            ref,
            request_id: `req-${ref}`,
            request_ref: `DOK-${ref}`,
            user_id: 'u',
            account_id: 'a',
            barangay,
            barangay_id: b.id,
            item: 'Indigency',
            amount_centavos: 5000,
            currency: 'PHP',
            method: 'Onsite',
            provider: 'counter',
            provider_ref: null,
            checkout_url: null,
            expires_at: null,
            status: 'pending',
            paid_at: null,
            recorded_by_user_id: null,
            refunded_centavos: 0,
            refunds: [],
            reconciliation_id: null,
            events: [{ type: 'created', at, provider_event_id: null }],
          });
        }
      });
      const t = (await call('GET', '/staff/payments?barangay=Tawad', sa)).json();
      assert.ok(t.items.length >= 1 && t.items.every((p: { barangay: string }) => p.barangay === 'Tawad'));
      assert.equal(t.next_cursor, null);
      assert.equal(t.total, t.items.length);
      const page = (await call('GET', '/staff/payments?limit=1', sa)).json();
      assert.equal(page.items.length, 1);
      assert.ok(page.next_cursor);
      const page2 = (await call('GET', `/staff/payments?limit=1&cursor=${page.next_cursor}`, sa)).json();
      assert.notEqual(page2.items[0].id, page.items[0].id);
      assert.equal((await call('GET', '/staff/payments?barangay=Nowhere', sa)).statusCode, 400);
      await grantMswdo({ payments: { subs: [subSlug('Transactions')], items: { Transactions: ['View'] } } });
      assert.equal((await call('GET', '/staff/payments?barangay=Tawad', mswdo2)).statusCode, 200);
      const out = await call('GET', `/staff/payments?barangay=${encodeURIComponent(other.barangay)}`, mswdo2);
      assert.equal(out.statusCode, 403);
      assert.equal(out.json().error.code, 'OUT_OF_SCOPE');
    });
    it('payouts: barangay (scope-checked), q and opt-in paging; pickup: opt-in paging', async () => {
      const all = (await call('GET', '/staff/payouts', sa)).json();
      assert.equal(all.next_cursor, null);
      assert.equal(all.total, all.items.length);
      if (all.items.length) {
        const b = all.items[0].barangay as string;
        const f = (await call('GET', `/staff/payouts?barangay=${encodeURIComponent(b)}`, sa)).json();
        assert.ok(f.items.every((x: { barangay: string }) => x.barangay === b));
        const q = (await call('GET', `/staff/payouts?q=${encodeURIComponent(all.items[0].reference_no)}`, sa)).json();
        assert.equal(q.items[0].request_id, all.items[0].request_id);
        const p1 = (await call('GET', '/staff/payouts?limit=1', sa)).json();
        assert.equal(p1.items.length, 1);
        assert.equal(p1.next_cursor === null, all.items.length === 1);
      }
      await grantMswdo({
        tulong: {
          subs: [subSlug('Applications'), subSlug('Windows & eligibility'), subSlug('Payouts')],
          items: { 'Medical AICS': ['View', 'Process', 'Approve', 'Release'], 'Burial AICS': ['View', 'Process', 'Approve'] },
        },
      });
      assert.equal((await call('GET', '/staff/payouts?barangay=Tawad', mswdo2)).statusCode, 200);
      assert.equal((await call('GET', '/staff/payouts?barangay=Matanglad', mswdo2)).json().error.code, 'OUT_OF_SCOPE');
      const pk = (await call('GET', '/staff/pickup?kind=dokyu&status=all', sa)).json();
      assert.equal(pk.next_cursor, null);
      if (pk.items.length > 1) {
        const a = (await call('GET', '/staff/pickup?kind=dokyu&status=all&limit=1', sa)).json();
        assert.equal(a.items.length, 1);
        const b2 = (await call('GET', `/staff/pickup?kind=dokyu&status=all&limit=1&cursor=${a.next_cursor}`, sa)).json();
        assert.notEqual(b2.items[0].id, a.items[0].id);
      }
    });
    it('reconciliation: record what an unmatched payment was (reconciled days only; same text is a no-op)', async () => {
      await app.deps.store.run((tx) =>
        tx.repo(C.reconciliations).insert({
          date: '2019-11-30',
          by_user_id: 'u',
          by: 'Test',
          totals: [],
          matched: 0,
          discrepancies: [{ provider_ref: 'prov-a3', payment_ref: null, kind: 'missing_here', ours: null, theirs: 1000 }],
        }),
      );
      assert.equal(
        (
          await call('POST', '/staff/reconciliation/notes', sa, { date: '2019-11-29', provider_ref: 'prov-a3', note: 'Unknown payment' })
        ).json().error.code,
        'NOT_RECONCILED',
      );
      assert.equal(
        (await call('POST', '/staff/reconciliation/notes', sa, { date: '2019-11-30', provider_ref: 'nope', note: 'Unknown payment' }))
          .statusCode,
        404,
      );
      assert.equal(
        (await call('POST', '/staff/reconciliation/notes', sa, { date: '2019-11-30', note: 'Unknown payment' })).statusCode,
        400,
      );
      const r = await call('POST', '/staff/reconciliation/notes', sa, {
        date: '2019-11-30',
        provider_ref: 'prov-a3',
        note: 'Paid twice at the counter; refunded',
      });
      assert.equal(r.statusCode, 200, r.body);
      assert.equal(r.json().reconciled !== null, true);
      const again = await call(
        'POST',
        '/staff/reconciliation/notes',
        { ...sa, 'x-request-id': 'noop-note' },
        { date: '2019-11-30', provider_ref: 'prov-a3', note: 'Paid twice at the counter; refunded' },
      );
      assert.equal(again.statusCode, 200);
      assert.equal(await audits('noop-note'), 0);
      const row = await app.deps.store.repo(C.reconciliations).findOne({ date: '2019-11-30' });
      assert.equal(row!.notes![0]!.note, 'Paid twice at the counter; refunded');
      assert.equal(
        (
          await call('POST', '/staff/reconciliation/notes', tawad1, {
            date: '2019-11-30',
            provider_ref: 'prov-a3',
            note: 'Not mine to say',
          })
        ).statusCode,
        403,
      );
    });
  });
});
