import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { matchOf, scanAll } from '../../src/modules/duplicates/matcher.ts';
import { ensureVulnerability } from '../../src/modules/residents/vulnerability.ts';
import { bearer, buildDemoApp, PERLITA, signIn } from '../helpers.ts';
import { normalArrivalFixture } from '../normal-arrival-fixtures.ts';
import { caller, staff, uploadAs, verifiedCitizen, type H, withRequiredFiles } from '../request-helpers.ts';

describe('duplicate accounts (Sprint 11)', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00.000Z');
  let call: ReturnType<typeof caller>;
  let sa: H;
  let tawad1: H;
  let viewer: H;

  /** A second sign-up with the same name, birthdate and barangay but its own mobile and email. */
  async function secondSignUp(first: string, last: string, mobile: string, barangay: string, birthdate = '1988-03-15') {
    const email = `${first}.${last}.2@example.com`.toLowerCase();
    const reg = await call(
      'POST',
      '/citizen/register',
      {},
      {
        first_name: first,
        last_name: last,
        birthdate,
        sex: 'Female',
        mobile,
        email,
        barangay,
        password: 'Sample-Pass2',
        terms_accepted: true,
      },
    );
    assert.equal(reg.statusCode, 201, reg.body);
    await app.deps.background.drain();
    const h = bearer(await signIn(app, email, 'Sample-Pass2'));
    const userId = (await call('GET', '/auth/me', h)).json().user.id as string;
    const account = (await app.deps.store.repo(C.residentAccounts).findOne({ user_id: userId }))!;
    return { h, userId, account };
  }
  /** A sign-up is matched in the background, so what waits there is finished first. */
  const pairOf = async (bAccountId: string) => {
    await app.deps.background.drain();
    return (await app.deps.store.repo(C.duplicateCandidates).findOne({ b_account_id: bAccountId }))!;
  };

  before(async () => {
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    // No sample role holds "Duplicate accounts" yet: the Super Admin adds it to the Tawad secretary (Verify).
    const cur = (await call('GET', '/staff/users/tawad1', sa)).json().person;
    const res = await call('PUT', '/staff/users/tawad1/grants', sa, {
      tabs: {
        ...cur.tabs,
        residents: {
          subs: [...cur.tabs.residents.subs, 'duplicate-accounts'],
          items: { ...cur.tabs.residents.items, 'Duplicate accounts': ['View', 'Verify'] },
        },
      },
    });
    assert.equal(res.statusCode, 200, res.body);
    tawad1 = bearer(await signIn(app, staff('tawad1')));
    viewer = bearer(await signIn(app, staff('viewer')));
  });
  after(() => app.close());

  it('the matcher rules: name + birthdate + barangay, shared mobile / email, name + birthdate elsewhere', () => {
    const base = {
      first_name: 'José',
      last_name: 'Rizal',
      birthdate: '1990-01-01',
      barangay_id: 'b1',
      mobile: '09170000001',
      email: 'a@x.ph',
    } as never;
    const m = (o: object) => matchOf(base, { ...(base as object), mobile: '09170000002', email: 'b@x.ph', ...o } as never);
    assert.equal(m({})?.rule, 'name_birthdate_barangay');
    assert.equal(m({ first_name: 'Jose' })?.score, 100, 'accents and case are ignored');
    assert.equal(m({ barangay_id: 'b2' })?.rule, 'name_birthdate');
    assert.equal(m({ first_name: 'Ana', mobile: '+639170000001' })?.rule, 'mobile');
    assert.equal(m({ first_name: 'Ana', email: 'A@X.PH' })?.rule, 'email');
    assert.equal(m({ birthdate: '1991-01-01', barangay_id: 'b2' }), null);
  });

  it('the demo second sign-up of Perlita is flagged on boot; the nightly scan does not flag a pair twice', async () => {
    const perlitaDup = await app.deps.store.repo(C.residentAccounts).findOne({ resident_no: 'MM-RES-2024-9002-DUP' });
    const d = await pairOf(perlitaDup!.id);
    assert.equal(d.match.rule, 'name_birthdate_barangay');
    assert.equal(d.barangay, 'Matanglad');
    const perlita = bearer(await signIn(app, PERLITA));
    const mine = (await call('GET', '/citizen/duplicates', perlita)).json();
    assert.equal(mine.items[0].ref, d.ref);
    assert.equal(mine.items[0].other.mobile, '09XX XXX 9012', 'masked');
    assert.equal(mine.items[0].can_respond, true);
    assert.equal(await scanAll(app.deps.store, clock), 0);
    // The second sign-up sees nothing: alerts go to the verified owner.
    const dupH = bearer(await signIn(app, 'perlita.quiambao.dup@example.com'));
    assert.deepEqual((await call('GET', '/citizen/duplicates', dupH)).json().items, []);
    assert.equal((await call('POST', `/citizen/duplicates/${d.id}/resolve`, dupH, { response: 'confirmed' })).statusCode, 404);
  });

  it('a sign-up matching a verified resident is flagged at registration and the owner is told; "Yes, this is me" blocks the second account', async () => {
    const carmen = await verifiedCitizen(app, { first: 'Carmen', last: 'Delacruz', mobile: '09171231001', barangay: 'Tawad' });
    const second = await secondSignUp('Carmen', 'Delacruz', '09171231002', 'Tawad');
    const d = await pairOf(second.account.id);
    assert.equal(d.a_account_id, carmen.accountId, 'the verified account is kept');
    assert.equal(d.detected_by, 'register');
    const note = (await app.deps.store.repo(C.notifications).all({ user_id: carmen.userId })).find((n) => n.kind === 'duplicate.detected');
    assert.equal(note?.deep_link, `milagros://duplicates/${d.id}`);

    const res = await call('POST', `/citizen/duplicates/${d.id}/resolve`, carmen.h, { response: 'confirmed' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().resolution, 'same');
    assert.equal(res.json().can_respond, false);
    assert.equal(
      (await call('POST', `/citizen/duplicates/${d.id}/resolve`, carmen.h, { response: 'reported' })).json().error.code,
      'ALREADY_ANSWERED',
    );
    const b = await app.deps.store.repo(C.residentAccounts).require(second.account.id);
    assert.equal(b.blocked, true);
    const v = await call('POST', '/citizen/verification', second.h, {
      id_type: 'PhilSys',
      id_scan_file_id: await uploadAs(app, second.h, 'id_scan'),
      selfie_file_id: await uploadAs(app, second.h, 'selfie'),
      terms_accepted: true,
    });
    assert.equal(v.json().error.code, 'ACCOUNT_BLOCKED');
    await app.deps.background.drain();
    assert.ok((await app.deps.store.repo(C.notifications).all({ user_id: second.userId })).some((n) => n.kind === 'duplicate.blocked'));
    assert.equal((await app.deps.store.repo(C.residentAccounts).get(second.account.id))!.status !== undefined, true);
  });

  it('"No, this is not me" flags the pair for staff, listed first; staff settle it as different people', async () => {
    const lina = await verifiedCitizen(app, { first: 'Lina', last: 'Santos', mobile: '09171232001', barangay: 'Tawad' });
    const second = await secondSignUp('Lina', 'Santos', '09171232002', 'Tawad');
    const d = await pairOf(second.account.id);
    const rep = await call('POST', `/citizen/duplicates/${d.id}/resolve`, lina.h, { response: 'reported' });
    assert.equal(rep.json().status, 'open');
    assert.equal(rep.json().citizen_response, 'reported');
    assert.equal(
      (await app.deps.store.repo(C.residentAccounts).require(second.account.id)).blocked,
      false,
      'nothing is suspended automatically',
    );

    const list = (await call('GET', '/staff/duplicates?status=open', tawad1)).json();
    assert.equal(list.items[0].id, d.id, 'reported pairs come first');
    assert.ok(!list.items.some((x: { barangay: string }) => x.barangay === 'Matanglad'), 'scoped to Tawad');
    const one = list.items[0];
    assert.deepEqual(
      one.sides.map((s: { verified: boolean }) => s.verified),
      [true, false],
    );
    assert.deepEqual(one.same, [true, true, false, false]);
    assert.ok(!JSON.stringify(one).includes('09171232002'), 'mobile numbers are masked');
    assert.equal((await call('GET', `/staff/duplicates/${d.ref}`, tawad1)).json().id, d.id);

    assert.equal((await call('POST', `/staff/duplicates/${d.id}/resolve`, viewer, { decision: 'different' })).statusCode, 403, 'View only');
    const perlitaPair = (await call('GET', '/staff/duplicates', sa))
      .json()
      .items.find((x: { barangay: string }) => x.barangay === 'Matanglad');
    assert.equal(
      (await call('POST', `/staff/duplicates/${perlitaPair.id}/resolve`, tawad1, { decision: 'different' })).statusCode,
      403,
      'out of scope',
    );
    const res = await call('POST', `/staff/duplicates/${d.id}/resolve`, tawad1, { decision: 'different', merge_requests: true });
    assert.equal(res.json().error.code, 'MERGE_NEEDS_SAME');
    const ok = await call('POST', `/staff/duplicates/${d.id}/resolve`, tawad1, { decision: 'different' });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(ok.json().outcome, 'Different people');
    assert.equal(ok.json().can_reopen, true);
    assert.equal(
      (await call('POST', `/staff/duplicates/${d.id}/resolve`, tawad1, { decision: 'same' })).json().error.code,
      'ALREADY_SETTLED',
    );
    const audit = await app.deps.store.repo(C.auditLog).all({ entity_id: d.id });
    // Item 16: the resident's answer is audited too (by user id, as "Resident"). A pair that staff opened by its number is filed
    // under the pair itself (26 Dec 2026). The rows carry the test clock's one time, so their stored order is by id: compare
    // without order.
    assert.deepEqual(audit.map((a) => a.action).sort(), ['duplicate.settle', 'duplicate_candidate.answer', 'duplicate_candidate.read']);
    const answer = audit.find((a) => a.action === 'duplicate_candidate.answer')!;
    assert.deepEqual([answer.actor_user_id, answer.actor_name], [lina.userId, 'Resident']);
  });

  it('a renamed account: the stored match stays as flagged, match_now and details_changed say it no longer matches', async () => {
    const nora = await verifiedCitizen(app, { first: 'Nora', last: 'Villa', mobile: '09171234001', barangay: 'Tawad' });
    const second = await secondSignUp('Nora', 'Villa', '09171234002', 'Tawad');
    const d = await pairOf(second.account.id);
    const flagged = { rule: 'name_birthdate_barangay', fields: ['name', 'birthdate', 'barangay'], score: 100 };

    // Unchanged pair: the current comparison is the stored one.
    const before = (await call('GET', `/staff/duplicates/${d.id}`, sa)).json();
    assert.deepEqual(before.match, flagged);
    assert.deepEqual(before.match_now, flagged);
    assert.equal(before.details_changed, false);
    const mineBefore = (await call('GET', '/citizen/duplicates', nora.h)).json().items.find((x: { id: string }) => x.id === d.id);
    assert.deepEqual(mineBefore.matched_now, mineBefore.matched);
    assert.equal(mineBefore.details_changed, false);

    // The second sign-up changes its first name: no rule matches any more.
    await app.deps.store.run((tx) => tx.repo(C.residentAccounts).update(second.account.id, { first_name: 'Norma' }));
    const after = (await call('GET', `/staff/duplicates/${d.id}`, sa)).json();
    assert.deepEqual(after.match, flagged, 'the stored match is not re-scored');
    assert.equal(after.status, 'open', 'nor is the pair settled');
    assert.equal(after.match_now, null);
    assert.equal(after.details_changed, true);
    assert.deepEqual(
      after.sides.map((s: { name: string }) => s.name.split(' ')[0]),
      ['Nora', 'Norma'],
    );
    const listed = (await call('GET', '/staff/duplicates?status=open', sa)).json().items.find((x: { id: string }) => x.id === d.id);
    assert.equal(listed.details_changed, true);
    const mineAfter = (await call('GET', '/citizen/duplicates', nora.h)).json().items.find((x: { id: string }) => x.id === d.id);
    assert.deepEqual(mineAfter.matched, flagged.fields);
    assert.equal(mineAfter.matched_now, null);
    assert.equal(mineAfter.details_changed, true);

    // A weaker rule still matching (the renamed account now shares the owner's mobile) is a change too.
    await app.deps.store.run((tx) => tx.repo(C.residentAccounts).update(second.account.id, { mobile: '09171234001' }));
    const weaker = (await call('GET', `/staff/duplicates/${d.id}`, sa)).json();
    assert.equal(weaker.match_now.rule, 'mobile');
    assert.equal(weaker.match_now.score, 90);
    assert.equal(weaker.details_changed, true);
    assert.deepEqual(weaker.match, flagged);
  });

  it('same person with merge: the requests move to the kept account in one unit of work; reopen lifts the block', async () => {
    const rosa = await verifiedCitizen(app, { first: 'Rosa', last: 'Lim', mobile: '09171233001', barangay: 'Tawad' });
    const second = await secondSignUp('Rosa', 'Lim', '09171233002', 'Tawad');
    // The second account has a request on file (filed before it was flagged, e.g. a Sakuna report later): synthesised here.
    const r = await call(
      'POST',
      '/citizen/requests',
      rosa.h,
      await withRequiredFiles(app, rosa.h, { client_uuid: randomUUID(), service_key: 'tulong_medical' }),
    );
    assert.equal(r.statusCode, 201, r.body);
    await app.deps.store.run((tx) =>
      tx.repo(C.requests).update(r.json().id, { applicant_user_id: second.userId, applicant_account_id: second.account.id }),
    );
    const d = await pairOf(second.account.id);
    const res = await call('POST', `/staff/duplicates/${d.id}/resolve`, sa, { decision: 'same', merge_requests: true });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json().merged_request_ids, [r.json().id]);
    assert.equal(res.json().outcome, 'Same person: verified account kept');
    const moved = await app.deps.store.repo(C.requests).require(r.json().id);
    assert.equal(moved.applicant_user_id, rosa.userId);
    assert.match(moved.status_history.at(-1)!.remarks!, /Moved from duplicate account/);
    const b = await app.deps.store.repo(C.residentAccounts).require(second.account.id);
    assert.equal(b.blocked, true);
    const sub = await app.deps.store.repo(C.verificationSubmissions).findOne({ account_id: second.account.id });
    assert.equal(sub, null, 'it had not submitted; nothing to reject');

    assert.equal((await call('POST', `/staff/duplicates/${d.id}/reopen`, sa, { reason: 'short' })).statusCode, 400);
    const re = await call('POST', `/staff/duplicates/${d.id}/reopen`, sa, { reason: 'Decided too quickly; checking the ID again.' });
    assert.equal(re.statusCode, 200, re.body);
    assert.equal(re.json().status, 'open');
    assert.equal((await app.deps.store.repo(C.residentAccounts).require(second.account.id)).blocked, false);
    assert.equal((await app.deps.store.repo(C.requests).require(r.json().id)).applicant_user_id, rosa.userId, 'moved requests stay moved');
    assert.equal(
      (await call('POST', `/staff/duplicates/${d.id}/reopen`, sa, { reason: 'Again, for no reason at all.' })).json().error.code,
      'NOT_SETTLED',
    );
  });

  /** The account is deleted at the resident's own request, as the hall does it. */
  async function deleteAccount(h: H) {
    const del = await call('DELETE', '/citizen/account', h, { reason: 'Synthetic test' });
    assert.equal(del.statusCode, 202, del.body);
    for (const step of ['verify', 'complete']) {
      const done = await call('POST', `/staff/privacy-requests/${del.json().id}/${step}`, sa, { note: 'Resident ID checked at the hall' });
      assert.equal(done.statusCode, 200, done.body);
    }
    await app.deps.background.drain();
  }
  const accountOf = (id: string) => app.deps.store.repo(C.residentAccounts).require(id);
  const settleAs = (id: string, decision: 'same' | 'different') => call('POST', `/staff/duplicates/${id}/resolve`, sa, { decision });
  const reopenPair = (id: string) => call('POST', `/staff/duplicates/${id}/reopen`, sa, { reason: 'Checking the two records again.' });

  it('an account deleted at the resident’s request is paired with nobody: their new sign-up goes on as usual', async () => {
    const elena = await verifiedCitizen(app, { first: 'Elena', last: 'Balik', mobile: '09171236001', barangay: 'Tawad' });
    await deleteAccount(elena.h);
    const old = await accountOf(elena.accountId);
    assert.deepEqual([old.blocked, old.first_name], [true, 'Elena'], 'its ID check is still kept, so the old profile still has the name');
    const back = await secondSignUp('Elena', 'Balik', '09171236002', 'Tawad');
    await scanAll(app.deps.store, app.deps.clock);
    assert.equal(await pairOf(back.account.id), null);
  });

  it('a pair flagged before one of its accounts was deleted: the closed one is never kept, and never opened again', async () => {
    const gina = await verifiedCitizen(app, { first: 'Gina', last: 'Pares', mobile: '09171237001', barangay: 'Tawad' });
    const newer = await secondSignUp('Gina', 'Pares', '09171237002', 'Tawad');
    const first = await pairOf(newer.account.id);
    await deleteAccount(gina.h);
    const refused = await settleAs(first.id, 'same');
    assert.deepEqual([refused.statusCode, refused.json().error?.code], [409, 'FIRST_ACCOUNT_DELETED'], refused.body);
    assert.equal((await accountOf(newer.account.id)).blocked, false, 'the account they use now');
    const apart = await settleAs(first.id, 'different');
    assert.equal(apart.statusCode, 200, apart.body);
    assert.equal((await accountOf(newer.account.id)).blocked, false);

    // The other way round: the second one was deleted.
    const hilda = await verifiedCitizen(app, { first: 'Hilda', last: 'Pares', mobile: '09171237003', barangay: 'Tawad' });
    const spare = await secondSignUp('Hilda', 'Pares', '09171237004', 'Tawad');
    const second = await pairOf(spare.account.id);
    assert.equal(second.a_account_id, hilda.accountId);
    await deleteAccount(spare.h);
    const stays = async (what: string) => assert.equal((await accountOf(spare.account.id)).blocked, true, what);
    const different = await settleAs(second.id, 'different');
    assert.match(different.json().history.at(-1).what, /deleted at the resident’s request and stays closed/);
    await stays('Different people');
    assert.equal((await reopenPair(second.id)).statusCode, 200);
    assert.equal((await settleAs(second.id, 'same')).statusCode, 200);
    assert.equal((await reopenPair(second.id)).statusCode, 200);
    await stays('Reopen after Same person');
  });

  it('a record that staff made: "Yes, this is me" leaves the pair to staff, and Same person brings each family member over once', async () => {
    const made = await call('POST', '/staff/residents', sa, {
      firstName: 'Imelda',
      lastName: 'Listado',
      birthdate: '1988-03-15',
      sex: 'Female',
      barangay: 'Tawad',
      classes: [],
    });
    assert.equal(made.statusCode, 201, made.body);
    const record = made.json().id as string;
    const familyOf = async (account: string) => (await app.deps.store.repo(C.families).findOne({ owner_account_id: account }))!;
    const list = async (account: string, full_name: string, birthdate: string) => {
      const r = await call('POST', `/staff/households/${(await familyOf(account)).household_id}/members`, sa, {
        relationship_to_head: 'Daughter',
        full_name,
        birthdate,
      });
      assert.equal(r.statusCode, 201, r.body);
    };
    await list(record, 'Bea Listado', '2015-01-02');
    await list(record, 'Carla Listado', '2017-05-06');
    // At the center's door staff wrote down what each of them needs.
    const needsOf = async (account: string, known: 'medical' | 'mobility', status: 'none' | 'required') => {
      const family = await familyOf(account);
      await app.deps.store.run(async (tx) => {
        const state = await ensureVulnerability(tx, family);
        const what = { status, help: status === 'none' ? '' : 'SYNTHETIC: insulin, kept cool' };
        await tx.repo(C.vulnerability).update(state.id, { members: state.members.map((m) => ({ ...m, [known]: what })) });
      });
    };
    await needsOf(record, 'medical', 'required');
    await needsOf(record, 'mobility', 'required');
    // They sign up themselves and type one of the two in again.
    const imelda = await verifiedCitizen(app, { first: 'Imelda', last: 'Listado', mobile: '09171238001', barangay: 'Tawad' });
    assert.equal((await call('GET', '/citizen/household', imelda.h)).statusCode, 200);
    await list(imelda.accountId, 'bea  listado', '2015-01-02');
    await needsOf(imelda.accountId, 'mobility', 'none');
    const d = await pairOf(record);
    assert.equal(d.a_account_id, imelda.accountId, 'their own sign-up is the one that is kept');

    const own = await call('POST', `/citizen/duplicates/${d.id}/resolve`, imelda.h, { response: 'confirmed' });
    assert.equal(own.statusCode, 200, own.body);
    assert.deepEqual([own.json().status, own.json().citizen_response, own.json().can_respond], ['open', 'confirmed', false]);
    assert.equal((await accountOf(record)).blocked, false, 'its family is still in the registry');
    const again = await call('POST', `/citizen/duplicates/${d.id}/resolve`, imelda.h, { response: 'reported' });
    assert.equal(again.json().error.code, 'ALREADY_ANSWERED');

    const settled = await settleAs(d.id, 'same');
    assert.equal(settled.statusCode, 200, settled.body);
    assert.equal((await accountOf(record)).blocked, true);
    const members = await app.deps.store.repo(C.familyMembers).find({ where: { family_id: (await familyOf(imelda.accountId)).id } });
    assert.deepEqual(
      members
        .filter((m) => m.linked_account_id === null)
        .map((m) => m.full_name.toLowerCase().replace(/\s+/g, ' '))
        .sort(),
      ['bea listado', 'carla listado'],
    );
    // Everyone's needs came along; what the resident's own record already knew stays.
    const joined = (await app.deps.store.repo(C.vulnerability).findOne({ family_id: (await familyOf(imelda.accountId)).id }))!;
    const named = new Map(members.map((m) => [m.id, m.full_name.toLowerCase().replace(/\s+/g, ' ')]));
    assert.deepEqual(joined.members.map((m) => [named.get(m.individual_id) ?? 'the head', m.medical.status, m.mobility.status]).sort(), [
      ['bea listado', 'required', 'none'],
      ['carla listado', 'required', 'required'],
      ['the head', 'required', 'none'],
    ]);
    assert.match(settled.json().history.at(-1).what, /1 household member and what was known of their needs joined/);
  });

  // Last: it gives the sample viewer other rights, to run a center.
  it("Same person waits while anyone of the second account's family is inside a center; Reopen never does", async () => {
    const ana = await verifiedCitizen(app, { first: 'Ana', last: 'Reyes', mobile: '09171235001', barangay: 'Tawad' });
    const second = await secondSignUp('Ana', 'Reyes', '09171235002', 'Tawad');
    const d = await pairOf(second.account.id);
    assert.equal((await call('GET', '/citizen/household', second.h)).statusCode, 200);
    const family = (await app.deps.store.repo(C.families).findOne({ owner_account_id: second.account.id }))!;
    const son = await call('POST', `/staff/households/${family.household_id}/members`, sa, {
      relationship_to_head: 'Son',
      full_name: 'Sample Reyes',
      birthdate: '2015-01-02',
    });
    assert.equal(son.statusCode, 201, son.body);
    const center = await normalArrivalFixture(app, false, 'ana.reyes.2@example.com', 'Sample-Pass2');
    const [head, child] = center.memberIds as [string, string];
    const blocked = async () => (await app.deps.store.repo(C.residentAccounts).require(second.account.id)).blocked;
    const settle = () => call('POST', `/staff/duplicates/${d.id}/resolve`, sa, { decision: 'same' });
    const reopen = async () => {
      const r = await call('POST', `/staff/duplicates/${d.id}/reopen`, sa, { reason: 'Checking the two records again.' });
      assert.equal(r.statusCode, 200, r.body);
    };

    await center.arrive([child]);
    const refused = await settle();
    assert.deepEqual([refused.statusCode, refused.json().error?.code], [409, 'DUPLICATE_STILL_INSIDE'], refused.body);
    assert.equal(await blocked(), false);
    assert.equal((await call('GET', `/staff/duplicates/${d.id}`, sa)).json().status, 'open', 'nothing was changed');
    await center.checkOut([child]);
    const settled = await settle();
    assert.equal(settled.statusCode, 200, settled.body);
    assert.equal(await blocked(), true);

    // The resident's own answer is not held back; Reopen is then the way to let the family be checked out.
    await reopen();
    await center.arrive([head]);
    const own = await call('POST', `/citizen/duplicates/${d.id}/resolve`, ana.h, { response: 'confirmed' });
    assert.equal(own.statusCode, 200, own.body);
    assert.equal(await blocked(), true);
    await reopen();
    assert.equal(await blocked(), false);
    await center.checkOut([head]);
  });
});
