/**
 * Dates and times in text people read (standards batch 1, owner, 6 Dec 2026): notices, chat replies, messages,
 * exports, reports and printed documents. The one place the backend words a date; JSON fields stay ISO.
 *
 * - Always Manila wall time (Asia/Manila, UTC+8, no daylight saving), never the server's zone.
 * - Day first, short month: "24 Nov 2026"; with a time, 12-hour: "24 Nov 2026, 3:42 PM".
 * - Printed documents and certificates: "24 November 2026".
 * - CSV/XLSX cells: "2026-11-24" and "2026-11-24 15:42" (Manila).
 *
 * A value is either a calendar date ("2026-11-24", taken as that day, with no zone shift) or an instant (an ISO
 * timestamp or a `Date`, shown in Manila). A value that does not parse comes back unchanged, so a bad stored value is
 * printed as it is rather than as "Invalid Date".
 */
const MANILA_OFFSET_MS = 8 * 3600_000;
const SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const CALENDAR_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

export type DateValue = string | Date;
interface Parts {
  y: number;
  m: number; // 1..12
  d: number;
  h: number;
  min: number;
}

function parts(v: DateValue): Parts | null {
  if (typeof v === 'string') {
    const day = CALENDAR_DAY.exec(v);
    if (day) {
      const [y, m, d] = [Number(day[1]), Number(day[2]), Number(day[3])];
      return m >= 1 && m <= 12 && d >= 1 && d <= 31 ? { y, m, d, h: 0, min: 0 } : null;
    }
  }
  const t = typeof v === 'string' ? Date.parse(v) : v.getTime();
  if (!Number.isFinite(t)) return null;
  const w = new Date(t + MANILA_OFFSET_MS);
  return { y: w.getUTCFullYear(), m: w.getUTCMonth() + 1, d: w.getUTCDate(), h: w.getUTCHours(), min: w.getUTCMinutes() };
}
const raw = (v: DateValue) => (typeof v === 'string' ? v : String(v));
const pad = (n: number) => String(n).padStart(2, '0');
const time12 = (p: Parts) => `${p.h % 12 || 12}:${pad(p.min)} ${p.h < 12 ? 'AM' : 'PM'}`;

/** "24 Nov 2026" (Manila). */
export function formatDate(v: DateValue): string {
  const p = parts(v);
  return p ? `${p.d} ${SHORT[p.m - 1]} ${p.y}` : raw(v);
}
/** "24 Nov 2026, 3:42 PM" (Manila, 12-hour). */
export function formatDateTime(v: DateValue): string {
  const p = parts(v);
  return p ? `${p.d} ${SHORT[p.m - 1]} ${p.y}, ${time12(p)}` : raw(v);
}
/** A month, or only a year ("4Ps member since"): "2019-03" reads "March 2019" and "2019" stays "2019". Nothing for none. */
export function formatMonth(v: string | null | undefined): string {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(v ?? '');
  return m ? `${LONG[Number(m[2]) - 1]} ${m[1]}` : (v ?? '');
}
/** Printed documents and certificates: "24 November 2026" (Manila). */
export function formatLongDate(v: DateValue): string {
  const p = parts(v);
  return p ? `${p.d} ${LONG[p.m - 1]} ${p.y}` : raw(v);
}
/** Printed documents: "24 November 2026, 3:42 PM" (Manila, 12-hour). */
export function formatLongDateTime(v: DateValue): string {
  const p = parts(v);
  return p ? `${p.d} ${LONG[p.m - 1]} ${p.y}, ${time12(p)}` : raw(v);
}
/** A wall-clock time of day ("08:00", "13:30") as "8:00 AM", "1:30 PM". Anything else comes back unchanged. */
export function formatClock(hhmm: string): string {
  const m = /^(\d{1,2}):(\d{2})/.exec(hhmm);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return hhmm;
  return time12({ y: 0, m: 1, d: 1, h: Number(m[1]), min: Number(m[2]) });
}
/**
 * Two calendar dates as one label, sharing what they share: "7 Oct 2026", "14–15 Oct 2026", "30 Nov – 1 Dec 2026",
 * "30 Dec 2026 – 2 Jan 2027". No `to` (or the same day) is the one date.
 */
export function formatDateRange(from: DateValue, to?: DateValue | null): string {
  const a = parts(from);
  const b = to ? parts(to) : null;
  if (!a) return raw(from);
  if (!b || (a.y === b.y && a.m === b.m && a.d === b.d)) return formatDate(from);
  if (a.y !== b.y) return `${formatDate(from)} – ${formatDate(to!)}`;
  if (a.m !== b.m) return `${a.d} ${SHORT[a.m - 1]} – ${formatDate(to!)}`;
  return `${a.d}–${formatDate(to!)}`;
}
/** A CSV/XLSX cell or a file name: "2026-11-24" (Manila). */
export function cellDate(v: DateValue): string {
  const p = parts(v);
  return p ? `${p.y}-${pad(p.m)}-${pad(p.d)}` : raw(v);
}
/** A CSV/XLSX cell: "2026-11-24 15:42" (Manila, 24-hour, sorts as text). */
export function cellDateTime(v: DateValue): string {
  const p = parts(v);
  return p ? `${p.y}-${pad(p.m)}-${pad(p.d)} ${pad(p.h)}:${pad(p.min)}` : raw(v);
}
