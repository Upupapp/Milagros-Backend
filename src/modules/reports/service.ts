import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { C, type ExportDataset, type RequestRow, type StaffExportRow } from '../../data/collections.ts';
import type { Deps } from '../../container.ts';
import { AppError } from '../../lib/errors.ts';
import { can, canOpenSub, canOpenTab, inScope, tabByKey, visibleBarangays, visibleItems, type Person } from '../access/engine.ts';
import { subSlug, TABS } from '../access/portal/nav.ts';
import { assertCan, assertSub, requireStaff, scopeList } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { manilaDate } from '../catalog/service.ts';
import { fullName } from '../identity/service.ts';
import { isOpenRequest } from '../requests/dto.ts';
import { nextSteps } from '../requests/portal/workflow.ts';
import { wrongLevel } from '../requests/staff.ts';
import { didYouMean, highlight, index, search, type Entry } from './search-text.ts';

export const TAB = 'dashboard';
const DAY = 86_400_000;
const PENDING_VERIFICATION = new Set(['Pending Review', 'Resubmitted']);
const kinds = ['dokyu', 'tulong'] as const;

const canQueue = (p: Person, kind: 'dokyu' | 'tulong') => canOpenSub(p, kind, subSlug(kind === 'dokyu' ? 'Request queue' : 'Applications'));
const requestsFor = (p: Person, kind: 'dokyu' | 'tulong', rows: RequestRow[]) => scopeList(p, kind, rows.filter((r) => r.kind === kind), (r) => r.barangay, (r) => r.item).filter((r) => can(p, kind, r.item, 'View'));

// ================================================================ dashboard (Overview)
/**
 * Scoped counts for the tabs the person can open, computed from the backend's data. The portal may keep its
 * illustrative figures (3 Oct ruling, open decision 6); `figures: "live"` says these are real counts of local data.
 */
export async function dashboard(req: FastifyRequest) {
  const { person } = await requireStaff(req);
  assertSub(person, TAB, 'Overview');
  const { store, clock } = req.server.deps;
  const now = clock.now();
  const today = manilaDate(now);
  const month = today.slice(0, 7);
  const cards: Array<{ tab: string; key: string; label: string; value: number }> = [];
  const card = (tab: string, key: string, label: string, value: number) => cards.push({ tab, key, label, value });
  if (canOpenTab(person, 'residents')) {
    const acc = (await store.repo(C.residentAccounts).all()).filter((a) => inScope(person, 'residents', a.barangay));
    const subs = (await store.repo(C.verificationSubmissions).all()).filter((s) => inScope(person, 'residents', s.barangay));
    const dups = (await store.repo(C.duplicateCandidates).all({ status: 'open' })).filter((d) => inScope(person, 'residents', d.barangay));
    card('residents', 'registered', 'Registered residents', acc.length);
    card('residents', 'verified', 'Verified', acc.filter((a) => a.status === 'Approved').length);
    card('residents', 'pending_verification', 'Waiting for verification', subs.filter((s) => PENDING_VERIFICATION.has(s.status)).length);
    card('residents', 'open_duplicates', 'Possible duplicates', dups.length);
  }
  const requests = await store.repo(C.requests).all();
  for (const kind of kinds) {
    if (!canOpenTab(person, kind)) continue;
    const mine = requestsFor(person, kind, requests);
    const open = mine.filter(isOpenRequest);
    card(kind, 'open', kind === 'dokyu' ? 'Open requests' : 'Open applications', open.length);
    card(kind, 'needs_attention', 'Waiting on staff', open.filter((r) => nextSteps(kind, r.status).some((s) => can(person, kind, r.item, s.action)) && !wrongLevel(person, r)).length);
    card(kind, 'submitted_today', 'Filed today', mine.filter((r) => manilaDate(new Date(r.submitted_at)) === today).length);
    card(kind, 'released_this_month', kind === 'dokyu' ? 'Released this month' : 'Completed this month', mine.filter((r) => (r.status === 'Released' || r.status === 'Completed') && manilaDate(new Date(r.updated_at)).startsWith(month)).length);
  }
  if (canOpenTab(person, 'sakuna')) {
    const inc = (await store.repo(C.incidents).all()).filter((i) => inScope(person, 'sakuna', i.barangay));
    card('sakuna', 'new_incidents', 'New incident reports', inc.filter((i) => i.status === 'New').length);
    card('sakuna', 'open_incidents', 'Open incident reports', inc.filter((i) => i.status !== 'Closed').length);
  }
  if (canOpenTab(person, 'payments')) {
    const pay = (await store.repo(C.payments).all()).filter((p) => inScope(person, 'payments', p.barangay));
    card('payments', 'pending', 'Pending payments', pay.filter((p) => p.status === 'pending').length);
    card('payments', 'paid_today_centavos', 'Collected today (centavos)', pay.filter((p) => p.status === 'paid' && p.paid_at && manilaDate(new Date(p.paid_at)) === today).reduce((s, p) => s + p.amount_centavos, 0));
  }
  if (canOpenTab(person, 'support')) {
    card('support', 'open_problem_reports', 'Open problem reports', (await store.repo(C.problemReports).all()).filter((r) => r.status !== 'Closed' && inScope(person, 'support', r.barangay)).length);
    card('support', 'open_privacy_requests', 'Open privacy requests', (await store.repo(C.privacyRequests).all()).filter((r) => !r.completed_at && inScope(person, 'support', r.barangay)).length);
  }
  return {
    generated_at: now.toISOString(), figures: 'live' as const,
    note: 'Counts of the records you can open, in your barangays. Computed from local data; the portal may still show illustrative figures until that is decided.',
    scope: visibleBarangays(person, tabByKey(TAB)), cards,
  };
}

