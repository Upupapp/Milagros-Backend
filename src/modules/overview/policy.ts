import { can, canAny, tabByKey, visibleBarangays, type Person } from '../access/engine.ts';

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
export const SAKUNA_EXPORT_ITEMS = ['Incident reports', 'Command & response', 'Evacuation centres', 'Centre profiles', 'Centre readiness', 'Evacuee monitoring', 'Advisories & alerts', 'Relief & logistics', 'Damage & needs'] as const;
export const canExportSakuna = (p: Person, item: string) => p.superAdmin || can(p, 'sakuna', item, 'Export reports');

/**
 * Q-56: who may export an overview. Sakuna: Export reports on at least one block's data (each block then needs its own,
 * QA1-06). Residents: the Export action on any Residents item. Dokyu, Tulong and Payments: nobody until Kim decides
 * (403 EXPORT_POLICY_PENDING).
 */
export function exportAllowed(p: Person, page: OverviewPage): { allowed: boolean; code: 'EXPORT_NOT_GRANTED' | 'EXPORT_POLICY_PENDING' | null } {
  if (page === 'sakuna') {
    const ok = SAKUNA_EXPORT_ITEMS.some((s) => canExportSakuna(p, s));
    return { allowed: ok, code: ok ? null : 'EXPORT_NOT_GRANTED' };
  }
  if (page === 'residents') {
    const ok = canAny(p, 'residents', 'Export');
    return { allowed: ok, code: ok ? null : 'EXPORT_NOT_GRANTED' };
  }
  return { allowed: false, code: 'EXPORT_POLICY_PENDING' };
}
