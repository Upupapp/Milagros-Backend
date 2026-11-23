import { C } from '../data/collections.ts';
import type { DataStore } from '../ports/repository.ts';
import { ensureHousehold, membersOf, nextPosition } from '../modules/residents/households.ts';

/** Perlita's parents as the mobile app seeds them (ResidentProfileService, Perlita Master Profile alignment). Idempotent. */
const PERLITA_FAMILY = [
  { full_name: 'Anselmo Quiambao', relationship_to_head: 'Father', occupation: 'Construction Worker' },
  { full_name: 'Lourdes Quiambao', relationship_to_head: 'Mother', occupation: 'Sari-Sari Store Vendor' },
];

interface DemoMember {
  full_name: string;
  relationship_to_head: string;
  occupation?: string;
  birthdate?: string;
  sex?: string;
  is_senior_citizen?: boolean;
  linked_email?: string;
}

/** v1.1.1 (portal A2 E2E): households in Tawad and Bacolod, each with a member linked to another demo account. Synthetic. */
const PORTAL_HOUSEHOLDS: { head: string; members: DemoMember[] }[] = [
  {
    head: 'rosario.villanueva@example.com',
    members: [
      {
        full_name: 'Danilo Villanueva',
        relationship_to_head: 'Spouse',
        occupation: 'Farmer',
        birthdate: '1983-11-02',
        sex: 'Male',
        linked_email: 'danilo.villanueva@example.com',
      },
      { full_name: 'Miguel Villanueva', relationship_to_head: 'Son', birthdate: '2012-04-18', sex: 'Male' },
    ],
  },
  {
    head: 'teodoro.manalo@example.com',
    members: [
      {
        full_name: 'Liza Manalo',
        relationship_to_head: 'Daughter',
        occupation: 'Student',
        birthdate: '1998-09-09',
        sex: 'Female',
        linked_email: 'liza.manalo@example.com',
      },
      { full_name: 'Consolacion Manalo', relationship_to_head: 'Mother', birthdate: '1948-12-01', sex: 'Female', is_senior_citizen: true },
    ],
  },
];

async function accountByEmail(store: DataStore, email: string) {
  const user = await store.repo(C.users).findOne({ email });
  return user ? store.repo(C.residentAccounts).findOne({ user_id: user.id }) : null;
}

export async function seedDemoHouseholds(store: DataStore): Promise<number> {
  let n = await seedPerlita(store);
  for (const hh of PORTAL_HOUSEHOLDS) {
    const account = await accountByEmail(store, hh.head);
    if (!account) continue;
    const links = new Map<string, string>();
    for (const m of hh.members)
      if (m.linked_email) {
        const a = await accountByEmail(store, m.linked_email);
        if (a) links.set(m.linked_email, a.id);
      }
    n += await store.run(async (tx) => {
      const { household, family } = await ensureHousehold(tx, account);
      const existing = await membersOf(tx, family.id);
      let added = 0;
      let pos = nextPosition(existing);
      for (const m of hh.members) {
        if (existing.some((e) => e.full_name === m.full_name)) continue;
        await tx.repo(C.familyMembers).insert({
          owner_account_id: account.id,
          family_id: family.id,
          household_id: household.id,
          position: pos++,
          full_name: m.full_name,
          relationship_to_head: m.relationship_to_head,
          sex: m.sex ?? null,
          birthdate: m.birthdate ?? null,
          civil_status: null,
          occupation: m.occupation ?? null,
          educational_attainment: null,
          is_senior_citizen: m.is_senior_citizen ?? false,
          is_pwd: false,
          is_solo_parent: false,
          is_voter: false,
          is_four_ps_beneficiary: false,
          linked_account_id: (m.linked_email && links.get(m.linked_email)) || null,
          source: 'Mobile App',
        });
        added++;
      }
      return added;
    });
  }
  return n;
}

async function seedPerlita(store: DataStore): Promise<number> {
  const account = await accountByEmail(store, 'perlita.quiambao@example.com');
  if (!account) return 0;
  return store.run(async (tx) => {
    const { household, family } = await ensureHousehold(tx, account);
    const existing = await membersOf(tx, family.id);
    let n = 0;
    let pos = nextPosition(existing);
    for (const m of PERLITA_FAMILY) {
      if (existing.some((e) => e.relationship_to_head === m.relationship_to_head)) continue;
      await tx.repo(C.familyMembers).insert({
        owner_account_id: account.id,
        family_id: family.id,
        household_id: household.id,
        position: pos++,
        ...m,
        sex: null,
        birthdate: null,
        civil_status: null,
        educational_attainment: null,
        is_senior_citizen: false,
        is_pwd: false,
        is_solo_parent: false,
        is_voter: false,
        is_four_ps_beneficiary: false,
        linked_account_id: null,
        source: 'Mobile App',
      });
      n++;
    }
    return n;
  });
}
