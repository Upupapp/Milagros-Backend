/**
 * Q-51 (OVERVIEW-SPEC §1.7, §7): up to three sentences per overview from fixed templates, built only from the figures in
 * the reply. A sentence appears only when every figure it uses comes from a block whose status is "available"; a
 * partial, denied or unavailable block drops it, with no stand-in. No causes, no advice, no comparisons. A true 0 reads
 * "No …" and is never printed as "0 …"; plurals follow the count; waits under a day are in hours (UX-18). The export
 * prints the same sentences.
 */
type Block = { status: string; data: unknown } | undefined;
const ok = (...bs: Block[]) => bs.every((b) => b && b.status === 'available' && b.data !== null && !(typeof b.data === 'object' && b.data && 'excluded_by_filter' in b.data));
const d = <T>(b: Block) => b!.data as T;
const n = (v: number) => v.toLocaleString('en-US');
/** "1 request is" / "2 requests are". */
const many = (v: number, one: string, more: string) => `${n(v)} ${v === 1 ? one : more}`;
export const peso = (centavos: number) => `₱${(centavos / 100).toLocaleString('en-US', { minimumFractionDigits: centavos % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
/** A wait in days as people say it: under a day in hours ("5 hours", "less than an hour"), else whole days. */
export function waited(daysWaiting: number): string {
  if (daysWaiting < 1) {
    const hours = Math.round(daysWaiting * 24);
    return hours < 1 ? 'less than an hour' : many(hours, 'hour', 'hours');
  }
  return many(Math.round(daysWaiting), 'day', 'days');
}
/** "a", "a and b", "a, b and c". */
const and = (parts: string[]) => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`);
type Out = string[];

export function incidentSummary(b: { command?: Block; legacy?: Block }): Out {
  if (!ok(b.command, b.legacy)) return [];
  const c = d<{ resolution: { active: number } }>(b.command).resolution.active;
  const byStatus = d<{ by_status: Record<string, number> }>(b.legacy).by_status;
  const l = (byStatus['New'] ?? 0) + (byStatus['Acknowledged'] ?? 0);
  const active = c + l;
  if (active === 0) return ['No incidents are active.'];
  const head = many(active, 'incident is', 'incidents are');
  if (l === 0) return [`${head} active, ${active === 1 ? 'in command' : 'all in command'}.`];
  if (c === 0) return [`${head} active, ${active === 1 ? 'from the older app' : 'all from the older app'}.`];
  return [`${head} active: ${n(c)} in command and ${n(l)} from the older app.`];
}
export function centreSummary(b: { roster?: Block; listing?: Block }): Out {
  if (!ok(b.roster, b.listing)) return [];
  const present = d<{ present_people: number }>(b.roster).present_people;
  const m = d<{ manual_occupancy: { items: Array<{ reported_occupancy: number }> } }>(b.listing).manual_occupancy.items.reduce((s, i) => s + i.reported_occupancy, 0);
  const head = `${present === 0 ? 'No people are' : many(present, 'person is', 'people are')} checked in at evacuation centres`;
  return [m === 0 ? `${head}.` : `${head}, plus ${n(m)} reported by hand.`];
}
export function advisorySummary(b: { managed?: Block; legacy?: Block }): Out {
  if (!ok(b.managed, b.legacy)) return [];
  const v = d<{ in_effect_now: number }>(b.managed).in_effect_now + d<{ in_effect_now: number }>(b.legacy).in_effect_now;
  return [v === 0 ? 'No advisories are in effect.' : `${many(v, 'advisory is', 'advisories are')} in effect.`];
}

