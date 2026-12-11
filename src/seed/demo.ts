import { isDeepStrictEqual } from 'node:util';
import { C, type ResidentAccountRow, type Sex } from '../data/collections.ts';
import { DEMO_PASSWORD } from '../ports/auth.ts';
import { displayName } from '../lib/format-name.ts';
import { DEMO_STAFF } from './demo-staff.ts';
import { assignRoleRulingOffices } from '../modules/access/role-rulings.ts';
import { currentSubs } from '../modules/access/retired-subs.ts';
import { resolveBarangayRef } from '../modules/reference/barangay-ref.ts';
import type { AuthProvider } from '../ports/auth.ts';
import { completeness, individualFromAccount } from '../modules/residents/profile.ts';
import type { DataStore } from '../ports/repository.ts';
import type { Person } from '../modules/access/portal/types.ts';

/**
 * Demo identities. ALL SYNTHETIC:
 * - Citizens: the mobile app's demo accounts (lib/services/mock_catalog.dart, 9xxx block, example.com emails).
 * - Staff: the Admin Portal's role-named sample people (core/access.ts PEOPLE), plus v1.1.6 server-side Treasurers
 *   (seed/demo-staff.ts), with @milagros-admin.test emails.
 * Every demo password is "demo". Mock auth only.
 */
interface DemoCitizen {
  resident_no: string;
  first_name: string;
  last_name: string;
  email: string;
  mobile: string;
  barangay: string;
  purok: string;
  address: string;
  birthdate: string;
  sex: Sex;
  civil_status: string;
  occupation: string;
  /** Master-profile facts beyond registration (portal resident-store KNOWN / mobile Perlita alignment). */
  extra: { educational_attainment: string; is_four_ps_beneficiary?: boolean; place_of_birth?: string };
  emergency?: { name: string; relationship: string; number: string };
  status: string;
  scenario: string;
  /** The ID type on the seeded verification submission. */
  id_type?: string;
}

