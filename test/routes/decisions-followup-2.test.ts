// Aryhan's decisions of 4 Oct 2026 (decisions-followup-2): claim-code expiry/reissue, snake_case input, Tulong free,
// mandatory requirements, demo requests, Marriage License labels.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { schemaIssues } from '../../src/modules/catalog/schema.ts';
import { publishIssues } from '../../src/modules/catalog/portal/service-def.ts';
import { seedDefinitions } from '../../src/modules/catalog/seed.ts';
import { normalizeInputKeys, objectKeys } from '../../src/plugins/input-keys.ts';
import { z } from 'zod';
import { DEMO_REQUESTS } from '../../src/seed/demo-requests.ts';
import { bearer, buildDemoApp, signIn, PERLITA, reopenDokyu } from '../helpers.ts';
import { caller, staff, verifiedCitizen, type H, withRequiredFiles } from '../request-helpers.ts';

const DAY = 24 * 3600_000;
const INDIGENCY = [
  'One (1) valid government-issued ID',
  'Barangay Certification of Indigency',
  'Brief interview / case assessment with the Municipal Social Welfare and Development Office',
];

describe('decisions follow-up 2', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00.000Z');
  let call: ReturnType<typeof caller>;
  let ben: Awaited<ReturnType<typeof verifiedCitizen>>;
  let sa: H;
  let tawad1: H;
  const tick = () => clock.advance(60_000);
  const move = (h: H, id: string, body: Record<string, unknown>) => {
    tick();
    return call('POST', `/staff/requests/${id}/transition`, h, body);
  };
  const signInAll = async () => {
    ben.h = bearer(await signIn(app, ben.email, 'password-1'));
    sa = bearer(await signIn(app, staff('sa')));
    tawad1 = bearer(await signIn(app, staff('tawad1')));
  };

  before(async () => {
    app = await buildDemoApp({ CLAIM_CODE_DAYS: '2' }, { clock });
    await reopenDokyu(app);
    call = caller(app);
    ben = await verifiedCitizen(app, { first: 'Lorna', last: 'Dagatan', mobile: '09171230077', barangay: 'Tawad' });
    await signInAll();
  });
  after(() => app.close());

  it('claim codes expire after CLAIM_CODE_DAYS; reissue gives a fresh one and the old stops working', async () => {
    tick();
    const r = await call(
      'POST',
      '/citizen/requests',
      ben.h,
      await withRequiredFiles(app, ben.h, {
        client_uuid: randomUUID(),
        service_key: 'dokyu_indigency',
        form_fields: { purpose: 'Medical Assistance' },
      }),
    );
    assert.equal(r.statusCode, 201, r.body);
    const id = r.json().id as string;
    for (const requirement of INDIGENCY) await call('POST', `/staff/requests/${id}/requirements`, tawad1, { requirement, received: true });
    await move(tawad1, id, { to: 'Under Verification' });
    await move(sa, id, { to: 'Approved' });
    const marked = await move(tawad1, id, { to: 'Mark to Release' });
    assert.equal(marked.statusCode, 200, marked.body);
    const first = (await call('GET', `/citizen/requests/${id}`, ben.h)).json();
    assert.equal(first.claim_code_expires_at, new Date(clock.now().getTime() + 2 * DAY).toISOString());
    assert.equal(marked.json().release.expires_at, first.claim_code_expires_at, 'staff see the expiry, never the code');
    assert.ok(!marked.body.includes(first.claim_code));

    clock.advance(3 * DAY);
    await signInAll();
    const late = await move(tawad1, id, { to: 'Released', released_to: 'Lorna Dagatan', claim_code: first.claim_code });
    assert.equal(late.statusCode, 422);
    assert.equal(late.json().error.code, 'CLAIM_CODE_EXPIRED');

    tick();
    const re = await call('POST', `/staff/requests/${id}/claim-code`, tawad1, {});
    assert.equal(re.statusCode, 200, re.body);
    assert.equal(re.json().history.at(-1).remarks, 'Claim code reissued.');
    const second = (await call('GET', `/citizen/requests/${id}`, ben.h)).json();
    assert.notEqual(second.claim_code, first.claim_code);
    assert.ok(second.claim_code_expires_at > first.claim_code_expires_at);
    await app.deps.background.drain();
    const note = (await app.deps.store.repo(C.notifications).all({ user_id: ben.userId })).find((n) => n.kind === 'request.claim_code');
    assert.ok(note?.body.includes(second.claim_code), 'the resident is sent the new code');
    assert.equal(
      (await move(tawad1, id, { to: 'Released', released_to: 'Lorna Dagatan', claim_code: first.claim_code })).json().error.code,
      'CLAIM_CODE_MISMATCH',
    );
    const rel = await move(tawad1, id, { to: 'Released', released_to: 'Lorna Dagatan', claim_code: second.claim_code });
    assert.equal(rel.statusCode, 200, rel.body);
    const audit = await app.deps.store.repo(C.auditLog).all({ entity_id: id });
    assert.ok(audit.some((a) => a.action === 'request.claim_code_reissue'));
    const relAudit = audit.filter((a) => a.action === 'request.transition').at(-1)!;
    assert.deepEqual(Object.keys((relAudit.after as { release: object }).release).sort(), [
      'id_checked',
      'method',
      'released_by',
      'released_to',
    ]);
    assert.ok(!JSON.stringify(audit).includes(second.claim_code), 'the code is never written to the audit log');
    tick();
    assert.equal((await call('POST', `/staff/requests/${id}/claim-code`, tawad1, {})).json().error.code, 'NOT_MARKED');
  });

  it('release without a code needs an ID check and remarks; the officer is audited', async () => {
    tick();
    const r = await call(
      'POST',
      '/citizen/requests',
      ben.h,
      await withRequiredFiles(app, ben.h, {
        client_uuid: randomUUID(),
        service_key: 'dokyu_indigency',
        form_fields: { purpose: 'Medical Assistance' },
      }),
    );
    const id = r.json().id as string;
    for (const requirement of INDIGENCY) await call('POST', `/staff/requests/${id}/requirements`, tawad1, { requirement, received: true });
    await move(tawad1, id, { to: 'Under Verification' });
    await move(sa, id, { to: 'Approved' });
    await move(tawad1, id, { to: 'Mark to Release' });
    assert.equal(
      (await move(sa, id, { to: 'Released', released_to: 'Lorna Dagatan', id_checked: true })).json().error.code,
      'CLAIM_CODE_REQUIRED',
    );
    const rel = await move(sa, id, {
      to: 'Released',
      released_to: 'Lorna Dagatan',
      id_checked: true,
      remarks: 'Lost her phone; checked her PhilSys ID.',
    });
    assert.equal(rel.statusCode, 200, rel.body);
    const a = (await app.deps.store.repo(C.auditLog).all({ entity_id: id })).filter((x) => x.action === 'request.transition').at(-1)!;
    assert.equal((a.after as { release: { method: string; id_checked: boolean } }).release.method, 'id_checked');
    assert.equal((a.after as { release: { id_checked: boolean } }).release.id_checked, true);
    assert.ok(a.actor_user_id, 'the staff member is recorded');
  });

  it('camelCase input keys and mcro_live_birth are accepted and normalized to snake_case', async () => {
    tick();
    const camel = await call(
      'POST',
      '/citizen/requests',
      ben.h,
      await withRequiredFiles(app, ben.h, {
        clientUuid: randomUUID(),
        serviceKey: 'dokyu_barangay_clearance',
        formFields: { dateOfBirth: '1990-05-01', purpose: 'Proof of Residency' },
        paymentMethod: 'Onsite',
      }),
    );
    assert.equal(camel.statusCode, 201, camel.body);
    const row = await app.deps.store.repo(C.requests).get(camel.json().id);
    assert.equal(row!.service_key, 'dokyu_barangay_clearance');
    assert.equal(row!.form_fields['date_of_birth'], '1990-05-01');
    assert.ok(!('dateOfBirth' in row!.form_fields));
    const alias = await call('GET', '/catalog/mcro_live_birth');
    assert.equal(alias.statusCode, 200);
    assert.equal(alias.json().key, 'dokyu_mcro_live_birth');
    assert.equal(alias.json().mobile_key, 'mcro_live_birth');
    // Unit: only renamed when the schema has the snake key and not the camel one; snake wins over a duplicate camel key.
    const keys = objectKeys(z.object({ service_key: z.string(), dateOfBirth: z.string().optional() }))!;
    assert.deepEqual(normalizeInputKeys({ serviceKey: 'a', dateOfBirth: 'b', other: 1 }, keys), {
      service_key: 'a',
      dateOfBirth: 'b',
      other: 1,
    });
    assert.deepEqual(normalizeInputKeys({ serviceKey: 'a', service_key: 'b' }, keys), { serviceKey: 'a', service_key: 'b' });
  });

  it('Tulong services never carry a fee; Social Pension is free', async () => {
    const cat = (await call('GET', '/catalog')).json();
    for (const t of cat.tulong) {
      assert.equal(t.fee, 'Free', t.key);
      assert.equal(t.payment.required, false, t.key);
    }
    assert.ok(cat.tulong.some((t: { key: string }) => t.key === 'tulong_pension'));
    for (const s of seedDefinitions().filter((x) => x.def.kind === 'tulong')) assert.equal(s.def.fee, 'Free', s.def.key);
    tick();
    const res = await call('PUT', '/staff/services/tulong_pension/draft', sa, {
      definition: { fee: '₱100.00', payment: { required: true, amount: 100, methods: ['Onsite'] } },
    });
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(res.json().error.code, 'TULONG_NO_FEE');
  });

  it('requirements carry a mandatory flag (default true); approval needs only the mandatory ones', async () => {
    const tupad = (await call('GET', '/catalog/tulong_tupad')).json();
    const optional = 'Certificate of Indigency, if applicable';
    assert.deepEqual(
      tupad.requirements_detail.find((x: { label: string }) => x.label === optional),
      { label: optional, mandatory: false },
    );
    assert.ok(
      tupad.requirements_detail.filter((x: { label: string }) => x.label !== optional).every((x: { mandatory: boolean }) => x.mandatory),
    );
    tick();
    const bad = await call('PUT', '/staff/services/tulong_tupad/draft', sa, {
      definition: {},
      optional_requirements: ['A photo of my cat'],
    });
    assert.equal(bad.json().error.code, 'UNKNOWN_REQUIREMENT');

    tick();
    const form: Record<string, unknown> = {};
    for (const st of tupad.formSpec.steps)
      for (const f of st.fields as { key: string; type: string; required: boolean; options?: string[] }[]) {
        if (!f.required) continue;
        form[f.key] = f.options?.length
          ? f.options[0]
          : f.type === 'date'
            ? '1990-01-01'
            : f.type === 'number'
              ? 1
              : f.type === 'checkbox'
                ? true
                : 'Sample answer';
      }
    const r = await call(
      'POST',
      '/citizen/requests',
      ben.h,
      await withRequiredFiles(app, ben.h, {
        client_uuid: randomUUID(),
        service_key: 'tulong_tupad',
        purpose: 'Emergency employment',
        form_fields: form,
      }),
    );
    assert.equal(r.statusCode, 201, r.body);
    const id = r.json().id as string;
    const d = (await call('GET', `/staff/requests/${id}`, sa)).json();
    assert.equal(d.requirements.find((q: { label: string }) => q.label === optional).mandatory, false);
    await move(sa, id, { to: 'Under Verification' });
    // BE-11: the mandatory files came with the request (ticked on arrival); staff untick one to see the gate.
    const mandatory = d.requirements.find((q: { mandatory: boolean }) => q.mandatory).label as string;
    assert.equal(
      (await call('POST', `/staff/requests/${id}/requirements`, sa, { requirement: mandatory, received: false })).statusCode,
      200,
    );
    const blocked = await move(sa, id, { to: 'Approved' });
    assert.equal(blocked.json().error.code, 'STEP_BLOCKED');
    assert.match(blocked.json().error.message, /mandatory requirement/);
    for (const q of d.requirements)
      if (q.mandatory) await call('POST', `/staff/requests/${id}/requirements`, sa, { requirement: q.label, received: true });
    const ok = await move(sa, id, { to: 'Approved' });
    assert.equal(ok.statusCode, 200, ok.body);
  });

  it('every seeded definition passes the schema and the publish checks (Marriage License labels are unique)', () => {
    for (const s of seedDefinitions()) {
      assert.deepEqual(schemaIssues(s.def), [], s.def.key);
      assert.deepEqual(publishIssues(s.def, false), [], s.def.key);
    }
    const ml = seedDefinitions().find((s) => s.def.key === 'dokyu_marriage_license')!.def;
    const labels = ml.formSpec.steps.flatMap((st) => st.fields.map((f) => f.label));
    assert.equal(new Set(labels).size, labels.length);
  });
});

