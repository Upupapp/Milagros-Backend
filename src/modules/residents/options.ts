import { z } from 'zod';
import { SEX_VALUES } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { manilaDate } from '../../lib/time.ts';
import type { Clock } from '../../ports/clock.ts';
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

/**
 * "4Ps member since" (2 Jan 2027), per person: "YYYY" or "YYYY-MM". The year is needed and the month may be left out,
 * because many families remember only the year.
 */
const FOUR_PS_SINCE = /^\d{4}(-(0[1-9]|1[0-2]))?$/;
/** The first year of the 4Ps programme. */
export const FOUR_PS_FIRST_YEAR = '2008';
export const FOUR_PS_TOO_EARLY = '4Ps started in 2008. Check the year.';
export const FOUR_PS_NOT_YET = 'This month has not come yet.';

/** The request field `four_ps_since`: an empty string means none. A month ahead is refused by keepFourPsSince (it needs the clock). */
export const fourPsSince = z
  .string()
  .trim()
  .refine((v) => v === '' || FOUR_PS_SINCE.test(v), {
    error: 'Give the year they joined 4Ps, for example 2019, or the year and the month, for example 2019-03.',
  })
  .refine((v) => !FOUR_PS_SINCE.test(v) || v >= FOUR_PS_FIRST_YEAR, { error: FOUR_PS_TOO_EARLY })
  .transform((v) => v || null)
  .nullable()
  .optional()
  .meta({
    description:
      '4Ps member since: "YYYY" or "YYYY-MM", from 2008 to this month; null or "" for none. Kept only while the 4Ps mark is on, and cleared with it.',
  });

/**
 * What a save keeps in `four_ps_since`: nothing while the person's 4Ps mark is off, whatever was sent or stored.
 * Refuses a month that has not come yet, by the server's own clock in Manila time.
 */
export function keepFourPsSince(flag: boolean | null | undefined, value: string | null | undefined, clock: Clock): string | null {
  if (!flag || !value) return null;
  if (value > manilaDate(clock.now()).slice(0, value.length))
    throw new AppError(400, 'VALIDATION_FAILED', FOUR_PS_NOT_YET, [{ path: '/four_ps_since', message: FOUR_PS_NOT_YET }]);
  return value;
}