// ================================================================ My work queue
export interface WorkItem { kind: string; id: string; ref: string; title: string; who: string | null; barangay: string | null; status: string; since: string; action: string; link: string }
/** Records waiting on an action this person holds, oldest first. */
export async function workQueue(req: FastifyRequest, q: { limit?: number | undefined }) {
  const { person, user } = await requireStaff(req);
  assertSub(person, TAB, 'My work queue');
  const { store } = req.server.deps;
  const items: WorkItem[] = [];
  if (canOpenSub(person, 'residents', subSlug('Verification queue')) && can(person, 'residents', 'Verification queue', 'Verify')) {
    for (const s of (await store.repo(C.verificationSubmissions).all()).filter((x) => PENDING_VERIFICATION.has(x.status) && inScope(person, 'residents', x.barangay))) {
      const a = await store.repo(C.residentAccounts).get(s.account_id);
      items.push({ kind: 'verification', id: s.id, ref: a?.resident_no ?? s.id, title: 'Verify a resident', who: a ? fullName(a) : null, barangay: s.barangay, status: s.status, since: s.created_at, action: 'Verify', link: `/residents/verification-queue?open=${s.id}` });
    }
  }
  if (canOpenSub(person, 'residents', subSlug('Duplicate accounts')) && can(person, 'residents', 'Duplicate accounts', 'Verify')) {
    for (const d of (await store.repo(C.duplicateCandidates).all({ status: 'open' })).filter((x) => inScope(person, 'residents', x.barangay))) {
      items.push({ kind: 'duplicate', id: d.id, ref: d.ref, title: 'Settle a possible duplicate', who: null, barangay: d.barangay, status: 'Open', since: d.created_at, action: 'Verify', link: `/residents/duplicate-accounts?open=${d.ref}` });
    }
  }
  const requests = await store.repo(C.requests).all();
  for (const kind of kinds) {
    if (!canQueue(person, kind)) continue;
    for (const r of requestsFor(person, kind, requests).filter(isOpenRequest)) {
      if (wrongLevel(person, r)) continue;
      if (r.claimed_by_user_id && r.claimed_by_user_id !== user.id) continue;
      const step = nextSteps(kind, r.status).find((s) => can(person, kind, r.item, s.action));
      if (!step) continue;
      items.push({ kind, id: r.id, ref: r.reference_no, title: r.type_name, who: r.applicant_name, barangay: r.barangay, status: r.status, since: r.updated_at, action: step.action, link: `/${kind}/${subSlug(kind === 'dokyu' ? 'Request queue' : 'Applications')}?open=${r.reference_no}` });
    }
  }
  if (canOpenSub(person, 'sakuna', subSlug('Incident reports')) && (person.superAdmin || can(person, 'sakuna', 'Incident reports', 'Respond'))) {
    for (const i of (await store.repo(C.incidents).all()).filter((x) => x.status !== 'Closed' && inScope(person, 'sakuna', x.barangay))) {
      items.push({ kind: 'incident', id: i.id, ref: i.ref, title: i.title, who: i.reporter_name, barangay: i.barangay, status: i.status, since: i.updated_at, action: 'Respond', link: `/sakuna/incident-reports?open=${i.ref}` });
    }
  }
  if (canOpenSub(person, 'support', subSlug('Problem reports')) && can(person, 'support', 'Problem reports', 'Reply')) {
    for (const r of (await store.repo(C.problemReports).all({ status: 'New' })).filter((x) => inScope(person, 'support', x.barangay))) {
      items.push({ kind: 'problem_report', id: r.id, ref: r.ref, title: r.screen ? `${r.category} · ${r.screen}` : r.category, who: r.name, barangay: r.barangay, status: r.status, since: r.created_at, action: 'Reply', link: `/support/problem-reports?open=${r.ref}` });
    }
  }
  if (canOpenSub(person, 'support', subSlug('Privacy requests'))) {
    for (const r of (await store.repo(C.privacyRequests).all()).filter((x) => !x.completed_at && inScope(person, 'support', x.barangay))) {
      const action = r.status === 'Pending Review' ? 'Reply' : 'Close';
      if (!can(person, 'support', 'Privacy requests', action)) continue;
      items.push({ kind: 'privacy_request', id: r.id, ref: r.ref, title: r.type === 'access' ? 'Copy of my data' : r.type === 'correct' ? 'Correct my data' : 'Delete my account and data', who: r.name, barangay: r.barangay, status: r.status, since: r.created_at, action, link: `/support/privacy-requests?open=${r.ref}` });
    }
  }
  items.sort((a, b) => a.since.localeCompare(b.since) || a.ref.localeCompare(b.ref));
  const counts: Record<string, number> = {};
  for (const i of items) counts[i.kind] = (counts[i.kind] ?? 0) + 1;
  return { total: items.length, counts, items: items.slice(0, q.limit ?? 100) };
}