describe('demo requests seed (decision 8)', () => {
  it("seeds the mobile app's six demo requests for Perlita, idempotently", async () => {
    const clock = new ManualClock('2026-10-04T01:00:00.000Z');
    const app = await buildDemoApp({ SEED_DEMO_REQUESTS: 'true' }, { clock });
    await reopenDokyu(app);
    try {
      const perlita = bearer(await signIn(app, PERLITA));
      const mine = (await caller(app)('GET', '/citizen/requests', perlita)).json();
      const items = (Array.isArray(mine) ? mine : mine.items) as {
        referenceNumber: string;
        status: string;
        submittedAt?: string;
        adminRemarks?: string | null;
      }[];
      // BE-18: SAMPLE-DOK-0017 is a Tawad resident's (its `owner`), not Perlita's.
      for (const d of DEMO_REQUESTS.filter((x) => !x.owner)) {
        const r = items.find((x) => x.referenceNumber === d.reference);
        assert.ok(r, d.reference);
        assert.equal(r.status, d.status, d.reference);
      }
      const edu = items.find((x) => x.referenceNumber === 'SAMPLE-TUL-0006')!;
      assert.match(edu.adminRemarks ?? '', /Certificate of Enrollment/);
      const clearance = await app.deps.store.repo(C.requests).findOne({ reference_no: 'SAMPLE-DOK-0014' });
      assert.equal(clearance!.receipt!.reference_number, 'SAMPLE-PAY-0014');
      // BE-18: the payment the request shows is a payment record too (Payments › Transactions), once.
      const payment = await app.deps.store.repo(C.payments).all({ request_id: clearance!.id });
      assert.deepEqual(
        payment.map((p) => [p.ref, p.status, p.method, p.barangay]),
        [['SAMPLE-PAY-0014', 'paid', 'GCash', clearance!.barangay]],
      );
      const own = items.find((x) => x.referenceNumber === 'SAMPLE-DOK-0017');
      assert.equal(own, undefined, "not in Perlita's list");
      assert.equal(clearance!.submitted_at, new Date(clock.now().getTime() - 5 * DAY).toISOString());
      const { seedDemoRequests } = await import('../../src/seed/demo-requests.ts');
      assert.equal(await seedDemoRequests(app.deps.store, clock), 0, 'idempotent');
    } finally {
      await app.close();
    }
  });
});
