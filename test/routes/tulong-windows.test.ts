import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { autoCloseWindows } from '../../src/modules/tulong/service.ts';
import { termsVersion, windowRowFor } from '../../src/modules/tulong/windows.ts';
import { bearer, buildDemoApp, signIn, reopenDokyu } from '../helpers.ts';
import { caller, staff, verifiedCitizen, type H, withRequiredFiles } from '../request-helpers.ts';

const MED = 'tulong_medical';

describe('Tulong windows, slots and payouts (Sprint 18)', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00.000Z');
  let call: ReturnType<typeof caller>;
  let sa: H;
  let mswdo2: H;
  let tawad1: H;
  let viewer: H;
  const people: Awaited<ReturnType<typeof verifiedCitizen>>[] = [];
  const apply = async (h: H, key = MED) => {
    clock.advance(1000);
    return call('POST', '/citizen/requests', h, await withRequiredFiles(app, h, { client_uuid: randomUUID(), service_key: key }));
  };
  const win = (h: H, body: Record<string, unknown>, key = MED) => call('PUT', `/staff/programs/${key}/window`, h, body);
  const move = (h: H, id: string, body: Record<string, unknown>) => {
    clock.advance(1000);
    return call('POST', `/staff/requests/${id}/transition`, h, body);
  };
  async function approvedAndMarked(h: H, key = MED) {
    const r = await apply(h, key);
    assert.equal(r.statusCode, 201, r.body);
    const id = r.json().id as string;
    await move(sa, id, { to: 'Under Verification' });
    for (const q of (await call('GET', `/staff/requests/${id}`, sa)).json().requirements)
      await call('POST', `/staff/requests/${id}/requirements`, sa, { requirement: q.label, received: true });
    for (const to of ['Approved', 'Mark to Release']) assert.equal((await move(sa, id, { to })).statusCode, 200);
    return id;
  }

  before(async () => {
    app = await buildDemoApp({}, { clock });
    await reopenDokyu(app);
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    mswdo2 = bearer(await signIn(app, staff('mswdo2')));
    tawad1 = bearer(await signIn(app, staff('tawad1')));
    viewer = bearer(await signIn(app, staff('viewer')));
    for (let i = 0; i < 8; i++)
      people.push(
        await verifiedCitizen(app, {
          first: `Slot${'ABCDEFGH'[i]}`,
          last: 'Tester',
          mobile: `0917555000${i}`,
          barangay: i % 2 ? 'Tawad' : 'Bacolod',
        }),
      );
  });
  after(() => app.close());

  it('two simultaneous filings for the last slot: exactly one succeeds; the window shows Full and frees the slot on cancel', async () => {
    const first = await apply(people[0]!.h);
    assert.equal(first.statusCode, 201, first.body);
    const set = await win(sa, { window: { mode: 'always', from: '', to: '', slots: 2 } });
    assert.equal(set.statusCode, 200, set.body);
    assert.deepEqual([set.json().slots_taken, set.json().slots_remaining, set.json().window_status], [1, 1, 'Open']);
    const [a, b] = await Promise.all([apply(people[1]!.h), apply(people[2]!.h)]);
    const codes = [a.statusCode, b.statusCode].sort();
    assert.deepEqual(codes, [201, 409]);
    const loser = a.statusCode === 409 ? a : b;
    assert.ok(['SERVICE_CLOSED', 'SLOT_TAKEN'].includes(loser.json().error.code));
    const full = (await call('GET', `/staff/programs/${MED}/window`, sa)).json();
    assert.deepEqual([full.window_status, full.slots_remaining], ['Full', 0]);
    assert.ok(full.auto_closed_at);
    const cat = (await call('GET', '/catalog?kind=tulong', {})).json();
    const med = cat.tulong.find((x: { key: string }) => x.key === MED);
    assert.equal(med.accepting_requests, false);
    // A cancelled filing gives its slot back.
    clock.advance(1000);
    assert.equal(
      (await call('POST', `/citizen/requests/${first.json().id}/cancel`, people[0]!.h, { reason: 'No longer needed' })).statusCode,
      200,
    );
    assert.equal((await call('GET', `/staff/programs/${MED}/window`, sa)).json().window_status, 'Open');
    assert.equal((await apply(people[3]!.h)).statusCode, 201);
    assert.equal((await apply(people[4]!.h)).json().error.code, 'SERVICE_CLOSED');
    await win(sa, { window: { mode: 'always', from: '', to: '', slots: null } });
  });

  it('dated windows: opening soon refuses filings; the auto-close job records an ended window', async () => {
    const soon = await win(sa, { window: { mode: 'dates', from: '2026-11-01', to: '2026-11-30', slots: null } }, 'tulong_burial');
    assert.equal(soon.statusCode, 200, soon.body);
    assert.equal(soon.json().window_status, 'Opening soon');
    const r = await apply(people[5]!.h, 'tulong_burial');
    assert.deepEqual([r.statusCode, r.json().error.code], [409, 'SERVICE_CLOSED']);
    assert.match(r.json().error.message, /Applications open on 1 Nov 2026/);
    assert.equal(
      (await win(sa, { window: { mode: 'dates', from: '2026-12-01', to: '2026-11-30', slots: null } }, 'tulong_burial')).json().error.code,
      'WINDOW_INVALID',
    );
    await win(sa, { window: { mode: 'dates', from: '2026-09-01', to: '2026-10-03', slots: null } }, 'tulong_burial');
    assert.deepEqual(await autoCloseWindows(app.deps), ['tulong_burial']);
    assert.deepEqual(await autoCloseWindows(app.deps), []);
    // One line in the audit log, by the system, from the run that closed it (26 Dec 2026).
    const lines = await app.deps.store.repo(C.auditLog).all({ action: 'service.window_close' });
    assert.deepEqual(
      lines.map((a) => [a.actor_name, a.actor_user_id, a.actor_person_id, a.entity, a.entity_id, a.after]),
      [['system', null, null, 'service', 'tulong_burial', { to: '2026-10-03' }]],
    );
    const closed = (await call('GET', '/staff/programs/tulong_burial/window', sa)).json();
    assert.deepEqual([closed.window_status, closed.closed_reason], ['Closed', 'The window closed on 3 Oct 2026.']);
    assert.equal((await win(sa, { reset: true }, 'tulong_burial')).json().window.mode, 'always');
  });

  it('staff close and reopen with a reason; eligibility overrides apply at once; edits need Approve on the program', async () => {
    assert.equal((await win(sa, { open: false })).json().error.code, 'REASON_REQUIRED');
    const closed = await win(mswdo2, { open: false, reason: 'Budget used up for October' });
    assert.equal(closed.statusCode, 200, closed.body);
    const r = await apply(people[5]!.h);
    assert.equal(r.json().error.message, 'Applications are closed: Budget used up for October');
    assert.equal((await win(sa, { open: true })).json().window_status, 'Open');
    const elig = await win(sa, { eligibility: { minAge: 60, maxAge: null, barangays: [], oncePer: 'none' } });
    assert.equal(elig.json().eligibility.minAge, 60);
    assert.equal((await apply(people[5]!.h)).json().error.code, 'NOT_ELIGIBLE');
    await win(sa, { reset: true });
    assert.equal((await win(tawad1, { open: true })).statusCode, 403);
    assert.equal((await win(viewer, { open: true })).json().error.code, 'MISSING_ACTION');
    assert.equal((await call('GET', '/staff/programs', viewer)).statusCode, 200);
    const dates = await app.deps.store.repo(C.auditLog).all({ action: 'program.window' });
    assert.ok(dates.length >= 5);
    // Under the program's key, like every other change of it: under its id the program's history missed them.
    assert.deepEqual([...new Set(dates.map((a) => a.entity_id))].sort(), ['tulong_burial', MED].sort());
  });

  it('payouts: release with an ID check records the cash amount; one audit row; listed on Payouts; Dokyu refused', async () => {
    const id = await approvedAndMarked(people[5]!.h);
    const listed = (await call('GET', '/staff/payouts?status=Mark%20to%20Release', sa)).json();
    assert.ok(listed.items.some((x: { request_id: string; payout: unknown }) => x.request_id === id && x.payout === null));
    assert.equal(
      (await call('POST', '/staff/payouts', sa, { request_id: id, released_to: 'Slot F Tester' })).json().error.code,
      'AMOUNT_REQUIRED',
    );
    assert.equal(
      (
        await call('POST', '/staff/payouts', sa, {
          request_id: id,
          released_to: 'Slot F Tester',
          amount_centavos: 500000,
          claim_code: 'AAAA-AAAA',
        })
      ).json().error.code,
      'CLAIM_CODE_MISMATCH',
    );
    assert.equal(
      (
        await call('POST', '/staff/payouts', mswdo2, {
          request_id: id,
          released_to: 'Slot F Tester',
          amount_centavos: 500000,
          id_checked: true,
          remarks: 'PhilSys ID checked at the desk',
        })
      ).json().error.code,
      'NO_ACCESS',
    ); // no Payouts sub
    const before = (await app.deps.store.repo(C.auditLog).all({ entity_id: id })).length;
    const ok = await call('POST', '/staff/payouts', sa, {
      request_id: id,
      released_to: 'Slot F Tester',
      amount_centavos: 500000,
      id_checked: true,
      remarks: 'PhilSys ID checked at the desk',
    });
    assert.equal(ok.statusCode, 201, ok.body);
    assert.deepEqual(
      [ok.json().payout.form, ok.json().payout.amount, ok.json().payout.method, ok.json().request.status],
      ['Cash', '₱5,000.00', 'id_checked', 'Released'],
    );
    const audits = await app.deps.store.repo(C.auditLog).all({ entity_id: id });
    assert.equal(audits.length, before + 1);
    const payoutAudit = audits.find((x) => x.action === 'request.transition' && (x.after as { payout?: unknown }).payout);
    assert.equal((payoutAudit!.after as { payout: { amount_centavos: number } }).payout.amount_centavos, 500000);
    assert.equal(
      (await call('POST', '/staff/payouts', sa, { request_id: id, released_to: 'Again', amount_centavos: 1 })).json().error.code,
      'NOT_MARKED',
    );
    const released = (await call('GET', '/staff/payouts?status=Released', sa)).json();
    assert.equal(released.items.find((x: { request_id: string }) => x.request_id === id).payout.amount_centavos, 500000);
    const dok = await call(
      'POST',
      '/citizen/requests',
      people[6]!.h,
      await withRequiredFiles(app, people[6]!.h, {
        client_uuid: randomUUID(),
        service_key: 'dokyu_indigency',
        form_fields: { purpose: 'Medical Assistance' },
      }),
    );
    assert.equal(
      (await call('POST', '/staff/payouts', sa, { request_id: dok.json().id, released_to: 'Someone' })).json().error.code,
      'NOT_TULONG',
    );
  });

  it('a Tulong release through the transition route still leaves a payout (program default form, no amount)', async () => {
    const id = await approvedAndMarked(people[6]!.h, 'tulong_food');
    const code = (await call('GET', `/citizen/requests/${id}`, people[6]!.h)).json().claim_code;
    const res = await move(sa, id, { to: 'Released', released_to: 'Slot G Tester', claim_code: code });
    assert.equal(res.statusCode, 200, res.body);
    const p = await app.deps.store.repo(C.tulongPayouts).findOne({ request_id: id });
    assert.deepEqual([p!.form, p!.amount_centavos, p!.method], ['Goods', null, 'claim_code']);
  });

  it('the transition route takes the amount released (QA, 1 Dec 2026); a wrong claim code is a 422', async () => {
    const id = await approvedAndMarked(people[7]!.h);
    const wrong = await move(sa, id, { to: 'Released', released_to: 'Slot H Tester', claim_code: 'AAAA-AAAA' });
    assert.equal(wrong.statusCode, 422, wrong.body);
    assert.equal(wrong.json().error.code, 'CLAIM_CODE_MISMATCH');
    const code = (await call('GET', `/citizen/requests/${id}`, people[7]!.h)).json().claim_code;
    const bad = await move(sa, id, { to: 'Released', released_to: 'Slot H Tester', claim_code: code, payout: { amount_centavos: 0 } });
    assert.equal(bad.statusCode, 400, bad.body);
    const res = await move(sa, id, {
      to: 'Released',
      released_to: 'Slot H Tester',
      claim_code: code,
      payout: { form: 'Cash', amount_centavos: 250000 },
    });
    assert.equal(res.statusCode, 200, res.body);
    const p = await app.deps.store.repo(C.tulongPayouts).findOne({ request_id: id });
    assert.deepEqual([p!.form, p!.amount_centavos], ['Cash', 250000]);
  });

  // Relief rules are published for a program's terms (25 Dec 2026): only a change of those may make a rule out of date.
  it('filings, closing, reopening and the auto-close job keep the terms version; new dates, slots or eligibility raise it', async () => {
    const key = 'tulong_food',
      { store } = app.deps;
    const row = async () => (await windowRowFor(store, key))!;
    const terms = async () => termsVersion(await row());
    assert.equal(termsVersion(null), 0);
    const slots = await win(sa, { window: { mode: 'always', from: '', to: '', slots: 5 } }, key);
    assert.equal(slots.statusCode, 200, slots.body);
    const set = await terms();
    assert.equal(set, (await row()).version);
    const filed = await apply(people[7]!.h, key);
    assert.equal(filed.statusCode, 201, filed.body);
    await win(sa, { open: false, reason: 'Counting the budget' }, key);
    await win(sa, { open: true }, key);
    await win(sa, { window: { mode: 'always', from: '', to: '', slots: 5 } }, key);
    assert.deepEqual([await terms(), (await row()).version], [set, set + 3]);

    // A row saved before the terms had their own version answers the row's, and the next filing keeps it.
    const old = await store.repo(C.programWindows).update((await row()).id, { terms_version: undefined });
    assert.equal(termsVersion(old), old.version);
    const next = await apply(people[4]!.h, key);
    assert.equal(next.statusCode, 201, next.body);
    assert.deepEqual([await terms(), (await row()).version], [old.version, old.version + 1]);

    await win(sa, { window: { mode: 'dates', from: '2026-09-01', to: '2026-10-03', slots: 5 } }, key);
    const dated = await terms();
    assert.equal(dated, (await row()).version);
    assert.deepEqual(await autoCloseWindows(app.deps), [key]);
    assert.deepEqual([await terms(), (await row()).version], [dated, dated + 1]);
    await win(sa, { eligibility: { minAge: 18, maxAge: null, barangays: [], oncePer: 'none' } }, key);
    assert.equal(await terms(), (await row()).version);
  });
});
