import { readFileSync } from 'node:fs';
import { formatPesoAmount } from '../../lib/format-money.ts';
import { canonicalServiceKey, normalizeDefinitionKeys } from './keys.ts';
import { DEFAULT_REJECTION_REASONS, type FormStep, type ServiceDefinition } from './portal/service-def.ts';

/** One mobile CatalogItem as JSON (src/seed/mobile-catalog.json, generated from mock_catalog.dart). */
interface MobileCatalogItem {
  key: string;
  name: string;
  office: string;
  fee: string;
  days: string;
  requirements: string[];
  process: string[];
  amount?: string | null;
  icon?: string | null;
  formSpec?: { steps: FormStep[] } | null;
  demoDefaults?: Record<string, unknown>;
  demoPurpose?: string;
  demoRejectionReason?: string;
}

export const MOBILE_CATALOG = JSON.parse(readFileSync(new URL('../../seed/mobile-catalog.json', import.meta.url), 'utf8')) as {
  documentTypes: MobileCatalogItem[];
  assistanceTypes: MobileCatalogItem[];
};

/**
 * Each app service → the portal item it is granted on (core/nav.ts TAB_ITEMS) and its catalogue group.
 * The app's names are longer ("Certificate of Indigency"); access, queues and grants use the portal item ("Indigency").
 */
export const PORTAL_ITEM: Record<string, { item: string; group: string }> = {
  dokyu_barangay_clearance: { item: 'Barangay Clearance', group: 'Barangay' },
  dokyu_residency: { item: 'Residency', group: 'Barangay' },
  dokyu_indigency: { item: 'Indigency', group: 'Barangay' },
  dokyu_barangay_business_clearance: { item: 'Brgy Business Clearance', group: 'Barangay' },
  dokyu_barangay_certification: { item: 'Brgy Certification', group: 'Barangay' },
  dokyu_first_time_jobseeker: { item: 'First Time Job Seeker', group: 'Barangay' },
  mcro_live_birth: { item: 'Live Birth copy', group: 'Civil registry' },
  /**
   * DOKYU-TWO-SERVICES.md (Kim, 11 Nov 2026). The portal item "Death Certificate copy" (portal 7cb5dd9, re-vendored in
   * nav.ts): in the Civil registry group, so the Civil Registrar role covers it.
   */
  mcro_death_certificate: { item: 'Death Certificate copy', group: 'Civil registry' },
  dokyu_marriage_license: { item: 'Marriage License', group: 'Civil registry' },
  dokyu_marriage_certificate_copy: { item: 'Marriage Certificate copy', group: 'Civil registry' },
  dokyu_delayed_birth_registration: { item: 'Delayed Birth', group: 'Civil registry' },
  dokyu_delayed_death_registration: { item: 'Delayed Death', group: 'Civil registry' },
  dokyu_fetal_death: { item: 'Fetal Death', group: 'Civil registry' },
  dokyu_barangay_cert_late_birth: { item: 'Late Birth brgy cert', group: 'Civil registry' },
  dokyu_barangay_cert_death: { item: 'Death registration brgy cert', group: 'Civil registry' },
  dokyu_cedula: { item: 'Cedula', group: 'Business & tax' },
  dokyu_business_new: { item: 'Business Permit (New)', group: 'Business & tax' },
  dokyu_rpt: { item: 'RPT Clearance', group: 'Business & tax' },
  dokyu_locational_clearance: { item: 'Locational Clearance', group: 'Business & tax' },
  dokyu_senior_citizen_id: { item: 'Senior Citizen ID', group: 'IDs' },
  dokyu_pet_registration: { item: 'Pet Registration', group: 'IDs' },
  tulong_medical: { item: 'Medical AICS', group: 'AICS' },
  tulong_burial: { item: 'Burial AICS', group: 'AICS' },
  tulong_educational: { item: 'Educational AICS', group: 'AICS' },
  tulong_financial: { item: 'Financial AICS', group: 'AICS' },
  tulong_food: { item: 'Food AICS', group: 'AICS' },
  tulong_pension: { item: 'Social Pension', group: 'Social welfare' },
  tulong_solo_parent: { item: 'Solo Parent', group: 'Social welfare' },
  tulong_pwd_registration: { item: 'PWD Registration', group: 'Social welfare' },
  /**
   * v1.1.5: ERPAT (MSWDO fathers' programme, LGU form "MSWD - ERPAT FORMS.docx") is published; it was a draft for lack of a
   * portal item. P1-PRE-02 re-vendored the portal's nav.ts (1ac6e0f), which lists ERPAT under Social welfare, so the
   * MSWDO roles now cover it.
   */
  tulong_erpat_registration: { item: 'ERPAT', group: 'Social welfare' },
  tulong_tupad: { item: 'TUPAD', group: 'Livelihood & skills' },
  tulong_tesda_registration: { item: 'TESDA', group: 'Livelihood & skills' },
};

