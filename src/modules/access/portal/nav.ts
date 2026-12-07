// VENDORED from Upupapp/Milagros-Admin-Portal src/app/core/nav.ts @ 6463001 (read-only copy; keep in sync, see test/unit/portal-parity.test.ts and npm run parity:refresh).
/** The portal's structure: 5 clusters, 14 tabs, and each tab's sub functions. */
export interface SubFunction {
  label: string;
  slug: string;
}
export interface Tab {
  key: string;
  label: string;
  icon: string;
  cluster: string;
  /** True when the tab holds no barangay data, so a barangay scope does not narrow it. */
  lguOnly: boolean;
  actions: string[];
  subs: SubFunction[];
}

const slug = (label: string) =>
  label
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

const tab = (key: string, label: string, icon: string, cluster: string, actions: string[], subs: string[], lguOnly = false): Tab => ({
  key,
  label,
  icon,
  cluster,
  lguOnly,
  actions,
  subs: subs.map((s) => ({ label: s, slug: slug(s) })),
});

export const CLUSTERS = ['Overview', 'People', 'Services', 'Communication', 'Administration'];

export const TABS: Tab[] = [
  tab('dashboard', 'Dashboard', 'dash', 'Overview', ['View', 'Export'], ['Overview', 'My work queue', 'Reports & exports']),
  tab(
    'residents',
    'Residents',
    'users',
    'People',
    ['View', 'Verify', 'Edit', 'Export', 'Submit barangay updates', 'Approve births and deaths', 'Approve moves', 'Import residents'],
    [
      'Resident registry',
      'Verification queue',
      'Duplicate accounts',
      'Households',
      'Barangay updates',
      'Rejected & appeals',
      'Household vulnerability',
    ],
  ),
  tab(
    'digital-id',
    'Resident ID',
    'id',
    'People',
    ['View', 'Issue', 'Suspend'],
    ['Resident IDs', 'Government ID wallet', 'QR scan log', 'ID card templates'],
  ),
  tab(
    'dokyu',
    'Dokyu',
    'doc',
    'Services',
    ['View', 'Process', 'Approve', 'Release'],
    ['Request queue', 'Services catalogue', 'Requirements & forms', 'Fees', 'Release & pickup'],
  ),
  tab(
    'tulong',
    'Tulong',
    'heart',
    'Services',
    ['View', 'Process', 'Approve', 'Release', 'Import past records'],
    ['Applications', 'Programs', 'Windows & eligibility', 'Payouts'],
  ),
  tab(
    'sakuna',
    'Sakuna',
    'alert',
    'Services',
    [
      'View',
      'Respond',
      'Publish',
      'Edit',
      'Verify',
      'Dispatch',
      'Close',
      'Check in',
      'Assist',
      'Transfer',
      'Receive',
      'Check out',
      'Receive stock',
      'Adjust stock',
      'Request relief',
      'Approve relief',
      'Release relief',
      'Distribute relief',
      'Receive relief',
      'Edit assessment',
      'Submit assessment',
      'Validate assessment',
      'Consolidate assessments',
      'Generate reports',
      'Export reports',
      'Edit improvements',
      'Close improvements',
      'Import records',
    ],
    [
      'Incident reports',
      'Hotlines',
      'Evacuation centres',
      'Advisories & alerts',
      'Barangay preparedness',
      'Command & response',
      'Evacuee monitoring',
      'Relief & logistics',
      'Damage & needs',
      'Reports & executive',
    ],
  ),
  tab('payments', 'Payments', 'card', 'Services', ['View', 'Reconcile', 'Refund'], ['Transactions', 'Payment methods', 'Reconciliation']),
  tab(
    'balita',
    'Balita & Events',
    'news',
    'Communication',
    ['View', 'Write', 'Publish'],
    ['Balita posts', 'Events', 'Categories & tags'],
    true,
  ),
  tab(
    'app-content',
    'App content',
    'layout',
    'Communication',
    ['View', 'Edit', 'Publish'],
    ['Home banners', 'Tab pop-up posters', 'Welcome screens', 'App text & labels'],
    true,
  ),
  tab('notifications', 'Notifications', 'bell', 'Communication', ['View', 'Send'], ['Broadcasts', 'Templates', 'Delivery log']),
  tab(
    'directory',
    'Directory',
    'building',
    'Communication',
    ['View', 'Edit'],
    ['Offices & heads', 'Elected officials', 'Office hours', 'Barangay halls'],
    true,
  ),
  tab('support', 'Support', 'help', 'Communication', ['View', 'Reply', 'Close'], ['Problem reports', 'Help & FAQ', 'Privacy requests']),
  tab(
    'access',
    'Access control',
    'shield',
    'Administration',
    ['View', 'Grant', 'Revoke'],
    ['Admin users', 'Roles', 'Permissions', 'Scopes', 'Audit log'],
    true,
  ),
  tab(
    'settings',
    'System settings',
    'gear',
    'Administration',
    ['View', 'Edit'],
    ['Barangays', 'Status labels', 'Branding', 'Data retention'],
    true,
  ),
];

