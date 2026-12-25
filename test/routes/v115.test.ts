/**
 * v1.1.5: Rhowel's M3 mobile asks plus the request-transition conflict code. Transition VERSION_CONFLICT (legacy STALE),
 * assessed fee on citizen requests, absolute checkout_url, Onsite receipted only at the counter, ERPAT published,
 * optional verification-respond message with a photo, and dev accounts on GET /auth/methods (never in production).
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.ts';
import { parseConfig } from '../../src/config/env.ts';
import { C } from '../../src/data/collections.ts';
import { roleByKey } from '../../src/modules/access/portal/roles.ts';
import { seedCatalog } from '../../src/modules/catalog/service.ts';
import { bearer, buildDemoApp, buildTestApp, PERLITA, signIn, reopenDokyu } from '../helpers.ts';
import { caller, type H, staff, uploadAs, verifiedCitizen, withRequiredFiles } from '../request-helpers.ts';

const ID = 'One (1) valid government-issued ID';
const CERT = 'dokyu_barangay_certification';

describe('v1.1.5 (M3)', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  let tawad1: H;
  let ben: Awaited<ReturnType<typeof verifiedCitizen>>;

  before(async () => {
    app = await buildDemoApp();
    await reopenDokyu(app);
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    tawad1 = bearer(await signIn(app, staff('tawad1')));
    ben = await verifiedCitizen(app, { first: 'Benito', last: 'Lacson', mobile: '09171235001', barangay: 'Tawad' });
  });
  after(() => app.close());

  const code = (r: { json: () => { error?: { code: string } } }) => r.json().error?.code;
  const file = async (h: H, body: Record<string, unknown>) => {
    const r = await call('POST', '/citizen/requests', h, await withRequiredFiles(app, h, { client_uuid: randomUUID(), ...body }));
    assert.equal(r.statusCode, 201, r.body);
    return r.json();
  };
  const fileCert = async (h: H, payment_method: string) =>
    file(h, {
      service_key: CERT,
      form_fields: { purpose: 'For a scholarship application' },
      payment_method,
      attachments: [{ requirement: ID, file_id: await uploadAs(app, h) }],
    });

  describe('0. request transition conflicts', () => {
    it('a stale version is 409 VERSION_CONFLICT with expected/actual; legacy_code STALE kept until 1.2.0', async () => {
      const r = await fileCert(ben.h, 'GCash');
      const res = await call('POST', `/staff/requests/${r.id}/transition`, sa, { to: 'Under Verification', version: r.version + 3 });
      assert.equal(res.statusCode, 409);
      assert.equal(code(res), 'VERSION_CONFLICT');
      assert.deepEqual(res.json().error.details, { expected: r.version + 3, actual: r.version, version: r.version, legacy_code: 'STALE' });
      const ok = await call('POST', `/staff/requests/${r.id}/transition`, sa, { to: 'Under Verification', version: r.version });
      assert.equal(ok.statusCode, 200, ok.body);
    });
  });

  describe('1. assessed fee on citizen requests', () => {
    it('awaiting assessment → the office sets the fee → the citizen sees the assessed amount due', async () => {
      const r = await file(ben.h, { service_key: 'dokyu_cedula', payment_method: 'Onsite' });
      assert.deepEqual(
        { a: r.fee_assessed, f: r.fee_centavos, d: r.amount_due, dc: r.amount_due_centavos, s: r.fee_status },
        { a: false, f: null, d: null, dc: null, s: 'awaiting_assessment' },
      );
      assert.match(r.payment_instructions, /will set the fee/);
      assert.equal((await call('POST', `/staff/requests/${r.id}/fee`, sa, { amount: 1250 })).statusCode, 200);
      const mine = (await call('GET', `/citizen/requests/${r.id}`, ben.h)).json();
      assert.deepEqual(
        { a: mine.fee_assessed, fee: mine.fee, f: mine.fee_centavos, d: mine.amount_due, dc: mine.amount_due_centavos, s: mine.fee_status },
        { a: true, fee: '₱1,250.00', f: 125000, d: '₱1,250.00', dc: 125000, s: 'due' },
      );
      assert.match(mine.payment_instructions, /Pay ₱1,250\.00 at the Municipal Treasurer's Office and show reference/);
      const list = (await call('GET', '/citizen/requests', ben.h)).json();
      const row = (list.items ?? list).find((x: { id: string }) => x.id === r.id);
      assert.equal(row.amount_due, '₱1,250.00', 'the list carries it too');
      // Free requests: nothing due.
      const free = await file(ben.h, { service_key: 'dokyu_indigency', form_fields: { purpose: 'Medical Assistance' } });
      assert.deepEqual({ s: free.fee_status, dc: free.amount_due_centavos, f: free.fee_centavos }, { s: 'free', dc: 0, f: null });
    });
  });

  describe('2. absolute checkout_url', () => {
    it('built from PUBLIC_BASE_URL, else from the request origin (the LAN host under dev:lan)', async () => {
      const app2 = await buildDemoApp({ PAYMENT_CONFIRM_ON_SUBMIT: 'false' });
      await reopenDokyu(app2);
      const app3 = await buildDemoApp({ PAYMENT_CONFIRM_ON_SUBMIT: 'false', PUBLIC_BASE_URL: 'https://api.milagros.example/' });
      await reopenDokyu(app3);
      try {
        for (const [a, expected] of [
          [app2, 'http://192.168.1.20:3000'],
          [app3, 'https://api.milagros.example'],
        ] as const) {
          const c = caller(a);
          const p = bearer(await signIn(a, PERLITA));
          const r = (
            await c(
              'POST',
              '/citizen/requests',
              p,
              await withRequiredFiles(a, p, {
                client_uuid: randomUUID(),
                service_key: CERT,
                form_fields: { purpose: 'For a scholarship application' },
                payment_method: 'GCash',
                attachments: [{ requirement: ID, file_id: await uploadAs(a, p) }],
              }),
            )
          ).json();
          const res = await a.inject({
            method: 'POST',
            url: `/api/v1/citizen/payments/${r.id}/intent`,
            headers: { ...p, host: '192.168.1.20:3000' },
            payload: { method: 'GCash' },
          });
          assert.equal(res.statusCode, 201, res.body);
          const url = res.json().payment.checkout_url as string;
          assert.ok(url.startsWith(`${expected}/api/v1/dev/payment-checkouts/mock_`), url);
          const listed = (
            await a.inject({ method: 'GET', url: '/api/v1/citizen/payments', headers: { ...p, host: '192.168.1.20:3000' } })
          ).json();
          assert.equal(listed.items[0].checkout_url, url);
          // The checkout page answers at that path.
          assert.equal((await a.inject({ method: 'GET', url: new URL(url).pathname })).statusCode, 200);
        }
      } finally {
        await app2.close();
        await app3.close();
      }
    });
  });

  describe('3. Onsite is receipted only when staff record it', () => {
    it('Onsite filing: no receipt, a pending counter payment and instructions; the counter recording issues the receipt', async () => {
      const r = await fileCert(ben.h, 'Onsite');
      assert.equal(r.receipt, null);
      assert.equal(r.fee_status, 'due');
      assert.equal(r.amount_due, '₱50.00');
      assert.match(
        r.payment_instructions,
        new RegExp(`Pay ₱50\\.00 at the Barangay Tawad Treasurer's Office and show reference ${r.referenceNumber}`),
      );
      const pays = (await call('GET', '/citizen/payments', ben.h))
        .json()
        .items.filter((p: { request_id: string }) => p.request_id === r.id);
      assert.deepEqual(
        pays.map((p: { status: string; provider: string }) => [p.status, p.provider]),
        [['pending', 'counter']],
      );
      const d = await call('POST', `/staff/requests/${r.id}/payment`, sa, { method: 'Onsite' });
      assert.equal(d.statusCode, 200, d.body);
      const mine = (await call('GET', `/citizen/requests/${r.id}`, ben.h)).json();
      assert.equal(mine.receipt.type, 'onsite');
      assert.deepEqual({ s: mine.fee_status, dc: mine.amount_due_centavos, i: mine.payment_instructions }, { s: 'paid', dc: 0, i: null });
      const after = (await call('GET', '/citizen/payments', ben.h))
        .json()
        .items.filter((p: { request_id: string }) => p.request_id === r.id);
      assert.deepEqual(
        after.map((p: { status: string }) => p.status),
        ['paid'],
        'the pending counter row was settled, not duplicated',
      );
    });
    it('GCash/Maya keep the simulated instant receipt under PAYMENT_CONFIRM_ON_SUBMIT=true', async () => {
      const r = await fileCert(ben.h, 'GCash');
      assert.equal(r.receipt.type, 'gcash');
      assert.equal(r.fee_status, 'paid');
    });
  });

  describe('4. ERPAT', () => {
    it('is published to citizens, free, item "ERPAT", which the MSWDO roles cover', async () => {
      const cat = (await call('GET', '/catalog?kind=tulong', ben.h)).json();
      const e = cat.tulong.find((i: { key: string }) => i.key === 'tulong_erpat_registration');
      assert.ok(e, 'served');
      assert.equal(e.fee, 'Free');
      assert.equal((await call('GET', '/catalog/tulong_erpat_registration', ben.h)).statusCode, 200);
      assert.equal((await app.deps.store.repo(C.services).findOne({ key: 'tulong_erpat_registration' }))!.item, 'ERPAT');
      // Residents can file it; the Super Admin sees it in the queue.
      const r = await file(ben.h, {
        service_key: 'tulong_erpat_registration',
        form_fields: {
          date_of_birth: '1988-03-15',
          sex: 'Male',
          civil_status: 'Married',
          family_composition: 'Juan (Self), Maria (Spouse)',
          educational_attainment: 'College',
        },
        attachments: [
          { requirement: 'Valid government-issued ID', file_id: await uploadAs(app, ben.h) },
          { requirement: 'Barangay Certification', file_id: await uploadAs(app, ben.h) },
        ],
      });
      assert.deepEqual({ k: r.category, s: r.fee_status, p: r.requiresPayment }, { k: 'tulong', s: 'free', p: false });
      const q = (await call('GET', '/staff/requests?kind=tulong', sa)).json();
      assert.ok(q.items.some((x: { id: string }) => x.id === r.id));
      // P1-PRE-02: the portal added ERPAT to TAB_ITEMS (Tulong › Social welfare) and nav.ts is re-vendored, so the roles
      // that hold every Tulong item now cover it: the MSWDO head decides, its staff do the work up to the decision.
      // Historical imports (20 Nov 2026): the head also imports past Tulong records, on every programme.
      assert.deepEqual(roleByKey('mswdo')!.grant['tulong']!.items['ERPAT'], [
        'View',
        'Process',
        'Approve',
        'Release',
        'Import past records',
      ]);
      // BE-18 (owner, 18 Nov 2026): MSWDO staff approve too, for now.
      assert.deepEqual(roleByKey('mswdo-staff')!.grant['tulong']!.items['ERPAT'], ['View', 'Process', 'Approve', 'Release']);
    });
    it('an existing store with the untouched seed draft is upgraded; a staff-edited draft is left alone', async () => {
      const a = await buildTestApp();
      await reopenDokyu(a);
      try {
        const { store } = a.deps;
        const svc = (await store.repo(C.services).findOne({ key: 'tulong_erpat_registration' }))!;
        const v1 = (await store.repo(C.serviceVersions).findOne({ service_key: svc.key, number: 1 }))!;
        const asDraft = async (createdBy: string | null) => {
          await store.repo(C.services).update(svc.id, {
            status: 'Draft',
            published_version: null,
            draft_version: 1,
            item: "ERPAT Program Registration (Fathers' Empowerment)",
            created_by_user_id: createdBy,
          });
          await store.repo(C.serviceVersions).update(v1.id, { published_at: null, published_by: null });
        };
        await asDraft(null);
        await seedCatalog(store);
        const up = (await store.repo(C.services).findOne({ key: svc.key }))!;
        assert.deepEqual(
          { s: up.status, p: up.published_version, d: up.draft_version, i: up.item },
          { s: 'Published', p: 1, d: null, i: 'ERPAT' },
        );
        await asDraft('some-staff-user');
        await seedCatalog(store);
        assert.equal((await store.repo(C.services).findOne({ key: svc.key }))!.status, 'Draft', 'staff-touched: unchanged');
      } finally {
        await a.close();
      }
    });
  });

  describe('5a. verification respond: message optional with a photo', () => {
    it('no message and no photo → 400 MESSAGE_REQUIRED; a photo alone is enough', async () => {
      const email = 'carmela.reyes@example.com';
      const reg = await call(
        'POST',
        '/citizen/register',
        {},
        {
          first_name: 'Carmela',
          last_name: 'Reyes',
          birthdate: '1993-04-05',
          sex: 'Female',
          mobile: '09171235002',
          email,
          barangay: 'Tawad',
          password: 'Sample-Pass1',
          terms_accepted: true,
        },
      );
      assert.equal(reg.statusCode, 201, reg.body);
      const h = bearer(await signIn(app, email, 'Sample-Pass1'));
      const sub = await call('POST', '/citizen/verification', h, {
        id_type: 'PhilSys',
        id_scan_file_id: await uploadAs(app, h, 'id_scan'),
        selfie_file_id: await uploadAs(app, h, 'selfie'),
        terms_accepted: true,
      });
      assert.equal(sub.statusCode, 201, sub.body);
      const asked = await call('POST', `/staff/verification/${sub.json().current.id}/decision`, tawad1, {
        decision: 'request_info',
        reason: 'The selfie is blurred.',
        message: 'Please take a clearer selfie.',
      });
      assert.equal(asked.statusCode, 200, asked.body);
      const none = await call('POST', '/citizen/verification/respond', h, {});
      assert.equal(none.statusCode, 400);
      assert.equal(code(none), 'MESSAGE_REQUIRED');
      assert.equal(none.json().error.details.field, 'message');
      assert.equal(code(await call('POST', '/citizen/verification/respond', h, { message: '   ' })), 'MESSAGE_REQUIRED');
      const selfie = await uploadAs(app, h, 'selfie');
      const ok = await call('POST', '/citizen/verification/respond', h, { selfie_file_id: selfie });
      assert.equal(ok.statusCode, 201, ok.body);
      assert.equal(ok.json().status, 'Resubmitted');
      assert.equal(ok.json().current.response.message, '');
      assert.equal(ok.json().current.selfie_file_id, selfie);
    });
  });

  describe('5b. dev accounts on GET /auth/methods', () => {
    it('mock auth outside production lists the demo users, without passwords', async () => {
      const m = (await call('GET', '/auth/methods')).json();
      assert.ok(m.dev_accounts);
      assert.match(m.dev_accounts.note, /"demo"/);
      const perlita = m.dev_accounts.items.find((x: { identifier: string }) => x.identifier === PERLITA);
      assert.deepEqual({ k: perlita.kind, b: perlita.barangay }, { k: 'citizen', b: 'Matanglad' });
      const s = m.dev_accounts.items.find((x: { identifier: string }) => x.identifier === staff('sa'));
      assert.equal(s.kind, 'staff');
      assert.ok(s.role);
      assert.ok(!m.dev_accounts.items.some((x: { identifier: string }) => x.identifier === ben.email), 'only seeded demo users');
      assert.ok(!JSON.stringify(m.dev_accounts.items).includes('password'));
    });
    it('never with AUTH_PROVIDER=none, and never in production (even if the mock provider were wired)', async () => {
      const none = await buildTestApp({ AUTH_PROVIDER: 'none' });
      await reopenDokyu(none);
      try {
        const m = (await none.inject({ method: 'GET', url: '/api/v1/auth/methods' })).json();
        assert.equal(m.provider, 'none');
        assert.equal('dev_accounts' in m, false);
      } finally {
        await none.close();
      }
      // The config refuses mock auth in production; build one anyway to prove the route's own guard.
      const cfg = parseConfig({
        NODE_ENV: 'test',
        DATA_ADAPTER: 'memory',
        LOG_LEVEL: 'silent',
        AUTH_MOCK_SECRET: 'test-secret-test-secret-test-secret-0123',
        STORAGE: 'memory',
        FILES_URL_SECRET: 'test-secret-test-secret-test-secret-0123',
        SEED_DEMO_ON_BOOT: 'true',
        SEED_DEMO_REQUESTS: 'false',
      });
      // Production never generates keys, so this hand-built config carries its own (synthetic) ones.
      const keys = {
        WALLET_ENC_KEY: 'test-wallet-key-test-wallet-key-4567',
        PAYMENTS_WEBHOOK_SECRET: 'test-webhook-secret-test-webhook-89ab',
        ID_SIGNING_KEY: Buffer.from(generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()).toString(
          'base64',
        ),
      };
      const prod = await buildApp({ config: { ...cfg, ...keys, NODE_ENV: 'production' }, logger: false });
      try {
        await prod.ready();
        const m = (await prod.inject({ method: 'GET', url: '/api/v1/auth/methods' })).json();
        assert.equal(m.provider, 'mock');
        assert.equal('dev_accounts' in m, false, 'never in production');
      } finally {
        await prod.close();
      }
      assert.throws(() => parseConfig({ NODE_ENV: 'production', AUTH_PROVIDER: 'mock' }), /mock auth is not allowed/);
    });
  });
});
