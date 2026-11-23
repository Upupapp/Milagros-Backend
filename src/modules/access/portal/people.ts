// VENDORED from Upupapp/Milagros-Admin-Portal src/app/core/access.ts @ 6e4d91c: itemsOf + the PEOPLE sample admins (role-named, no real people).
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
 * Proposed 17 Nov 2026 (QA-04), approved by the owner, 19 Nov 2026 (docs/ROLES.md): the MDRRMO's Sakuna access, as roles.ts
 * gives it. Command & response, the Coordination directory, Centre profiles and Centre readiness are the backend's sub
 * functions; in the sample-data build only the first is a page of its own.
 */
function mdrrmoSakuna(head: boolean): TabGrant {
  const drop = head
    ? []
    : [
        'Publish',
        'Close',
        'Approve advisory',
        'Send advisory',
        'Publish coordination contacts',
        'Revoke coordination contacts',
        'Share centre profiles',
        'Approve centre readiness',
      ];
  const keep = (a: string[]) => a.filter((x) => !drop.includes(x));
  return {
    subs: [
      'incident-reports',
      'hotlines',
      'evacuation-centres',
      'advisories-and-alerts',
      'command-and-response',
      'evacuee-monitoring',
      ...(head ? ['damage-and-needs', 'reports-and-executive'] : []),
      'coordination-directory',
      'centre-profiles',
      'centre-readiness',
    ],
    items: {
      'Incident reports': keep(['View', 'Respond', 'Publish']),
      Hotlines: keep(['View', 'Respond', 'Publish']),
      'Evacuation centres': keep(['View', 'Respond', 'Publish']),
      'Advisories & alerts': keep([
        'View',
        'Respond',
        'Publish',
        'Edit advisory',
        'Review advisory',
        'Approve advisory',
        'Send advisory',
        'Manage advisory targeting',
        'Record outreach',
        'Manage advisory followup',
      ]),
      'Command & response': keep(['View', 'Edit', 'Verify', 'Dispatch', 'Respond', 'Close']),
      'Coordination directory': keep([
        'View',
        'Edit coordination contacts',
        'Verify coordination contacts',
        'Publish coordination contacts',
        'Revoke coordination contacts',
        'Report contact availability',
        'View coordination private',
        'View coordination audit',
      ]),
      'Centre profiles': keep([
        'View',
        'Edit centre profiles',
        'Share centre profiles',
        'View centre private',
        'View centre history',
        'Import centre profiles',
      ]),
      'Centre readiness': keep([
        'View',
        'View readiness private',
        'Prepare centre readiness',
        'Submit centre readiness',
        'Approve centre readiness',
        'View readiness history',
      ]),
      // Owner, 18 Nov 2026 (FE-29): the MDRRMO prints the evacuee roster; read and export only.
      'Evacuee monitoring': ['View', 'View evacuee needs', 'Export reports'],
      // Owner, 19 Nov 2026 (Sakuna step 2): the head alone manages disasters, which sits on Reports & executive.
      // Historical imports (20 Nov 2026): and imports past disasters, incident reports and evacuee lists.
      ...(head ? { 'Reports & executive': ['View', 'Manage disasters', 'Import records'] } : {}),
      // Owner, 21 Nov 2026: the head also reads, validates, consolidates and exports the damage assessments (no field work).
      ...(head ? { 'Damage & needs': ['View', 'Validate assessment', 'Consolidate assessments', 'Export reports'] } : {}),
    },
  };
}
const mdrrmoTabs = (head: boolean): Record<string, TabGrant> => ({
  sakuna: mdrrmoSakuna(head),
  notifications: grant('notifications', ['Broadcasts', 'Delivery log'], each(['Broadcasts', 'Delivery log'], ['View', 'Send'])),
  dashboard: grant('dashboard', ['My work queue'], each(['My work queue'], ['View'])),
});

/**
 * Sample admin users, for local mode only (no backend). Names are roles, not real people. The backend seeds the first five;
 * the MSWDO Head (FE-19) and the two MDRRMO people (FE-22, with the MDRRMO role approved by the owner, 19 Nov 2026) are
 * local only until it does.
 */
