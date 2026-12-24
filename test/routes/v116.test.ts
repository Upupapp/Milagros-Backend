/**
 * v1.1.6: counter payments are a cashier function (Treasurer roles + Super Admin); expected_version on branding;
 * GET /staff/roles/:key; delivery log cursor paging; progress on the broadcast create reply.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { ROLES } from '../../src/modules/access/portal/roles.ts';
import { assertCashierFor, CASHIER_ROLE_KEYS, isCashier } from '../../src/modules/payments/cashier.ts';
import { SERVER_DEMO_STAFF } from '../../src/seed/demo-staff.ts';
import { bearer, buildDemoApp, signIn, reopenDokyu } from '../helpers.ts';
import { caller, type H, staff, uploadAs, verifiedCitizen, withRequiredFiles } from '../request-helpers.ts';

const ID = 'One (1) valid government-issued ID';
const CERT = 'dokyu_barangay_certification';

describe('v1.1.6', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  let treasurer: H;
  let tawadTreasurer: H;
  let tawad1: H;
  let mswdo2: H;
  let viewer: H;
  let ben: Awaited<ReturnType<typeof verifiedCitizen>>;

  before(async () => {
    app = await buildDemoApp();
    await reopenDokyu(app);
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    treasurer = bearer(await signIn(app, staff('treasurer1')));
    tawadTreasurer = bearer(await signIn(app, staff('tawadtreas')));
    tawad1 = bearer(await signIn(app, staff('tawad1')));
    mswdo2 = bearer(await signIn(app, staff('mswdo2')));
    viewer = bearer(await signIn(app, staff('viewer')));
    ben = await verifiedCitizen(app, { first: 'Benito', last: 'Cajes', mobile: '09171236001', barangay: 'Tawad' });
  });
  after(() => app.close());

  const code = (r: { json: () => { error?: { code: string } } }) => r.json().error?.code;
  const file = async (h: H, body: Record<string, unknown>) => {
    const r = await call('POST', '/citizen/requests', h, await withRequiredFiles(app, h, { client_uuid: randomUUID(), ...body }));
    assert.equal(r.statusCode, 201, r.body);
    return r.json() as { id: string };
  };
  const onsiteCert = async () =>
    file(ben.h, {
      service_key: CERT,
      form_fields: { purpose: 'For a scholarship application' },
      payment_method: 'Onsite',
      attachments: [{ requirement: ID, file_id: await uploadAs(app, ben.h) }],
    });
  const onsiteRpt = async () =>
    file(ben.h, {
      service_key: 'dokyu_rpt',
      payment_method: 'Onsite',
      attachments: await Promise.all(
        ['Latest Tax Declaration', 'Official Receipt of last RPT payment', ID].map(async (requirement) => ({
          requirement,
          file_id: await uploadAs(app, ben.h),
        })),
      ),
    });
  const pendingOf = async (requestId: string) =>
    (await app.deps.store.repo(C.payments).all({ request_id: requestId })).find((p) => p.status === 'pending')!;

  describe('1. counter payments are a cashier function', () => {
    it('the cashier roles are the vendored Treasurer roles; the demo has a municipal and a barangay Treasurer', async () => {
      assert.deepEqual(
        [...CASHIER_ROLE_KEYS].sort(),
        ROLES.filter((r) => /Treasurer/.test(r.title) || /Treasurer/.test(r.office))
          .map((r) => r.key)
          .sort(),
      );
      assert.deepEqual(
        SERVER_DEMO_STAFF.map((p) => [p.id, p.roleKey]),
        [
          ['treasurer1', 'treasurer'],
          ['tawadtreas', 'barangay-treasurer'],
          ['mcr1', 'civil-registrar-staff'],
          ['mcr-head', 'civil-registrar'],
          ['mio1', 'information'],
          ['miostaff1', 'information-staff'],
          ['mpdc1', 'mpdc'],
        ],
      ); // BE-12: + Civil Registrar staff (and its head, 25 Dec 2026); BE-13: + Information office; Sakuna step 7: + MPDC head
      const dev = (await app.inject({ method: 'GET', url: '/api/v1/dev/users' })).json();
      assert.ok(['treasurer1', 'tawadtreas'].every((id) => dev.staff.some((s: { person_id: string }) => s.person_id === id)));
      const methods = (await app.inject({ method: 'GET', url: '/api/v1/auth/methods' })).json();
      assert.ok(
        methods.dev_accounts.items.some(
          (i: { identifier: string; role: string }) => i.identifier === staff('treasurer1') && /Treasurer/.test(i.role),
        ),
      );
    });

    it('record and mark-paid: Treasurer roles and the Super Admin only; others 403 CASHIER_ROLE_REQUIRED', async () => {
      // Barangay fee in Tawad.
      const cert = await onsiteCert();
      for (const h of [tawad1, mswdo2, viewer]) {
        assert.equal(code(await call('POST', `/staff/requests/${cert.id}/payment`, h, { method: 'Onsite' })), 'CASHIER_ROLE_REQUIRED');
      }
      assert.equal(code(await call('POST', `/staff/payments/${(await pendingOf(cert.id)).id}/mark-paid`, tawad1)), 'CASHIER_ROLE_REQUIRED');
      const ok = await call('POST', `/staff/payments/${(await pendingOf(cert.id)).id}/mark-paid`, tawadTreasurer);
      assert.equal(ok.statusCode, 200, ok.body);
      assert.equal(ok.json().status, 'paid');
      assert.equal(ok.json().recorded_by_user_id !== null, true);

      // Municipal fee: the Barangay Treasurer may not take it (paid at the municipal Treasurer's Office); the municipal
      // Treasurer records it. Recording needs no Dokyu item grant: the Treasurer takes every fee in scope.
      const rpt = await onsiteRpt();
      assert.equal(code(await call('POST', `/staff/requests/${rpt.id}/payment`, tawadTreasurer, { method: 'Onsite' })), 'WRONG_LEVEL');
      const rec = await call('POST', `/staff/requests/${rpt.id}/payment`, treasurer, { method: 'Onsite' });
      assert.equal(rec.statusCode, 200, rec.body);
      assert.equal(rec.json().request.receipt.type, 'onsite');
      // The municipal Treasurer (LGU-wide) can also take a barangay fee; the Super Admin anything.
      const cert2 = await onsiteCert();
      assert.equal((await call('POST', `/staff/requests/${cert2.id}/payment`, treasurer, { method: 'Onsite' })).statusCode, 200);
      const cert3 = await onsiteCert();
      assert.equal((await call('POST', `/staff/requests/${cert3.id}/payment`, sa, { method: 'Onsite' })).statusCode, 200);
    });

    it('a Barangay Treasurer is limited to their barangays', async () => {
      const other = await verifiedCitizen(app, { first: 'Carmela', last: 'Dizon', mobile: '09171236002', barangay: 'Bacolod' });
      const r = await file(other.h, {
        service_key: CERT,
        form_fields: { purpose: 'For a scholarship application' },
        payment_method: 'Onsite',
        attachments: [{ requirement: ID, file_id: await uploadAs(app, other.h) }],
      });
      assert.equal(code(await call('POST', `/staff/requests/${r.id}/payment`, tawadTreasurer, { method: 'Onsite' })), 'OUT_OF_SCOPE');
    });

    it('walk-ins: anyone with Process files them; only a cashier takes pay_now', async () => {
      const body = { resident_id: ben.residentNo, service_key: CERT, form_fields: { purpose: 'Employment requirement' }, received: [ID] };
      const unpaid = await call('POST', '/staff/requests/walk-in', tawad1, body);
      assert.equal(unpaid.statusCode, 201, unpaid.body);
      assert.equal(unpaid.json().paid, false);
      assert.equal(code(await call('POST', '/staff/requests/walk-in', tawad1, { ...body, pay_now: 'Onsite' })), 'CASHIER_ROLE_REQUIRED');
      const paid = await call('POST', '/staff/requests/walk-in', sa, { ...body, pay_now: 'Onsite' });
      assert.equal(paid.json().paid, true);
      // The Treasurer then records the secretary's walk-in.
      assert.equal(
        (await call('POST', `/staff/requests/${unpaid.json().id}/payment`, tawadTreasurer, { method: 'Onsite' })).statusCode,
        200,
      );
    });

    it('refunds need Refund and a cashier role; reconciliation and payouts are unchanged', async () => {
      const cert = await onsiteCert();
      const pay = (await call('POST', `/staff/payments/${(await pendingOf(cert.id)).id}/mark-paid`, treasurer)).json();
      assert.equal(
        code(await call('POST', `/staff/payments/${pay.id}/refund`, tawadTreasurer, { reason: 'Filed by mistake' })),
        'MISSING_ACTION',
        'no Refund action',
      );
      assert.equal(code(await call('POST', `/staff/payments/${pay.id}/refund`, viewer, { reason: 'Filed by mistake' })), 'MISSING_ACTION');
      const ref = await call('POST', `/staff/payments/${pay.id}/refund`, treasurer, { reason: 'Filed by mistake', amount_centavos: 1000 });
      assert.equal(ref.statusCode, 200, ref.body);
      // A Refund grant alone (custom access, no Treasurer role) is not enough.
      const accountantWithRefund = {
        id: 'x',
        name: 'x',
        role: 'Accountant',
        roleKey: 'accountant',
        superAdmin: false,
        scope: 'lgu' as const,
        tabs: { payments: { subs: ['transactions'], items: { Transactions: ['View', 'Refund'] } } },
      };
      assert.equal(isCashier(accountantWithRefund), false);
      assert.throws(
        () => assertCashierFor(accountantWithRefund, { handled_by: 'barangay', barangay: 'Tawad' }),
        (e: { code?: string }) => e.code === 'CASHIER_ROLE_REQUIRED',
      );
      assert.equal(isCashier({ ...accountantWithRefund, roleKey: undefined, superAdmin: true }), true);
    });
  });
  describe('2. expected_version on office hours and branding', () => {
    const conflict = (
      r: { statusCode: number; json: () => { error?: { code: string; details?: Record<string, unknown> } } },
      expected: number,
    ) => {
      assert.equal(r.statusCode, 409);
      assert.equal(code(r), 'VERSION_CONFLICT');
      assert.equal(r.json().error?.details?.['expected'], expected);
    };
    it('office hours already had it (v1.1.5): week version on GET, PUT checks it and returns the new one', async () => {
      const week = (await call('GET', '/staff/directory/hours/five_day', sa)).json();
      const days = week.days.map((d: { day: string; open: string | null; close: string | null }) => ({
        day: d.day,
        open: d.open,
        close: d.close,
      }));
      days[5] = { day: 'Saturday', open: '08:00', close: '12:00' };
      conflict(await call('PUT', '/staff/directory/hours/five_day', sa, { days, expected_version: week.version + 1 }), week.version + 1);
      const put = await call('PUT', '/staff/directory/hours/five_day', sa, { days, expected_version: week.version });
      assert.equal(put.statusCode, 200, put.body);
      assert.ok(put.json().version > week.version);
    });
    it('branding: version on GET and PUT; stale (0 included) is 409; a no-op keeps it; omitted still works', async () => {
      const b = (await call('GET', '/staff/settings/branding', sa)).json();
      assert.equal(typeof b.version, 'number');
      conflict(await call('PUT', '/staff/settings/branding', sa, { brand_line: 'Stale', expected_version: b.version + 1 }), b.version + 1);
      if (b.version !== 0) conflict(await call('PUT', '/staff/settings/branding', sa, { brand_line: 'Zero', expected_version: 0 }), 0);
      const put = await call('PUT', '/staff/settings/branding', sa, { brand_line: 'Bayan ng Milagros', expected_version: b.version });
      assert.equal(put.statusCode, 200, put.body);
      assert.deepEqual({ l: put.json().brand_line, v: put.json().version }, { l: 'Bayan ng Milagros', v: b.version + 1 });
      const same = await call('PUT', '/staff/settings/branding', sa, { brand_line: 'Bayan ng Milagros', expected_version: b.version + 1 });
      assert.equal(same.json().version, b.version + 1, 'no-op');
      conflict(await call('PUT', '/staff/settings/branding', sa, { brand_line: 'Again', expected_version: b.version }), b.version);
      assert.equal(
        (await call('PUT', '/staff/settings/branding', sa, { brand_line: 'Munisipalidad ng Milagros, Masbate' })).statusCode,
        200,
      );
      assert.equal((await call('GET', '/app-content', ben.h)).statusCode, 200, 'app content still serves branding');
    });
  });
  describe('3. GET /staff/roles/:key', () => {
    it('one role, same shape and access as the list; 404 unknown; 403 without the Roles sub', async () => {
      const list = (await call('GET', '/staff/roles', sa)).json().items as Array<{ key: string }>;
      const one = await call('GET', '/staff/roles/treasurer', sa);
      assert.equal(one.statusCode, 200, one.body);
      assert.deepEqual(
        one.json(),
        list.find((r) => r.key === 'treasurer'),
      );
      assert.ok(one.json().holders.includes('treasurer1'));
      assert.equal(code(await call('GET', '/staff/roles/no-such-role', sa)), 'NOT_FOUND');
      const denied = await call('GET', '/staff/roles/treasurer', tawad1);
      assert.equal(denied.statusCode, 403);
      assert.equal((await call('GET', '/staff/roles', tawad1)).statusCode, 403, 'same as the list');
    });
  });
  describe('4. delivery log cursor paging', () => {
    it('limit + cursor walk every row once, newest first, ties on the same timestamp included; defaults unchanged', async () => {
      const clock = new ManualClock('2026-10-04T03:00:00.000Z');
      const app2 = await buildDemoApp({}, { clock });
      await reopenDokyu(app2);
      try {
        const c2 = caller(app2);
        const sa2 = bearer(await signIn(app2, staff('sa')));
        const bid = `bc-v116-${randomUUID()}`;
        // 7 rows on one timestamp, then 6 more one second apart (synthetic).
        await app2.deps.store.run(async (tx) => {
          for (let i = 0; i < 13; i++) {
            if (i >= 7) clock.advance(1000);
            await tx.repo(C.deliveryLog).insert({
              notification_id: null,
              user_id: null,
              device_id: null,
              transport: 'push',
              to: null,
              status: i % 3 ? 'sent' : 'failed',
              error: null,
              payload: null,
              provider: 'mock',
              broadcast_id: bid,
              barangay: 'Tawad',
            });
          }
        });
        const all = (await c2('GET', `/staff/delivery-log?broadcast_id=${bid}`, sa2)).json();
        assert.equal(all.items.length, 13, 'default limit 100 covers it');
        assert.equal(all.next_cursor, null);
        assert.deepEqual(all.summary, { sent: 8, failed: 5, no_device: 0, muted: 0, paused: 0 });
        const seen: string[] = [];
        let cursor: string | null = null;
        let pages = 0;
        do {
          const res = await c2('GET', `/staff/delivery-log?broadcast_id=${bid}&limit=3${cursor ? `&cursor=${cursor}` : ''}`, sa2);
          assert.equal(res.statusCode, 200, res.body);
          const page = res.json();
          assert.ok(page.items.length <= 3);
          assert.deepEqual(page.summary, all.summary, 'summary counts every matching row');
          seen.push(...page.items.map((x: { id: string }) => x.id));
          cursor = page.next_cursor;
          pages++;
        } while (cursor && pages < 10);
        assert.deepEqual(
          seen,
          all.items.map((x: { id: string }) => x.id),
          'same order, no gaps or repeats',
        );
        assert.equal(pages, 5);
        // New rows arriving meanwhile do not shift a later page.
        const first = (await c2('GET', `/staff/delivery-log?broadcast_id=${bid}&limit=5`, sa2)).json();
        clock.advance(1000);
        await app2.deps.store.repo(C.deliveryLog).insert({
          notification_id: null,
          user_id: null,
          device_id: null,
          transport: 'push',
          to: null,
          status: 'sent',
          error: null,
          payload: null,
          provider: 'mock',
          broadcast_id: bid,
          barangay: 'Tawad',
        });
        const second = (await c2('GET', `/staff/delivery-log?broadcast_id=${bid}&limit=5&cursor=${first.next_cursor}`, sa2)).json();
        assert.deepEqual(
          second.items.map((x: { id: string }) => x.id),
          seen.slice(5, 10),
        );
        assert.equal(
          code(await c2('GET', `/staff/delivery-log?cursor=${Buffer.from('nope').toString('base64url')}`, sa2)),
          'INVALID_CURSOR',
        );
      } finally {
        await app2.close();
      }
    });
  });
  describe('5. progress on the broadcast create reply', () => {
    it('create (now or scheduled) and cancel replies carry progress in the GET /staff/broadcasts/:id shape', async () => {
      const keys = ['status', 'total', 'sent', 'skipped', 'failed', 'pending', 'chunks_total', 'chunks_done', 'chunks_failed', 'percent'];
      const now = await call('POST', '/staff/broadcasts', sa, {
        title: 'Now',
        body: 'Synthetic send-now test.',
        audience_barangays: ['Tawad'],
      });
      assert.equal(now.statusCode, 201, now.body);
      assert.deepEqual(Object.keys(now.json().progress), keys);
      assert.equal(now.json().progress.status, 'queued');
      const detail = (await call('GET', `/staff/broadcasts/${now.json().id}`, sa)).json();
      assert.deepEqual(Object.keys(detail.progress), keys);
      const later = (
        await call('POST', '/staff/broadcasts', sa, {
          title: 'Later',
          body: 'Synthetic scheduled test.',
          audience_barangays: ['Tawad'],
          scheduled_at: new Date(app.deps.clock.now().getTime() + 3600_000).toISOString(),
        })
      ).json();
      assert.deepEqual(later.progress, (await call('GET', `/staff/broadcasts/${later.id}`, sa)).json().progress);
      const cancelled = (await call('POST', `/staff/broadcasts/${later.id}/cancel`, sa)).json();
      assert.equal(cancelled.progress.status, 'cancelled');
    });
  });
});
