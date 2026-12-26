// VENDORED from Upupapp/Milagros-Admin-Portal src/app/core/roles.ts @ 68f22ee (read-only copy; keep in sync, see test/unit/portal-parity.test.ts and npm run parity:refresh).
// VENDORED edits, each undone by the parity test: OFFICES, OfficeSpec and Line exported for the offices seed; non-null assertions and .ts
// VENDORED import paths for strict TS; TabGrant from ./types.ts; and the tab list comes from ./defaults.ts instead of ./nav.ts, so the broad
// VENDORED defaults leave out the withheld disaster-response sub functions (see defaults.ts; P1-PRE-03, Q-01, Q-02, Q-03, Q-15).
import type { TabGrant } from './types.ts';
import { TABS, TAB_ITEMS, tabByKey, roleDefaultItems, subSlug } from './defaults.ts';

/**
 * Roles, by office and position, as a Philippine municipality is organised.
 *
 * What is from a source:
 * - Municipal positions: Local Government Code (RA 7160), Sec. 443(a) mandatory and 443(b) optional.
 *   https://chanrobles.com/localgov3.htm
 * - Barangay positions: RA 7160, Sec. 387.
 * - Offices: the 24 the Municipality of Milagros lists at https://milagrosmasbate.gov.ph/department-offices/
 *   (the page names offices, not their heads).
 * - Positions created by special laws, with their titles: Civil Service Commission, "QS for Department Head and
 *   Assistant Department Head positions created under Special laws: Municipalities" (2023): Local Disaster Risk
 *   Reduction and Management Officer (RA 10121), PESO Manager (RA 10691), Disability Affairs Officer (RA 10070),
 *   Tourism Officer (RA 9593), Agricultural and Biosystems Engineer (RA 10915).
 *
 * What is NOT from a source: which tabs each position opens in this portal. That mapping is a starting point
 * proposed here, for the LGU to confirm. A role only pre-fills a person's access; it can be adjusted after.
 */
export type RoleGroup =
  'Executive and legislative' | 'Finance' | 'Frontline offices' | 'Communication and records' | 'Barangay' | 'Oversight';
export const ROLE_GROUPS: RoleGroup[] = [
  'Executive and legislative',
  'Finance',
  'Frontline offices',
  'Communication and records',
  'Barangay',
  'Oversight',
];

export interface RoleDef {
  key: string;
  group: RoleGroup;
  /** The office, as the LGU names it where it lists one. */
  office: string;
  /** The position's title. */
  title: string;
  level: 'Head' | 'Staff' | 'Elected';
  /** The law or list the position or office comes from. */
  basis: string;
  /** False when the office is not on the LGU's own list of offices. */
  listed: boolean;
  scope: 'lgu' | 'barangay';
  note?: string;
  grant: Record<string, TabGrant>;
}

/** [tab, sub function labels, items ('*' for all the tab's items), actions for the head of the office]. */
export type Line = [string, string[], string[] | '*', string[]];
export interface OfficeSpec {
  key: string;
  group: RoleGroup;
  office: string;
  head: string;
  level?: 'Head' | 'Elected';
  basis: string;
  listed?: boolean;
  scope?: 'lgu' | 'barangay';
  staff?: string;
  note?: string;
  lines: Line[];
  /** Deciding actions (`DECIDING`) this office's staff keep, by an owner ruling; `staffNote` then says so. */
  staffKeeps?: readonly string[];
  staffNote?: string;
  /** Lines only the head of the office gets; its staff role leaves them out entirely (sub function and all). */
  headLines?: Line[];
  /** An office of the LGU nobody signs in for: it stays in the list of offices, without a role for its head or staff. */
  officeOnly?: boolean;
}

/**
 * Sakuna sub functions and actions the backend registers on top of `nav.ts` (Milagros-Backend
 * `src/modules/access/section-permissions.ts`), as far as a role here names them. They are the server's permission units,
 * so the portal shows them only in API builds (`tabsFromSidebar`); a role may still name them, and `grantOf` gives them
 * their slug as the backend does.
 */
