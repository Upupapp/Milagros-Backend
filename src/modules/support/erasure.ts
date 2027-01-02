import { isDeepStrictEqual } from 'node:util';
import { C, type IndividualRow, type PrivacyErasure, type PrivacyRequestRow } from '../../data/collections.ts';
import type { Deps } from '../../container.ts';
import type { CollectionSpec, RepositoryFactory, Row } from '../../ports/repository.ts';
import { appendSystemAudit } from '../audit/audit.ts';
import { revokeAllSessions } from '../identity/sessions.ts';
import { releaseFiles } from '../retention/papers.ts';
import { paymentSubjects, removeRecords, requestSubjects, savedRules, SWEPT_RECORDS } from '../retention/records.ts';
import { decide, periodOver, RETENTION_RECORDS, ruleState, type Subject } from '../retention/rules.ts';
import { isOpen } from '../verification/service.ts';

/**
 * A resident's deletion request (Sprint 26; taken up again by the daily clean-up since 26 Dec 2026). Completing it closes
 * the account and erases what the resident gave by consent. Records under a retention rule go only when the clean-up
 * would take them too (retention/rules.ts `decide`); what stays is listed on the request with the reason. Every night the
 * request is looked at again until nothing holds the profile back, and then it is cleared as well. The audit log stays, and
 * so does what no rule covers (`neverTouched`).
 */

type Erased = Record<string, number>;
const add = (erased: Erased, name: string, n: number) => {
  if (n) erased[name] = (erased[name] ?? 0) + n;
};

/** Record types in the words staff read on the request (desk-X04), also the ones that the retention settings do not list. */
const LABELS: Record<string, string> = {
  ...RETENTION_RECORDS,
  advisory_accountability: 'Advisories sent to the resident',
  evacuation_accountability: 'Evacuation records',
  relief_accountability: 'Relief requests',
  payout_accountability: 'Payouts of assistance',
  family_records: 'Family members, household and care needs',
  problem_reports: 'Problem reports with the replies',
  profile_changes: 'Changes to the profile',
  resident_id: 'Resident ID record',
};

/**
 * A cleared person record. The record itself stays: the household, the family and its members still point at it, and the
 * search at check-in and the list of who needs help to leave read it for every family (26 Dec 2026). Only where it belongs
 * is kept; a new field does not compile until it is named here.
 */
const BLANK_PERSON: Required<Omit<IndividualRow, keyof Row | 'account_id' | 'user_id' | 'barangay' | 'barangay_id' | 'source'>> = {
  first_name: 'Deleted',
  middle_name: null,
  last_name: 'Resident',
  suffix: null,
  sex: null,
  birthdate: null,
  civil_status: null,
  mobile: null,
  mobile_source: null,
  mobile_verified_at: null,
  email: null,
  sitio_purok: null,
  complete_address: null,
  occupation: null,
  educational_attainment: null,
  maiden_name: null,
  place_of_birth: null,
  school_name: null,
  year_or_grade_level: null,
  degree_program_or_course: null,
  last_school_average_grade: null,
  community_involvement: null,
  post_graduation_plans: null,
  is_senior_citizen: false,
  is_pwd: false,
  is_solo_parent: false,
  is_voter: false,
  is_four_ps_beneficiary: false,
  is_farmer: false,
  is_fisherfolk: false,
  rsbsa_no: null,
  fishr_no: null,
  four_ps_since: null,
  photo_file_id: null,
  last_photo_change_at: null,
  family_name: null,
  household: {
    sitio_purok: null,
    complete_address: null,
    housing_ownership: null,
    housing_type: null,
    number_of_rooms: null,
    water_source: null,
    toilet_facility: null,
    electricity_source: null,
    has_internet_access: null,
    monthly_income: null,
  },
  deceased_on: null,
  moved_out_on: null,
  moved_to: null,
};

