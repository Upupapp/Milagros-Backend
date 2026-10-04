import { C } from '../data/collections.ts';
import type { DataStore } from '../ports/repository.ts';
import { ensureHousehold, membersOf, nextPosition } from '../modules/residents/households.ts';

/** Perlita's parents as the mobile app seeds them (ResidentProfileService, Perlita Master Profile alignment). Idempotent. */
const PERLITA_FAMILY = [
  { full_name: 'Anselmo Quiambao', relationship_to_head: 'Father', occupation: 'Construction Worker' },
  { full_name: 'Lourdes Quiambao', relationship_to_head: 'Mother', occupation: 'Sari-Sari Store Vendor' },
];

export async function seedDemoHouseholds(store: DataStore): Promise<number> {
  const user = await store.repo(C.users).findOne({ email: 'perlita.quiambao@example.com' });
  const account = user ? await store.repo(C.residentAccounts).findOne({ user_id: user.id }) : null;
  if (!account) return 0;
  return store.run(async (tx) => {
    const { household, family } = await ensureHousehold(tx, account);
    const existing = await membersOf(tx, family.id);
    let n = 0;
    let pos = nextPosition(existing);
    for (const m of PERLITA_FAMILY) {
      if (existing.some((e) => e.relationship_to_head === m.relationship_to_head)) continue;
      await tx.repo(C.familyMembers).insert({
        owner_account_id: account.id, family_id: family.id, household_id: household.id, position: pos++, ...m, sex: null, birthdate: null, civil_status: null,
        educational_attainment: null, is_senior_citizen: false, is_pwd: false, is_solo_parent: false, is_voter: false, is_four_ps_beneficiary: false,
        linked_account_id: null, source: 'Mobile App',
      });
      n++;
    }
    return n;
  });
}
