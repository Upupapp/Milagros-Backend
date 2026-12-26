// VENDORED from Upupapp/Milagros-Admin-Portal src/app/core/access.ts @ 68f22ee: itemsOf + the PEOPLE sample admins (role-named, no real people).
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
 * The MDRRMO's Sakuna access, as roles.ts gives it (docs/ROLES.md). Owner, 15 Dec 2026: every Sakuna page and action; the
 * staff leave out the deciding ones, which stay the head's (19 Nov 2026). The Coordination directory, Centre profiles,
 * readiness, configuration, planning and administrative review are the backend's sub functions.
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
        'Approve relief',
        'Approve make-up packs',
        'Validate assessment',
        'Consolidate assessments',
        'Manage disasters',
        'Approve casualty list',
        'Close improvements',
        'Decide administrative review',
        'Revoke administrative review',
      ];
  const keep = (a: string[]) => a.filter((x) => !drop.includes(x));
  return {
    subs: [
      'incident-reports',
      'hotlines',
      'evacuation-centres',
      'advisories-and-alerts',
      'barangay-preparedness',
      'command-and-response',
      'evacuee-monitoring',
      'relief-and-logistics',
      'damage-and-needs',
      'reports-and-executive',
      'coordination-directory',
      'centre-profiles',
      'centre-readiness',
      'centre-configuration',
      'evacuation-planning',
      'centre-administrative-review',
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
      'Barangay preparedness': ['View', 'Edit'],
      'Command & response': keep(['View', 'Edit', 'Verify', 'Dispatch', 'Respond', 'Close']),
      'Evacuee monitoring': [
        'View',
        'Check in',
        'Assist',
        'Transfer',
        'Receive',
        'Check out',
        'Register evacuees',
        'Manage evacuation',
        'Receive evacuation',
        'Record evacuee assistance',
        'View evacuee needs',
        'Export reports',
      ],
      'Relief & logistics': keep([
        'View',
        'Receive stock',
        'Adjust stock',
        'Request relief',
        'Approve relief',
        'Release relief',
        'Distribute relief',
        'Receive relief',
        'Manage relief catalogue',
        'Declare opening stock',
        'View relief notes',
        'Approve make-up packs',
      ]),
      'Damage & needs': keep([
        'View',
        'Edit assessment',
        'Submit assessment',
        'Validate assessment',
        'Consolidate assessments',
        'Export reports',
      ]),
      'Reports & executive': keep([
        'View',
        'Generate reports',
        'Export reports',
        'Edit improvements',
        'Close improvements',
        'Manage disasters',
        'Import records',
        'Record casualties',
        'Approve casualty list',
        'View casualty names',
      ]),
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
      'Centre configuration': [
        'View',
        'Edit configuration inventory',
        'Record configuration evidence',
        'View private configuration evidence',
        'Edit configuration policy',
        'Submit configuration proposal',
        'View configuration history',
      ],
      'Evacuation planning': ['View', 'View planning private', 'Compare evacuation plans'],
      'Centre administrative review': keep([
        'View',
        'View review private',
        'View review history',
        'Edit review provenance',
        'Prepare administrative review',
        'Submit administrative review',
        'Decide administrative review',
        'Revoke administrative review',
      ]),
    },
  };
}
const mdrrmoTabs = (head: boolean): Record<string, TabGrant> => ({
  sakuna: mdrrmoSakuna(head),
  notifications: grant('notifications', ['Broadcasts', 'Delivery log'], each(['Broadcasts', 'Delivery log'], ['View', 'Send'])),
  dashboard: grant('dashboard', ['Overview', 'My work queue'], each(['Overview', 'My work queue'], ['View'])),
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
      // Kim, 25 Dec 2026: civil registry documents are the Civil Registrar's, not the MSWDO's (FE-19 of 17 Nov reversed), so
      // MSWDO staff have no Dokyu work here.
      residents: grant('residents', ['Resident registry', 'Households'], each(['Resident registry', 'Households'], ['View'])),
      dashboard: grant('dashboard', ['Overview', 'My work queue'], each(['Overview', 'My work queue'], ['View'])),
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
      dokyu: grant('dokyu', ['Request queue', 'Release & pickup'], each(['Senior Citizen ID'], ['View', 'Process', 'Approve', 'Release'])),
      residents: grant('residents', ['Resident registry', 'Households'], each(['Resident registry', 'Households'], ['View'])),
      dashboard: grant('dashboard', ['Overview', 'My work queue'], each(['Overview', 'My work queue'], ['View'])),
      // Decided 26 Dec 2026: the MSWDO head certifies the missing (S15) and approves relief, such as a list of families (S9).
      sakuna: grant('sakuna', ['Relief & logistics', 'Reports & executive'], {
        'Relief & logistics': ['View', 'Approve relief'],
        'Reports & executive': ['View', 'Certify missing people', 'View casualty names'],
      }),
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
      dashboard: grant('dashboard', ['Overview', 'My work queue'], each(['Overview', 'My work queue'], ['View'])),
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
    tabs: {
      balita: all(t('balita'), ['View', 'Write']),
      'app-content': all(t('app-content'), ['View', 'Edit']),
      dashboard: grant('dashboard', ['Overview'], each(['Overview'], ['View'])),
    },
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