// ================================================================ search (openable records only)
/** Builds the search index from what this person may open: pages, residents, requests, services and posts. */
async function entriesFor(deps: Deps, p: Person): Promise<Entry[]> {
  const { store } = deps;
  const out: Entry[] = [];
  for (const t of TABS) {
    if (!canOpenTab(p, t.key)) continue;
    for (const sub of t.subs) if (canOpenSub(p, t.key, sub.slug)) out.push({ type: 'page', title: sub.label, subtitle: `${t.cluster} › ${t.label}`, text: t.label, icon: t.icon, link: [`/${t.key}/${sub.slug}`] });
  }
  if (canOpenSub(p, 'residents', subSlug('Resident registry'))) {
    for (const a of (await store.repo(C.residentAccounts).all()).filter((x) => inScope(p, 'residents', x.barangay))) {
      out.push({ type: 'record', title: fullName(a), subtitle: 'Residents › Resident registry', text: `${a.resident_no} ${a.barangay} ${a.status}`, icon: 'users', link: ['/residents/resident-registry'], params: { open: a.resident_no } });
    }
  }
  const requests = await store.repo(C.requests).all();
  for (const kind of kinds) {
    if (!canQueue(p, kind)) continue;
    const sub = kind === 'dokyu' ? 'Request queue' : 'Applications';
    for (const r of requestsFor(p, kind, requests)) {
      out.push({ type: 'record', title: r.type_name, subtitle: `${kind === 'dokyu' ? 'Dokyu' : 'Tulong'} › ${sub}`, text: `${r.reference_no} ${r.applicant_name} ${r.barangay} ${r.status}`, icon: kind === 'dokyu' ? 'doc' : 'heart', link: [`/${kind}/${subSlug(sub)}`], params: { open: r.reference_no } });
    }
  }
  for (const kind of kinds) {
    const sub = kind === 'dokyu' ? 'Services catalogue' : 'Programs';
    if (!canOpenSub(p, kind, subSlug(sub))) continue;
    const items = visibleItems(p, kind);
    for (const s of (await store.repo(C.services).all({ kind })).filter((x) => items === null || items.includes(x.item))) {
      out.push({ type: 'service', title: s.item, subtitle: `${kind === 'dokyu' ? 'Dokyu' : 'Tulong'} › ${sub}`, text: `${kind} ${s.status}`, icon: s.icon ?? 'doc', link: [`/${kind}/${subSlug(sub)}`], params: { open: s.key } });
    }
  }
  if (canOpenSub(p, 'balita', subSlug('Balita posts'))) {
    for (const post of await store.repo(C.posts).all()) {
      out.push({ type: 'record', title: post.title, subtitle: 'Balita & Events › Balita posts', text: `${post.kind} ${post.status} ${post.barangay ?? ''}`, icon: 'news', link: ['/balita/balita-posts'], params: { open: post.id } });
    }
  }
  return out;
}
export async function staffSearch(req: FastifyRequest, q: { q: string; limit?: number | undefined }) {
  const { person } = await requireStaff(req);
  const idx = index(await entriesFor(req.server.deps, person));
  const hits = search(idx, q.q);
  return {
    query: q.q, total: hits.length, did_you_mean: hits.length ? '' : didYouMean(idx, q.q),
    items: hits.slice(0, q.limit ?? 20).map((h) => ({ type: h.type, title: h.title, subtitle: h.subtitle, icon: h.icon, link: h.link.join('/').replace(/\/+/g, '/'), open: h.params?.['open'] ?? null, score: Math.round(h.score * 100) / 100, highlight: highlight(h.title, q.q) })),
  };
}

