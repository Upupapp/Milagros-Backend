// VENDORED from Upupapp/Milagros-Admin-Portal src/app/core/access.ts @ 2f77b1b: itemsOf + the PEOPLE sample admins (role-named, no real people).
// VENDORED edits, each undone by the parity test: non-null assertions and .ts import paths for strict TS; the tab list comes from ./defaults.ts
// VENDORED instead of ./nav.ts, so the sample viewer leaves out the withheld disaster-response sub functions (see defaults.ts). The portal's
// VENDORED /staff/me client helpers between itemsOf and the samples are not vendored. The access engine (can, visibleBarangays, …) is ported in engine.ts.
import { TABS, TAB_ITEMS, type Tab, tabByKey } from './defaults.ts';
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

/**
 * Sample admin users, for local mode only (no backend). Names are roles, not real people. The backend seeds the first five;
 * the MSWDO Head (FE-19) is local only until it does.
 */
export const PEOPLE: Person[] = [
  { id: 'sa', name: 'Super Admin', role: 'Super Admin', superAdmin: true, scope: 'lgu', tabs: {} },
  {
    id: 'mswdo2', name: 'MSWDO Staff 2', role: 'MSWDO staff', roleKey: 'mswdo-staff', superAdmin: false, scope: ['Tawad', 'Bacolod'],
    tabs: {
      tulong: grant('tulong', ['Applications', 'Windows & eligibility'], each(['Medical AICS', 'Burial AICS'], ['View', 'Process', 'Approve'])),
      // Owner, 17 Nov 2026 (FE-19): MSWDO staff process the two certified copies; the head approves them.
      dokyu: grant('dokyu', ['Request queue', 'Release & pickup'], each(['Live Birth copy', 'Death Certificate copy'], ['View', 'Process', 'Release'])),
      residents: grant('residents', ['Resident registry', 'Households'], each(['Resident registry', 'Households'], ['View'])),
      dashboard: grant('dashboard', ['My work queue'], each(['My work queue'], ['View'])),
    },
  },
  {
    id: 'mswdo-head', name: 'MSWDO Head', role: 'Municipal Social Welfare and Development Officer', roleKey: 'mswdo', superAdmin: false, scope: 'lgu',
    tabs: {
      tulong: all(t('tulong'), ['View', 'Process', 'Approve', 'Release']),
      dokyu: grant('dokyu', ['Request queue', 'Release & pickup'], each(['Senior Citizen ID', 'Live Birth copy', 'Death Certificate copy'], ['View', 'Process', 'Approve', 'Release'])),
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
    // FE-21 (QA-03 L3): the Content editor role (MIO staff) writes and edits but does not publish; the head does.
    tabs: { balita: all(t('balita'), ['View', 'Write']), 'app-content': all(t('app-content'), ['View', 'Edit']) },
  },
  {
    id: 'viewer', name: 'Auditor', role: 'View-only auditor', roleKey: 'auditor', superAdmin: false, scope: 'lgu',
    tabs: Object.fromEntries(TABS.filter((x) => x.key !== 'access').map((x) => [x.key, all(x, ['View'])])),
  },
];