/** Deletes every row that matches and answers the uploads they name. */
async function erase<T extends Row>(
  tx: RepositoryFactory,
  erased: Erased,
  name: string,
  spec: CollectionSpec<T>,
  where: Partial<T>,
  uploads: (row: T) => (string | null)[] = () => [],
): Promise<(string | null)[]> {
  const rows = await tx.repo(spec).all(where);
  for (const row of rows) await tx.repo(spec).delete(row.id);
  add(erased, name, rows.length);
  return rows.flatMap(uploads);
}

/** What the resident gave by consent, and what reached their account since: always erased. Answers the uploads it named. */
async function eraseConsented(tx: RepositoryFactory, { user_id, account_id }: PrivacyRequestRow, erased: Erased) {
  await erase(tx, erased, 'devices', C.devices, { user_id });
  await erase(tx, erased, 'notification_preferences', C.notificationPreferences, { user_id });
  await erase(tx, erased, 'notifications', C.notifications, { user_id });
  await erase(tx, erased, 'post_likes', C.postLikes, { user_id });
  await erase(tx, erased, 'post_saves', C.postSaves, { user_id });
  await erase(tx, erased, 'post_viewers', C.postViewers, { user_id });
  await erase(tx, erased, 'event_interests', C.eventInterests, { user_id });
  await erase(tx, erased, 'post_comments', C.postComments, { user_id });
  await erase(tx, erased, 'emergency_contacts', C.emergencyContacts, { account_id });
  // Dashboards (Q-53): when the resident first opened their Digital ID; a usage record about them, erased with the account.
  await erase(tx, erased, 'resident_id_claims', C.residentIdClaims, { account_id });
  return [
    ...(await erase(tx, erased, 'wallet_ids', C.walletIds, { account_id }, (w) => [w.front_file_id, w.back_file_id])),
    ...(await erase(tx, erased, 'signatures', C.signatures, { account_id }, (s) => [s.file_id])),
    ...(await erase(tx, erased, 'master_file_documents', C.masterFile, { account_id }, (d) => [d.file_id])),
  ];
}

/**
 * What no rule covers and no clean-up touches, so it stays for good: the list of a completed request names it too (26 Dec
 * 2026). Whether it should go one day is for the LGU to decide.
 */
async function neverTouched(
  tx: RepositoryFactory,
  { user_id, account_id }: Pick<PrivacyRequestRow, 'user_id' | 'account_id'>,
): Promise<[record: string, shows: string, count: number][]> {
  const family = await tx.repo(C.families).findOne({ owner_account_id: account_id });
  const members = family ? await tx.repo(C.familyMembers).count({ family_id: family.id }) : 0;
  const households = await tx.repo(C.households).count({ owner_account_id: account_id });
  const needs = await tx.repo(C.vulnerability).count({ owner_account_id: account_id });
  return [
    ['family_records', 'Shows who belongs to the family and what help they need', (family ? 1 : 0) + members + households + needs],
    [
      'problem_reports',
      'Shows what the resident wrote to the support desk and what was answered',
      await tx.repo(C.problemReports).count({ user_id }),
    ],
    ['profile_changes', 'Shows what the profile said before and after each change', await tx.repo(C.profileChanges).count({ account_id })],
    ['resident_id', 'Shows the number of the ID and until when it was valid', await tx.repo(C.residentIds).count({ account_id })],
  ];
}

interface Review {
  /** Records whose time is over under the rules that count now. */
  over: Subject[];
  kept: PrivacyErasure['kept'];
  /** Nothing that names the resident is kept, and the rule for profiles lets this one go. */
  clear: boolean;
}