export const PEOPLE: Person[] = [
  { id: 'sa', name: 'Super Admin', role: 'Super Admin', superAdmin: true, scope: 'lgu', tabs: {} },
  {
    id: 'mswdo2',
    name: 'MSWDO Staff 2',
    role: 'MSWDO staff',
    roleKey: 'mswdo-staff',
    superAdmin: false,
    scope: ['Tawad', 'Bacolod'],
    tabs: {
      tulong: grant(
        'tulong',
        ['Applications', 'Windows & eligibility'],
        each(['Medical AICS', 'Burial AICS'], ['View', 'Process', 'Approve']),
      ),
      // Owner, 17 Nov 2026 (FE-19): MSWDO staff process the two certified copies. Owner, 18 Nov 2026 (FE-26): anyone in the
      // MSWDO approves for now (head only later, PENDING.md).
      dokyu: grant(
        'dokyu',
        ['Request queue', 'Release & pickup'],
        each(['Live Birth copy', 'Death Certificate copy'], ['View', 'Process', 'Approve', 'Release']),
      ),
      residents: grant('residents', ['Resident registry', 'Households'], each(['Resident registry', 'Households'], ['View'])),
      dashboard: grant('dashboard', ['My work queue'], each(['My work queue'], ['View'])),
    },
  },
  {
    id: 'mswdo-head',
    name: 'MSWDO Head',
    role: 'Municipal Social Welfare and Development Officer',
    roleKey: 'mswdo',
    superAdmin: false,
    scope: 'lgu',
    tabs: {
      // Historical imports (20 Nov 2026): the head also brings in past Tulong records from a file (roles.ts).
      tulong: all(t('tulong'), ['View', 'Process', 'Approve', 'Release', 'Import past records']),
      dokyu: grant(
        'dokyu',
        ['Request queue', 'Release & pickup'],
        each(['Senior Citizen ID', 'Live Birth copy', 'Death Certificate copy'], ['View', 'Process', 'Approve', 'Release']),
      ),
      residents: grant('residents', ['Resident registry', 'Households'], each(['Resident registry', 'Households'], ['View'])),
      dashboard: grant('dashboard', ['My work queue'], each(['My work queue'], ['View'])),
    },
  },
  {
    id: 'tawad1',
    name: 'Brgy. Tawad Staff 1',
    role: 'Barangay Secretary',
    roleKey: 'barangay-secretary',
    superAdmin: false,
    scope: ['Tawad'],
    tabs: {
      // Sakuna step 7 (20 Nov 2026): the barangay secretary sends births, deaths and moves for the barangay (roles.ts).
      residents: grant('residents', ['Resident registry', 'Verification queue', 'Households', 'Barangay updates'], {
        ...each(['Resident registry', 'Verification queue', 'Households'], ['View', 'Verify']),
        'Barangay updates': ['View', 'Submit barangay updates'],
      }),
      dokyu: grant('dokyu', ['Request queue', 'Release & pickup'], each(TAB_ITEMS['dokyu']![0]!.items, ['View', 'Process', 'Release'])),
      sakuna: grant('sakuna', ['Incident reports'], each(['Incident reports'], ['View', 'Respond'])),
      dashboard: grant('dashboard', ['My work queue'], each(['My work queue'], ['View'])),
    },
  },
  {
    id: 'editor1',
    name: 'Content Editor 1',
    role: 'Content editor',
    roleKey: 'information-staff',
    superAdmin: false,
    scope: 'lgu',
    // FE-21 (QA-03 L3): the Content editor role (MIO staff) writes and edits but does not publish; the head does.
    tabs: { balita: all(t('balita'), ['View', 'Write']), 'app-content': all(t('app-content'), ['View', 'Edit']) },
  },
  {
    id: 'viewer',
    name: 'Auditor',
    role: 'View-only auditor',
    roleKey: 'auditor',
    superAdmin: false,
    scope: 'lgu',
    tabs: Object.fromEntries(TABS.filter((x) => x.key !== 'access').map((x) => [x.key, all(x, ['View'])])),
  },
  {
    id: 'mdrrmo-head',
    name: 'MDRRMO Head',
    role: 'Local Disaster Risk Reduction and Management Officer',
    roleKey: 'mdrrmo',
    superAdmin: false,
    scope: 'lgu',
    tabs: mdrrmoTabs(true),
  },
  {
    id: 'mdrrmo1',
    name: 'MDRRMO Staff 1',
    role: 'MDRRMO staff',
    roleKey: 'mdrrmo-staff',
    superAdmin: false,
    scope: 'lgu',
    tabs: mdrrmoTabs(false),
  },
];
