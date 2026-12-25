/**
 * Money and counts in text people read (standards batch 1, owner, 6 Dec 2026): "₱1,234.00" everywhere an amount
 * appears (peso sign, thousands commas, always two decimals), and "12,345" for counts. The one place the backend
 * words an amount; JSON fields stay integer centavos. Integer arithmetic only: no float rounding, no locale data.
 */
const group = (whole: number) => String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/** Integer centavos as "₱1,234.00"; a negative amount reads "-₱1,234.00". */
export function formatPeso(centavos: number): string {
  const c = Math.round(centavos);
  const abs = Math.abs(c);
  return `${c < 0 ? '-' : ''}₱${group(Math.floor(abs / 100))}.${String(abs % 100).padStart(2, '0')}`;
}
/** An amount in pesos (1500, 1500.5) as "₱1,500.00", "₱1,500.50", rounded to the centavo. */
export const formatPesoAmount = (pesos: number) => formatPeso(Math.round(pesos * 100));
/** A CSV/XLSX money cell: plain "1234.00" (no sign, no commas) so a spreadsheet reads it as a number. */
export function pesoCell(centavos: number): string {
  const c = Math.round(centavos);
  const abs = Math.abs(c);
  return `${c < 0 ? '-' : ''}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}
/** Centavos under a heading that says pesos: "4,500.00". */
export const formatPesoPlain = (centavos: number) => formatPeso(centavos).replace('₱', '');
/** A count with thousands commas: "12,345". */
export const formatCount = (n: number) => (Number.isInteger(n) ? `${n < 0 ? '-' : ''}${group(Math.abs(n))}` : n.toLocaleString('en-US'));