/** What is on record of the resident of this request, and what the rules that count at `now` say about it. Only reads. */
async function review(tx: RepositoryFactory, { user_id, account_id }: PrivacyRequestRow, now: Date): Promise<Review> {
  const rules = await savedRules(tx);
  const rule = (record: string) => ruleState(rules, record, now).counts;
  const kept = new Map<string, PrivacyErasure['kept'][number]>();
  const keep = (record: string, reason: string, n: number) => {
    const line = kept.get(`${record}|${reason}`) ?? { record, label: LABELS[record]!, count: 0, reason };
    line.count += n;
    kept.set(`${record}|${reason}`, line);
  };

  const advisories =
    (await tx.repo(C.alertMemberships).count({ user_id })) +
    (await tx.repo(C.alertDeliveries).count({ user_id })) +
    (await tx.repo(C.alertRecipients).count({ user_id }));
  if (advisories)
    keep('advisory_accountability', 'Shows who was warned and when. Kept: the LGU has no deletion rule for it yet', advisories);
  const evacuation =
    (await tx.repo(C.evacuationFamilies).count({ owner_user_id: user_id })) +
    (await tx.repo(C.evacuationRequests).count({ owner_user_id: user_id })) +
    (await tx.repo(C.evacuationMembers).count({ identity_key: `account:${account_id}` }));
  if (evacuation)
    keep(
      'evacuation_accountability',
      'Shows who stayed at a center and what help they got. Kept: the LGU has no deletion rule for it yet',
      evacuation,
    );
  // Asked for at a center or at a desk, and in the app.
  const relief =
    (await tx.repo(C.reliefRequests).count({ owner_user_id: user_id })) +
    (await tx.repo(C.reliefIntakes).count({ owner_user_id: user_id }));
  if (relief)
    keep('relief_accountability', 'Shows what relief the family asked for and got. Kept: the LGU has no deletion rule for it yet', relief);
  const payouts = await tx.repo(C.tulongPayouts).count({ account_id });
  if (payouts)
    keep('payout_accountability', 'Shows what help was paid out, and to whom. Kept: the LGU has no deletion rule for it yet', payouts);

  const requests = await requestSubjects(tx, await tx.repo(C.requests).all({ applicant_user_id: user_id }), now);
  const records: Subject[] = [
    ...(await tx.repo(C.verificationSubmissions).all({ account_id })).map((row) => ({ record: 'verification_documents' as const, row })),
    ...requests.filter((x) => x.record === 'document_requests'),
    ...requests.filter((x) => x.record === 'assistance_applications'),
    ...(await paymentSubjects(tx, await tx.repo(C.payments).all({ account_id }))),
    ...(await tx.repo(C.incidents).all({ user_id })).map((row) => ({ record: 'incident_reports' as const, row })),
  ];
  const over: Subject[] = [];
  for (const s of records) {
    if (s.record === 'incident_reports' && s.row.command_managed) {
      keep(s.record, 'Part of the emergency response record. Kept: the LGU has no deletion rule for it yet', 1);
      continue;
    }
    const d = decide(s, rule(s.record), now);
    if (d.erase) over.push(s);
    else keep(s.record, d.reason, 1);
  }

  // The profile stays while anything else is kept: those records name the resident.
  const profile = kept.size
    ? { over: false as const, reason: 'Needed while the records above are kept' }
    : periodOver(rule('resident_profiles'), (await tx.repo(C.residentAccounts).require(account_id)).created_at, now);
  if (!profile.over) keep('resident_profiles', profile.reason, 1);
  // Named after the profile was decided on, so none of these ever holds it back.
  for (const [record, shows, count] of await neverTouched(tx, { user_id, account_id }))
    if (count) keep(record, `${shows}. Kept: the LGU has no deletion rule for it yet`, count);
  keep('audit_log', 'Accountability record: never erased by a privacy request', 0);
  return { over, kept: [...kept.values()], clear: profile.over };
}

/**
 * Takes what the review let go, and every upload of the resident whose record is gone with it (`named`: uploads of erased
 * rows). Answers whether a cleared profile's sign-in is still at Google, where this server can only refuse it.
 */