/** "₱50.00" or "50" → 50; "Free" or 0 → null (no payment); anything else (ranges, formulas) → assessed by the office. */
export function parseFee(fee: string): { required: boolean; amount: number | null } {
  // A sample amount keeps its value for (test) payments; the suffix only says it is not confirmed (SAMPLE_SUFFIX).
  const text = fee.endsWith(SAMPLE_SUFFIX) ? fee.slice(0, -SAMPLE_SUFFIX.length) : fee;
  if (/^free$/i.test(text.trim())) return { required: false, amount: null };
  const m = /^₱?\s?([0-9][0-9,]*(?:\.[0-9]+)?)$/.exec(text.trim());
  const amount = m ? Number(m[1]!.replace(/,/g, '')) : null;
  return amount === 0 ? { required: false, amount: null } : { required: true, amount };
}

/**
 * E2E 25 Dec 2026 (D01): the fee text and the amount to pay always agree. A bare number is pesos ("155" reads
 * "₱155.00"), "Free" and 0 are free, and the office-assessed wording leaves the amount to each request. `kept` is the
 * text the service already had: it stays as it is (an older variable fee such as "₱500.00 and up"). Null: any other
 * text, which nobody could be charged from.
 */
export function settleFee<D extends Pick<ServiceDefinition, 'fee' | 'payment'>>(def: D, kept?: string): D | null {
  const { required, amount } = parseFee(def.fee);
  const sample = def.fee.endsWith(SAMPLE_SUFFIX);
  const text = (sample ? def.fee.slice(0, -SAMPLE_SUFFIX.length) : def.fee).trim();
  if (required && amount === null && def.fee !== kept && !/assessed by the office/i.test(text)) return null;
  if (amount !== null && (amount < 1 || amount > 1_000_000 || !/^[^.]*(\.[0-9]{1,2})?$/.test(text))) return null;
  const fee = !required ? 'Free' : amount !== null && !text.startsWith('₱') ? formatPesoAmount(amount) : text;
  return { ...def, fee: sample ? `${fee}${SAMPLE_SUFFIX}` : fee, payment: { ...def.payment, required, amount } };
}
export const FEE_HELP = 'Write the fee as an amount, such as 155 or 155.50, or "Free", or "Assessed by the office".';

const ASSISTANCE_FORM: Record<string, 'Cash' | 'Goods' | 'Service'> = {
  tulong_food: 'Goods',
  tulong_pwd_registration: 'Service',
  tulong_tesda_registration: 'Service',
  tulong_erpat_registration: 'Service',
};

/**
 * Requirements the office does not insist on (decision 7: mandatory by default). The app marks them in the wording:
 * "(if applicable)", ", if available", "if applicable".
 */
export const isOptionalRequirement = (label: string) => /\bif (applicable|available|any)\b/i.test(label);

/**
 * The same question wording twice fails the portal's publish checks (Marriage License asks "Full Name" for each party).
 * A repeated label gets its step's name in front: "First Party – Full Name".
 */
