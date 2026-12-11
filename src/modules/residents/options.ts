import { SEX_VALUES } from '../../data/collections.ts';
/** Option lists from the mobile app (ResidentProfileOptions, lib/models/resident_profile.dart); the portal uses the same. */
export const OPTIONS = {
  sex: SEX_VALUES,
  civilStatus: ['Single', 'Married', 'Widowed', 'Separated', 'Divorced'],
  educationalAttainment: [
    'No Formal Education',
    'Elementary',
    'High School',
    'Senior High School',
    'Vocational',
    'College',
    'Post Graduate',
  ],
  housingOwnership: ['Owned', 'Renting', 'Rent-Free with Consent', 'Informal Settler'],
  housingType: ['Concrete', 'Semi-Concrete', 'Wood', 'Mixed / Light Materials'],
  waterSource: ['Piped / Communal System', 'Deep Well', 'Shallow Well', 'Bottled / Refilled', 'Other'],
  toiletFacility: ['Water-Sealed (Own Use)', 'Water-Sealed (Shared)', 'Open Pit', 'None'],
  electricitySource: ['Grid-Connected (Meralco/Coop)', 'Solar', 'Shared / Informal Connection', 'None'],
} as const;

/** The portal's sector "classes" ↔ the mobile Individual flags. */
export const CLASSES = {
  'Senior Citizen': 'is_senior_citizen',
  'Person with Disability (PWD)': 'is_pwd',
  'Solo Parent': 'is_solo_parent',
  'Registered Voter': 'is_voter',
  '4Ps Beneficiary': 'is_four_ps_beneficiary',
  // Sakuna step 5 (Kim, 19 Nov 2026).
  Farmer: 'is_farmer',
  Fisherfolk: 'is_fisherfolk',
} as const;
export type ClassLabel = keyof typeof CLASSES;
export const CLASS_LABELS = Object.keys(CLASSES) as ClassLabel[];
