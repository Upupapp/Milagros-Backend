import { C, type ProgramWindowRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { VersionConflictError } from '../../ports/repository.ts';
import { closedReason, type ServiceDefinition } from '../catalog/portal/service-def.ts';

/** Statuses that give a slot back. Everything else (open, approved, released, completed) holds one: slots are beneficiaries. */
export const SLOT_FREE = new Set(['Cancelled', 'Rejected']);

export const windowRowFor = (tx: RepositoryFactory, key: string) => tx.repo(C.programWindows).findOne({ service_key: key });

/** The program's relief approvals by state (approved, reserved, released, received, cancelled), counted, never read. */
export const approvalsByState = (tx: RepositoryFactory, key: string) =>
  tx.repo(C.reliefCoverageClaims).countBy(['claim', 'state'], { where: { program_key: key } });
/**
 * The approvals that hold a slot: every one but the cancelled. Any number of them (25 Dec 2026: past 500 in a program's
 * life, its page, applying to it and approving for it were refused).
 */
export async function approvalsStanding(tx: RepositoryFactory, key: string): Promise<number> {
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

/** Why the service takes no filings now ('' when it does): the portal rules plus a staff close. */
export function windowReason(def: ServiceDefinition, row: ProgramWindowRow | null, today: string, taken: number): string {
  const base = closedReason(def, today, taken);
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
      updated_by: null,
    }));
  const taken = await slotsTaken(tx, def.key);
  if (taken >= def.window.slots) throw new AppError(409, 'SERVICE_CLOSED', `All ${def.window.slots} slots are taken.`);
  try {
    await repo.update(row.id, { claims: row.claims + 1, ...(taken + 1 >= def.window.slots ? { auto_closed_at: at } : {}) }, row.version);
  } catch (e) {
    if (e instanceof VersionConflictError) throw new AppError(409, 'SLOT_TAKEN', 'Someone else just took the last slot. Try again later.');
    throw e;
  }
}