export function uniqueLabels(steps: FormStep[]): FormStep[] {
  const count = new Map<string, number>();
  for (const f of steps.flatMap((s) => s.fields)) count.set(f.label, (count.get(f.label) ?? 0) + 1);
  return steps.map((s) => {
    const short = s.label.replace(/'s Information$|\s+Information$/i, '').trim();
    return { ...s, fields: s.fields.map((f) => ((count.get(f.label) ?? 0) > 1 ? { ...f, label: `${short} – ${f.label}` } : f)) };
  });
}

/**
 * DOKYU-TWO-SERVICES.md (Kim, 11 Nov 2026): Dokyu offers two documents. These are the services a new environment starts
 * with in the app; every other seeded Dokyu service starts switched off (Archived, history kept). After that the stored
 * status decides (a Super Admin may switch a service back on), so this list is the initial state only, never a filter.
 */
export const DOKYU_INITIAL_OFFER: readonly string[] = ['dokyu_mcro_live_birth', 'dokyu_mcro_death_certificate'];

/** Marks text as a sample until the office confirms it (Kim's answer 1: never presented as fact). */
const SAMPLE_NOTE = 'Sample: confirm with the office';
/**
 * DOKYU-TWO-SERVICES.md follow-up (Kim, 11 Nov): a template value the LGU has not confirmed keeps its text and gets this
 * suffix, so it never reads as fact ("₱155.00 · Sample: confirm with the office"). parseFee ignores the suffix.
 */
export const SAMPLE_SUFFIX = ` · ${SAMPLE_NOTE}`;
/** The offered services whose fee and processing time come from the app template, not the LGU. */
export const SAMPLE_VALUES: ReadonlySet<string> = new Set(['mcro_live_birth']);
/** Whether any text of a definition is marked as a sample (CatalogItem.sample). */
export const hasSampleText = (d: { fee: string; days: string; requirements: string[]; description: string }) =>
  [d.fee, d.days, d.description, ...d.requirements].some((t) => t.includes(SAMPLE_NOTE) || /^Sample service/.test(t));

/**
 * Dokyu services the backend seeds that the app's catalogue (mock_catalog.dart, vendored as mobile-catalog.json) does
 * not list yet. Kim's answer 1: a "Death Certificate (Certified Copy)" from the Civil Registrar, the same office as the
 * live-birth copy (that office name comes from the app's catalogue). Nothing about it is sourced from the LGU: the fee
 * is left for the office to assess (no amount is invented), and the processing time and requirements read as samples.
 */
const BACKEND_DOCUMENTS: MobileCatalogItem[] = [
  {
    key: 'mcro_death_certificate',
    name: 'Death Certificate (Certified Copy)',
    office: "Municipal Civil Registrar's Office",
    fee: `${SAMPLE_NOTE} (fee assessed by the office)`,
    days: SAMPLE_NOTE,
    requirements: [
      `One (1) valid government-issued ID (${SAMPLE_NOTE.toLowerCase()})`,
      `Details of the record being requested (${SAMPLE_NOTE.toLowerCase()})`,
    ],
    // Kim, 25 Dec 2026: payment is online at submission or at the counter before release, as on the live-birth copy.
    process: ['Submit Request', 'Mode of Payment', 'Records Verification', 'Release'],
    icon: 'file-text',
  },
];

/**
 * What each service is, word for word from the app's own text (mobile service_catalog_mock.dart, `blurb`), by canonical
 * service key: the description a new environment starts with, and the one fillAppDescriptions puts in where nobody ever
 * wrote one. The app has none for tulong_food, so it stays empty.
 */
export const APP_DESCRIPTIONS: Readonly<Record<string, string>> = {
  dokyu_barangay_clearance: 'Certifies you are a resident of good standing in your barangay. Often asked for work, loans and permits.',
  dokyu_residency: 'Proof that you live in the barangay.',
  dokyu_indigency: 'Used when a program asks for proof of indigency.',
  dokyu_barangay_business_clearance: 'Barangay clearance for a business.',
  dokyu_barangay_certification: 'A general barangay certification.',
  dokyu_first_time_jobseeker: 'Certification for a first-time job seeker.',
  dokyu_mcro_live_birth: 'Certified copy of a live birth record.',
  dokyu_mcro_death_certificate: 'Certified copy of a registered death record.',
  dokyu_marriage_license: 'License to marry, issued by the civil registrar.',
  dokyu_marriage_certificate_copy: 'Certified copy of a marriage certificate.',
  dokyu_delayed_birth_registration: 'Register a birth more than 30 days after the child was born.',
  dokyu_delayed_death_registration: 'Register a death after the usual filing window.',
  dokyu_fetal_death: 'Registration of a fetal death.',
  dokyu_barangay_cert_late_birth: 'Barangay certificate used before delayed birth registration.',
  dokyu_barangay_cert_death: 'Barangay certificate used with a death registration.',
  dokyu_cedula: 'Community tax certificate.',
  dokyu_business_new: 'New business permit.',
  dokyu_rpt: 'Real property tax clearance.',
  dokyu_locational_clearance: 'Clearance for the location of a project.',
  dokyu_senior_citizen_id: 'Identification card for a senior citizen.',
  dokyu_pet_registration: 'Register a pet with the municipality.',
  tulong_medical: 'Help with hospital bills, medicine or lab costs. Assessed and released through MSWDO.',
  tulong_burial: 'Funeral costs for a family member who passed away.',
  tulong_educational: "Enrolled students with school costs they can't cover.",
  tulong_financial: 'One-time help after a crisis such as fire or job loss.',
  tulong_pension: 'Indigent senior citizens 60+ with no regular pension.',
  tulong_solo_parent: 'Solo parents raising a child on their own · Solo Parent ID.',
  tulong_pwd_registration: 'Persons with disability · PWD ID and benefits.',
  tulong_tupad: 'Short-term emergency work for displaced or underemployed workers.',
  tulong_tesda_registration: 'Skills training and scholarships for youth and adults 18 and older.',
  tulong_erpat_registration: 'Program registration for fathers.',
};

/**
 * Builds a schema-valid definition from an app CatalogItem. Status: Draft without a portal item; with one, Published for
 * Tulong and for the Dokyu services in DOKYU_INITIAL_OFFER, Archived (published, switched off) for the other Dokyu ones.
 */
function definitionFromMobile(
  kind: 'dokyu' | 'tulong',
  m: MobileCatalogItem,
  createdBy = 'Mobile app catalog (mock_catalog.dart)',
): ServiceDefinition {
  const mapped = PORTAL_ITEM[m.key];
  const offered = kind === 'tulong' || DOKYU_INITIAL_OFFER.includes(canonicalServiceKey(m.key));
  const barangay = m.office === 'Barangay Hall' || mapped?.group === 'Barangay';
  // Residents never pay for Tulong (decision 5). The app showed ₱100 on Social Pension until mobile 690df78 (now Free).
  const fee = kind === 'tulong' ? { required: false, amount: null } : parseFee(m.fee);
  return normalizeDefinitionKeys({
    key: m.key,
    kind,
    name: m.name,
    group: mapped?.group ?? (kind === 'tulong' ? 'Social welfare' : 'Barangay'),
    office: m.office,
    description: APP_DESCRIPTIONS[canonicalServiceKey(m.key)] ?? '',
    fee: kind === 'tulong' ? 'Free' : SAMPLE_VALUES.has(m.key) ? `${m.fee}${SAMPLE_SUFFIX}` : m.fee,
    payment: { ...fee, methods: ['GCash', 'Maya', 'Onsite'] },
    days: SAMPLE_VALUES.has(m.key) ? `${m.days}${SAMPLE_SUFFIX}` : m.days,
    requirements: [...m.requirements],
    process: [...m.process],
    handledBy: barangay ? 'barangay' : 'lgu',
    formSpec: { steps: uniqueLabels(structuredClone(m.formSpec?.steps ?? [])) },
    source: null,
    status: !mapped ? 'Draft' : offered ? 'Published' : 'Archived',
    createdBy,
    version: 1,
    output: { what: m.name, validity: '', pickup: barangay ? 'Barangay hall' : 'Municipal office' },
    assistance: { form: ASSISTANCE_FORM[m.key] ?? 'Cash', amount: m.amount ?? '' },
    window: { mode: 'always', from: '', to: '', slots: null },
    eligibility: { minAge: null, maxAge: null, barangays: [], oncePer: 'none' },
    rejectionReasons: [...(m.demoRejectionReason ? [m.demoRejectionReason] : []), ...DEFAULT_REJECTION_REASONS],
    staff: [],
    history: [
      {
        version: 1,
        by: 'Seed',
        note: BACKEND_DOCUMENTS.some((b) => b.key === m.key)
          ? 'Added by the backend seed as a sample (DOKYU-TWO-SERVICES.md)'
          : 'Imported from the mobile app catalog',
      },
      ...(mapped && !offered
        ? [{ version: 1, by: 'Seed', note: 'Status set to Archived (Dokyu limited to two documents, DOKYU-TWO-SERVICES.md)' }]
        : []),
    ],
  });
}

/** The app's documents in its order, each backend-only one right after the app document it sits beside (death after live birth). */
function documentItems(): Array<{ m: MobileCatalogItem; by?: string }> {
  const out: Array<{ m: MobileCatalogItem; by?: string }> = [];
  for (const m of MOBILE_CATALOG.documentTypes) {
    out.push({ m });
    // Once the app's catalogue lists a backend-only document itself (mobile efc2995 added the death certificate), the
    // vendored entry is the one seeded, so it is never seeded twice.
    if (m.key === 'mcro_live_birth')
      out.push(
        ...BACKEND_DOCUMENTS.filter((b) => !MOBILE_CATALOG.documentTypes.some((d) => d.key === b.key)).map((b) => ({
          m: b,
          by: 'Backend seed (sample, DOKYU-TWO-SERVICES.md)',
        })),
      );
  }
  return out;
}

export function seedDefinitions(): { def: ServiceDefinition; item: string; icon: string | null }[] {
  return [
    ...documentItems().map(({ m, by }) => ({
      def: definitionFromMobile('dokyu', m, by),
      item: PORTAL_ITEM[m.key]?.item ?? m.name,
      icon: m.icon ?? null,
    })),
    ...MOBILE_CATALOG.assistanceTypes.map((m) => ({
      def: definitionFromMobile('tulong', m),
      item: PORTAL_ITEM[m.key]?.item ?? m.name,
      icon: m.icon ?? null,
    })),
  ];
}