export const SERVER_SAKUNA_SUBS: Readonly<Record<string, readonly string[]>> = {
  'Coordination directory': [
    'Edit coordination contacts',
    'Verify coordination contacts',
    'Publish coordination contacts',
    'Revoke coordination contacts',
    'Report contact availability',
    'View coordination private',
    'View coordination audit',
  ],
  'Centre profiles': [
    'Edit centre profiles',
    'Share centre profiles',
    'View centre private',
    'View centre history',
    'Import centre profiles',
  ],
  'Centre readiness': [
    'View readiness private',
    'Prepare centre readiness',
    'Submit centre readiness',
    'Approve centre readiness',
    'View readiness history',
  ],
  'Centre configuration': [
    'Edit configuration inventory',
    'Record configuration evidence',
    'View private configuration evidence',
    'Edit configuration policy',
    'Submit configuration proposal',
    'View configuration history',
  ],
  'Evacuation planning': ['View planning private', 'Compare evacuation plans'],
  'Centre administrative review': [
    'View review private',
    'View review history',
    'Edit review provenance',
    'Prepare administrative review',
    'Submit administrative review',
    'Decide administrative review',
    'Revoke administrative review',
  ],
};
/** Advisories & alerts actions the backend registers on the Sakuna tab (the same file). */
export const SERVER_ADVISORY_ACTIONS: readonly string[] = [
  'Edit advisory',
  'Review advisory',
  'Approve advisory',
  'Send advisory',
  'Manage advisory targeting',
  'Record outreach',
  'Manage advisory followup',
];
/**
 * Evacuee monitoring actions the backend registers on the Sakuna tab (the same file), as far as a role here names them:
 * "View evacuee needs" lets the family registry show a family's needs, and the roster download and Print roster need it.
 */
export const SERVER_EVACUEE_ACTIONS: readonly string[] = ['View evacuee needs'];
/** Reports & executive action the backend registers (the same file): start, change or close a disaster (Sakuna step 2). */
export const SERVER_DISASTER_ACTIONS: readonly string[] = ['Manage disasters'];
/**
 * The dead, injured and missing people of a disaster (S15, decided 26 Dec 2026), on Reports & executive (the same file): the
 * MDRRMO records and its head approves the list; the Health Officer checks the dead and injured, the MSWDO head the missing.
 */
export const SERVER_CASUALTY_ACTIONS: readonly string[] = ['Record casualties', 'Approve casualty list', 'View casualty names'];
/** Evacuee monitoring actions the backend registers for the work on evacuee records (the same file). */
export const SERVER_EVACUEE_WORK: readonly string[] = [
  'Register evacuees',
  'Manage evacuation',
  'Receive evacuation',
  'Record evacuee assistance',
];
/** Relief & logistics actions the backend registers on top of nav.ts's (the same file). */
export const SERVER_RELIEF_ACTIONS: readonly string[] = [
  'Manage relief catalogue',
  'Declare opening stock',
  'View relief notes',
  // Relief plan 4.6 (owner's decision D6, 18 Dec 2026): a make-up pack needs a second person's approval.
  'Approve make-up packs',
];
/**
 * Owner, 15 Dec 2026: "MDRRMO should have full access of sakuna features". The head gets every Sakuna page with every
 * action; the staff get the same pages with every action except the deciding ones (`DECIDING`), which stay the head's
 * (the 19 Nov 2026 ruling). This replaces the narrower grants of 18 Nov (roster only), 19 Nov (disasters for the head)
 * and 21 Nov 2026 (damage assessments for the head). The sample tools (Sample arrival, Sample checkout) are for testing,
 * not Sakuna work, and stay out.
 */