// ================================================================ CSV exports (Reports & exports, Export action)
const SOURCE_TAB: Record<ExportDataset, string[]> = { residents: ['residents'], requests: ['dokyu', 'tulong'], payments: ['payments'], incidents: ['sakuna'], problem_reports: ['support'] };
const exportDto = (e: StaffExportRow) => ({ id: e.id, dataset: e.dataset, filters: e.filters, status: e.status, rows: e.rows, file_id: e.file_id, error: e.error, requested_by: e.requested_by, created_at: e.created_at, updated_at: e.updated_at });

export async function createExport(req: FastifyRequest, body: { dataset: ExportDataset; status?: string | undefined; barangay?: string | undefined; from?: string | undefined; to?: string | undefined }) {
  const ctx = await requireStaff(req);
  const p = ctx.person;
  assertSub(p, TAB, 'Reports & exports');
  assertCan(p, TAB, 'Reports & exports', 'Export');
  const tabs = SOURCE_TAB[body.dataset].filter((t) => canOpenTab(p, t));
  if (!tabs.length) throw new AppError(403, 'NO_ACCESS', `You cannot open the ${body.dataset.replace('_', ' ')} this export reads`, { dataset: body.dataset });
  if (body.barangay && !tabs.some((t) => inScope(p, t, body.barangay))) throw new AppError(403, 'OUT_OF_SCOPE', 'This barangay is outside your scope', { barangay: body.barangay });
  if (body.from && body.to && body.from > body.to) throw new AppError(400, 'VALIDATION_FAILED', '`from` is after `to`', { field: 'from' });
  const { store, jobs } = req.server.deps;
  return store.run(async (tx) => {
    const items: Record<string, string[] | null> = {};
    for (const t of tabs) items[t] = visibleItems(p, t);
    const row = await tx.repo(C.staffExports).insert({
      dataset: body.dataset, filters: { status: body.status ?? null, barangay: body.barangay ?? null, from: body.from ?? null, to: body.to ?? null },
      scope: { barangays: visibleBarangays(p, tabByKey(tabs[0]!)), items }, status: 'Queued', rows: 0, file_id: null, error: null, requested_by: ctx.actor.name, requested_by_user_id: ctx.user.id,
    });
    await jobs.enqueue('export.csv', { export_id: row.id }, { key: `export:${row.id}`, tx });
    await appendAudit(tx, req, { action: 'export.create', entity: 'staff_export', entity_id: row.id, before: null, after: exportDto(row) });
    return exportDto(row);
  });
}
export async function myExports(req: FastifyRequest) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, TAB, 'Reports & exports');
  return { items: (await req.server.deps.store.repo(C.staffExports).all({ requested_by_user_id: ctx.user.id })).sort((a, b) => b.created_at.localeCompare(a.created_at)).map(exportDto) };
}
export async function getExport(req: FastifyRequest, id: string) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, TAB, 'Reports & exports');
  const e = await req.server.deps.store.repo(C.staffExports).get(id);
  if (!e || e.requested_by_user_id !== ctx.user.id) throw new AppError(404, 'NOT_FOUND', `No export "${id}"`);
  return exportDto(e);
}

