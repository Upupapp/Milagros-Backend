import { C, type ResidentAccountRow, type Sex } from '../data/collections.ts';
import { DEMO_PASSWORD } from '../adapters/auth/mock/mock-auth.ts';
import { PEOPLE } from '../modules/access/portal/people.ts';
import { resolveBarangayRef } from '../modules/reference/barangay-ref.ts';
import type { AuthProvider } from '../ports/auth.ts';
import { completeness, individualFromAccount } from '../modules/residents/profile.ts';
import type { DataStore } from '../ports/repository.ts';

/**
 * Demo identities. ALL SYNTHETIC:
 * - Citizens: the mobile app's demo accounts (lib/services/mock_catalog.dart, 9xxx block, example.com emails).
 * - Staff: the Admin Portal's role-named sample people (core/access.ts PEOPLE), with @milagros-admin.test emails.
 * Every demo password is "demo". Mock auth only.
 */
export interface DemoCitizen {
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

export const DEMO_CITIZENS: DemoCitizen[] = [
  {
    resident_no: 'MM-RES-2024-9001', first_name: 'Nicanor', last_name: 'Sarmiento', email: 'nicanor.sarmiento@example.com',
    mobile: '09180009001', barangay: 'Jamorawon', purok: 'Purok 2', address: 'Purok 2, Barangay Jamorawon, Milagros, Masbate',
    birthdate: '1990-06-08', sex: 'Male', civil_status: 'Married', occupation: 'Fisherman', extra: { educational_attainment: 'High School' },
    status: 'Pending Review', id_type: "Driver's license", scenario: 'Registered, verification pending (Unverified tier: Sakuna yes, Dokyu/Tulong no)',
  },
  {
    resident_no: 'MM-RES-2024-9002', first_name: 'Perlita', last_name: 'Quiambao', email: 'perlita.quiambao@example.com',
    mobile: '09190009002', barangay: 'Matanglad', purok: 'Purok 2', address: 'Purok 2, Barangay Matanglad, Milagros, Masbate',
    birthdate: '2001-02-04', sex: 'Female', civil_status: 'Single', occupation: 'Student',
    extra: { educational_attainment: 'Senior High School', is_four_ps_beneficiary: true, place_of_birth: 'Milagros, Masbate' },
    emergency: { name: 'Rogelio Escano', relationship: 'Brother', number: '09190009012' },
    status: 'Approved', scenario: 'Fully verified resident (Verified tier: Dokyu and Tulong)',
  },
  {
    resident_no: 'MM-RES-2024-9002-DUP', first_name: 'Perlita', last_name: 'Quiambao', email: 'perlita.quiambao.dup@example.com',
    mobile: '09190009012', barangay: 'Matanglad', purok: 'Purok 2', address: 'Purok 2, Barangay Matanglad, Milagros, Masbate',
    birthdate: '2001-02-04', sex: 'Female', civil_status: 'Single', occupation: 'Student', extra: { educational_attainment: 'Senior High School' },
    status: 'Pending Review', scenario: 'Duplicate registration of Perlita (One Person, One Account; resolved in Sprint 11)',
  },
];

export const staffEmail = (personId: string) => `${personId}@milagros-admin.test`;

/** Idempotent: skips any demo identity that already exists. */
export async function seedDemoUsers(store: DataStore, auth: AuthProvider) {
  if (auth.kind !== 'mock') return { citizens: 0, staff: 0, skipped: 'auth provider is not mock' };
  let citizens = 0;
  let staff = 0;
  for (const c of DEMO_CITIZENS) {
    if (await auth.findIdentity(c.email)) continue;
    await store.run(async (tx) => {
      const displayName = `${c.first_name} ${c.last_name}`;
      const identity = await auth.createIdentity({ email: c.email, phone: c.mobile, password: DEMO_PASSWORD, displayName });
      const user = await tx.repo(C.users).insert({
        auth_uid: identity.uid, kind: 'citizen', email: c.email, mobile: c.mobile, display_name: displayName,
        person_id: null, disabled_at: null, token_version: 0, demo: true,
      });
      const account: Omit<ResidentAccountRow, 'id' | 'version' | 'created_at' | 'updated_at'> = {
        user_id: user.id, resident_no: c.resident_no, first_name: c.first_name, middle_name: null, last_name: c.last_name, suffix: null,
        birthdate: c.birthdate, sex: c.sex, email: c.email, mobile: c.mobile, barangay: c.barangay,
        barangay_id: (await resolveBarangayRef(tx, { barangay: c.barangay })).id, purok: c.purok, address: c.address,
        civil_status: c.civil_status, occupation: c.occupation, status: c.status, profile_completeness: 0,
        blocked: false, terms_accepted_at: null, demo_scenario: c.scenario,
      };
      const row = await tx.repo(C.residentAccounts).insert(account);
      const individual = await tx.repo(C.individuals).insert({ ...individualFromAccount(row), ...c.extra });
      await tx.repo(C.residentAccounts).update(row.id, { profile_completeness: completeness(individual).overall });
      if (c.emergency) await tx.repo(C.emergencyContacts).insert({ account_id: row.id, ...c.emergency });
      // Sprint 9: the matching verification submission (the demo keeps no ID photos, so the file ids are null).
      if (['Pending Review', 'Resubmitted', 'Approved'].includes(c.status)) {
        const approved = c.status === 'Approved';
        await tx.repo(C.verificationSubmissions).insert({
          account_id: row.id, user_id: user.id, barangay: row.barangay, barangay_id: row.barangay_id, attempt: 1, id_type: c.id_type ?? 'PhilSys',
          id_scan_file_id: null, selfie_file_id: null, terms_accepted_at: row.created_at, status: approved ? 'Approved' : (c.status as 'Pending Review'),
          submitted_at: row.created_at, checks: approved ? { details: true, id_photo: true, id_matches: true, face: true, residency: true, no_duplicate: true } : null,
          decided_at: approved ? row.created_at : null, decided_by_user_id: null, decided_by_name: approved ? 'Sample officer' : null, rejection: null, source: 'seed',
        });
      }
    });
    citizens++;
  }
  for (const p of PEOPLE) {
    const email = staffEmail(p.id);
    if (await auth.findIdentity(email)) continue;
    await store.run(async (tx) => {
      const identity = await auth.createIdentity({ email, phone: null, password: DEMO_PASSWORD, displayName: p.name });
      const user = await tx.repo(C.users).insert({
        auth_uid: identity.uid, kind: 'staff', email, mobile: null, display_name: p.name,
        person_id: p.id, disabled_at: null, token_version: 0, demo: true,
      });
      const profile = await tx.repo(C.staffProfiles).insert({
        user_id: user.id, person_id: p.id, display_name: p.name, role_title: p.role, role_key: p.roleKey ?? null,
        super_admin: p.superAdmin, scope: structuredClone(p.scope),
      });
      for (const [tab, g] of Object.entries(p.tabs)) {
        await tx.repo(C.staffGrants).insert({ staff_id: profile.id, tab, subs: [...g.subs], items: structuredClone(g.items) });
      }
    });
    staff++;
  }
  return { citizens, staff };
}