/** Keys used by the design specs, mapped to the portal's tab keys. */
export const SPEC_TAB: Record<string, string> = {
  dash: 'dashboard',
  res: 'residents',
  id: 'digital-id',
  dokyu: 'dokyu',
  tulong: 'tulong',
  sakuna: 'sakuna',
  pay: 'payments',
  news: 'balita',
  content: 'app-content',
  notif: 'notifications',
  dir: 'directory',
  support: 'support',
  access: 'access',
  settings: 'settings',
};

export const tabByKey = (key: string) => TABS.find((t) => t.key === key);
export const subSlug = slug;

/** Items a grant can be narrowed to, for the tabs that have them. */
export const TAB_ITEMS: Record<string, { group: string; items: string[] }[]> = {
  dokyu: [
    {
      group: 'Barangay',
      items: ['Barangay Clearance', 'Residency', 'Indigency', 'Brgy Business Clearance', 'Brgy Certification', 'First Time Job Seeker'],
    },
    {
      group: 'Civil registry',
      items: [
        'Live Birth copy',
        'Marriage License',
        'Marriage Certificate copy',
        'Delayed Birth',
        'Delayed Death',
        'Fetal Death',
        'Late Birth brgy cert',
        'Death registration brgy cert',
        'Death Certificate copy',
      ],
    },
    { group: 'Business & tax', items: ['Cedula', 'Business Permit (New)', 'RPT Clearance', 'Locational Clearance'] },
    { group: 'IDs', items: ['Senior Citizen ID', 'Pet Registration'] },
  ],
  tulong: [
    { group: 'AICS', items: ['Medical AICS', 'Burial AICS', 'Educational AICS', 'Financial AICS', 'Food AICS'] },
    { group: 'Social welfare', items: ['Social Pension', 'Solo Parent', 'PWD Registration', 'ERPAT'] },
    { group: 'Livelihood & skills', items: ['TUPAD', 'TESDA'] },
  ],
  'digital-id': [
    { group: 'Resident ID', items: ['Milagros Resident ID'] },
    {
      group: 'Government ID wallet',
      items: [
        'PhilSys',
        "Driver's License",
        'PRC',
        'Passport',
        'Postal',
        'UMID',
        'PhilHealth',
        'TIN',
        'SSS',
        'Pag-IBIG',
        "Voter's",
        'Senior Citizen',
        'PWD',
        'NBI Clearance',
      ],
    },
  ],
};

// Capture built-in role defaults before ServiceStore can mutate the live catalogue.
// Custom services require explicit staff assignment in the service builder.
const BUILTIN_ROLE_ITEMS = structuredClone(TAB_ITEMS);
export const roleDefaultItems = (key: string) => BUILTIN_ROLE_ITEMS[key]?.map((g) => ({ group: g.group, items: [...g.items] }));
