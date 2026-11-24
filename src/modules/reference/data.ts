/**
 * Reference data, transcribed from the client repos (never invented):
 * - Barangays: Milagros-Mobile docs/MILAGROS_BARANGAYS.md and Admin Portal core/barangays.ts (PSA 2020).
 * - Status labels: Milagros-Mobile lib/theme/app_status.dart (17 canonical; parity pinned by tests).
 * - Offices: the 24 the LGU lists, from the Admin Portal core/roles.ts OFFICES (listed, municipal).
 * - Capability requirements: MILAGROS_MASBATE_MOBILE_WEB_ALIGNMENT.md §4a.
 */
import { OFFICES } from '../access/portal/roles.ts';

interface BarangaySeed {
  code: string;
  name: string;
  alt_name: string | null;
  population_2020: number;
}

const BARANGAY_ROWS: [string, number, string | null][] = [
  ['Bacolod', 3350, null],
  ['Bangad', 5033, null],
  ['Bara', 2079, null],
  ['Bonbon', 826, null],
  ['Calasuche', 2816, null],
  ['Calumpang', 1954, 'Taisan'],
  ['Capaculan', 1828, null],
  ['Cayabon', 2211, null],
  ['Guinluthangan', 837, null],
  ['Jamorawon', 4114, null],
  ['Magsalangi', 2701, null],
  ['Matagbac', 1637, null],
  ['Matanglad', 495, null],
  ['Matiporon', 1315, null],
  ['Moises R. Espinosa', 1049, null],
  ['Narangasan', 2650, null],
  ['Pamangpangon', 984, null],
  ['Paraiso', 3590, 'Potot'],
  ['Poblacion East', 2642, null],
  ['Poblacion West', 4006, null],
  ['San Antonio', 974, null],
  ['San Carlos', 910, null],
  ['Sawmill', 1327, null],
  ['Tagbon', 1806, null],
  ['Tawad', 1646, null],
  ['Tigbao', 3593, null],
  ['Tinaclipan', 1165, 'Bato'],
];

const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

export const BARANGAYS: BarangaySeed[] = BARANGAY_ROWS.map(([name, population_2020, alt_name]) => ({
  code: slugify(name),
  name,
  alt_name,
  population_2020,
}));

export const MUNICIPALITY = { name: 'Milagros', province: 'Masbate', population_2020: 57538, area_km2: 565.3 } as const;

export type StatusKind = 'request' | 'account';
interface StatusSeed {
  key: string;
  label: string;
  kind: StatusKind;
  is_done: boolean;
  allows_citizen_cancel: boolean;
}

/** `isDone` and `allowsCitizenCancel` mirror AppStatusX in app_status.dart. Verified/Unverified are account statuses. */
const STATUS_ROWS: [key: string, label: string, done: boolean, cancel: boolean][] = [
  ['draft', 'Draft', false, true],
  ['submitted', 'Submitted', false, true],
  ['pendingReview', 'Pending Review', false, true],
  ['underVerification', 'Under Verification', false, true],
  ['assigned', 'Assigned', false, true],
  ['processing', 'Processing', false, true],
  ['approved', 'Approved', false, false],
  ['rejected', 'Rejected', true, false],
  ['readyForRelease', 'Mark to Release', false, false],
  ['released', 'Released', true, false],
  ['completed', 'Completed', true, false],
  ['cancelled', 'Cancelled', true, false],
  ['archived', 'Archived', true, false],
  ['underReview', 'Under Review', false, true],
  ['resubmitted', 'Resubmitted', false, true],
  ['verified', 'Verified', false, false],
  ['unverified', 'Unverified', false, false],
];

export const STATUS_LABELS: StatusSeed[] = STATUS_ROWS.map(([key, label, is_done, allows_citizen_cancel]) => ({
  key,
  label,
  kind: key === 'verified' || key === 'unverified' ? 'account' : 'request',
  is_done,
  allows_citizen_cancel,
}));

export const STATUS = Object.fromEntries(STATUS_LABELS.map((s) => [s.key, s.label])) as Record<(typeof STATUS_ROWS)[number][0], string>;

interface OfficeSeed {
  key: string;
  name: string;
  head_title: string;
  group: string;
  basis: string;
}

export const OFFICE_SEEDS: OfficeSeed[] = OFFICES.filter(
  (o) => o.listed !== false && o.group !== 'Barangay' && o.group !== 'Oversight',
).map((o) => ({ key: o.key, name: o.office, head_title: o.head, group: o.group, basis: o.basis }));

/** §4a: the minimum account tier each citizen capability needs. Guest (no session) is client-only, never a server value. */
export const CITIZEN_CAPABILITY_REQUIREMENTS = {
  dokyu: 'Verified',
  tulong: 'Verified',
  sakuna_incident: 'Unverified',
  community_post: 'Unverified',
  satisfaction_survey: 'Unverified',
} as const;

export type Capability = keyof typeof CITIZEN_CAPABILITY_REQUIREMENTS;
export type AccessLevel = 'Unverified' | 'Verified';

export const SYSTEM_SETTINGS: Record<string, unknown> = {
  municipality: MUNICIPALITY,
  timezone: 'Asia/Manila',
  /** Owner ruling 3 Oct 2026 (admin CLAUDE.md): a rejection can be appealed once within 30 days. */
  appeal_window_days: 30,
  reference_formats: {
    dokyu: 'DOK-YYYY-####',
    tulong: 'TUL-YYYY-####',
    sakuna: 'IR-YYYY-####',
    payment: 'PAY-YYYY-####',
    resident: 'MM-RES-YYYY-####',
  },
};
