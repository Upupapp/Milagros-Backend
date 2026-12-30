/**
 * Q-51 (OVERVIEW-SPEC §1.7, §7): up to three sentences per overview from fixed templates, built only from the figures in
 * the reply. A sentence appears only when every figure it uses comes from a block whose status is "available"; a
 * partial, denied or unavailable block drops it, with no stand-in (QA3-B03). No causes, no advice, no comparisons.
 * - A true 0 reads "No …", never "0 …" or "₱0" (UX-43, QA3-B04); plurals follow the count.
 * - Point-in-time figures say "now"; range figures say "in this range" (QA3-B02).
 * - Under a filter the sentence names it ("in Tawad", "by GCash", "danger advisories", "for Barangay Clearance"); where a
 *   filter can't be named plainly (event, type, source, office), the sentence is left out (QA3-B04).
 * - A wait under a day is in hours ("5 hours", "under 1 hour"; UX-18, UX-40).
 * The export prints the same sentences, rebuilt from the blocks it writes.
 */
import { formatCount, formatPeso } from '../../lib/format-money.ts';
import { READY_FOR_PICKUP, residentStatusLabel } from '../../lib/status-labels.ts';
import type { Sector } from '../registry/people.ts';
type Block = { status: string; data: unknown } | undefined;
const ok = (...bs: Block[]) =>
  bs.every(
    (b) => b && b.status === 'available' && b.data !== null && !(typeof b.data === 'object' && b.data && 'excluded_by_filter' in b.data),
  );
const d = <T>(b: Block) => b!.data as T;
const n = formatCount;
/** "1 request" / "2 requests". */
const count = (v: number, one: string, more: string) => `${n(v)} ${v === 1 ? one : more}`;
const many = (v: number, one: string, more: string) => count(v, one, more);
const be = (v: number) => (v === 1 ? 'is' : 'are');
const was = (v: number) => (v === 1 ? 'was' : 'were');
/** Whole hours from `since` until now: 3 h 45 min is 3, as the Release & pickup page counts. */
export const hoursBetween = (since: string, now: string | number | Date): number =>
  Math.max(0, Math.floor((new Date(now).getTime() - Date.parse(since)) / 3600_000));