const DEMO_CITIZENS: DemoCitizen[] = [
  {
    resident_no: 'MM-RES-2024-9001',
    first_name: 'Nicanor',
    last_name: 'Sarmiento',
    email: 'nicanor.sarmiento@example.com',
    mobile: '09180009001',
    barangay: 'Jamorawon',
    purok: 'Purok 2',
    address: 'Purok 2, Barangay Jamorawon, Milagros, Masbate',
    birthdate: '1990-06-08',
    sex: 'Male',
    civil_status: 'Married',
    occupation: 'Fisherman',
    extra: { educational_attainment: 'High School' },
    status: 'Pending Review',
    id_type: "Driver's license",
    scenario: 'Registered, verification pending (Unverified tier: Sakuna yes, Dokyu/Tulong no)',
  },
  {
    resident_no: 'MM-RES-2024-9002',
    first_name: 'Perlita',
    last_name: 'Quiambao',
    email: 'perlita.quiambao@example.com',
    mobile: '09190009002',
    barangay: 'Matanglad',
    purok: 'Purok 2',
    address: 'Purok 2, Barangay Matanglad, Milagros, Masbate',
    birthdate: '2001-02-04',
    sex: 'Female',
    civil_status: 'Single',
    occupation: 'Student',
    extra: { educational_attainment: 'Senior High School', is_four_ps_beneficiary: true, place_of_birth: 'Milagros, Masbate' },
    emergency: { name: 'Rogelio Escano', relationship: 'Brother', number: '09190009012' },
    status: 'Approved',
    scenario: 'Fully verified resident (Verified tier: Dokyu and Tulong)',
  },
  {
    resident_no: 'MM-RES-2024-9002-DUP',
    first_name: 'Perlita',
    last_name: 'Quiambao',
    email: 'perlita.quiambao.dup@example.com',
    mobile: '09190009012',
    barangay: 'Matanglad',
    purok: 'Purok 2',
    address: 'Purok 2, Barangay Matanglad, Milagros, Masbate',
    birthdate: '2001-02-04',
    sex: 'Female',
    civil_status: 'Single',
    occupation: 'Student',
    extra: { educational_attainment: 'Senior High School' },
    status: 'Pending Review',
    scenario: 'Duplicate registration of Perlita (One Person, One Account; resolved in Sprint 11)',
  },
  // v1.1.1 (portal A2 E2E): Tawad (Barangay Secretary demo) and Tawad + Bacolod (MSWDO demo). Synthetic.
  {
    resident_no: 'MM-RES-2024-9101',
    first_name: 'Rosario',
    last_name: 'Villanueva',
    email: 'rosario.villanueva@example.com',
    mobile: '09179009101',
    barangay: 'Tawad',
    purok: 'Purok 1',
    address: 'Purok 1, Barangay Tawad, Milagros, Masbate',
    birthdate: '1985-03-14',
    sex: 'Female',
    civil_status: 'Married',
    occupation: 'Teacher',
    extra: { educational_attainment: 'College' },
    emergency: { name: 'Danilo Villanueva', relationship: 'Husband', number: '09179009102' },
    status: 'Approved',
    scenario: 'Tawad: verified resident heading a household (spouse linked, one child)',
  },
  {
    resident_no: 'MM-RES-2024-9102',
    first_name: 'Danilo',
    last_name: 'Villanueva',
    email: 'danilo.villanueva@example.com',
    mobile: '09179009102',
    barangay: 'Tawad',
    purok: 'Purok 1',
    address: 'Purok 1, Barangay Tawad, Milagros, Masbate',
    birthdate: '1983-11-02',
    sex: 'Male',
    civil_status: 'Married',
    occupation: 'Farmer',
    extra: { educational_attainment: 'High School' },
    status: 'Pending Review',
    scenario: 'Tawad: verification pending; linked member of the Villanueva household',
  },
  {
    resident_no: 'MM-RES-2024-9103',
    first_name: 'Jocelyn',
    last_name: 'Ramos',
    email: 'jocelyn.ramos@example.com',
    mobile: '09179009103',
    barangay: 'Tawad',
    purok: 'Purok 3',
    address: 'Purok 3, Barangay Tawad, Milagros, Masbate',
    birthdate: '1995-07-21',
    sex: 'Female',
    civil_status: 'Single',
    occupation: 'Vendor',
    extra: { educational_attainment: 'High School' },
    status: 'Approved',
    scenario: 'Tawad: verified; the first account of a duplicate pair',
  },
  {
    resident_no: 'MM-RES-2024-9103-DUP',
    first_name: 'Jocelyn',
    last_name: 'Ramos',
    email: 'jocelyn.ramos.dup@example.com',
    mobile: '09179009113',
    barangay: 'Tawad',
    purok: 'Purok 3',
    address: 'Purok 3, Barangay Tawad, Milagros, Masbate',
    birthdate: '1995-07-21',
    sex: 'Female',
    civil_status: 'Single',
    occupation: 'Vendor',
    extra: { educational_attainment: 'High School' },
    status: 'Pending Review',
    scenario: 'Tawad: second sign-up of Jocelyn Ramos (duplicate pair)',
  },
  {
    resident_no: 'MM-RES-2024-9111',
    first_name: 'Teodoro',
    last_name: 'Manalo',
    email: 'teodoro.manalo@example.com',
    mobile: '09179009111',
    barangay: 'Bacolod',
    purok: 'Purok 2',
    address: 'Purok 2, Barangay Bacolod, Milagros, Masbate',
    birthdate: '1970-01-30',
    sex: 'Male',
    civil_status: 'Widowed',
    occupation: 'Fisherman',
    extra: { educational_attainment: 'Elementary' },
    emergency: { name: 'Liza Manalo', relationship: 'Daughter', number: '09179009112' },
    status: 'Approved',
    scenario: 'Bacolod: verified resident heading a household (daughter linked, senior mother)',
  },
  {
    resident_no: 'MM-RES-2024-9112',
    first_name: 'Liza',
    last_name: 'Manalo',
    email: 'liza.manalo@example.com',
    mobile: '09179009112',
    barangay: 'Bacolod',
    purok: 'Purok 2',
    address: 'Purok 2, Barangay Bacolod, Milagros, Masbate',
    birthdate: '1998-09-09',
    sex: 'Female',
    civil_status: 'Single',
    occupation: 'Student',
    extra: { educational_attainment: 'College' },
    status: 'Pending Review',
    scenario: 'Bacolod: verification pending; linked member of the Manalo household',
  },
  {
    resident_no: 'MM-RES-2024-9113',
    first_name: 'Armando',
    last_name: 'Cruz',
    email: 'armando.cruz@example.com',
    mobile: '09179009121',
    barangay: 'Bacolod',
    purok: 'Purok 4',
    address: 'Purok 4, Barangay Bacolod, Milagros, Masbate',
    birthdate: '1988-05-05',
    sex: 'Male',
    civil_status: 'Married',
    occupation: 'Driver',
    extra: { educational_attainment: 'High School' },
    status: 'Approved',
    scenario: 'Bacolod: verified; the first account of a duplicate pair',
  },
  {
    resident_no: 'MM-RES-2024-9113-DUP',
    first_name: 'Armando',
    last_name: 'Cruz',
    email: 'armando.cruz.dup@example.com',
    mobile: '09179009131',
    barangay: 'Bacolod',
    purok: 'Purok 4',
    address: 'Purok 4, Barangay Bacolod, Milagros, Masbate',
    birthdate: '1988-05-05',
    sex: 'Male',
    civil_status: 'Married',
    occupation: 'Driver',
    extra: { educational_attainment: 'High School' },
    status: 'Pending Review',
    scenario: 'Bacolod: second sign-up of Armando Cruz (duplicate pair)',
  },
];