async function letGo(
  tx: RepositoryFactory,
  { user_id, account_id }: PrivacyRequestRow,
  { over, clear }: Review,
  erased: Erased,
  named: (string | null)[],
  at: string,
): Promise<boolean> {
  const uploads = [...named];
  let atGoogle = false;
  const own = await tx.repo(C.files).project({ where: { owner_user_id: user_id, deleted_at: null } }, ['id', 'attached_to']);
  const { papers, chat_messages, payments } = await removeRecords(tx, over, at);
  // BE-10: a request's chat goes with it (chat messages follow the request's retention).
  add(erased, 'request_chat_messages', chat_messages);
  add(erased, 'payments', payments);
  if (clear) {
    await tx.repo(C.residentAccounts).update(account_id, {
      first_name: 'Deleted',
      middle_name: null,
      last_name: 'Resident',
      suffix: null,
      birthdate: null,
      sex: null,
      email: null,
      mobile: null,
      mobile_source: null,
      mobile_verified_at: null,
      purok: null,
      address: null,
      civil_status: null,
      occupation: null,
    });
    for (const person of await tx.repo(C.individuals).all({ account_id })) {
      await tx.repo(C.individuals).update(person.id, BLANK_PERSON);
      // The record stays, so its pictures are let go by hand: the one it shows, and older ones the resident sent.
      const older = own.filter((f) => f.attached_to?.entity === 'individual_photo' && f.attached_to.entity_id === person.id);
      for (const id of new Set([person.photo_file_id, ...older.map((f) => f.id)]))
        if (id && (await tx.repo(C.files).get(id))) {
          await tx.repo(C.files).update(id, { attached_to: null });
          uploads.push(id);
        }
      add(erased, 'individuals', 1);
    }
    const user = await tx.repo(C.users).get(user_id);
    if (user) {
      await tx.repo(C.users).update(user_id, { email: null, mobile: null, display_name: 'Deleted resident' });
      const ident = await tx.repo(C.mockIdentities).get(user.auth_uid);
      if (ident) await tx.repo(C.mockIdentities).update(ident.id, { email: null, mobile: null, password_hash: null });
      atGoogle = !ident;
    }
    add(erased, 'resident_profiles', 1);
  }
  // Uploads are only marked: the hourly files clean-up removes the bytes. One that a kept record uses stays with it.
  uploads.push(...own.filter((f) => f.attached_to).map((f) => f.id));
  add(erased, 'files', papers + (await releaseFiles(tx, uploads, at)));
  return atGoogle;
}

export async function eraseResident(deps: Deps, id: string): Promise<void> {
  const { store, clock } = deps;
  await store.run(async (tx) => {
    const r = await tx.repo(C.privacyRequests).get(id);
    if (!r || r.type !== 'delete' || r.status !== 'Released' || r.erasure) return;
    const now = clock.now();
    const at = now.toISOString();
    const erased: Erased = {};
    const named = await eraseConsented(tx, r, erased);
    // desk-X05 (25 Dec 2026): a verification still waiting is closed with the account; nobody can review it any more.
    for (const s of await tx.repo(C.verificationSubmissions).all({ account_id: r.account_id }))
      if (isOpen(s))
        await tx.repo(C.verificationSubmissions).update(s.id, {
          status: 'Rejected',
          rejection: { reason: 'The account was closed at the resident’s request.', fixes: '' },
          decided_at: at,
          decided_by_user_id: r.handled_by_user_id,
          decided_by_name: r.handled_by,
        });
    const found = await review(tx, r, now);
    for (const s of found.over) add(erased, s.record, 1);
    await letGo(tx, r, found, erased, named, at);
    // Sign-in is closed in every case.
    const user = await tx.repo(C.users).get(r.user_id);
    if (user) await revokeAllSessions(tx, user, { disabled_at: at });
    const account = await tx.repo(C.residentAccounts).require(r.account_id);
    await tx.repo(C.residentAccounts).update(r.account_id, {
      blocked: true,
      ...(['Pending Review', 'Resubmitted'].includes(account.status) ? { status: 'Rejected' } : {}),
    });
    await tx.repo(C.privacyRequests).update(r.id, { erasure: { erased, kept: found.kept, profile_anonymised: found.clear } });
    // The counts only, never a name.
    await appendSystemAudit(tx, { action: 'privacy_request.erase', entity: 'privacy_request', entity_id: r.id, after: { erased } });
  });
}

