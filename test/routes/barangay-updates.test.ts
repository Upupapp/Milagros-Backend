// Sakuna restructure step 7 (Kim, 20 Nov 2026): barangay updates. The Tawad barangay secretary (tawad1) sends births,
// deaths and moves for Tawad; the Civil Registrar (mcr1 staff, mcr-head) decides all of them.
// Synthetic residents only (registered here, in Tawad and Matanglad).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ROLE_RULINGS } from '../../src/modules/access/role-rulings.ts';
import { roleByKey } from '../../src/modules/access/portal/roles.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, uploadAs, verifiedCitizen, type H } from '../request-helpers.ts';

describe('Sakuna step 7: barangay updates', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  let tawad1: H;
  let mcr1: H;
  let mcrHead: H;
  let tawadId: string;
  let matangladId: string;
  let n = 0;

  /** A Tawad (or other) resident heading a household with one member. */
  async function fixture(barangay = 'Tawad') {
    const i = ++n;
    const who = await verifiedCitizen(app, { first: `Upd${i}`, last: 'Sample', mobile: `0917555${String(i).padStart(4, '0')}`, barangay });
    const h = await call('POST', '/staff/households', sa, { head: who.accountId, family_name: `Sample${i}` });
    assert.equal(h.statusCode, 201, h.body);
    const m = await call('POST', `/staff/households/${h.json().id}/members`, sa, {
      full_name: `Member${i} Sample`,
      relationship_to_head: 'Son',
      sex: 'Male',
      birthdate: '2010-05-01',
      registration_channel: 'walk_in',
    });
    assert.equal(m.statusCode, 201, m.body);
    const family = m.json().families[0];
    return {
      h: who.h,
      accountId: who.accountId,
      name: `Upd${i} Sample`,
      householdId: h.json().id as string,
      familyId: family.id as string,
      memberId: family.members[0].id as string,
      familyName: `Sample${i}`,
    };
  }
  const proof = (h: H = tawad1) => uploadAs(app, h, 'barangay_update_proof');
  const send = (h: H, body: Record<string, unknown>) =>
    call('POST', '/staff/barangay-updates', h, { client_uuid: randomUUID(), barangay_id: tawadId, event_on: '2026-11-18', ...body });
  const decide = (h: H, u: { id: string; version: number }, decision: 'approve' | 'reject', reason?: string) =>
    call('POST', `/staff/barangay-updates/${u.id}/decision`, h, { expected_version: u.version, decision, ...(reason ? { reason } : {}) });
  async function death(memberId: string) {
    const r = await send(tawad1, {
      kind: 'died',
      person: { kind: 'member', id: memberId },
      proof_kind: 'death_certificate',
      proof_file_ids: [await proof()],
    });
    assert.equal(r.statusCode, 201, r.body);
    return r.json();
  }

  before(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-11-20T02:00:00.000Z') });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    tawad1 = bearer(await signIn(app, staff('tawad1')));
    mcr1 = bearer(await signIn(app, staff('mcr1')));
    mcrHead = bearer(await signIn(app, staff('mcr-head')));
    tawadId = (await app.deps.store.repo(C.barangays).findOne({ name: 'Tawad' }))!.id;
    matangladId = (await app.deps.store.repo(C.barangays).findOne({ name: 'Matanglad' }))!.id;
  });
  after(() => app.close());

  it('gives the page to the barangay hall and the Civil Registrar by role, and not to the broad defaults', () => {
    const items = (key: string) => roleByKey(key)!.grant['residents']?.items['Barangay updates'];
    assert.deepEqual(items('barangay-secretary'), ['View', 'Submit barangay updates']);
    assert.deepEqual(items('punong-barangay'), ['View', 'Submit barangay updates']);
    assert.deepEqual(items('civil-registrar'), ['View', 'Approve births and deaths', 'Approve moves']);
    assert.deepEqual(items('civil-registrar-staff'), ['View', 'Approve births and deaths', 'Approve moves']);
    for (const key of ['mpdc', 'mpdc-staff']) assert.equal(roleByKey(key), undefined, key);
    for (const key of ['mayor', 'administrator', 'auditor', 'kagawad', 'mswdo']) assert.equal(items(key), undefined, key);
    const ruling = ROLE_RULINGS.find((r) => r.id === 'barangay_updates')!;
    assert.deepEqual(Object.keys(ruling.adds).sort(), [
      'barangay-secretary',
      'civil-registrar',
      'civil-registrar-staff',
      'punong-barangay',
    ]);
    const moves = ROLE_RULINGS.find((r) => r.id === 'moves_to_civil_registrar')!;
    for (const key of ['civil-registrar', 'civil-registrar-staff'])
      assert.deepEqual(moves.adds[key], {
        residents: { subs: ['barangay-updates'], items: { 'Barangay updates': ['View', 'Approve moves'] } },
      });
  });

  it('the pickers list the barangay’s people (members with an account once) and families, for staff who send updates', async () => {
    const f = await fixture();
    const people = await call('GET', `/staff/barangay-updates/people?barangay_id=${tawadId}&q=sample`, tawad1);
    assert.equal(people.statusCode, 200, people.body);
    const ids = people.json().items.map((p: { kind: string; id: string }) => `${p.kind}:${p.id}`);
    assert.ok(ids.includes(`individual:${f.accountId}`) && ids.includes(`member:${f.memberId}`), people.body);
    const head = people.json().items.find((p: { id: string }) => p.id === f.accountId);
    assert.deepEqual([head.family_id, head.family_name, head.deceased_on], [f.familyId, f.familyName, null]);
    const families = await call('GET', `/staff/barangay-updates/families?barangay_id=${tawadId}&q=${f.familyName}`, tawad1);
    assert.equal(families.statusCode, 200, families.body);
    assert.deepEqual(families.json().items, [{ id: f.familyId, family_name: f.familyName, head_name: f.name, members: 2 }]);
    assert.equal(
      (await call('GET', `/staff/barangay-updates/people?barangay_id=${matangladId}`, tawad1)).statusCode,
      403,
      'another barangay',
    );
    assert.equal(
      (await call('GET', `/staff/barangay-updates/families?barangay_id=${tawadId}`, mcr1)).json().error.code,
      'MISSING_ACTION',
      'reviewers do not send',
    );
  });

  it('sends each kind as Pending Review; the same form again returns the same update; a second pending one is refused', async () => {
    const f = await fixture();
    const died = await death(f.memberId);
    assert.equal(died.status, 'Pending Review');
    assert.equal(died.barangay, 'Tawad');
    assert.equal(died.submitted_by_name, 'Brgy. Tawad Staff 1');
    assert.deepEqual(died.person, { kind: 'member', id: f.memberId, name: `Member${n} Sample` });
    assert.equal(died.can_decide, false, 'the sender cannot decide');
    const out = await send(tawad1, { kind: 'moved_out', person: { kind: 'individual', id: f.accountId }, moved_to: 'Masbate City' });
    assert.equal(out.statusCode, 201, out.body);
    const born = await send(tawad1, { kind: 'born', family_id: f.familyId, child: { full_name: 'Baby Sample', sex: 'Female' } });
    assert.equal(born.statusCode, 201, born.body);
    assert.equal(born.json().child.relationship_to_head, 'Daughter');
    assert.equal(born.json().proof_kind, null);
    const body = {
      client_uuid: randomUUID(),
      barangay_id: tawadId,
      event_on: '2026-11-17',
      kind: 'moved_in',
      arrival: { head_name: 'Arrival Sample', people: 4, came_from: 'Masbate City', purok: 'Purok 2' },
    };
    const arrived = await call('POST', '/staff/barangay-updates', tawad1, body);
    assert.equal(arrived.statusCode, 201, arrived.body);
    const rid = `bu-${randomUUID()}`;
    const again = await app.inject({
      method: 'POST',
      url: '/api/v1/staff/barangay-updates',
      headers: { ...tawad1, 'x-request-id': rid },
      payload: body,
    });
    assert.equal(again.statusCode, 201, again.body);
    assert.equal(again.json().id, arrived.json().id);
    assert.equal((await app.deps.store.repo(C.auditLog).all({ request_id: rid })).length, 0, 'a replay leaves no audit row');
    const twice = await send(tawad1, {
      kind: 'died',
      person: { kind: 'member', id: f.memberId },
      proof_kind: 'death_certificate',
      proof_file_ids: [await proof()],
    });
    assert.equal(twice.statusCode, 409, twice.body);
    assert.equal(twice.json().error.code, 'DUPLICATE_PENDING');
    assert.equal(
      (await app.deps.store.repo(C.auditLog).find({ where: { action: 'barangay_update.submit', entity_id: died.id } })).length,
      1,
    );
  });

  it('checks each kind’s fields, the date and the barangay', async () => {
    const f = await fixture();
    const code = async (h: H, body: Record<string, unknown>) => {
      const r = await send(h, body);
      return `${r.statusCode} ${r.json().error?.code}`;
    };
    assert.equal(await code(tawad1, { kind: 'moved_out', moved_to: 'Masbate City' }), '400 VALIDATION_FAILED');
    assert.equal(await code(tawad1, { kind: 'moved_out', person: { kind: 'individual', id: f.accountId } }), '400 VALIDATION_FAILED');
    assert.equal(
      await code(tawad1, { kind: 'born', family_id: f.familyId, child: { full_name: 'X Sample', sex: 'Male' }, moved_to: 'Somewhere' }),
      '400 VALIDATION_FAILED',
    );
    assert.equal(
      await code(tawad1, { kind: 'moved_in', arrival: { head_name: 'A', people: 1, came_from: 'B' }, event_on: '2026-11-21' }),
      '400 VALIDATION_FAILED',
      'tomorrow in Manila',
    );
    const bad = await send(tawad1, { kind: 'moved_out', moved_to: 'X' });
    assert.deepEqual(bad.json().error.details[0].path, '/person');
    // Scope: Tawad staff send only for Tawad, and only Tawad's people.
    assert.equal(
      await code(tawad1, { kind: 'moved_in', barangay_id: matangladId, arrival: { head_name: 'A', people: 1, came_from: 'B' } }),
      '403 OUT_OF_SCOPE',
    );
    const other = await fixture('Matanglad');
    assert.equal(
      await code(tawad1, { kind: 'moved_out', person: { kind: 'individual', id: other.accountId }, moved_to: 'X' }),
      '404 NOT_FOUND',
    );
    assert.equal(
      await code(tawad1, { kind: 'born', family_id: other.familyId, child: { full_name: 'X Sample', sex: 'Male' } }),
      '404 NOT_FOUND',
    );
    assert.equal(await code(mcr1, { kind: 'moved_in', arrival: { head_name: 'A', people: 1, came_from: 'B' } }), '403 MISSING_ACTION');
  });

  it('a death needs the death certificate, or a barangay certification with a supporting document', async () => {
    const f = await fixture();
    const person = { kind: 'member', id: f.memberId };
    const none = await send(tawad1, { kind: 'died', person });
    assert.equal(none.statusCode, 400);
    assert.equal(none.json().error.code, 'PROOF_REQUIRED');
    assert.match(none.json().error.message, /Municipal Form 103/);
    const certNoFile = await send(tawad1, { kind: 'died', person, proof_kind: 'death_certificate' });
    assert.equal(certNoFile.json().error.code, 'PROOF_REQUIRED');
    const one = await send(tawad1, {
      kind: 'died',
      person,
      proof_kind: 'barangay_certification',
      supporting_kind: 'burial_permit',
      proof_file_ids: [await proof()],
    });
    assert.equal(one.statusCode, 400);
    assert.equal(one.json().error.code, 'PROOF_REQUIRED');
    const noSupport = await send(tawad1, {
      kind: 'died',
      person,
      proof_kind: 'barangay_certification',
      proof_file_ids: [await proof(), await proof()],
    });
    assert.equal(noSupport.json().error.code, 'PROOF_REQUIRED');
    const ok = await send(tawad1, {
      kind: 'died',
      person,
      proof_kind: 'barangay_certification',
      supporting_kind: 'medical_certificate',
      proof_file_ids: [await proof(), await proof()],
    });
    assert.equal(ok.statusCode, 201, ok.body);
    assert.deepEqual(
      [ok.json().proof_kind, ok.json().supporting_kind, ok.json().proof_file_ids.length],
      ['barangay_certification', 'medical_certificate', 2],
    );
  });

  it('the Civil Registrar approves a death: the person is marked deceased, with the proof readable only through the update', async () => {
    const f = await fixture();
    const u = await death(f.memberId);
    const detail = await call('GET', `/staff/barangay-updates/${u.id}`, mcr1);
    assert.equal(detail.statusCode, 200, detail.body);
    const d = detail.json();
    assert.equal(d.can_decide, true);
    assert.deepEqual(
      [d.subject.person.name, d.subject.person.family_name, d.subject.person.birthdate, d.subject.person.deceased_on],
      [`Member${n} Sample`, f.familyName, '2010-05-01', null],
    );
    assert.equal(d.proof.length, 1);
    assert.equal(d.proof[0].mime, 'image/png');
    const raw = await app.inject({ method: 'GET', url: `/api/v1/staff/barangay-updates/${u.id}/proof/${d.proof[0].id}`, headers: mcr1 });
    assert.equal(raw.statusCode, 200);
    assert.equal(raw.headers['content-type'], 'image/png');
    assert.equal((await call('GET', `/files/${d.proof[0].id}/url`, mcr1)).json().error.code, 'SCOPED_EVIDENCE_ROUTE_REQUIRED');
    assert.equal(
      (await call('GET', `/files/${d.proof[0].id}`, bearer(await signIn(app, staff('mswdo2'))))).statusCode,
      403,
      'residents staff without the page',
    );
    const ok = await decide(mcr1, u, 'approve');
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(ok.json().status, 'Approved');
    assert.equal(ok.json().effect, 'Marked as deceased on 18 Nov 2026.');
    assert.equal(ok.json().reviewed_by_name, 'Civil Registrar Staff 1');
    const m = (await app.deps.store.repo(C.familyMembers).get(f.memberId))!;
    assert.equal(m.deceased_on, '2026-11-18');
    // Kim 20 Nov 2026: the household pages show it (staff household JSON and the app's family members).
    const staffMember = (await call('GET', `/staff/households/${f.householdId}`, sa))
      .json()
      .families[0].members.find((x: { id: string }) => x.id === f.memberId);
    assert.deepEqual([staffMember.deceased_on, staffMember.moved_out_on, staffMember.moved_to], ['2026-11-18', null, null]);
    const appMember = (await call('GET', '/citizen/household', f.h))
      .json()
      .members.find((x: { individualId: string }) => x.individualId === f.memberId);
    assert.deepEqual([appMember.deceasedOn, appMember.movedOutOn, appMember.movedTo], ['2026-11-18', null, null]);
    const logged = await app.deps.store.repo(C.profileChanges).all({ account_id: f.accountId, field: 'family_member.updated' });
    assert.ok(logged.some((c) => (c.new_value as { deceased_on?: string }).deceased_on === '2026-11-18'));
    const audit = await app.deps.store.repo(C.auditLog).find({ where: { action: 'barangay_update.decide', entity_id: u.id } });
    assert.equal(audit.length, 1);
    assert.ok(JSON.stringify(audit[0]!.after).includes('"deceased_on":"[withheld]"'), 'item 16: the field is named, the date withheld');
    const again = await send(tawad1, {
      kind: 'died',
      person: { kind: 'member', id: f.memberId },
      proof_kind: 'death_certificate',
      proof_file_ids: [await proof()],
    });
    assert.equal(again.statusCode, 409);
    assert.equal(again.json().error.code, 'ALREADY_RECORDED');
    const later = await decide(mcr1, ok.json(), 'reject', 'Sample');
    assert.equal(later.json().error.code, 'ALREADY_DECIDED');
  });

  it('moves go to the Civil Registrar, head and staff; the barangay that sent one cannot decide it', async () => {
    const f = await fixture();
    const r = await send(tawad1, { kind: 'moved_out', person: { kind: 'individual', id: f.accountId }, moved_to: 'Masbate City' });
    assert.equal(r.statusCode, 201, r.body);
    const refused = await decide(tawad1, r.json(), 'approve');
    assert.equal(refused.statusCode, 403);
    assert.equal(refused.json().error.code, 'MISSING_ACTION');
    assert.match(refused.json().error.message, /Approve moves/);
    const ok = await decide(mcr1, r.json(), 'approve');
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(ok.json().effect, 'Marked as moved out on 18 Nov 2026, to Masbate City.');
    const ind = (await app.deps.store.repo(C.individuals).findOne({ account_id: f.accountId }))!;
    assert.deepEqual([ind.moved_out_on, ind.moved_to], ['2026-11-18', 'Masbate City']);
    assert.equal((await app.deps.store.repo(C.profileChanges).all({ account_id: f.accountId, field: 'moved_out_on' })).length, 1);
    const people = (await call('GET', `/staff/barangay-updates/people?barangay_id=${tawadId}&q=Upd${n}`, tawad1)).json().items;
    assert.equal(people.find((p: { id: string }) => p.id === f.accountId).moved_out_on, '2026-11-18');
    // An arrival is recorded only.
    const families = await app.deps.store.repo(C.families).count();
    const a = await send(tawad1, { kind: 'moved_in', arrival: { head_name: 'Arrival Sample', people: 3, came_from: 'Mandaon' } });
    const rec = await decide(mcrHead, a.json(), 'approve');
    assert.equal(rec.statusCode, 200, rec.body);
    assert.equal(
      rec.json().effect,
      'Arrival recorded: 3 people with Arrival Sample, from Mandaon. Register them through the usual resident registration.',
    );
    assert.equal(await app.deps.store.repo(C.families).count(), families);
  });

  it('approving a birth adds the child to the family', async () => {
    const f = await fixture();
    const r = await send(tawad1, {
      kind: 'born',
      family_id: f.familyId,
      event_on: '2026-11-19',
      child: { full_name: 'Newborn Sample', sex: 'Male' },
      proof_kind: 'birth_certificate',
      proof_file_ids: [await proof()],
    });
    assert.equal(r.statusCode, 201, r.body);
    assert.equal((await decide(tawad1, r.json(), 'approve')).json().error.code, 'MISSING_ACTION', 'births are the Civil Registrar’s');
    const ok = await decide(mcr1, r.json(), 'approve');
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(ok.json().effect, `Added Newborn Sample to the ${f.familyName} family, born 19 Nov 2026.`);
    const members = await app.deps.store.repo(C.familyMembers).all({ family_id: f.familyId });
    const baby = members.find((m) => m.full_name === 'Newborn Sample')!;
    assert.deepEqual(
      [baby.relationship_to_head, baby.sex, baby.birthdate, baby.source, baby.position, baby.linked_account_id, baby.is_pwd],
      ['Son', 'Male', '2026-11-19', 'Barangay update', 2, null, false],
    );
    const hh = await call('GET', `/staff/households/${f.householdId}`, sa);
    assert.equal(hh.json().counts.residents, 3);
  });

  it('rejecting needs a reason and changes nothing; nobody decides their own update; a stale version is refused', async () => {
    const f = await fixture();
    const u = await death(f.memberId);
    const noReason = await decide(mcr1, u, 'reject');
    assert.equal(noReason.statusCode, 400);
    assert.equal(noReason.json().error.code, 'REASON_REQUIRED');
    const stale = await decide(mcr1, { id: u.id, version: u.version + 5 }, 'reject', 'Wrong person');
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().error.code, 'VERSION_CONFLICT');
    assert.equal((await decide(tawad1, u, 'approve')).json().error.code, 'MISSING_ACTION', 'the barangay does not decide');
    const no = await decide(mcr1, u, 'reject', 'The certificate names another person.');
    assert.equal(no.statusCode, 200, no.body);
    assert.deepEqual(
      [no.json().status, no.json().decision_reason, no.json().effect],
      ['Rejected', 'The certificate names another person.', null],
    );
    assert.equal((await app.deps.store.repo(C.familyMembers).get(f.memberId))!.deceased_on ?? null, null);
    // The Super Admin can send and decide, but not their own.
    const own = await send(sa, { kind: 'moved_in', arrival: { head_name: 'Own Sample', people: 1, came_from: 'Aroroy' } });
    assert.equal(own.statusCode, 201, own.body);
    const self = await decide(sa, own.json(), 'approve');
    assert.equal(self.statusCode, 403);
    assert.equal(self.json().error.code, 'SELF_REVIEW');
    assert.equal((await decide(mcrHead, own.json(), 'approve')).statusCode, 200);
  });

  it('lists newest first with kind and status filters and per-kind counts, limited to the reader’s barangays', async () => {
    const f = await fixture();
    await death(f.memberId);
    const other = await fixture('Matanglad');
    const m = await call('POST', '/staff/barangay-updates', sa, {
      client_uuid: randomUUID(),
      barangay_id: matangladId,
      event_on: '2026-11-18',
      kind: 'moved_out',
      person: { kind: 'individual', id: other.accountId },
      moved_to: 'Mobo',
    });
    assert.equal(m.statusCode, 201, m.body);
    const all = (await call('GET', '/staff/barangay-updates?limit=200', mcrHead)).json();
    assert.ok(all.items.some((u: { barangay: string }) => u.barangay === 'Matanglad'));
    assert.equal(all.counts.all, all.items.length);
    assert.equal(all.counts.all, all.counts.born + all.counts.died + all.counts.moved_in + all.counts.moved_out);
    const sorted = [...all.items].sort((a: { submitted_at: string }, b: { submitted_at: string }) =>
      b.submitted_at.localeCompare(a.submitted_at),
    );
    assert.deepEqual(
      all.items.map((u: { submitted_at: string }) => u.submitted_at),
      sorted.map((u: { submitted_at: string }) => u.submitted_at),
    );
    const mine = (await call('GET', '/staff/barangay-updates?limit=200', tawad1)).json();
    assert.ok(mine.items.length > 0 && mine.items.every((u: { barangay: string }) => u.barangay === 'Tawad'));
    assert.equal((await call('GET', `/staff/barangay-updates/${m.json().id}`, tawad1)).json().error.code, 'OUT_OF_SCOPE');
    const died = (await call('GET', '/staff/barangay-updates?kind=died&status=Pending%20Review&limit=200', mcr1)).json();
    assert.ok(
      died.items.length > 0 &&
        died.items.every((u: { kind: string; status: string }) => u.kind === 'died' && u.status === 'Pending Review'),
    );
    assert.equal(died.counts.died, died.items.length);
    const page = (await call('GET', '/staff/barangay-updates?limit=1', mcr1)).json();
    assert.equal(page.items.length, 1);
    assert.ok(page.next_cursor);
    const next = (await call('GET', `/staff/barangay-updates?limit=1&cursor=${page.next_cursor}`, mcr1)).json();
    assert.notEqual(next.items[0].id, page.items[0].id);
    assert.equal(
      (await call('GET', '/staff/barangay-updates', bearer(await signIn(app, staff('viewer'))))).statusCode,
      403,
      'the auditor does not get it by default',
    );
  });
});