interface Queue { open: number; decided_in_range: { total: number }; released_in_range: number; turnaround: { median_working_days: number | null }; awaiting_release: { total: number }; stages: Array<{ status: string; open: number }> }
export function tulongSummary(b: { queue?: Block; cash?: Block }): Out {
  const out: Out = [];
  if (ok(b.queue)) {
    const q = d<Queue>(b.queue);
    const t = q.decided_in_range.total;
    const decided = t === 0 ? 'none were decided in this range' : `${n(t)} ${t === 1 ? 'was' : 'were'} decided in this range`;
    out.push(`${q.open === 0 ? 'No applications are' : many(q.open, 'application is', 'applications are')} open, and ${decided}.`);
    const w = q.awaiting_release.total;
    out.push(w === 0 ? 'No approved applications are waiting for release.' : `${many(w, 'approved application is', 'approved applications are')} waiting for release.`);
  }
  if (ok(b.cash)) {
    const c = d<{ cash_released_centavos: number }>(b.cash).cash_released_centavos;
    out.push(c === 0 ? 'No cash was released in this range.' : `${peso(c)} in cash was released in this range.`);
  }
  return out;
}
export function dokyuSummary(b: { queue?: Block; pickup?: Block }): Out {
  const out: Out = [];
  if (ok(b.queue)) {
    const q = d<Queue>(b.queue);
    const largest = [...q.stages].sort((x, y) => y.open - x.open)[0];
    if (q.open === 0) out.push('No requests are open.');
    else if (largest && largest.open > 0) {
      const where = q.open === 1 ? `it is at ${largest.status}` : largest.open === q.open ? `all of them are at ${largest.status}` : `${n(largest.open)} of them ${largest.open === 1 ? 'is' : 'are'} at ${largest.status}`;
      out.push(`${many(q.open, 'request is', 'requests are')} open; ${where}.`);
    }
    if (q.released_in_range === 0) out.push('No requests were released in this range.');
    else if (q.turnaround.median_working_days !== null) {
      const median = q.turnaround.median_working_days === 0 ? 'a median of less than one working day from request to release' : `a median of ${many(q.turnaround.median_working_days, 'working day', 'working days')} from request to release`;
      out.push(`${many(q.released_in_range, 'request was', 'requests were')} released in this range, with ${median}.`);
    }
  }
  if (ok(b.pickup)) {
    const p = d<{ waiting: number; oldest: Array<{ days_waiting: number }> }>(b.pickup);
    out.push(p.waiting === 0 ? 'No documents are waiting for pickup.'
      : `${many(p.waiting, 'document is', 'documents are')} marked to release and waiting for pickup; ${p.waiting === 1 ? 'it has' : 'the longest has'} waited ${waited(p.oldest[0]!.days_waiting)}.`);
  }
  return out.slice(0, 3);
}

export function residentSummary(b: { registrations?: Block; verification?: Block }): Out {
  const out: Out = [];
  if (ok(b.registrations)) { const v = d<{ registered: number }>(b.registrations).registered; out.push(v === 0 ? 'No residents are registered.' : `${many(v, 'resident is', 'residents are')} registered.`); }
  if (ok(b.verification)) {
    const v = d<{ waiting: number; oldest_waiting_days: number | null; verified_in_range: number }>(b.verification);
    out.push(v.waiting === 0 ? 'No residents are waiting for verification.'
      : `${many(v.waiting, 'resident is', 'residents are')} waiting for verification; ${v.waiting === 1 ? 'it has' : 'the oldest has'} waited ${waited(v.oldest_waiting_days ?? 0)}.`);
    out.push(v.verified_in_range === 0 ? 'No residents were verified in this range.' : `${many(v.verified_in_range, 'resident was', 'residents were')} verified in this range.`);
  }
  return out;
}

export function paymentSummary(b: { collections?: Block; pending?: Block; states?: Block }): Out {
  const out: Out = [];
  if (ok(b.collections)) {
    const c = d<{ net_centavos: number; payments: number }>(b.collections);
    out.push(c.payments === 0 ? 'No test payments were collected in this range.' : `${peso(c.net_centavos)} was collected from ${many(c.payments, 'test payment', 'test payments')} in this range, net of refunds.`);
  }
  if (ok(b.pending)) { const p = d<{ pending: number }>(b.pending).pending; out.push(p === 0 ? 'No checkouts are pending.' : `${many(p, 'checkout is', 'checkouts are')} pending.`); }
  if (ok(b.states)) {
    const s = d<{ problems: { failed: number; expired: number; refunded: number } }>(b.states).problems;
    // Only the non-zero parts; the first names the payments ("1 payment failed and 2 were refunded").
    const parts: Array<[number, string, string]> = [[s.failed, 'failed', 'failed'], [s.expired, 'expired', 'expired'], [s.refunded, 'was refunded', 'were refunded']];
    const shown = parts.filter(([v]) => v > 0).map(([v, one, more], i) => (i === 0 ? `${many(v, 'payment', 'payments')} ${v === 1 ? one : more}` : `${n(v)} ${v === 1 ? one : more}`));
    out.push(shown.length ? `${and(shown)}.` : 'No payments failed, expired or were refunded.');
  }
  return out;
}