/** What changed on a completed deletion request since it was worked through, or null when it still reads right. */
async function lookAgain(tx: RepositoryFactory, r: PrivacyRequestRow | null, now: Date) {
  if (r?.type !== 'delete' || r.status !== 'Released' || !r.erasure || r.erasure.profile_anonymised) return null;
  // Only while the account is still closed: a profile that is in use again is never cleared.
  if (!(await tx.repo(C.users).get(r.user_id))?.disabled_at) return null;
  const found = await review(tx, r, now);
  return found.clear || !isDeepStrictEqual(found.kept, r.erasure.kept) ? { r, before: r.erasure, found } : null;
}

/** The completed deletion requests of which something was still kept, ordered by id: the clean-up looks at each of them every night. */
export async function unfinishedErasures(tx: RepositoryFactory): Promise<string[]> {
  const done = await tx.repo(C.privacyRequests).find({ where: { type: 'delete', status: 'Released' } });
  return done.flatMap((r) => (r.erasure && !r.erasure.profile_anonymised ? [r.id] : [])).sort();
}
/** Whether `finishErasure` has something to do for this one. Only reads. */
export const erasureChanged = async (tx: RepositoryFactory, id: string, now: Date): Promise<boolean> =>
  (await lookAgain(tx, await tx.repo(C.privacyRequests).get(id), now)) !== null;

const countOf = (kept: PrivacyErasure['kept'], record: string) =>
  kept.reduce((n, line) => (line.record === record ? n + line.count : n), 0);

/** Brings a completed deletion request up to date with what is really kept today. Answers whether its profile was cleared now. */
export async function finishErasure(tx: RepositoryFactory, id: string, now: Date): Promise<boolean> {
  const again = await lookAgain(tx, await tx.repo(C.privacyRequests).get(id), now);
  if (!again) return false;
  const { r, before, found } = again;
  const at = now.toISOString();
  const erased = { ...before.erased };
  // The clean-up itself takes the records; what is no longer kept has gone.
  const gone = SWEPT_RECORDS.map((k) => [k, countOf(before.kept, k) - countOf(found.kept, k)] as const).filter(([, n]) => n > 0);
  for (const [k, n] of gone) add(erased, k, n);
  const atGoogle = await letGo(tx, r, found, erased, found.clear ? await eraseConsented(tx, r, erased) : [], at);
  const note = [
    ...(gone.length ? [`Deleted because their time was over: ${gone.map(([k, n]) => `${LABELS[k]} (${n})`).join(', ')}.`] : []),
    ...(found.clear
      ? ['No request, payment, ID check or incident report of this resident is kept any more, so the profile is cleared.']
      : []),
    ...(atGoogle ? ['Their sign-in is blocked, but Google still has its e-mail address or mobile number.'] : []),
  ].join(' ');
  await tx.repo(C.privacyRequests).update(r.id, {
    erasure: { erased, kept: found.kept, profile_anonymised: found.clear },
    ...(note ? { history: [...r.history, { status: r.status, by: 'System', at, note }] } : {}),
  });
  return found.clear;
}

/** Whether this account was deleted at the resident's request: it stays closed, whatever staff decide about it later. */
export const closedAtTheirRequest = async (tx: RepositoryFactory, r: { blocked: boolean; user_id: string | null }): Promise<boolean> =>
  r.blocked && r.user_id !== null && (await erasedPeople(tx, [r.user_id])).size > 0;

/** Of these people, the ones whose deletion request was completed. */
export async function erasedPeople(tx: RepositoryFactory, userIds: string[]): Promise<Set<string>> {
  const done = await tx.repo(C.privacyRequests).find({ where: { type: 'delete', status: 'Released' }, in: { user_id: userIds } });
  return new Set(done.filter((r) => r.erasure).map((r) => r.user_id));
}