const MDRRMO_SAKUNA: Line[] = [
  ['sakuna', ['Incident reports', 'Hotlines', 'Evacuation centres'], '*', ['View', 'Respond', 'Publish']],
  ['sakuna', ['Advisories & alerts'], '*', ['View', 'Respond', 'Publish', ...SERVER_ADVISORY_ACTIONS]],
  ['sakuna', ['Barangay preparedness'], '*', ['View', 'Edit']],
  ['sakuna', ['Command & response'], '*', ['View', 'Edit', 'Verify', 'Dispatch', 'Respond', 'Close']],
  [
    'sakuna',
    ['Evacuee monitoring'],
    '*',
    ['View', 'Check in', 'Assist', 'Transfer', 'Receive', 'Check out', ...SERVER_EVACUEE_WORK, ...SERVER_EVACUEE_ACTIONS, 'Export reports'],
  ],
  [
    'sakuna',
    ['Relief & logistics'],
    '*',
    [
      'View',
      'Receive stock',
      'Adjust stock',
      'Request relief',
      'Approve relief',
      'Release relief',
      'Distribute relief',
      'Receive relief',
      ...SERVER_RELIEF_ACTIONS,
    ],
  ],
  [
    'sakuna',
    ['Damage & needs'],
    '*',
    ['View', 'Edit assessment', 'Submit assessment', 'Validate assessment', 'Consolidate assessments', 'Export reports'],
  ],
  [
    'sakuna',
    ['Reports & executive'],
    '*',
    [
      'View',
      'Generate reports',
      'Export reports',
      'Edit improvements',
      'Close improvements',
      ...SERVER_DISASTER_ACTIONS,
      'Import records',
      ...SERVER_CASUALTY_ACTIONS,
    ],
  ],
  ...Object.entries(SERVER_SAKUNA_SUBS).map(([sub, actions]): Line => ['sakuna', [sub], '*', ['View', ...actions]]),
];

/**
 * Actions that decide something. The head of an office holds them; its staff do the work up to that point. The Sakuna
 * actions the backend adds count too where they approve, publish, send or revoke.
 */