/** RFC 4180 cell, with spreadsheet formula injection neutralised (a leading = + - @ tab or CR gets a quote mark). */
export function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export function toCsv(head: string[], rows: unknown[][]): string {
  return '\uFEFF' + [head, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

async function datasetRows(deps: Deps, e: StaffExportRow): Promise<{ head: string[]; rows: unknown[][] }> {
  const { store } = deps;
  const f = e.filters;
  const inB = (b: string | null) => (e.scope.barangays === null || (!!b && e.scope.barangays.includes(b))) && (!f.barangay || b === f.barangay);
  const inDates = (at: string) => { const d = manilaDate(new Date(at)); return (!f.from || d >= f.from) && (!f.to || d <= f.to); };
  const ok = (b: string | null, at: string, status: string) => inB(b) && inDates(at) && (!f.status || status === f.status);
  switch (e.dataset) {
    case 'residents': {
      const rows = (await store.repo(C.residentAccounts).all()).filter((a) => ok(a.barangay, a.created_at, a.status));
      return { head: ['resident_no', 'name', 'barangay', 'status', 'sex', 'registered_at'], rows: rows.map((a) => [a.resident_no, fullName(a), a.barangay, a.status, a.sex, a.created_at]) };
    }
    case 'requests': {
      const rows = (await store.repo(C.requests).all()).filter((r) => {
        if (!(r.kind in e.scope.items)) return false;
        const items = e.scope.items[r.kind];
        return (items === null || items === undefined || items.includes(r.item)) && ok(r.barangay, r.submitted_at, r.status);
      });
      return { head: ['reference_no', 'kind', 'service', 'applicant', 'barangay', 'status', 'source', 'submitted_at', 'updated_at'], rows: rows.map((r) => [r.reference_no, r.kind, r.type_name, r.applicant_name, r.barangay, r.status, r.source, r.submitted_at, r.updated_at]) };
    }
    case 'payments': {
      const rows = (await store.repo(C.payments).all()).filter((p) => ok(p.barangay, p.created_at, p.status));
      return { head: ['ref', 'request_ref', 'barangay', 'method', 'amount_php', 'status', 'paid_at'], rows: rows.map((p) => [p.ref, p.request_ref, p.barangay, p.method, (p.amount_centavos / 100).toFixed(2), p.status, p.paid_at]) };
    }
    case 'incidents': {
      const rows = (await store.repo(C.incidents).all()).filter((i) => ok(i.barangay, i.created_at, i.status));
      return { head: ['ref', 'type', 'title', 'barangay', 'sitio', 'severity', 'status', 'reported_at'], rows: rows.map((i) => [i.ref, i.type, i.title, i.barangay, i.sitio, i.severity, i.status, i.created_at]) };
    }
    case 'problem_reports': {
      const rows = (await store.repo(C.problemReports).all()).filter((r) => ok(r.barangay, r.created_at, r.status));
      return { head: ['ref', 'barangay', 'category', 'screen', 'status', 'text', 'reported_at'], rows: rows.map((r) => [r.ref, r.barangay, r.category, r.screen, r.status, r.text, r.created_at]) };
    }
  }
}
/** Job: writes the CSV with the scope frozen at request time and links it to the export. */
export async function runExport(deps: Deps, id: string) {
  const { store, clock, storage, ids } = deps;
  const e = await store.repo(C.staffExports).get(id);
  if (!e || e.status !== 'Queued') return;
  try {
    const { head, rows } = await datasetRows(deps, e);
    const bytes = Buffer.from(toCsv(head, rows), 'utf8');
    const now = clock.now();
    const fileId = ids.uuid();
    const key = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${fileId}.csv`;
    await store.run(async (tx) => {
      await tx.repo(C.files).insert({
        id: fileId, owner_user_id: e.requested_by_user_id, subject_user_id: null, barangay: null, barangay_id: null, purpose: 'staff_export', key, mime: 'text/csv', size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'), width: null, height: null, original_name: `milagros-${e.dataset}-${manilaDate(now)}.csv`, scan_status: 'skipped',
        attached_to: { entity: 'staff_export', entity_id: e.id }, retention_until: new Date(now.getTime() + 7 * DAY).toISOString(), deleted_at: null,
      });
      await storage.put(key, bytes);
      await tx.repo(C.staffExports).update(e.id, { status: 'Ready', rows: rows.length, file_id: fileId });
    });
  } catch (err) {
    await store.repo(C.staffExports).update(e.id, { status: 'Failed', error: err instanceof Error ? err.message : String(err) });
  }
}
