import { AppError } from '../../lib/errors.ts';

/**
 * v1.1.3 structured ID check at release/payout (Gaston A4 item 5). When the claimant has no claim code, the officer
 * records which ID they looked at (`id_type`) and only its last 4 digits (`last4`). Full ID numbers are never stored:
 * anything that looks like one is refused with 400 FULL_ID_NOT_ALLOWED.
 */
export const RELEASE_ID_TYPES = {
  philsys: 'PhilSys National ID',
  drivers_license: "Driver's License",
  passport: 'Passport',
  umid: 'UMID',
  sss: 'SSS ID',
  gsis: 'GSIS ID',
  prc: 'PRC ID',
  postal: 'Postal ID',
  voters: "Voter's ID",
  philhealth: 'PhilHealth ID',
  tin: 'TIN ID',
  pagibig: 'Pag-IBIG ID',
  senior: 'Senior Citizen ID',
  pwd: 'PWD ID',
  nbi: 'NBI Clearance',
  resident_id: 'Milagros Resident ID',
} as const;
export type ReleaseIdType = keyof typeof RELEASE_ID_TYPES;
export const RELEASE_ID_TYPE_KEYS = Object.keys(RELEASE_ID_TYPES) as [ReleaseIdType, ...ReleaseIdType[]];

export interface IdCheck {
  id_type: ReleaseIdType;
  last4: string;
}

/**
 * True when free text carries something that looks like a full ID number: five or more digits once digit groups
 * joined by spaces or dashes are put together (PhilSys 1234-5678-9012-3456, SSS 34-1234567-8, a licence
 * A12-34-567890, a passport P1234567A). Calendar dates (2026-10-04) are ignored.
 */
export function looksLikeFullId(text: string): boolean {
  const noDates = text.replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ');
  return /\d{5,}/.test(noDates.replace(/(\d)[\s-]+(?=\d)/g, '$1'));
}

const fullIdError = (field: string) =>
  new AppError(400, 'FULL_ID_NOT_ALLOWED', 'Do not enter the full ID number. Choose the ID type and type only its last 4 digits.', {
    field,
  });

/** Refuses free text (remarks, released_to) that carries a full ID number. */
export function assertNoFullId(field: string, text: string | undefined | null): void {
  if (text && looksLikeFullId(text)) throw fullIdError(field);
}

/** Validates the structured check: both fields, exactly 4 digits (a longer number is a full ID → FULL_ID_NOT_ALLOWED). */
export function parseIdCheck(idType: ReleaseIdType | undefined, last4: string | undefined): IdCheck {
  if (!idType)
    throw new AppError(400, 'VALIDATION_FAILED', `Choose the ID type the claimant showed (${RELEASE_ID_TYPE_KEYS.join(', ')})`, {
      field: 'id_type',
    });
  const raw = (last4 ?? '').trim();
  if (!raw) throw new AppError(400, 'VALIDATION_FAILED', 'Type the last 4 digits of the ID', { field: 'last4' });
  const digits = raw.replace(/[\s-]/g, '');
  if (/^\d{4}$/.test(digits)) return { id_type: idType, last4: digits };
  if (digits.replace(/\D/g, '').length > 4 || looksLikeFullId(raw)) throw fullIdError('last4');
  throw new AppError(400, 'VALIDATION_FAILED', 'last4 must be exactly the last 4 digits of the ID', { field: 'last4' });
}

export const idCheckLabel = (c: IdCheck) => `${RELEASE_ID_TYPES[c.id_type]} ending ${c.last4}`;