const DECIDING = [
  'Approve',
  'Refund',
  'Publish',
  'Grant',
  'Revoke',
  'Suspend',
  'Issue',
  'Close',
  'Approve advisory',
  'Send advisory',
  'Publish coordination contacts',
  'Revoke coordination contacts',
  'Share centre profiles',
  'Approve centre readiness',
  // Owner, 15 Dec 2026 (MDRRMO full Sakuna access): approving relief, validating or consolidating assessments (the backend
  // lets consolidating start and close a disaster too), starting or closing a disaster, closing an improvement and deciding
  // or revoking an administrative review are the head's too.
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
const CIVIL = roleDefaultItems('dokyu')![1]!.items;
const BARANGAY_DOCS = roleDefaultItems('dokyu')![0]!.items;
/*
 * Owner, 17 Nov 2026 (FE-19) gave the MSWDO the two certified copies Dokyu offers. Kim, 25 Dec 2026, reversed it: civil
 * registry documents are approved by the Municipal Civil Registrar or authorized Civil Registry personnel, not the MSWDO,
 * MIO or MDRRMO. The MSWDO keeps only the Senior Citizen ID (backend ruling mswdo_no_civil_docs takes the two copies off
 * people who already hold the MSWDO roles).
 */
/**
 * Owner, 18 Nov 2026 (FE-26): "anyone [in MSWDO] can approve for now, but it should be head only later". MSWDO staff keep
 * Approve (Approve and Reject) on the Tulong applications and Dokyu requests they work. To make it head only, set this to
 * [] (and drop the MSWDO line of the backend's role-rulings.ts ruling for holders who already got it): PENDING.md.
 */
const MSWDO_STAFF_KEEPS: readonly string[] = ['Approve'];
/**
 * Sakuna step 7 (Kim, 20 Nov 2026; decided on the owner's behalf): barangay updates. The barangay hall sends births,
 * deaths and moves for its own barangay; the Municipal Civil Registrar's office (head and staff) approves all of them.
 * Moves were the planning office's until 27 Dec 2026, when Kim removed the planning roles and gave moves to the Civil
 * Registrar. Neither approving action is in DECIDING, so the Civil Registrar's staff keep both.
 */
/**
 * Decided 26 Dec 2026 (S14): on a disaster day the barangay is there first, so its hall starts and sends the damage report of its own
 * barangay. The MDRRMO checks and approves it. Staff limited to a barangay need no office for this.
 */
const BARANGAY_DAMAGE: Line = ['sakuna', ['Damage & needs'], '*', ['View', 'Edit assessment', 'Submit assessment']];
const BARANGAY_UPDATES_SEND: Line = ['residents', ['Barangay updates'], '*', ['View', 'Submit barangay updates']];
const LGC_A = 'RA 7160, Sec. 443(a): mandatory';
const LGC_B = 'RA 7160, Sec. 443(b): optional';
const BRGY = 'RA 7160, Sec. 387';
const everyTab = (actions: string[], except: string[] = []): Line[] =>
  TABS.filter((t) => !except.includes(t.key)).map((t): Line => [t.key, t.subs.map((s) => s.label), '*', actions]);

export const OFFICES: OfficeSpec[] = [
  // ---- Executive and legislative
  {
    key: 'mayor',
    group: 'Executive and legislative',
    office: 'Office of the Mayor',
    head: 'Municipal Mayor',
    level: 'Elected',
    basis: LGC_A + '; elected',
    lines: [
      ...everyTab(['View'], ['access', 'dashboard']),
      ['dashboard', ['Overview', 'Reports & exports'], '*', ['View', 'Export']],
      ['access', ['Admin users', 'Roles', 'Audit log'], '*', ['View']],
    ],
  },
  {
    key: 'administrator',
    group: 'Executive and legislative',
    office: 'Office of the Municipal Administrator',
    head: 'Municipal Administrator',
    basis: LGC_B,
    note: 'Runs the portal day to day: sees every tab and manages who has access.',
    lines: [
      ...everyTab(['View'], ['access', 'dashboard']),
      ['dashboard', ['Overview', 'My work queue', 'Reports & exports'], '*', ['View', 'Export']],
      ['access', ['Admin users', 'Roles', 'Permissions', 'Scopes', 'Audit log'], '*', ['View', 'Grant', 'Revoke']],
    ],
  },
  {
    key: 'vice-mayor',
    group: 'Executive and legislative',
    office: 'Office of the Vice-Mayor',
    head: 'Municipal Vice Mayor',
    level: 'Elected',
    basis: LGC_A + '; elected',
    lines: [
      ['dashboard', ['Overview', 'Reports & exports'], '*', ['View']],
      ['balita', ['Balita posts', 'Events'], '*', ['View']],
      ['directory', ['Offices & heads', 'Elected officials'], '*', ['View']],
    ],
  },
  {
    key: 'sb-member',
    group: 'Executive and legislative',
    office: 'Office of the Sangguniang Bayan',
    head: 'Sangguniang Bayan Member',
    level: 'Elected',
    basis: LGC_A + '; elected',
    lines: [
      ['dashboard', ['Overview', 'Reports & exports'], '*', ['View']],
      ['balita', ['Balita posts', 'Events'], '*', ['View']],
      ['directory', ['Offices & heads', 'Elected officials'], '*', ['View']],
    ],
  },
  {
    key: 'sb-secretary',
    group: 'Executive and legislative',
    office: 'Office of the Sangguniang Bayan Staff',
    head: 'Secretary to the Sangguniang Bayan',
    basis: LGC_A,
    staff: 'Sangguniang Bayan staff',
    lines: [
      ['directory', ['Elected officials'], '*', ['View', 'Edit']],
      ['balita', ['Balita posts'], '*', ['View', 'Write']],
    ],
  },
  {
    key: 'mpdc',
    group: 'Executive and legislative',
    office: "Municipal Planning & Development Coordinator's Office",
    head: 'Municipal Planning and Development Coordinator',
    basis: LGC_A,
    // Kim, 27 Dec 2026: no planning officers in the portal. The office itself stays: residents deal with it.
    officeOnly: true,
    lines: [],
  },

  // ---- Finance
  {
    key: 'treasurer',
    group: 'Finance',
    office: "Municipal Treasurer's Office",
    head: 'Municipal Treasurer',
    basis: LGC_A,
    staff: "Treasurer's Office staff",
    lines: [
      ['payments', ['Transactions', 'Payment methods', 'Reconciliation'], '*', ['View', 'Reconcile', 'Refund']],
      [
        'dokyu',
        ['Request queue', 'Fees', 'Release & pickup'],
        ['Cedula', 'Business Permit (New)', 'RPT Clearance'],
        ['View', 'Process', 'Approve', 'Release'],
      ],
      ['dashboard', ['My work queue'], '*', ['View']],
    ],
  },
  {
    key: 'enterprise',
    group: 'Finance',
    office: 'Office of the Economic Enterprise',
    head: 'Head, Office of the Economic Enterprise',
    basis: 'Listed by the LGU',
    lines: [['payments', ['Transactions'], '*', ['View']]],
  },
  {
    key: 'assessor',
    group: 'Finance',
    office: "Municipal Assessor's Office",
    head: 'Municipal Assessor',
    basis: LGC_A,
    staff: "Assessor's Office staff",
    lines: [
      ['dokyu', ['Request queue'], ['RPT Clearance'], ['View', 'Process', 'Approve']],
      ['dashboard', ['My work queue'], '*', ['View']],
    ],
  },
  {
    key: 'budget',
    group: 'Finance',
    office: 'Municipal Budget Office',
    head: 'Municipal Budget Officer',
    basis: LGC_A,
    lines: [
      ['dashboard', ['Overview', 'Reports & exports'], '*', ['View', 'Export']],
      ['payments', ['Transactions'], '*', ['View']],
    ],
  },
  {
    key: 'accountant',
    group: 'Finance',
    office: "Municipal Accountant's Office",
    head: 'Municipal Accountant',
    basis: LGC_A,
    staff: "Accountant's Office staff",
    lines: [['payments', ['Transactions', 'Reconciliation'], '*', ['View', 'Reconcile']]],
  },

  // ---- Frontline offices
  {
    key: 'civil-registrar',
    group: 'Frontline offices',
    office: "Municipal Civil Registrar's Office",
    head: 'Municipal Civil Registrar',
    basis: LGC_A,
    staff: 'Civil Registrar staff',
    lines: [
      ['dokyu', ['Request queue', 'Services catalogue', 'Release & pickup'], CIVIL, ['View', 'Process', 'Approve', 'Release']],
      ['residents', ['Resident registry'], '*', ['View']],
      ['dashboard', ['My work queue'], '*', ['View']],
      ['residents', ['Barangay updates'], '*', ['View', 'Approve births and deaths', 'Approve moves']],
    ],
  },
  {
    key: 'engineer',
    group: 'Frontline offices',
    office: "Municipal Engineer's Office",
    head: 'Municipal Engineer / Building Official',
    basis: LGC_A,
    staff: "Engineer's Office staff",
    lines: [
      ['dokyu', ['Request queue'], ['Locational Clearance'], ['View', 'Process', 'Approve']],
      ['sakuna', ['Evacuation centres'], '*', ['View']],
      ['dashboard', ['My work queue'], '*', ['View']],
    ],
  },
  {
    key: 'gso',
    group: 'Frontline offices',
    office: 'Municipal General Services Office',
    head: 'Head, Municipal General Services Office',
    basis: 'Listed by the LGU',
    lines: [['directory', ['Offices & heads', 'Office hours', 'Barangay halls'], '*', ['View', 'Edit']]],
  },
  {
    key: 'agriculturist',
    group: 'Frontline offices',
    office: "Municipal Agriculture's Office",
    head: 'Municipal Agriculturist',
    basis: LGC_B,
    lines: [['balita', ['Balita posts', 'Events'], '*', ['View', 'Write']]],
  },
  {
    key: 'mswdo',
    group: 'Frontline offices',
    office: 'Municipal Social Welfare and Development Office',
    head: 'Municipal Social Welfare and Development Officer',
    basis: LGC_B,
    staff: 'MSWDO staff',
    lines: [
      ['tulong', ['Applications', 'Programs', 'Windows & eligibility', 'Payouts'], '*', ['View', 'Process', 'Approve', 'Release']],
      ['dokyu', ['Request queue', 'Release & pickup'], ['Senior Citizen ID'], ['View', 'Process', 'Approve', 'Release']],
      ['residents', ['Resident registry', 'Households'], '*', ['View']],
      ['dashboard', ['My work queue'], '*', ['View']],
    ],
    // Historical imports (Kim, 20 Nov 2026): the head brings in past Tulong records from a file; the staff do not.
    headLines: [
      ['tulong', ['Applications'], '*', ['View', 'Import past records']],
      // S9, decided 26 Dec 2026: the MSWDO head approves relief, such as a list of families; handing out stays with who has the stock.
      ['sakuna', ['Relief & logistics'], '*', ['View', 'Approve relief']],
      ['sakuna', ['Reports & executive'], '*', ['View', 'Certify missing people', 'View casualty names']],
    ],
    staffKeeps: MSWDO_STAFF_KEEPS,
    staffNote: "Does the work and, for now, also approves or rejects (owner, 18 Nov 2026; to become the head's only later).",
  },
  {
    key: 'health',
    group: 'Frontline offices',
    office: 'Municipal Health Office',
    head: 'Municipal Health Officer',
    basis: LGC_A,
    staff: 'Health Office staff',
    lines: [
      ['sakuna', ['Incident reports'], '*', ['View', 'Respond']],
      ['balita', ['Balita posts'], '*', ['View', 'Write']],
      ['dashboard', ['My work queue'], '*', ['View']],
    ],
    headLines: [['sakuna', ['Reports & executive'], '*', ['View', 'Check dead and injured', 'View casualty names']]],
  },
  {
    key: 'menro',
    group: 'Frontline offices',
    office: 'Municipal Environment and Natural Resources Office',
    head: 'Municipal Environment and Natural Resources Officer',
    basis: LGC_B,
    lines: [
      ['balita', ['Balita posts', 'Events'], '*', ['View', 'Write']],
      ['sakuna', ['Advisories & alerts'], '*', ['View']],
    ],
  },
  {
    key: 'veterinary',
    group: 'Frontline offices',
    office: 'Municipal Veterinary Office',
    head: 'Head, Municipal Veterinary Office',
    basis: 'Listed by the LGU',
    staff: 'Veterinary Office staff',
    lines: [
      ['dokyu', ['Request queue', 'Release & pickup'], ['Pet Registration'], ['View', 'Process', 'Approve', 'Release']],
      ['dashboard', ['My work queue'], '*', ['View']],
    ],
  },
  {
    key: 'hrmo',
    group: 'Frontline offices',
    office: 'Municipal Human Resource Management Office',
    head: 'Head, Municipal Human Resource Management Office',
    basis: 'Listed by the LGU',
    lines: [['access', ['Admin users', 'Roles', 'Audit log'], '*', ['View']]],
  },
  {
    key: 'mdrrmo',
    group: 'Frontline offices',
    office: 'Municipal Disaster Risk Reduction Management Office',
    head: 'Local Disaster Risk Reduction and Management Officer',
    basis: 'RA 10121',
    staff: 'MDRRMO staff',
    // Proposed 17 Nov 2026 (QA-04), approved by the owner, 19 Nov 2026: the office's own emergency work, which the head
    // decides and its staff prepare. Owner, 15 Dec 2026: every Sakuna page and action (MDRRMO_SAKUNA).
    lines: [
      ...MDRRMO_SAKUNA,
      ['notifications', ['Broadcasts', 'Delivery log'], '*', ['View', 'Send']],
      ['dashboard', ['My work queue'], '*', ['View']],
    ],
  },
  {
    key: 'peso',
    group: 'Frontline offices',
    office: 'Public Employment Service Office',
    head: 'PESO Manager',
    basis: 'RA 10691',
    staff: 'PESO staff',
    lines: [
      ['tulong', ['Applications', 'Programs', 'Windows & eligibility'], ['TUPAD', 'TESDA'], ['View', 'Process', 'Approve']],
      ['dokyu', ['Request queue'], ['First Time Job Seeker'], ['View']],
      ['dashboard', ['My work queue'], '*', ['View']],
    ],
  },
  {
    key: 'pdao',
    group: 'Frontline offices',
    office: 'Persons with Disability Affairs Office',
    head: 'Disability Affairs Officer',
    basis: 'RA 10070',
    staff: 'PDAO staff',
    lines: [
      ['tulong', ['Applications', 'Payouts'], ['PWD Registration'], ['View', 'Process', 'Approve', 'Release']],
      ['digital-id', ['Government ID wallet'], ['PWD'], ['View']],
      ['dashboard', ['My work queue'], '*', ['View']],
    ],
  },
  {
    key: 'abe',
    group: 'Frontline offices',
    office: "Municipal Agricultural and Biosystems Engineer's Office",
    head: 'Agricultural and Biosystems Engineer',
    basis: 'RA 10915',
    note: 'Nothing in the app belongs to this office yet, so it can only read Balita.',
    lines: [['balita', ['Balita posts'], '*', ['View']]],
  },

  // ---- Communication and records
  {
    key: 'information',
    group: 'Communication and records',
    office: 'Information office',
    head: 'Municipal Information Officer',
    basis: LGC_B,
    listed: false,
    staff: 'Content editor',
    note: 'The LGU lists no information office; the Code lets the mayor appoint this officer.',
    lines: [
      ['balita', ['Balita posts', 'Events', 'Categories & tags'], '*', ['View', 'Write', 'Publish']],
      ['app-content', ['Home banners', 'Tab pop-up posters', 'Welcome screens', 'App text & labels'], '*', ['View', 'Edit', 'Publish']],
      ['notifications', ['Broadcasts', 'Templates', 'Delivery log'], '*', ['View', 'Send']],
      ['directory', ['Offices & heads', 'Elected officials', 'Office hours', 'Barangay halls'], '*', ['View', 'Edit']],
      ['support', ['Problem reports'], '*', ['View', 'Reply', 'Close']],
      ['support', ['Help & FAQ'], '*', ['View', 'Reply']],
      // E2E 25 Dec 2026 (dash-03): problem reports reach their queue and bell.
      ['dashboard', ['My work queue'], '*', ['View']],
    ],
    // Owner, 18 Nov 2026 (FE-26): the MIO, head and staff, closes a problem report it handles, with a note the resident sees.
    staffKeeps: ['Close'],
    staffNote: 'Writes and edits; the head publishes. Replies to and closes problem reports (owner, 18 Nov 2026).',
  },
  {
    key: 'tourism',
    group: 'Communication and records',
    office: 'Tourism office',
    head: 'Tourism Officer',
    basis: 'RA 9593',
    listed: false,
    note: 'The LGU lists no tourism office; the position exists under the Tourism Act.',
    lines: [['balita', ['Balita posts', 'Events'], '*', ['View', 'Write', 'Publish']]],
  },
  {
    key: 'dpo',
    group: 'Communication and records',
    office: 'Data protection',
    head: 'Data Protection Officer',
    basis: 'RA 10173 (Data Privacy Act of 2012)',
    listed: false,
    note: 'The LGU has not named one yet. Privacy requests have no owner until it does.',
    lines: [
      ['support', ['Privacy requests'], '*', ['View', 'Reply', 'Close']],
      ['settings', ['Data retention'], '*', ['View', 'Edit']],
      ['access', ['Audit log'], '*', ['View']],
      ['dashboard', ['My work queue'], '*', ['View']],
    ],
  },

  // ---- Barangay
  {
    key: 'punong-barangay',
    group: 'Barangay',
    office: 'Barangay hall',
    head: 'Punong Barangay',
    level: 'Elected',
    basis: BRGY + '; elected',
    scope: 'barangay',
    lines: [
      ['residents', ['Resident registry', 'Verification queue', 'Households', 'Rejected & appeals'], '*', ['View', 'Verify']],
      ['dokyu', ['Request queue', 'Release & pickup'], BARANGAY_DOCS, ['View', 'Process', 'Approve', 'Release']],
      ['sakuna', ['Incident reports'], '*', ['View', 'Respond']],
      BARANGAY_DAMAGE,
      ['dashboard', ['My work queue'], '*', ['View']],
      BARANGAY_UPDATES_SEND,
    ],
  },
  {
    key: 'barangay-secretary',
    group: 'Barangay',
    office: 'Barangay hall',
    head: 'Barangay Secretary',
    basis: BRGY,
    scope: 'barangay',
    lines: [
      ['residents', ['Resident registry', 'Verification queue', 'Households'], '*', ['View', 'Verify']],
      ['dokyu', ['Request queue', 'Release & pickup'], BARANGAY_DOCS, ['View', 'Process', 'Release']],
      BARANGAY_DAMAGE,
      ['dashboard', ['My work queue'], '*', ['View']],
      BARANGAY_UPDATES_SEND,
    ],
  },
  {
    key: 'barangay-treasurer',
    group: 'Barangay',
    office: 'Barangay hall',
    head: 'Barangay Treasurer',
    basis: BRGY,
    scope: 'barangay',
    lines: [
      ['payments', ['Transactions'], '*', ['View']],
      ['dokyu', ['Request queue'], BARANGAY_DOCS, ['View']],
    ],
  },
  {
    key: 'kagawad',
    group: 'Barangay',
    office: 'Barangay hall',
    head: 'Sangguniang Barangay Member',
    level: 'Elected',
    basis: BRGY + '; elected',
    scope: 'barangay',
    lines: [
      ['residents', ['Resident registry', 'Households'], '*', ['View']],
      ['sakuna', ['Incident reports'], '*', ['View', 'Respond']],
    ],
  },
  {
    key: 'sk-chair',
    group: 'Barangay',
    office: 'Barangay hall',
    head: 'Sangguniang Kabataan Chairperson',
    level: 'Elected',
    basis: BRGY + '; elected',
    scope: 'barangay',
    lines: [['balita', ['Events'], '*', ['View']]],
  },

  // ---- Oversight
  {
    key: 'auditor',
    group: 'Oversight',
    office: 'Audit',
    head: 'View-only auditor',
    basis: 'Portal role',
    listed: false,
    lines: everyTab(['View'], ['access']),
  },
];

/** A tab's sub functions in order: nav.ts's, then (Sakuna) the ones the backend registers. */
const subsOf = (tabKey: string) => {
  const own = tabByKey(tabKey)!.subs;
  const more =
    tabKey === 'sakuna'
      ? Object.keys(SERVER_SAKUNA_SUBS)
          .map((label) => ({ label, slug: subSlug(label) }))
          .filter((s) => !own.some((o) => o.slug === s.slug))
      : [];
  return [...own, ...more];
};

/** Several lines may name the same tab (each with its own actions); their sub functions and actions add up. */
function grantOf(lines: Line[], drop: string[]): Record<string, TabGrant> {
  const out: Record<string, TabGrant> = {};
  for (const [tabKey, subs, items, actions] of lines) {
    const allowed = actions.filter((a) => !drop.includes(a));
    const defaults = roleDefaultItems(tabKey);
    const names = defaults ? (items === '*' ? defaults.flatMap((g) => g.items) : items) : subs;
    const g = (out[tabKey] ??= { subs: [], items: {} });
    const slugs = new Set([
      ...g.subs,
      ...subsOf(tabKey)
        .filter((s) => subs.includes(s.label))
        .map((s) => s.slug),
    ]);
    g.subs = subsOf(tabKey)
      .map((s) => s.slug)
      .filter((s) => slugs.has(s));
    for (const n of names) g.items[n] = [...new Set([...(g.items[n] ?? []), ...allowed])];
  }
  return out;
}

/**
 * Every role opens the Dashboard overview (Kim, 26 Dec 2026: "everyone should have their dashboard"). It shows only the areas,
 * items and barangays the person's own access holds.
 */
const EVERYONE: Line[] = [['dashboard', ['Overview'], '*', ['View']]];

/** Every role: the head of each office, and its staff where the office has frontline work. */
export const ROLES: RoleDef[] = OFFICES.filter((o) => !o.officeOnly).flatMap((o): RoleDef[] => {
  const base = {
    group: o.group,
    office: o.office,
    basis: o.basis,
    listed: o.listed ?? true,
    scope: o.scope ?? ('lgu' as const),
    note: o.note,
  };
  const head: RoleDef = {
    ...base,
    key: o.key,
    title: o.head,
    level: o.level ?? 'Head',
    grant: grantOf([...o.lines, ...(o.headLines ?? []), ...EVERYONE], []),
  };
  const drop = DECIDING.filter((a) => !o.staffKeeps?.includes(a));
  return o.staff
    ? [
        head,
        {
          ...base,
          key: o.key + '-staff',
          title: o.staff,
          level: 'Staff',
          grant: grantOf([...o.lines, ...EVERYONE], drop),
          note: o.staffNote ?? 'Does the work up to the decision; the head of the office approves, publishes or refunds.',
        },
      ]
    : [head];
});

export const roleByKey = (key: string) => ROLES.find((r) => r.key === key);

/** A role's access in plain words, tab by tab. */
export function describeRole(r: RoleDef): { tab: string; text: string }[] {
  return Object.entries(r.grant).map(([key, g]) => {
    const tab = tabByKey(key)!;
    const subs = subsOf(key)
      .filter((s) => g.subs.includes(s.slug))
      .map((s) => s.label);
    const actions = Array.from(new Set(Object.values(g.items).flat()));
    const all = TAB_ITEMS[key]?.flatMap((x) => x.items) ?? [];
    const items = TAB_ITEMS[key]
      ? Object.keys(g.items).length === all.length
        ? 'all ' + all.length + ' items'
        : Object.keys(g.items).join(', ')
      : '';
    return { tab: tab.label, text: subs.join(', ') + (items ? ' · ' + items : '') + ' · ' + actions.join(', ') };
  });
}
