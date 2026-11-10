import { can, canAny, canOpenSub, type Person } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';

/**
 * Interim owner rules for the overviews, each in one function so a decision changes one line (coordinator, 11 Nov).
 * None is a policy decision of this code: they wait for Kim (Q-56, Q-57).
 */

/** Q-57: who may enter a programme budget or a service's processing days: the service's managers (Approve on its item) or Super Admin. */
export function canManageService(p: Person, kind: 'dokyu' | 'tulong', item: string): boolean {
  return p.superAdmin || can(p, kind, item, 'Approve');
}

export const OVERVIEW_PAGES = ['sakuna', 'dokyu', 'tulong', 'residents', 'payments'] as const;
export type OverviewPage = (typeof OVERVIEW_PAGES)[number];

/**
 * Q-56: who may export an overview. Sakuna: Export reports on any Sakuna sub they can open. Residents: the Export
 * action on any Residents item. Dokyu, Tulong and Payments: nobody until Kim decides (403 EXPORT_POLICY_PENDING).
 */
export function exportAllowed(p: Person, page: OverviewPage): { allowed: boolean; code: 'EXPORT_NOT_GRANTED' | 'EXPORT_POLICY_PENDING' | null } {
  if (page === 'sakuna') {
    const subs = ['Incident reports', 'Hotlines', 'Evacuation centres', 'Advisories & alerts', 'Barangay preparedness', 'Command & response', 'Evacuee monitoring', 'Relief & logistics', 'Damage & needs', 'Reports & executive'];
    const ok = p.superAdmin || subs.some((s) => canOpenSub(p, 'sakuna', subSlug(s)) && can(p, 'sakuna', s, 'Export reports'));
    return { allowed: ok, code: ok ? null : 'EXPORT_NOT_GRANTED' };
  }
  if (page === 'residents') {
    const ok = canAny(p, 'residents', 'Export');
    return { allowed: ok, code: ok ? null : 'EXPORT_NOT_GRANTED' };
  }
  return { allowed: false, code: 'EXPORT_POLICY_PENDING' };
}
