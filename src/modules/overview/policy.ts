import { can, canAny, tabByKey, visibleBarangays, type Person } from '../access/engine.ts';
import { roleByKey } from '../access/portal/roles.ts';
import { C } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';

/** The items of the Dokyu services residents can request now (Published or Paused): whose office heads export Dokyu. */
export async function activeDokyuItems(tx: RepositoryFactory): Promise<string[]> {
  return (await tx.repo(C.services).all({ kind: 'dokyu' }))
    .filter((s) => s.published_version !== null && (s.status === 'Published' || s.status === 'Paused'))
    .map((s) => s.item);
}
/** Q-56: `can_export` on every overview reply, from the same rule as the export route (the portal shows Export summary). */
export async function canExportOverview(tx: RepositoryFactory, p: Person, page: OverviewPage): Promise<boolean> {
  return exportAllowed(p, page, page === 'dokyu' ? await activeDokyuItems(tx) : []).allowed;
}

/**
 * Interim owner rules for the overviews, each in one function so a decision changes one line (coordinator, 11 Nov).
 * None is a policy decision of this code: they wait for Kim (Q-56, Q-57).
 */

/**
 * Q-57 (interim, QA1-22): budgets and processing times apply LGU-wide, so only a Super Admin or an approver of the
 * service (Approve on its item) whose scope is LGU-wide may set them. A barangay-scoped approver gets 403.
 */
export function canManageService(p: Person, kind: 'dokyu' | 'tulong', item: string): boolean {
  return p.superAdmin || (can(p, kind, item, 'Approve') && visibleBarangays(p, tabByKey(kind)) === null);
}

export const OVERVIEW_PAGES = ['sakuna', 'dokyu', 'tulong', 'residents', 'payments'] as const;
export type OverviewPage = (typeof OVERVIEW_PAGES)[number];

/** The Sakuna data each overview block reads, by the item its Export reports is granted on (QA1-06, as the Sakuna v2 export). */
export const SAKUNA_EXPORT_ITEMS = [
  'Incident reports',
  'Command & response',
  'Evacuation centres',
  'Centre profiles',
  'Centre readiness',
  'Evacuee monitoring',
  'Advisories & alerts',
  'Relief & logistics',
  'Damage & needs',
] as const;
export const canExportSakuna = (p: Person, item: string) => p.superAdmin || can(p, 'sakuna', item, 'Export reports');

/** The head of an office: the person holds an office's head role (roles.ts: level Head), not its staff role. */
const headOf = (p: Person) => {
  const r = roleByKey(p.roleKey ?? '');
  return r && r.level === 'Head' ? r : null;
};
/** Who may export the Dokyu, Tulong and Payments overviews (Kim, Q-56), besides the Super Admin. */
export const OVERVIEW_HEADS = {
  dokyu: 'the heads of the offices that run the Dokyu services residents can request (Approve on an active service)',
  tulong: 'the Municipal Social Welfare and Development Officer',
  payments: 'the Municipal Treasurer',
} as const;

/**
 * Q-56: who may export an overview. Sakuna: Export reports on at least one block's data (each block then needs its own,
 * QA1-06). Residents: the Export action on any Residents item. Dokyu, Tulong and Payments (Kim): the Super Admin and
 * the heads in OVERVIEW_HEADS; anyone else 403 EXPORT_NOT_GRANTED.
 */
export function exportAllowed(
  p: Person,
  page: OverviewPage,
  activeDokyuItems: readonly string[] = [],
): { allowed: boolean; code: 'EXPORT_NOT_GRANTED' | null } {
  const yes = (ok: boolean) => ({ allowed: ok, code: ok ? null : ('EXPORT_NOT_GRANTED' as const) });
  if (page === 'dokyu') return yes(p.superAdmin || (!!headOf(p) && activeDokyuItems.some((item) => can(p, 'dokyu', item, 'Approve'))));
  if (page === 'tulong') return yes(p.superAdmin || headOf(p)?.key === 'mswdo');
  if (page === 'payments') return yes(p.superAdmin || headOf(p)?.key === 'treasurer');
  if (page === 'sakuna') {
    const ok = SAKUNA_EXPORT_ITEMS.some((s) => canExportSakuna(p, s));
    return { allowed: ok, code: ok ? null : 'EXPORT_NOT_GRANTED' };
  }
  if (page === 'residents') {
    const ok = canAny(p, 'residents', 'Export');
    return { allowed: ok, code: ok ? null : 'EXPORT_NOT_GRANTED' };
  }
  return { allowed: false, code: 'EXPORT_NOT_GRANTED' };
}
