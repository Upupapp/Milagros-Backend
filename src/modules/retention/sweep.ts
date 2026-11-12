import { C } from '../../data/collections.ts';
import type { Deps } from '../../container.ts';
import { DONE_STATUSES } from '../requests/dto.ts';
import { deleteRequestChat } from '../request-chat/service.ts';
import { retentionRules } from '../directory/service.ts';
import { retentionDecision } from '../support/service.ts';

interface SweepResult { at: string; files_expired: number; deleted: Record<string, number>; skipped: string[] }

/**
 * Daily retention sweep (Sprint 28).
 * - Generated files past `retention_until` (privacy exports, CSV exports) are soft-deleted; the hourly cleanup removes the bytes.
 * - A record type whose rule is Set to `delete` loses rows older than its period, but only rows that are finished
 *   (closed incidents, done requests, settled payments, decided verifications). `keep`, `archive` and unset rules
 *   delete nothing. Resident profiles are never swept: they go only through a deletion request (Support).
 * The run is recorded in system setting `retention_sweep`.
 */
export async function retentionSweep(deps: Deps): Promise<SweepResult> {
  const { store, clock } = deps;
  const now = clock.now();
  const at = now.toISOString();
  const rules = await retentionRules(store);
  const result: SweepResult = { at, files_expired: 0, deleted: {}, skipped: [] };
  await store.run(async (tx) => {
    for (const f of await tx.repo(C.files).all({ deleted_at: null })) {
      if (f.retention_until && f.retention_until < at) { await tx.repo(C.files).update(f.id, { deleted_at: at }); result.files_expired++; }
    }
    const sweep = async <T extends { id: string; created_at: string }>(record: string, rows: T[], finished: (r: T) => boolean, remove: (r: T) => Promise<void>) => {
      const rule = rules[record];
      if (!rule || rule.status !== 'Set' || rule.action !== 'delete') { result.skipped.push(record); return; }
      let n = 0;
      for (const r of rows) if (finished(r) && retentionDecision(rule, r.created_at, now).erase) { await remove(r); n++; }
      result.deleted[record] = n;
    };
    await sweep('incident_reports', await tx.repo(C.incidents).all(), (r) => !r.command_managed&&r.status === 'Closed', (r) => tx.repo(C.incidents).delete(r.id));
    const requests = await tx.repo(C.requests).all();
    // BE-10: a request's chat follows the request's retention (it goes with it).
    const dropRequest = async (id: string) => { await deleteRequestChat(tx, id, at); await tx.repo(C.requests).delete(id); };
    await sweep('document_requests', requests.filter((r) => r.kind === 'dokyu'), (r) => DONE_STATUSES.has(r.status), (r) => dropRequest(r.id));
    await sweep('assistance_applications', requests.filter((r) => r.kind === 'tulong'), (r) => DONE_STATUSES.has(r.status), (r) => dropRequest(r.id));
    await sweep('payments', await tx.repo(C.payments).all(), (r) => r.status !== 'pending', (r) => tx.repo(C.payments).delete(r.id));
    await sweep('verification_documents', await tx.repo(C.verificationSubmissions).all(), (r) => r.status !== 'Pending Review' && r.status !== 'Resubmitted', async (r) => {
      for (const fid of [r.id_scan_file_id, r.selfie_file_id]) if (fid) { const f = await tx.repo(C.files).get(fid); if (f && !f.deleted_at) await tx.repo(C.files).update(fid, { deleted_at: at }); }
      await tx.repo(C.verificationSubmissions).delete(r.id);
    });
    await sweep('audit_log', await tx.repo(C.auditLog).all(), () => true, (r) => tx.repo(C.auditLog).delete(r.id));
    result.skipped.push('resident_profiles');
    const cur = await tx.repo(C.systemSettings).findOne({ key: 'retention_sweep' });
    if (cur) await tx.repo(C.systemSettings).update(cur.id, { value: result });
    else await tx.repo(C.systemSettings).insert({ key: 'retention_sweep', value: result });
  });
  return result;
}
