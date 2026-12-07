// Sectors filter (owner, 7 Dec 2026): GET /staff/resident-analytics?sector=… narrows every figure to the residents in
// that sector (the registry's rule), keeps the scope, refuses an unknown key, and the verification queue item carries
// the resident's `sectors`. Synthetic demo residents only.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C, type FamilyMemberRow, type IndividualRow, type ResidentAccountRow } from '../../src/data/collections.ts';
import { readZip } from '../../src/lib/zip.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

describe('Residents overview: sectors filter', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  beforeEach(async () => {
    app = await buildDemoApp();
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
  });
  afterEach(() => app.close());
  const get = async (path: string, h: H, status = 200) => {
    const r = await call('GET', path, h);
    assert.equal(r.statusCode, status, r.body);
    return r.json();
  };
  const repo = {
    accounts: () => app.deps.store.repo(C.residentAccounts),
    records: () => app.deps.store.repo(C.individuals),
    members: () => app.deps.store.repo(C.familyMembers),
  };
  const recordOf = async (a: ResidentAccountRow) => (await repo.records().findOne({ account_id: a.id }))!;
  const flag = async (a: ResidentAccountRow, patch: Partial<IndividualRow>) =>
    repo.records().update((await recordOf(a)).id, patch as never);
  const flagMember = (m: FamilyMemberRow, patch: Partial<FamilyMemberRow>) => repo.members().update(m.id, patch as never);

  /**
   * The demo seed, with persons with disability marked: the Tawad household head (verified, with a Resident ID), a
   * Bacolod resident waiting for verification (no household), an unlinked staff-entered member of the Matanglad household;
   * and two who do not count: a Matanglad resident and a Bacolod household member, both recorded as deceased.
   */
  async function markPwd() {
    for (const r of await repo.records().all()) await repo.records().update(r.id, { is_pwd: false });
    for (const m of await repo.members().all()) await repo.members().update(m.id, { is_pwd: false });
    const homes = await app.deps.store.repo(C.households).all();
    const members = await repo.members().all();
    const owners = new Set(homes.map((h) => h.owner_account_id));
    const linked = new Set(members.map((m) => m.linked_account_id).filter(Boolean));
    const accounts = await repo.accounts().all();
    const home = (b: string) => homes.find((h) => h.barangay === b)!;
    const head = accounts.find((a) => a.id === home('Tawad').owner_account_id)!;
    const waiting = accounts.find(
      (a) => a.barangay === 'Bacolod' && a.status === 'Pending Review' && !owners.has(a.id) && !linked.has(a.id),
    )!;
    const gone = accounts.find((a) => a.barangay === 'Matanglad' && a.status === 'Pending Review' && !owners.has(a.id))!;
    const member = members.find((m) => m.household_id === home('Matanglad').id && !m.linked_account_id)!;
    const goneMember = members.find((m) => m.household_id === home('Bacolod').id && !m.linked_account_id)!;
    assert.ok(head && waiting && gone && member && goneMember, 'the demo seed has the residents this test marks');
    await flag(head, { is_pwd: true });
    await flag(waiting, { is_pwd: true });
    await flag(gone, { is_pwd: true, deceased_on: '2026-11-01' });
    await flagMember(member, { is_pwd: true, source: 'Admin Portal', registration_channel: 'walk_in' });
    await flagMember(goneMember, { is_pwd: true, deceased_on: '2026-11-01' });
    return { head, waiting, gone, homes: { tawad: home('Tawad'), matanglad: home('Matanglad'), bacolod: home('Bacolod') } };
  }

  it('sector narrows every figure, households to those with a member in it, and is echoed', async () => {
    const all = await get('/staff/resident-analytics', sa);
    assert.equal(all.sector, null);
    assert.equal(all.filters.sector, null);
    // Senior by age: no account is 60 or older, but a living Bacolod member born in 1948 is, so one household counts.
    const sen = await get('/staff/resident-analytics?sector=senior', sa);
    assert.equal(sen.registrations.data.registered, 0);
    assert.equal(sen.households.data.households, 1);
    assert.equal(sen.demographics.data.age_by_sex.total, 0);
    assert.ok(sen.summary.includes('No senior citizens are registered.'), sen.summary.join(' | '));
    // Marked as deceased below, that member no longer counts, so Bacolod's household is not a household with a PWD.
    await markPwd();
    const b = await get('/staff/resident-analytics?sector=pwd', sa);
    assert.equal(b.sector, 'pwd');
    assert.equal(b.filters.sector, 'pwd');
    for (const k of ['registrations', 'verification', 'funnel', 'digital_id', 'channels', 'households', 'demographics'])
      assert.equal(b[k].status, 'available', k);
    // Registered: the head and the waiting resident; the deceased resident does not count.
    const reg = b.registrations.data;
    assert.equal(reg.registered, 2);
    assert.equal(reg.registered_in_range, 2);
    assert.deepEqual(
      reg.by_barangay.filter((x: { registered: number }) => x.registered).map((x: { barangay: string }) => x.barangay),
      ['Bacolod', 'Tawad'],
    );
    assert.ok(all.registrations.data.registered > reg.registered, 'narrower than every resident');
    // Verification: only the waiting resident (the deceased one also waits, but is not in the sector).
    assert.equal(b.verification.data.waiting, 1);
    assert.deepEqual(b.verification.data.by_status, { 'Pending Review': 1, Resubmitted: 0 });
    assert.ok(all.verification.data.waiting > 1);
    assert.equal(b.series.cards.waiting.data.points.at(-1).value, 1, 'the series counts the sector too');
    // Funnel: both signed up and submitted; the head is verified and has a Resident ID.
    assert.deepEqual(
      [b.funnel.data.signed_up, b.funnel.data.submitted_verification, b.funnel.data.verified, b.funnel.data.id_issued],
      [2, 2, 1, 1],
    );
    assert.equal(b.digital_id.data.issued, 1);
    assert.equal(b.digital_id.data.verified_without_id, 0);
    // Households with at least one member in the sector: Tawad (its head) and Matanglad (a staff-entered member).
    assert.equal(b.households.data.households, 2);
    assert.ok(all.households.data.households > 2);
    // Channels: the two accounts, and the one staff-entered member (walk-in).
    assert.equal(b.channels.data.resident_accounts.app, 2);
    assert.deepEqual(
      [
        b.channels.data.staff_entered_people.walk_in,
        b.channels.data.staff_entered_people.outreach,
        b.channels.data.staff_entered_people.not_recorded,
      ],
      [1, 0, 0],
    );
    assert.equal(b.demographics.data.age_by_sex.total, 2);
    assert.ok(b.summary.includes('2 persons with disability are registered.'), b.summary.join(' | '));
    assert.ok(
      b.summary.some((x: string) => x.startsWith('1 person with disability is waiting for verification now')),
      b.summary.join(' | '),
    );

    // compare=previous reads the same sector.
    const cmp = await get('/staff/resident-analytics?sector=pwd&compare=previous', sa);
    assert.equal(cmp.compare.blocks.registrations.data.registered_in_range, 0);
  });

  it('a value that is not a sector key is 400 VALIDATION_FAILED', async () => {
    for (const v of ['student', 'PWD', 'solo-parent', ''])
      for (const path of [
        '/staff/resident-analytics',
        '/staff/overview-exports/residents?format=xlsx&',
        '/staff/verification-queue',
        '/staff/households',
      ]) {
        const r = await call('GET', `${path}${path.includes('?') ? '' : '?'}sector=${encodeURIComponent(v)}`, sa);
        assert.equal(r.statusCode, 400, `${path} ${v}: ${r.body}`);
        assert.equal(r.json().error.code, 'VALIDATION_FAILED');
      }
  });

  it('the scope still applies: a barangay staff member sees their barangay of the sector only', async () => {
    const { homes } = await markPwd();
    const tawad1 = bearer(await signIn(app, staff('tawad1')));
    const t = await get('/staff/resident-analytics?sector=pwd', tawad1);
    assert.deepEqual(
      t.registrations.data.by_barangay.map((x: { barangay: string; registered: number }) => [x.barangay, x.registered]),
      [['Tawad', 1]],
    );
    assert.equal(t.registrations.data.registered, 1);
    assert.equal(t.households.data.households, 1);
    assert.equal(t.verification.data.waiting, 0);
    assert.ok(t.summary.includes('1 person with disability is registered.'), t.summary.join(' | '));
    const matanglad = await app.deps.store.repo(C.barangays).findOne({ name: 'Matanglad' });
    assert.equal((await call('GET', `/staff/resident-analytics?sector=pwd&barangay_id=${matanglad!.id}`, tawad1)).statusCode, 403);
    // The barangay filter and the sector together: Matanglad's household counts through its member, no account does.
    const m = await get(`/staff/resident-analytics?sector=pwd&barangay_id=${matanglad!.id}`, sa);
    assert.equal(m.registrations.data.registered, 0);
    assert.equal(m.households.data.households, 1);
    assert.ok(m.summary.includes('No persons with disability are registered in Barangay Matanglad.'), m.summary.join(' | '));
    assert.equal(homes.matanglad.barangay, 'Matanglad');
  });

  it('the export reads the same sector and names it', async () => {
    await markPwd();
    const page = await get('/staff/resident-analytics?sector=pwd', sa);
    const r = await call('GET', '/staff/overview-exports/residents?format=xlsx&sector=pwd', sa);
    assert.equal(r.statusCode, 200, r.body);
    const text = [...readZip(r.rawPayload)].map(([, v]) => v.toString('utf8')).join('\n');
    assert.ok(text.includes('Persons with Disability'), 'the title names the sector');
    assert.ok(text.includes(page.summary[0]), 'the same summary sentences');
  });

  it('the verification queue item and the review carry the resident’s sectors', async () => {
    const { head, waiting } = await markPwd();
    await flag(head, { is_solo_parent: true, is_four_ps_beneficiary: true });
    // Senior by age (60+ today, on the resident's record), with no senior flag.
    await flag(waiting, { birthdate: '1950-01-01', is_senior_citizen: false });
    const q = await get('/staff/verification-queue?status=all&limit=200', sa);
    const of = (id: string) => q.items.find((x: { resident_id: string }) => x.resident_id === id);
    assert.deepEqual(of(head.id).sectors, ['pwd', 'solo_parent', 'four_ps']);
    assert.deepEqual(of(waiting.id).sectors, ['senior', 'pwd']);
    for (const x of q.items) assert.ok(Array.isArray(x.sectors), 'every item has sectors');
    assert.ok(
      q.items.some((x: { sectors: string[] }) => x.sectors.length === 0),
      'an empty list when none is recorded',
    );
    const review = await get(`/staff/verification/${of(waiting.id).id}`, sa);
    assert.deepEqual(review.submission.sectors, ['senior', 'pwd']);
  });

  it('the verification queue and the households list take the same sector', async () => {
    const { head, waiting, gone, homes } = await markPwd();
    const ids = (r: { items: Array<{ id: string; resident_id?: string }> }, k: 'id' | 'resident_id') => r.items.map((x) => x[k]).sort();
    // Queue: open only the waiting resident (the deceased one also waits, but is not counted); all: the head too.
    const open = await get('/staff/verification-queue?sector=pwd', sa);
    assert.deepEqual(ids(open, 'resident_id'), [waiting.id]);
    assert.equal(open.total, 1);
    const ov = await get('/staff/resident-analytics?sector=pwd', sa);
    assert.equal(open.total, ov.verification.data.waiting, 'the queue lists what the overview counts');
    const every = await get('/staff/verification-queue?sector=pwd&status=all', sa);
    assert.deepEqual(ids(every, 'resident_id'), [head.id, waiting.id].sort());
    assert.ok(!every.items.some((x: { resident_id: string }) => x.resident_id === gone.id));
    assert.ok((await get('/staff/verification-queue?status=all', sa)).total > every.total);
    // Households: those with at least one member in the sector, as the overview counts them.
    const hh = await get('/staff/households?sector=pwd', sa);
    assert.deepEqual(ids(hh, 'id'), [homes.tawad.id, homes.matanglad.id].sort());
    assert.equal(hh.total, ov.households.data.households);
    assert.deepEqual(ids(await get('/staff/households?sector=fisherfolk', sa), 'id'), []);
    // Scope still applies.
    const tawad1 = bearer(await signIn(app, staff('tawad1')));
    assert.deepEqual(ids(await get('/staff/households?sector=pwd', tawad1), 'id'), [homes.tawad.id]);
    assert.deepEqual(ids(await get('/staff/verification-queue?sector=pwd', tawad1), 'resident_id'), []);
  });

  it('the households list counts a senior by age through a member', async () => {
    const homes = await app.deps.store.repo(C.households).all();
    const bacolod = homes.find((h) => h.barangay === 'Bacolod')!;
    assert.deepEqual(
      (await get('/staff/households?sector=senior', sa)).items.map((x: { id: string }) => x.id),
      [bacolod.id],
      'the living member born in 1948',
    );
  });
});
