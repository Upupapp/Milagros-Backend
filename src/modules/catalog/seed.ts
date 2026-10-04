import { readFileSync } from 'node:fs';
import { normalizeDefinitionKeys } from './keys.ts';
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
   * portal item. "ERPAT" is not in the portal's TAB_ITEMS yet (nav.ts is vendored verbatim), so until the portal adds it
   * only the Super Admin, or staff granted through the service builder, can work its applications.
   */
  tulong_erpat_registration: { item: 'ERPAT', group: 'Social welfare' },
  tulong_tupad: { item: 'TUPAD', group: 'Livelihood & skills' },
  tulong_tesda_registration: { item: 'TESDA', group: 'Livelihood & skills' },
};

/** "₱50.00" → 50; "Free" → null (no payment); anything else (ranges, formulas) → assessed by the office. */
export function parseFee(fee: string): { required: boolean; amount: number | null } {
  if (/^free$/i.test(fee.trim())) return { required: false, amount: null };
  const m = /^₱\s?([0-9,]+(?:\.[0-9]+)?)$/.exec(fee.trim());
  return { required: true, amount: m ? Number(m[1]!.replace(/,/g, '')) : null };
}

const ASSISTANCE_FORM: Record<string, 'Cash' | 'Goods' | 'Service'> = {
  tulong_food: 'Goods', tulong_pwd_registration: 'Service', tulong_tesda_registration: 'Service', tulong_erpat_registration: 'Service',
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

/** Builds a schema-valid definition from an app CatalogItem. Status: Published for the portal items (20 Dokyu + 11 Tulong since v1.1.5), Draft otherwise. */
function definitionFromMobile(kind: 'dokyu' | 'tulong', m: MobileCatalogItem): ServiceDefinition {
  const mapped = PORTAL_ITEM[m.key];
  const barangay = m.office === 'Barangay Hall' || mapped?.group === 'Barangay';
  // Residents never pay for Tulong (decision 5): the app's ₱100 on Social Pension is dropped.
  const fee = kind === 'tulong' ? { required: false, amount: null } : parseFee(m.fee);
  return normalizeDefinitionKeys({
    key: m.key, kind, name: m.name, group: mapped?.group ?? (kind === 'tulong' ? 'Social welfare' : 'Barangay'), office: m.office,
    description: '', fee: kind === 'tulong' ? 'Free' : m.fee, payment: { ...fee, methods: ['GCash', 'Maya', 'Onsite'] }, days: m.days,
    requirements: [...m.requirements], process: [...m.process], handledBy: barangay ? 'barangay' : 'lgu',
    formSpec: { steps: uniqueLabels(structuredClone(m.formSpec?.steps ?? [])) }, source: null,
    status: mapped ? 'Published' : 'Draft', createdBy: 'Mobile app catalogue (mock_catalog.dart)', version: 1,
    output: { what: m.name, validity: '', pickup: barangay ? 'Barangay hall' : 'Municipal office' },
    assistance: { form: ASSISTANCE_FORM[m.key] ?? 'Cash', amount: m.amount ?? '' },
    window: { mode: 'always', from: '', to: '', slots: null },
    eligibility: { minAge: null, maxAge: null, barangays: [], oncePer: 'none' },
    rejectionReasons: [...(m.demoRejectionReason ? [m.demoRejectionReason] : []), ...DEFAULT_REJECTION_REASONS],
    staff: [], history: [{ version: 1, by: 'Seed', note: 'Imported from the mobile app catalogue' }],
  });
}

export function seedDefinitions(): { def: ServiceDefinition; item: string; icon: string | null }[] {
  return [
    ...MOBILE_CATALOG.documentTypes.map((m) => ({ def: definitionFromMobile('dokyu', m), item: PORTAL_ITEM[m.key]?.item ?? m.name, icon: m.icon ?? null })),
    ...MOBILE_CATALOG.assistanceTypes.map((m) => ({ def: definitionFromMobile('tulong', m), item: PORTAL_ITEM[m.key]?.item ?? m.name, icon: m.icon ?? null })),
  ];
}