const staffEmail = (personId: string) => `${personId}@milagros-admin.test`;

/** Idempotent: skips any demo identity that already exists. */
export async function seedDemoUsers(store: DataStore, auth: AuthProvider) {
  if (auth.kind !== 'mock') return { citizens: 0, staff: 0, skipped: 'auth provider is not mock' };
  let citizens = 0;
  let staff = 0;
  for (const c of DEMO_CITIZENS) {
    if (await auth.findIdentity(c.email)) continue;
    await store.run(async (tx) => {
      const shownName = displayName(c);
      const identity = await auth.createIdentity({ email: c.email, phone: c.mobile, password: DEMO_PASSWORD, displayName: shownName });
      const user = await tx.repo(C.users).insert({
        auth_uid: identity.uid,
        kind: 'citizen',
        email: c.email,
        mobile: c.mobile,
        display_name: shownName,
        person_id: null,
        disabled_at: null,
        token_version: 0,
        demo: true,
      });
      const account: Omit<ResidentAccountRow, 'id' | 'version' | 'created_at' | 'updated_at'> = {
        user_id: user.id,
        resident_no: c.resident_no,
        first_name: c.first_name,
        middle_name: null,
        last_name: c.last_name,
        suffix: null,
        birthdate: c.birthdate,
        sex: c.sex,
        email: c.email,
        mobile: c.mobile,
        barangay: c.barangay,
        barangay_id: (await resolveBarangayRef(tx, { barangay: c.barangay })).id,
        purok: c.purok,
        address: c.address,
        civil_status: c.civil_status,
        occupation: c.occupation,
        status: c.status,
        profile_completeness: 0,
        blocked: false,
        terms_accepted_at: null,
        demo_scenario: c.scenario,
      };
      const row = await tx.repo(C.residentAccounts).insert(account);
      const individual = await tx.repo(C.individuals).insert({ ...individualFromAccount(row), ...c.extra });
      await tx.repo(C.residentAccounts).update(row.id, { profile_completeness: completeness(individual).overall });
      if (c.emergency) await tx.repo(C.emergencyContacts).insert({ account_id: row.id, ...c.emergency });
      // Sprint 9: the matching verification submission (the demo keeps no ID photos, so the file ids are null).
      if (['Pending Review', 'Resubmitted', 'Approved'].includes(c.status)) {
        const approved = c.status === 'Approved';
        await tx.repo(C.verificationSubmissions).insert({
          account_id: row.id,
          user_id: user.id,
          barangay: row.barangay,
          barangay_id: row.barangay_id,
          attempt: 1,
          id_type: c.id_type ?? 'PhilSys',
          id_scan_file_id: null,
          selfie_file_id: null,
          terms_accepted_at: row.created_at,
          status: approved ? 'Approved' : (c.status as 'Pending Review'),
          submitted_at: row.created_at,
          checks: approved ? { details: true, id_photo: true, id_matches: true, face: true, residency: true, no_duplicate: true } : null,
          decided_at: approved ? row.created_at : null,
          decided_by_user_id: null,
          decided_by_name: approved ? 'Sample officer' : null,
          rejection: null,
          source: 'seed',
        });
      }
    });
    citizens++;
  }
  let staffSynced = 0;
  for (const p of DEMO_STAFF) {
    const email = staffEmail(p.id);
    if (await auth.findIdentity(email)) {
      if (await syncUntouchedSampleGrants(store, p)) staffSynced++;
      continue;
    }
    await store.run(async (tx) => {
      const identity = await auth.createIdentity({ email, phone: null, password: DEMO_PASSWORD, displayName: p.name });
      const user = await tx.repo(C.users).insert({
        auth_uid: identity.uid,
        kind: 'staff',
        email,
        mobile: null,
        display_name: p.name,
        person_id: p.id,
        disabled_at: null,
        token_version: 0,
        demo: true,
      });
      const profile = await tx.repo(C.staffProfiles).insert({
        user_id: user.id,
        person_id: p.id,
        display_name: p.name,
        role_title: p.role,
        role_key: p.roleKey ?? null,
        super_admin: p.superAdmin,
        scope: structuredClone(p.scope),
      });
      for (const [tab, g] of Object.entries(p.tabs)) {
        await tx.repo(C.staffGrants).insert({ staff_id: profile.id, tab, subs: [...g.subs], items: structuredClone(g.items) });
      }
      // BE-14 (approved by the owner, 19 Nov 2026): the demo MDRRMO people get their own office for advisories and Command &
      // response, as the ruling gives existing holders (role-rulings.ts); owner, 21 Nov 2026: and the head damage assessments,
      // both a whole-LGU Coordination directory scope. They are created after the boot ran it.
      await assignRoleRulingOffices(tx, profile);
    });
    staff++;
  }
  return { citizens, staff, staff_synced: staffSynced };
}

