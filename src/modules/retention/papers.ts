import { C, type FileRow, type RequestRow } from '../../data/collections.ts';
import type { CollectionSpec, RepositoryFactory, Row } from '../../ports/repository.ts';

/**
 * The uploads of deleted records (26 Dec 2026). A paper goes with its record, unless another record still uses it: a
 * request may take over a file the resident sent before (`reuse`), an answer to a question about the ID keeps the old
 * photo, and the app's own documents point at the files of requests.
 */

type AttachedTo = NonNullable<FileRow['attached_to']>;

/** Where the record an upload hangs on is stored. Files of any other kind of record are left alone here. */
const RECORDS = {
  request: C.requests,
  request_chat: C.requests, // a chat hangs on its request's id
  verification_submission: C.verificationSubmissions,
  incident: C.incidents,
  master_file: C.masterFile,
  wallet_id: C.walletIds,
  signature: C.signatures,
  individual_photo: C.individuals,
} as unknown as Record<string, CollectionSpec<Row> | undefined>;

const known = <T>(values: Iterable<T | null | undefined>) => [...new Set([...values].filter((v): v is T => v !== null && v !== undefined))];
/** Ids looked up in one read. */
const CHUNK = 500;

/** The files, of these, whose record is no longer there. */
async function withoutRecord<T extends Pick<FileRow, 'attached_to'>>(tx: RepositoryFactory, files: readonly T[]): Promise<T[]> {
  const ids = new Map<string, Set<string>>();
  for (const { attached_to: a } of files)
    if (a && RECORDS[a.entity]) ids.set(a.entity, (ids.get(a.entity) ?? new Set<string>()).add(a.entity_id));
  const there = new Set<string>();
  for (const [entity, wanted] of ids) {
    const all = [...wanted];
    for (let i = 0; i < all.length; i += CHUNK)
      for (const r of await tx.repo(RECORDS[entity]!).project({ in: { id: all.slice(i, i + CHUNK) } }, ['id']))
        there.add(`${entity} ${r.id}`);
  }
  return files.filter(({ attached_to: a }) => a && RECORDS[a.entity] && !there.has(`${a.entity} ${a.entity_id}`));
}

/** For each of these files, a record that still uses it: a request, an ID check, or the resident's own documents. */
async function holdersOf(tx: RepositoryFactory, files: readonly FileRow[]): Promise<Map<string, AttachedTo>> {
  const holders = new Map<string, AttachedTo>();
  if (!files.length) return holders;
  const wanted = new Set(files.map((f) => f.id));
  const found = (file: string | null, entity: string, entity_id: string) => {
    if (file && wanted.has(file) && !holders.has(file)) holders.set(file, { entity, entity_id });
  };
  // Only the person who sent a file, or the one it is about, can use it again.
  const people = known(files.flatMap((f) => [f.owner_user_id, f.subject_user_id]));
  const accounts = (await tx.repo(C.residentAccounts).project({ in: { user_id: people } }, ['id'])).map((a) => a.id);
  // Requests that moved to the resident's other account with a settled duplicate are no longer filed under them.
  const pairs = await tx.repo(C.duplicateCandidates).project({ in: { b_account_id: accounts } }, ['merged_request_ids']);
  const moved = known(pairs.flatMap((d) => d.merged_request_ids));
  for (const query of [{ in: { applicant_user_id: people } }, { in: { id: moved } }])
    for (const r of await tx.repo(C.requests).project(query, ['id', 'attachments']))
      for (const a of r.attachments) for (const f of [a.file_id, a.replaces_file_id]) found(f, 'request', r.id);
  for (const v of await tx
    .repo(C.verificationSubmissions)
    .project({ in: { account_id: accounts } }, ['id', 'id_scan_file_id', 'selfie_file_id']))
    for (const f of [v.id_scan_file_id, v.selfie_file_id]) found(f, 'verification_submission', v.id);
  for (const d of await tx.repo(C.masterFile).project({ in: { account_id: accounts } }, ['id', 'file_id']))
    found(d.file_id, 'master_file', d.id);
  return holders;
}

/**
 * Call it after the records themselves are deleted, in the same unit of work. A file whose record is still there stays
 * as it is; one that another record uses moves to that record; the rest is marked deleted (the hourly files clean-up
 * removes the bytes). Answers how many were marked.
 */
export async function releaseFiles(tx: RepositoryFactory, ids: Iterable<string | null>, at: string): Promise<number> {
  const live = (await tx.repo(C.files).find({ in: { id: known(ids) } })).filter((f) => !f.deleted_at);
  const loose = [...live.filter((f) => !f.attached_to), ...(await withoutRecord(tx, live))];
  const holders = await holdersOf(tx, loose);
  let gone = 0;
  for (const f of loose) {
    const holder = holders.get(f.id);
    await tx.repo(C.files).update(f.id, holder ? { attached_to: holder } : { deleted_at: at });
    if (!holder) gone++;
  }
  return gone;
}

/**
 * Every upload of these requests: the ones they name, and one that was replaced twice, which only the file itself still
 * ties to its request. Files are found by who sent them: the resident, or the staff member who filed the walk-in.
 */
export async function requestPapers(tx: RepositoryFactory, requests: readonly RequestRow[]): Promise<string[]> {
  const filed = requests.filter((r) => r.attachments.length);
  if (!filed.length) return [];
  const named = known(filed.flatMap((r) => r.attachments.flatMap((a) => [a.file_id, a.replaces_file_id])));
  const files = await tx.repo(C.files).project({ in: { id: named } }, ['id', 'owner_user_id']);
  const senders = known([...files.map((f) => f.owner_user_id), ...filed.flatMap((r) => [r.applicant_user_id, r.encoded_by_user_id])]);
  const ids = new Set(filed.map((r) => r.id));
  const sent = await tx.repo(C.files).project({ where: { deleted_at: null }, in: { owner_user_id: senders } }, ['id', 'attached_to']);
  return known([...named, ...sent.filter((f) => f.attached_to?.entity === 'request' && ids.has(f.attached_to.entity_id)).map((f) => f.id)]);
}

export type LostPaper = Pick<FileRow, 'id' | 'attached_to' | 'owner_user_id' | 'subject_user_id' | 'created_at'>;

/**
 * Uploads whose request, ID check or incident report is gone already: before 26 Dec 2026 the papers of a deleted request
 * were left behind. Reads only the five fields it needs of each file, once a day.
 */
export async function lostPapers(tx: RepositoryFactory): Promise<LostPaper[]> {
  const files = await tx
    .repo(C.files)
    .project({ where: { deleted_at: null } }, ['id', 'attached_to', 'owner_user_id', 'subject_user_id', 'created_at']);
  return withoutRecord(
    tx,
    files.filter((f) => ['request', 'request_chat', 'verification_submission', 'incident'].includes(f.attached_to?.entity ?? '')),
  );
}
