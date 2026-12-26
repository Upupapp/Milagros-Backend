/** Manila time helpers (UTC+8, no daylight saving). One place for the offset the app and the portal both use. */
export const MANILA_OFFSET_MS = 8 * 3600_000;
export const DAY_MS = 86_400_000;

/** The Manila calendar date (YYYY-MM-DD) of an instant. */
export const manilaDate = (d: Date) => new Date(d.getTime() + MANILA_OFFSET_MS).toISOString().slice(0, 10);
/** Minutes since Manila midnight. */
export const manilaMinutes = (d: Date) => {
  const m = new Date(d.getTime() + MANILA_OFFSET_MS);
  return m.getUTCHours() * 60 + m.getUTCMinutes();
};

/** The first midnight in Manila at or after this moment. */
export const nextManilaMidnight = (d: Date) => new Date(Math.ceil((d.getTime() + MANILA_OFFSET_MS) / DAY_MS) * DAY_MS - MANILA_OFFSET_MS);

/** UTC ISO instant at which a Manila date (YYYY-MM-DD) starts. */
const manilaDayStart = (day: string) => new Date(Date.parse(`${day}T00:00:00.000Z`) - MANILA_OFFSET_MS).toISOString();
/** Half-open UTC ISO range [start, end) covering Manila dates `from`..`to` inclusive (either may be open). */
export function manilaDays(from?: string | null, to?: string | null): { gte?: string; lt?: string } {
  return {
    ...(from ? { gte: manilaDayStart(from) } : {}),
    ...(to ? { lt: new Date(Date.parse(manilaDayStart(to)) + DAY_MS).toISOString() } : {}),
  };
}
/** Half-open UTC ISO range for a Manila month (YYYY-MM). */
export function manilaMonth(month: string): { gte: string; lt: string } {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
  return { gte: manilaDayStart(`${month}-01`), lt: manilaDayStart(`${next}-01`) };
}
