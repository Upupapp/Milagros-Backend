import { C, type ProgramWindowRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { VersionConflictError } from '../../ports/repository.ts';
import { closedReason, slotsFull, type ServiceDefinition } from '../catalog/portal/service-def.ts';

/** Statuses that give a slot back. Everything else (open, approved, released, completed) holds one: slots are beneficiaries. */
const SLOT_FREE = new Set(['Cancelled', 'Rejected']);

export const windowRowFor = (tx: RepositoryFactory, key: string) => tx.repo(C.programWindows).findOne({ service_key: key });

/**
 * Which terms a program has now: the dates, the slots offered and who qualifies. A relief rule is published for these terms
 * and holds while they stay. The row's own version can't tell: every filing in a program with slots raises it, so one
 * application stopped every approval and hand-out of the program (25 Dec 2026). Whether the program is closed or full is
 * checked at each approval and filing instead (`windowReason`). A row saved before this was kept answers its version, and
 * its next change of any kind keeps that here.
 */
export const termsVersion = (row: ProgramWindowRow | null): number => (row ? (row.terms_version ?? row.version) : 0);

/** The program's relief approvals by state (approved, reserved, released, received, cancelled), counted, never read. */
export const approvalsByState = (tx: RepositoryFactory, key: string) =>
  tx.repo(C.reliefCoverageClaims).countBy(['claim', 'state'], { where: { program_key: key } });
/**
 * The approvals that hold a slot: every one but the cancelled. Any number of them (25 Dec 2026: past 500 in a program's
 * life, its page, applying to it and approving for it were refused).
 */
async function approvalsStanding(tx: RepositoryFactory, key: string): Promise<number> {
  return Object.entries(await approvalsByState(tx, key)).reduce((n, [state, count]) => n + (state === 'cancelled' ? 0 : count), 0);
}

/** Historical imports: past records staff imported are history, not this window's beneficiaries, so they take no slot. */
export async function slotsTaken(tx: RepositoryFactory, key: string): Promise<number> {
  const all = await tx.repo(C.requests).countBy('status', { where: { service_key: key } }),
    imported = await tx.repo(C.requests).countBy('status', { where: { service_key: key, source: 'Imported' } });
  const statuses = Object.fromEntries(Object.entries(all).map(([s, n]) => [s, n - (imported[s] ?? 0)]));
  return (
    Object.entries(statuses).reduce((n, [status, count]) => n + (SLOT_FREE.has(status) ? 0 : count), 0) + (await approvalsStanding(tx, key))
  );
}

/** The published definition with the staff window/eligibility override applied (forms stay pinned to the version). */
export function applyOverride(def: ServiceDefinition, row: ProgramWindowRow | null): ServiceDefinition {
  if (!row) return def;
  return { ...def, window: row.window_override ?? def.window, eligibility: row.eligibility_override ?? def.eligibility };
}

/** Why the service takes no filings now ('' when it does): the portal rules plus a staff close. Worded for staff, or for residents. */
export function windowReason(
  def: ServiceDefinition,
  row: ProgramWindowRow | null,
  today: string,
  taken: number,
  forResident = false,
): string {
  const base = closedReason(def, today, taken, forResident);
  if (base) return base;
  // BE-11: a Dokyu service takes requests; Tulong takes applications.
  const what = def.kind === 'dokyu' ? 'Requests' : 'Applications';
  if (row?.closed) return row.closed_reason ? `${what} are closed: ${row.closed_reason}` : `${what} are closed.`;
  return '';
}

type WindowStatus = 'Open' | 'Closed' | 'Opening soon' | 'Full';
export function windowStatus(def: ServiceDefinition, row: ProgramWindowRow | null, today: string, taken: number): WindowStatus {
  if (def.window.mode === 'dates' && def.window.from && today < def.window.from && def.status === 'Published' && !row?.closed)
    return 'Opening soon';
  if (def.window.slots !== null && taken >= def.window.slots && def.status === 'Published') return 'Full';
  return windowReason(def, row, today, taken) ? 'Closed' : 'Open';
}

/**
 * Takes a slot for a filing, inside the filing's unit of work. With slots, the window row's version is the guard: two
 * filings that both saw the last free slot race on the same row version and exactly one commits (the other gets 409).
 */
export async function claimSlot(tx: RepositoryFactory, def: ServiceDefinition, at: string): Promise<void> {
  if (def.window.slots === null) return;
  const repo = tx.repo(C.programWindows);
  const row =
    (await repo.findOne({ service_key: def.key })) ??
    (await repo.insert({
      service_key: def.key,
      window_override: null,
      eligibility_override: null,
      closed: false,
      closed_reason: null,
      auto_closed_at: null,
      claims: 0,
      terms_version: 0,
      updated_by: null,
    }));
  const taken = await slotsTaken(tx, def.key);
  if (taken >= def.window.slots) throw new AppError(409, 'SERVICE_CLOSED', slotsFull(def.window.slots));
  try {
    await repo.update(
      row.id,
      { claims: row.claims + 1, terms_version: termsVersion(row), ...(taken + 1 >= def.window.slots ? { auto_closed_at: at } : {}) },
      row.version,
    );
  } catch (e) {
    if (e instanceof VersionConflictError) throw new AppError(409, 'SLOT_TAKEN', 'Someone else just took the last slot. Try again later.');
    throw e;
  }
}
