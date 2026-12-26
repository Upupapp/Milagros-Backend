import { isDeepStrictEqual } from 'node:util';
import { C, type PrivacyErasure, type PrivacyRequestRow } from '../../data/collections.ts';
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
 * request is looked at again until nothing is kept, and then the profile is cleared as well. The audit log stays.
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
  const relief = await tx.repo(C.reliefRequests).count({ owner_user_id: user_id });
  if (relief)
    keep('relief_accountability', 'Shows what relief the family asked for and got. Kept: the LGU has no deletion rule for it yet', relief);

  const requests = await requestSubjects(tx, await tx.repo(C.requests).all({ applicant_user_id: user_id }));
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
  keep('audit_log', 'Accountability record: never erased by a privacy request', 0);
  return { over, kept: [...kept.values()], clear: profile.over };
}

/** Takes what the review let go, and every upload of the resident whose record is gone with it (`named`: uploads of erased rows). */
async function letGo(
  tx: RepositoryFactory,
  { user_id, account_id }: PrivacyRequestRow,
  { over, clear }: Review,
  erased: Erased,
  named: (string | null)[],
  at: string,
): Promise<void> {
  const uploads = [...named];
  const { papers, chat_messages } = await removeRecords(tx, over, at);
  // BE-10: a request's chat goes with it (chat messages follow the request's retention).
  add(erased, 'request_chat_messages', chat_messages);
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
    uploads.push(...(await erase(tx, erased, 'individuals', C.individuals, { account_id }, (i) => [i.photo_file_id])));
    const user = await tx.repo(C.users).get(user_id);
    if (user) {
      await tx.repo(C.users).update(user_id, { email: null, mobile: null, display_name: 'Deleted resident' });
      const ident = await tx.repo(C.mockIdentities).get(user.auth_uid);
      if (ident) await tx.repo(C.mockIdentities).update(ident.id, { email: null, mobile: null, password_hash: null });
    }
    add(erased, 'resident_profiles', 1);
  }
  // Uploads are only marked: the hourly files clean-up removes the bytes. One that a kept record uses stays with it.
  const own = await tx.repo(C.files).project({ where: { owner_user_id: user_id, deleted_at: null } }, ['id', 'attached_to']);
  uploads.push(...own.filter((f) => f.attached_to).map((f) => f.id));
  add(erased, 'files', papers + (await releaseFiles(tx, uploads, at)));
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

/** The completed deletion requests that `finishErasure` has something to do for: the clean-up asks this after every run. */
export async function unfinishedErasures(tx: RepositoryFactory, now: Date): Promise<string[]> {
  const ids: string[] = [];
  for (const r of await tx.repo(C.privacyRequests).find({ where: { type: 'delete', status: 'Released' } }))
    if (await lookAgain(tx, r, now)) ids.push(r.id);
  return ids;
}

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
  await letGo(tx, r, found, erased, found.clear ? await eraseConsented(tx, r, erased) : [], at);
  const note = [
    ...(gone.length ? [`Deleted because their time was over: ${gone.map(([k, n]) => `${LABELS[k]} (${n})`).join(', ')}.`] : []),
    ...(found.clear ? ['Nothing of this resident is kept any more, so the profile is cleared.'] : []),
  ].join(' ');
  await tx.repo(C.privacyRequests).update(r.id, {
    erasure: { erased, kept: found.kept, profile_anonymised: found.clear },
    ...(note ? { history: [...r.history, { status: r.status, by: 'System', at, note }] } : {}),
  });
  return found.clear;
}

/** Of these people, the ones whose deletion request was completed. */
export async function erasedPeople(tx: RepositoryFactory, userIds: string[]): Promise<Set<string>> {
  const done = await tx.repo(C.privacyRequests).find({ where: { type: 'delete', status: 'Released' }, in: { user_id: userIds } });
  return new Set(done.filter((r) => r.erasure).map((r) => r.user_id));
}