/**
 * P1-PRE-02: brings an existing sample staff member up to the vendored sample (people.ts, demo-staff.ts) when the sample
 * gained access, e.g. ERPAT for the viewer after the re-vendor, so the demo does not need the role applied again.
 * Additive only, and only for a sample nobody has changed:
 * - a demo user whose staff profile is still at version 1 (apply-role, grant edits, renames and the sample reset all
 *   bump it);
 * - every grant row still at version 1 (the service builder's staff step updates rows in place);
 * - nothing stored that the sample lacks (a service-builder grant inserts a tab or item the sample does not have).
 * Anything else counts as customised and is left alone, as is every non-sample staff member. The Super Admin can bring
 * edited samples back with POST /staff/access/reset; holders of a role get its new grants when the role is applied again.
 * Changed tabs are rewritten as fresh rows (version 1), so the same check still holds on the next boot.
 */
async function syncUntouchedSampleGrants(store: DataStore, p: Person): Promise<boolean> {
  if (p.superAdmin) return false;
  return store.run(async (tx) => {
    const profile = await tx.repo(C.staffProfiles).findOne({ person_id: p.id });
    if (!profile || profile.version !== 1) return false;
    const user = await tx.repo(C.users).get(profile.user_id);
    if (!user?.demo) return false;
    const grants = tx.repo(C.staffGrants);
    const rows = await grants.all({ staff_id: profile.id });
    if (rows.some((r) => r.version !== 1)) return false;
    const within = rows.every((r) => {
      const want = p.tabs[r.tab];
      return (
        !!want &&
        currentSubs(r.tab, r.subs).every((s) => want.subs.includes(s)) &&
        Object.entries(r.items).every(([item, actions]) => isDeepStrictEqual(want.items[item], actions))
      );
    });
    if (!within) return false;
    let changed = false;
    for (const [tab, g] of Object.entries(p.tabs)) {
      const row = rows.find((r) => r.tab === tab);
      if (row && isDeepStrictEqual({ subs: row.subs, items: row.items }, g)) continue;
      if (row) await grants.delete(row.id);
      await grants.insert({ staff_id: profile.id, tab, subs: [...g.subs], items: structuredClone(g.items) });
      changed = true;
    }
    return changed;
  });
}
