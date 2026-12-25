import { AppError } from '../../lib/errors.ts';

/** Exact decimal representation. Six fractional places is a technical bound, NOT an approved item policy. */
export function atoms(decimal: string, precision: number, signed = false): bigint {
  if (!Number.isInteger(precision) || precision < 0 || precision > 6 || !/^-?(0|[1-9]\d{0,17})(\.\d{1,6})?$/.test(decimal))
    throw new AppError(400, 'RELIEF_QUANTITY', 'Use a bounded exact decimal string and accepted unit precision');
  if (!signed && decimal.startsWith('-')) throw new AppError(400, 'RELIEF_QUANTITY', 'Negative requested quantity is not allowed');
  const negative = decimal.startsWith('-');
  const [whole, fraction = ''] = decimal.replace(/^-/, '').split('.');
  if (fraction.length > precision)
    throw new AppError(400, 'RELIEF_UNIT_PRECISION', 'Quantity exceeds this item unit precision; no silent rounding/conversion');
  const value = BigInt(whole!) * 10n ** BigInt(precision) + BigInt(fraction.padEnd(precision, '0') || '0');
  return negative ? -value : value;
}
export function decimal(value: bigint, precision: number): string {
  const sign = value < 0n ? '-' : '';
  const digits = (value < 0n ? -value : value).toString().padStart(precision + 1, '0');
  return sign + (precision ? digits.slice(0, -precision) + '.' + digits.slice(-precision) : digits);
}
/**
 * R2 (25 Dec 2026): the same unit, with the same decimal places. The `item_version` a stored unit also carries is the item's
 * own version: it moves with any edit of the item (its name, its low-stock level), so it never decides whether two amounts are
 * in the same unit. An item in use can't have its unit or decimal places changed (relief/catalogue.ts).
 */
export const sameUnit = (a: { unit_code: string; precision: number }, b: { unit_code: string; precision: number }) =>
  a.unit_code === b.unit_code && a.precision === b.precision;
export function positive(value: bigint) {
  if (value <= 0n) throw new AppError(400, 'RELIEF_QUANTITY', 'Quantity must be positive');
  return value;
}
