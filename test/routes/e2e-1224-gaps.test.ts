// The process gaps the Tulong/Dokyu/Payments test of 24 Dec 2026 found, fixed 25 Dec (Kim: "start with the gap fixes"):
// files a resident sends start unticked; Start verification claims the request; a fee waiting at the counter is in the
// cashier's work queue; an approver still sees a request someone else holds. Also Kim's two decisions of the same day for
// the catalogue already stored: Educational Assistance is handled by the MSWDO, and the two Dokyu documents list payment
// before records verification.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { seedCatalog } from '../../src/modules/catalog/service.ts';
import { PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, withRequiredFiles, type H } from '../request-helpers.ts';

const LIVE_BIRTH = 'dokyu_mcro_live_birth';
const DEATH = 'dokyu_mcro_death_certificate';
const MSWDO = 'Municipal Social Welfare and Development Office';
const OLD_STEPS = ['Submit Request', 'Records Verification', 'Payment', 'Release'];
const NEW_STEPS = ['Submit Request', 'Mode of Payment', 'Records Verification', 'Release'];

interface Item {
  kind: string;
  id: string;
  ref: string;
  status: string;
  action: string;
  link: string | null;
}

describe('E2E 24 Dec 2026 process gaps (fixed 25 Dec)', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  const clock = new ManualClock('2026-12-25T01:00:00.000Z');
  let perlita: H, mcr: H, mcrHead: H, treasurer: H, tawadTreasurer: H, viewer: H;
  const tick = () => clock.advance(60_000);
  const file = async (payment_method: 'Onsite' | 'GCash' = 'Onsite') => {
    tick();
    const r = await call(
      'POST',
      '/citizen/requests',
      perlita,
      await withRequiredFiles(app, perlita, {
        client_uuid: randomUUID(),
        service_key: LIVE_BIRTH,
        form_fields: {},
        purpose: 'School enrollment (synthetic)',
        payment_method,
      }),
    );
    assert.equal(r.statusCode, 201, r.body);
    return r.json() as { id: string; referenceNumber: string };
  };
  const detail = async (h: H, id: string) =>
    (await call('GET', `/staff/requests/${id}`, h)).json() as {
      status: string;
      claimed_by_user_id: string | null;
      claimed_by_name: string | null;
      requirements: Array<{ label: string; received: boolean; files?: unknown[] }>;
    };
  /** My work queue; someone without the page has none (403). */
  const queue = async (h: H) => ((await call('GET', '/staff/work-queue', h)).json().items ?? []) as Item[];

  before(async () => {
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    perlita = bearer(await signIn(app, PERLITA));
    mcr = bearer(await signIn(app, staff('mcr1')));
    mcrHead = bearer(await signIn(app, staff('mcr-head')));
    treasurer = bearer(await signIn(app, staff('treasurer1')));
    tawadTreasurer = bearer(await signIn(app, staff('tawadtreas')));
    viewer = bearer(await signIn(app, staff('viewer')));
  });
  after(() => app.close());

  it('the files a resident sends start unticked: staff tick each one after opening it', async () => {
    const r = await file();
    const row = await app.deps.store.repo(C.requests).require(r.id);
    assert.ok(row.attachments.length > 0, 'files were sent');
    assert.deepEqual(row.received_requirements, []);
    const d = await detail(mcr, r.id);
    assert.ok(d.requirements.length > 0);
    assert.ok(
      d.requirements.every((q) => !q.received),
      'none ticked',
    );
  });

  it('Start verification claims an unclaimed request for whoever pressed it, and never takes one someone holds', async () => {
    const r = await file();
    assert.equal((await detail(mcr, r.id)).claimed_by_user_id, null);
    tick();
    assert.equal((await call('POST', `/staff/requests/${r.id}/transition`, mcr, { to: 'Under Verification' })).statusCode, 200);
    const d = await detail(mcr, r.id);
    assert.deepEqual([d.status, d.claimed_by_name], ['Under Verification', 'Civil Registrar Staff 1']);
    assert.ok(d.claimed_by_user_id);

    // Held by the head already: Start verification by the staff member leaves the claim as it is.
    const r2 = await file();
    tick();
    assert.equal((await call('POST', `/staff/requests/${r2.id}/claim`, mcrHead, {})).statusCode, 200);
    const held = (await detail(mcrHead, r2.id)).claimed_by_user_id;
    tick();
    const started = await call('POST', `/staff/requests/${r2.id}/transition`, mcrHead, { to: 'Under Verification' });
    assert.equal(started.statusCode, 200, started.body);
    assert.equal((await detail(mcrHead, r2.id)).claimed_by_user_id, held);
  });

  it("an approver still finds a request that someone else holds in My work queue; other staff don't", async () => {
    const r = await file();
    tick();
    assert.equal((await call('POST', `/staff/requests/${r.id}/transition`, mcr, { to: 'Under Verification' })).statusCode, 200);
    const d = await detail(mcr, r.id);
    for (const q of d.requirements) {
      tick();
      assert.equal(
        (await call('POST', `/staff/requests/${r.id}/requirements`, mcr, { requirement: q.label, received: true })).statusCode,
        200,
      );
    }
    const head = (await queue(mcrHead)).find((i) => i.id === r.id);
    assert.ok(head, 'in the head’s queue although the staff member holds it');
    assert.equal(head.action, 'Approve');
    // A second Civil Registrar staff member, who cannot approve, does not get the held request.
    const created = await call('POST', '/staff/users', bearer(await signIn(app, staff('sa'))), {
      name: 'Civil Registrar Staff 9',
      email: 'mcr9@milagros-admin.test',
    });
    assert.equal(created.statusCode, 201, created.body);
    const sa = bearer(await signIn(app, staff('sa')));
    assert.equal(
      (await call('POST', `/staff/users/${created.json().person.id}/apply-role`, sa, { role_key: 'civil-registrar-staff' })).statusCode,
      200,
    );
    const mcr9 = bearer(await signIn(app, 'mcr9@milagros-admin.test'));
    assert.equal(
      (await queue(mcr9)).find((i) => i.id === r.id),
      undefined,
    );
  });

  it('a fee waiting at the counter is in the municipal cashier’s work queue until it is marked paid', async () => {
    const r = await file('Onsite');
    const pay = (await app.deps.store.repo(C.payments).all({ request_id: r.id })).find((p) => p.status === 'pending')!;
    assert.equal(pay.provider, 'counter');
    const mine = (await queue(treasurer)).find((i) => i.kind === 'payment' && i.id === pay.id);
    assert.ok(mine, 'in the Treasurer’s queue');
    assert.deepEqual(
      [mine.ref, mine.status, mine.action, mine.link],
      [pay.ref, 'Pending', 'Mark paid', `/payments/transactions?open=${pay.ref}`],
    );
    // A municipal fee is not a Barangay Treasurer's to take, and people who are not cashiers never get it.
    for (const h of [tawadTreasurer, viewer, mcr]) assert.ok(!(await queue(h)).some((i) => i.kind === 'payment' && i.id === pay.id));
    tick();
    const paid = await call('POST', `/staff/payments/${pay.id}/mark-paid`, treasurer, {});
    assert.equal(paid.statusCode, 200, paid.body);
    assert.ok(!(await queue(treasurer)).some((i) => i.kind === 'payment' && i.id === pay.id), 'gone once paid');
  });

  it('the catalogue: Educational Assistance is handled by the MSWDO; the two Dokyu documents list payment second', async () => {
    const catalog = (await call('GET', '/catalog')).json() as {
      dokyu: Array<{ key: string; process: string[] }>;
      tulong: Array<{ key: string; office: string }>;
    };
    assert.equal(catalog.tulong.find((t) => t.key === 'tulong_educational')!.office, MSWDO);
    for (const key of [LIVE_BIRTH, DEATH]) assert.deepEqual(catalog.dokyu.find((d) => d.key === key)!.process, NEW_STEPS, key);
  });

  it('existing data: a service still as seeded is reworded at boot; one staff edited is left alone', async () => {
    const store = app.deps.store;
    const v1 = async (key: string) => (await store.repo(C.serviceVersions).findOne({ service_key: key, number: 1 }))!;
    // As an environment seeded before 25 Dec has them.
    const edu = await v1('tulong_educational');
    await store.repo(C.serviceVersions).update(edu.id, { definition: { ...edu.definition, office: 'Office of the Mayor' } });
    const birth = await v1(LIVE_BIRTH);
    await store.repo(C.serviceVersions).update(birth.id, { definition: { ...birth.definition, process: OLD_STEPS } });
    // Staff wrote their own steps for the death certificate: not the old seed's, so it stays.
    const death = await v1(DEATH);
    const own = ['Submit Request', 'Records Verification', 'Release'];
    await store.repo(C.serviceVersions).update(death.id, { definition: { ...death.definition, process: own } });

    assert.equal(await seedCatalog(store), 0, 'nothing new inserted');
    assert.equal((await v1('tulong_educational')).definition['office'], MSWDO);
    assert.deepEqual((await v1(LIVE_BIRTH)).definition['process'], NEW_STEPS);
    assert.deepEqual((await v1(DEATH)).definition['process'], own);

    // The grade level was free text until 27 Dec 2026: the question becomes the list of choices, the rest of the form stays.
    type Form = { steps: Array<{ fields: Array<{ key: string; type: string; options?: string[] }> }> };
    const level = (d: Record<string, unknown>) =>
      (d['formSpec'] as Form).steps.flatMap((s) => s.fields).find((f) => f.key === 'year_or_grade_level')!;
    const asText = structuredClone((await v1('tulong_educational')).definition);
    const whole = structuredClone(asText);
    level(asText).type = 'text';
    delete level(asText).options;
    await store.repo(C.serviceVersions).update(edu.id, { definition: asText });
    await seedCatalog(store);
    assert.equal(level((await v1('tulong_educational')).definition).options?.length, 17);
    assert.deepEqual((await v1('tulong_educational')).definition, whole);

    // A service with a second version (staff published an edit) is never reworded.
    await store.repo(C.serviceVersions).update(edu.id, { definition: { ...edu.definition, office: 'Office of the Mayor' } });
    const extra = await store.repo(C.serviceVersions).insert({
      service_key: 'tulong_educational',
      number: 2,
      definition: { ...edu.definition, office: 'Office of the Mayor' },
      published_at: null,
      published_by: null,
      optional_requirements: [],
    });
    await seedCatalog(store);
    assert.equal((await v1('tulong_educational')).definition['office'], 'Office of the Mayor');
    await store.repo(C.serviceVersions).delete(extra.id);
  });
});