/** A wait in whole hours as people say it: under a day in hours ("5 hours", "under 1 hour"), else whole days. */
export function waited(hours: number): string {
  if (hours < 24) return hours < 1 ? 'under 1 hour' : many(hours, 'hour', 'hours');
  return many(Math.floor(hours / 24), 'day', 'days');
}
/** "a", "a and b", "a, b and c". */
const and = (parts: string[]) => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`);
type Out = string[];

/** The filters a reply was read under, as the sentences name them. `other` is a filter no sentence can name plainly. */
export interface Filters {
  barangay?: string | null | undefined;
  level?: string | null | undefined;
  method?: string | null | undefined;
  service?: string | null | undefined;
  /** The Residents overview's sector: the sentences name the people ("12 solo parents are registered"). */
  sector?: Sector | null | undefined;
  other?: boolean;
}
const inB = (q: Filters) => (q.barangay ? ` in Barangay ${q.barangay}` : '');

export function incidentSummary(b: { command?: Block; legacy?: Block }, q: Filters = {}): Out {
  if (q.other || !ok(b.command, b.legacy)) return [];
  const c = d<{ active_now: number | null }>(b.command).active_now,
    l = d<{ open_now: number }>(b.legacy).open_now;
  if (c === null) return [];
  const active = c + l;
  if (active === 0) return [`No incidents are active now${inB(q)}.`];
  const head = `${count(active, 'incident', 'incidents')} ${be(active)} active now${inB(q)}`;
  // "All in command" said nothing to a reader of the file (30 Dec 2026): only a report from the older app is told apart.
  if (l === 0) return [`${head}.`];
  if (c === 0) return [`${head}, ${active === 1 ? 'from the older app' : 'all from the older app'}.`];
  return [`${head}: ${n(c)} in Command & response and ${n(l)} from the older app.`];
}
export function centreSummary(b: { roster?: Block; listing?: Block }, q: Filters = {}): Out {
  // A barangay filter means the family's barangay for people present but the centre's for the listing: not one place.
  if (q.other || q.barangay || !ok(b.roster, b.listing)) return [];
  const present = d<{ present_people: number }>(b.roster).present_people;
  const m = d<{ manual_occupancy: { items: Array<{ reported_occupancy: number }> } }>(b.listing).manual_occupancy.items.reduce(
    (s, i) => s + i.reported_occupancy,
    0,
  );
  const head = `${present === 0 ? 'No people are' : `${count(present, 'person', 'people')} ${be(present)}`} checked in at evacuation centers now`;
  return [m === 0 ? `${head}.` : `${head}, plus ${n(m)} reported by hand.`];
}
/**
 * Counts the advisories the board and the library list (GET /staff/alert-advisories: S04, the `managed` block) and no
 * others (QA-04 M3, BE-14). Older advisories (`legacy`, GET /advisories) are listed on neither and the app does not show
 * them, so they stay in their own block and out of this sentence.
 */
export function advisorySummary(b: { managed?: Block; legacy?: Block }, q: Filters = {}): Out {
  if (q.other || !ok(b.managed)) return [];
  const v = d<{ in_effect_now: number }>(b.managed).in_effect_now;
  const lv = q.level ? `${q.level} ` : '';
  return [v === 0 ? `No ${lv}advisories are in effect now.` : `${count(v, `${lv}advisory`, `${lv}advisories`)} ${be(v)} in effect now.`];
}

interface Stage {
  status: string;
  open: number;
  oldest: { since: string } | null;
}
interface Queue {
  open: number;
  decided_in_range: { total: number };
  released_in_range: number;
  turnaround: { median_working_days: number | null };
  awaiting_release: { total: number };
  stages: Stage[];
}
/** "requests for Barangay Clearance in Tawad". */
const what = (q: Filters, one: string, more: string, v: number) => `${count(v, one, more)}${q.service ? ` for ${q.service}` : ''}${inB(q)}`;
const noun = (q: Filters, more: string) => `${more}${q.service ? ` for ${q.service}` : ''}${inB(q)}`;

export function tulongSummary(b: { queue?: Block; cash?: Block }, q: Filters = {}): Out {
  if (q.other) return [];
  const out: Out = [];
  if (ok(b.queue)) {
    const x = d<Queue>(b.queue);
    const t = x.decided_in_range.total;
    const decided = t === 0 ? 'none were decided in this range' : `${n(t)} ${was(t)} decided in this range`;
    out.push(
      `${x.open === 0 ? `No ${noun(q, 'applications')} are` : `${what(q, 'application', 'applications', x.open)} ${be(x.open)}`} open now, and ${decided}.`,
    );
    const w = x.awaiting_release.total;
    out.push(
      w === 0
        ? `No approved ${noun(q, 'applications')} are waiting for release now.`
        : `${what(q, 'approved application', 'approved applications', w)} ${be(w)} waiting for release now.`,
    );
  }
  if (ok(b.cash)) {
    const c = d<{ cash_released_centavos: number; cash_payouts_without_amount: number }>(b.cash);
    // A peso total that leaves out payouts with no stored amount would read as complete: the sentence is then left out.
    if (!c.cash_payouts_without_amount)
      out.push(
        c.cash_released_centavos === 0
          ? `No cash was released${q.service ? ` for ${q.service}` : ''}${inB(q)} in this range.`
          : `${formatPeso(c.cash_released_centavos)} in cash was released${q.service ? ` for ${q.service}` : ''}${inB(q)} in this range.`,
      );
  }
  return out;
}
export function dokyuSummary(b: { queue?: Block; pickup?: Block }, q: Filters = {}): Out {
  if (q.other) return [];
  const out: Out = [];
  if (ok(b.queue)) {
    const x = d<Queue>(b.queue);
    // The largest stage, never Draft (no one can act on it yet, QA3-B05); ties go to the stage with the oldest request.
    const largest = x.stages
      .filter((s) => s.status !== 'Draft' && s.open > 0)
      .sort((s, t) => t.open - s.open || (s.oldest?.since ?? '').localeCompare(t.oldest?.since ?? ''))[0];
    if (x.open === 0) out.push(`No ${noun(q, 'requests')} are open now.`);
    else if (largest) {
      const at = residentStatusLabel(largest.status);
      const where =
        x.open === 1
          ? `it is at ${at}`
          : largest.open === x.open
            ? `all of them are at ${at}`
            : `${n(largest.open)} of them ${be(largest.open)} at ${at}`;
      out.push(`${what(q, 'request', 'requests', x.open)} ${be(x.open)} open now; ${where}.`);
    }
    if (x.released_in_range === 0) out.push(`No ${noun(q, 'requests')} were released in this range.`);
    else if (x.turnaround.median_working_days !== null) {
      const median =
        x.turnaround.median_working_days === 0
          ? 'less than one working day'
          : many(x.turnaround.median_working_days, 'working day', 'working days');
      out.push(
        `${what(q, 'request', 'requests', x.released_in_range)} ${was(x.released_in_range)} released in this range, with a median of ${median} from request to release.`,
      );
    }
  }
  if (ok(b.pickup)) {
    const p = d<{ waiting: number; oldest: Array<{ hours_waiting: number }> }>(b.pickup);
    out.push(
      p.waiting === 0
        ? `No ${noun(q, 'documents')} are waiting for pickup now.`
        : `${what(q, 'document', 'documents', p.waiting)} ${be(p.waiting)} ${READY_FOR_PICKUP.toLowerCase()}; ${p.waiting === 1 ? 'it has' : 'the longest has'} waited ${waited(p.oldest[0]!.hours_waiting)}.`,
    );
  }
  return out.slice(0, 3);
}

/** The people of a sector as the sentences name them, one and many (registry/people.ts SECTORS). */
const SECTOR_NOUN: Record<Sector, [string, string]> = {
  senior: ['senior citizen', 'senior citizens'],
  pwd: ['person with disability', 'persons with disability'],
  solo_parent: ['solo parent', 'solo parents'],
  voter: ['registered voter', 'registered voters'],
  four_ps: ['4Ps beneficiary', '4Ps beneficiaries'],
  farmer: ['farmer', 'farmers'],
  fisherfolk: ['fisherfolk', 'fisherfolk'],
};

export function residentSummary(b: { registrations?: Block; verification?: Block }, q: Filters = {}): Out {
  if (q.other) return [];
  const [one, more] = q.sector ? SECTOR_NOUN[q.sector] : ['resident', 'residents'];
  const out: Out = [];
  if (ok(b.registrations)) {
    const v = d<{ registered: number }>(b.registrations).registered;
    // "Registered voters are registered" would read twice: with that sector the sentence says "on record".
    const registered = q.sector === 'voter' ? 'on record' : 'registered';
    out.push(v === 0 ? `No ${more} are ${registered}${inB(q)}.` : `${count(v, one, more)} ${be(v)} ${registered}${inB(q)}.`);
  }
  if (ok(b.verification)) {
    const v = d<{ waiting: number; oldest_waiting_hours: number | null; verified_in_range: number }>(b.verification);
    out.push(
      v.waiting === 0
        ? `No ${more}${inB(q)} are waiting for verification now.`
        : `${count(v.waiting, one, more)}${inB(q)} ${be(v.waiting)} waiting for verification now; ${v.waiting === 1 ? 'it has' : 'the oldest has'} waited ${waited(v.oldest_waiting_hours ?? 0)}.`,
    );
    out.push(
      v.verified_in_range === 0
        ? `No ${more}${inB(q)} were verified in this range.`
        : `${count(v.verified_in_range, one, more)}${inB(q)} ${was(v.verified_in_range)} verified in this range.`,
    );
  }
  return out;
}

export function paymentSummary(b: { collections?: Block; pending?: Block; states?: Block }, q: Filters = {}): Out {
  if (q.other) return [];
  const by = `${q.method ? ` by ${q.method}` : ''}${inB(q)}`;
  const out: Out = [];
  if (ok(b.collections)) {
    const c = d<{ net_centavos: number; payments: number }>(b.collections);
    if (c.payments === 0) out.push(`No test payments${by} were collected in this range.`);
    // Collected and refunded in full: no "₱0" (QA3-B04, UX-43).
    else if (c.net_centavos === 0)
      out.push(
        `${count(c.payments, 'test payment', 'test payments')}${by} ${was(c.payments)} collected and refunded in full in this range.`,
      );
    else
      out.push(
        `${formatPeso(c.net_centavos)} was collected from ${count(c.payments, 'test payment', 'test payments')}${by} in this range, net of refunds.`,
      );
  }
  if (ok(b.pending)) {
    const p = d<{ pending: number }>(b.pending).pending;
    out.push(p === 0 ? `No checkouts${by} are pending now.` : `${count(p, 'checkout', 'checkouts')}${by} ${be(p)} pending now.`);
  }
  if (ok(b.states)) {
    const s = d<{ problems: { failed: number; expired: number; refunded: number } }>(b.states).problems;
    // Only the non-zero parts; the first names the payments ("1 payment by GCash failed and 2 were refunded").
    const parts: Array<[number, string, string]> = [
      [s.failed, 'failed', 'failed'],
      [s.expired, 'expired', 'expired'],
      [s.refunded, 'was refunded', 'were refunded'],
    ];
    const shown = parts
      .filter(([v]) => v > 0)
      .map(([v, one, more], i) =>
        i === 0 ? `${count(v, 'payment', 'payments')}${by} ${v === 1 ? one : more}` : `${n(v)} ${v === 1 ? one : more}`,
      );
    out.push(shown.length ? `${and(shown)} in this range.` : `No payments${by} failed, expired or were refunded in this range.`);
  }
  return out;
}
