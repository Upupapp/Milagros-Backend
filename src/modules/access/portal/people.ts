// VENDORED from Upupapp/Milagros-Admin-Portal src/app/core/access.ts @ b1d66a5: itemsOf + the PEOPLE sample admins (role-named, no real people).
// Minimal edits for strict TS (non-null assertions, .ts import paths). The access engine (can, visibleBarangays, …) is ported in Sprint 4.
import { TABS, TAB_ITEMS, type Tab, tabByKey } from './nav.ts';
import type { Person, TabGrant } from './types.ts';

export function itemsOf(tab: Tab): string[] {
  const groups = TAB_ITEMS[tab.key];
  return groups ? groups.flatMap((g) => g.items) : tab.subs.map((s) => s.label);
}

const all = (tab: Tab, actions = tab.actions): TabGrant => ({
  subs: tab.subs.map((s) => s.slug),
  items: Object.fromEntries(itemsOf(tab).map((i) => [i, [...actions]])),
});
const t = (key: string) => tabByKey(key)!;
const grant = (key: string, subs: string[], items: Record<string, string[]>): TabGrant => {
  const tab = t(key);
  return { subs: tab.subs.filter((s) => subs.includes(s.label)).map((s) => s.slug), items };
};
const each = (names: string[], actions: string[]) => Object.fromEntries(names.map((n) => [n, actions]));

/** Sample admin users. Names are roles, not real people. */
export const PEOPLE: Person[] = [
  { id: 'sa', name: 'Super Admin', role: 'Super Admin', superAdmin: true, scope: 'lgu', tabs: {} },
  {
    id: 'mswdo2', name: 'MSWDO Staff 2', role: 'MSWDO staff', roleKey: 'mswdo-staff', superAdmin: false, scope: ['Tawad', 'Bacolod'],
    tabs: {
      tulong: grant('tulong', ['Applications', 'Windows & eligibility'], each(['Medical AICS', 'Burial AICS'], ['View', 'Process', 'Approve'])),
      dokyu: grant('dokyu', ['Request queue'], each(['Indigency'], ['View'])),
      residents: grant('residents', ['Resident registry', 'Households'], each(['Resident registry', 'Households'], ['View'])),
      dashboard: grant('dashboard', ['My work queue'], each(['My work queue'], ['View'])),
    },
  },
  {
    id: 'tawad1', name: 'Brgy. Tawad Staff 1', role: 'Barangay Secretary', roleKey: 'barangay-secretary', superAdmin: false, scope: ['Tawad'],
    tabs: {
      residents: grant('residents', ['Resident registry', 'Verification queue', 'Households'], each(['Resident registry', 'Verification queue', 'Households'], ['View', 'Verify'])),
      dokyu: grant('dokyu', ['Request queue', 'Release & pickup'], each(TAB_ITEMS['dokyu']![0]!.items, ['View', 'Process', 'Release'])),
      sakuna: grant('sakuna', ['Incident reports'], each(['Incident reports'], ['View', 'Respond'])),
      dashboard: grant('dashboard', ['My work queue'], each(['My work queue'], ['View'])),
    },
  },
  {
    id: 'editor1', name: 'Content Editor 1', role: 'Content editor', roleKey: 'information-staff', superAdmin: false, scope: 'lgu',
    tabs: { balita: all(t('balita')), 'app-content': all(t('app-content')) },
  },
  {
    id: 'viewer', name: 'Auditor', role: 'View-only auditor', roleKey: 'auditor', superAdmin: false, scope: 'lgu',
    tabs: Object.fromEntries(TABS.filter((x) => x.key !== 'access').map((x) => [x.key, all(x, ['View'])])),
  },
];
