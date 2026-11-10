import type { FastifyRequest } from 'fastify';
import { C } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { docx } from '../../lib/docx.ts';
import { pdfTable } from '../../lib/pdf-table.ts';
import { manilaDate } from '../../lib/time.ts';
import { xlsx, type Cell } from '../../lib/xlsx.ts';
import { canOpenTab, tabByKey, visibleBarangays } from '../access/engine.ts';
import { requireStaff } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { advisoryAnalytics, centreAnalytics, incidentAnalytics } from '../sakuna-insights/analytics.ts';
import { analyticsTable, type Built } from '../sakuna-insights/exports.ts';
import { sakunaSummary } from '../sakuna-insights/summary.ts';
import { paymentAnalytics } from './payment-analytics.ts';
import { exportAllowed, type OverviewPage } from './policy.ts';
import { residentAnalytics } from './resident-analytics.ts';
import { serviceAnalytics } from './service-analytics.ts';
import type { SuppressedTable } from './suppress.ts';

/**
 * Q-50 (API-DASHBOARDS §5): an overview's figures as .pdf, .xlsx or .docx, built on the server from the same reads,
 * filters, gates and scope as the page (so a denied block is written as denied, and age × sex keeps its suppression).
 * Who may export is exportAllowed (Q-56). "Prepared for" is free text, printed in the header and kept in the audit.
 */
export const EXPORT_MAX_ROWS = 5000;
export type Format = 'pdf' | 'xlsx' | 'docx';
export interface ExportQuery { from?: string | undefined; to?: string | undefined; barangay_id?: string | undefined; service_key?: string | undefined; prepared_for?: string | undefined }

const TAB: Record<OverviewPage, string> = { sakuna: 'sakuna', dokyu: 'dokyu', tulong: 'tulong', residents: 'residents', payments: 'payments' };
const TITLES: Record<OverviewPage, string> = { sakuna: 'Sakuna overview', dokyu: 'Dokyu overview', tulong: 'Tulong overview', residents: 'Residents overview', payments: 'Payments overview' };
const manilaStamp = (iso: string) => new Date(Date.parse(iso) + 8 * 3600_000).toISOString().slice(0, 16).replace('T', ' ');
const text = (c: Cell): string => (c === null || c === undefined ? '' : typeof c === 'object' ? ('datetime' in c ? manilaStamp(c.datetime) : c.date) : String(c));

/** "Prepared for": trimmed, control characters removed, at most 120 characters (the route also refuses longer). */
export function preparedFor(v: string | undefined) {
  const control = (ch: string) => { const c = ch.codePointAt(0)!; return c < 0x20 || (c >= 0x7f && c <= 0x9f); };
  const s = [...(v ?? '')].map((ch) => (control(ch) ? ' ' : ch)).join('').replace(/\s+/g, ' ').trim();
  if (s.length > 120) throw new AppError(400, 'VALIDATION_FAILED', 'Prepared for is at most 120 characters', { field: 'prepared_for' });
  return s || null;
}

/** The suppressed age × sex table as figure rows, display values only (a hidden cell stays "<5" or "hidden"). */
function flatTable(t: SuppressedTable) {
  const out: Record<string, string> = {};
  t.rows.forEach((r, i) => t.columns.forEach((c, j) => { out[`${r} · ${c}`] = t.cells[i]![j]!.display; }));
  t.rows.forEach((r, i) => { out[`${r} · All`] = t.row_totals[i]!.display; });
  t.columns.forEach((c, j) => { out[`All · ${c}`] = t.column_totals[j]!.display; });
  out['All'] = String(t.total);
  return out;
}

async function build(req: FastifyRequest, page: OverviewPage, q: ExportQuery): Promise<Built> {
  const range = { from: q.from, to: q.to, barangay_id: q.barangay_id };
  const merge = (parts: Built[], title: string): Built => ({
    title, columns: parts[0]!.columns, rows: parts.flatMap((p) => p.rows), included: parts.flatMap((p) => p.included), excluded: parts.flatMap((p) => p.excluded), filters: parts[0]!.filters,
  });
  const tryRead = async (name: string, read: () => Promise<Built>): Promise<Built> => {
    try { return await read(); } catch (e) {
      // A part the person cannot open at all is written as not available, like a denied block.
      if (e instanceof AppError && e.statusCode === 403) return { title: '', columns: [{ header: 'Block', width: 30 }, { header: 'Figure', width: 60 }, { header: 'Value', width: 40 }], rows: [[name, 'Status', `Not available to you (${e.code})`]], included: [], excluded: [`${name}: ${e.code}`], filters: range };
      throw e;
    } finally { req.staffCtx = undefined; }
  };
  switch (page) {
    case 'sakuna': {
      const parts = [
        await tryRead('Incidents', async () => analyticsTable('incident-analytics', '', await incidentAnalytics(req, range), ['command', 'legacy'])),
        await tryRead('Evacuation centres', async () => analyticsTable('centre-analytics', '', await centreAnalytics(req, range), ['listing', 'profiles', 'roster', 'managed', 'flows'])),
        await tryRead('Advisories', async () => analyticsTable('advisory-analytics', '', await advisoryAnalytics(req, range), ['managed', 'legacy'])),
        await tryRead('Damage, stock and relief', async () => analyticsTable('summary', '', await sakunaSummary(req, range), ['damage', 'stock', 'relief'], { damage: 'Damage assessments', stock: 'Relief stock (test only)', relief: 'Relief releases' })),
      ];
      return merge(parts, TITLES.sakuna);
    }
    case 'dokyu':
    case 'tulong': {
      const body = await serviceAnalytics(req, { kind: page, ...range, service_key: q.service_key });
      const blocks = page === 'dokyu' ? ['queue', 'pickup', 'fees'] : ['queue', 'pickup', 'cash', 'classes', 'budgets'];
      return analyticsTable(page, TITLES[page], body as unknown as Record<string, unknown>, blocks, { queue: 'Requests', pickup: page === 'dokyu' ? 'Ready for pickup' : 'Waiting for payout', fees: 'Fees (test payments)', cash: 'Cash released', classes: 'Approved applicants by class (a person may be in more than one)', budgets: 'Programme budgets' });
    }
    case 'residents': {
      const body = await residentAnalytics(req, range);
      // Exports reuse the suppressed figures: no hidden count is written (Q-17).
      const demo = body.demographics.data ? { ...body.demographics, data: { basis: body.demographics.data.basis, age_by_sex: flatTable(body.demographics.data.age_by_sex) } } : body.demographics;
      return analyticsTable('residents', TITLES.residents, { ...body, demographics: demo } as unknown as Record<string, unknown>, ['registrations', 'verification', 'funnel', 'digital_id', 'channels', 'households', 'demographics'],
        { registrations: 'Registered residents', verification: 'Verification', funnel: 'From sign-up to Digital ID', digital_id: 'Digital IDs', channels: 'How people were registered', households: 'Households', demographics: 'Age by sex (counts 1–4 shown as <5)' });
    }
    case 'payments': {
      const body = await paymentAnalytics(req, range);
      return analyticsTable('payments', `${TITLES.payments} (test payments only)`, body as unknown as Record<string, unknown>, ['collections', 'states', 'pending', 'reconciliation'],
        { collections: 'Collected', states: 'Payments by state', pending: 'Started, not yet paid', reconciliation: 'Reconciliation' });
    }
  }
}

export async function overviewExport(req: FastifyRequest, page: OverviewPage, format: Format, q: ExportQuery) {
  const ctx = await requireStaff(req);
  if (ctx.viewingAs) throw new AppError(403, 'ACTUAL_ACTOR_REQUIRED', 'Export as yourself, not while viewing as someone else');
  if (!canOpenTab(ctx.person, TAB[page])) throw new AppError(403, 'NO_ACCESS', `No access to ${TITLES[page]}`);
  const forWhom = preparedFor(q.prepared_for);
  const { store, clock } = req.server.deps;
  const rule = exportAllowed(ctx.person, page);
  if (!rule.allowed) {
    // A refused export leaves its own audit row (written in its own unit, then the refusal is returned).
    await store.run((tx) => appendAudit(tx, req, { action: 'overview.export_refused', entity: 'overview_export', entity_id: page, after: { page, format, reason: rule.code, prepared_for: forWhom } }));
    throw new AppError(403, rule.code!, rule.code === 'EXPORT_POLICY_PENDING' ? `Exporting the ${TITLES[page]} waits for the owner's decision (Q-56)` : `Exporting the ${TITLES[page]} needs an Export permission in that section`);
  }
  const built = await build(req, page, q);
  if (built.rows.length > EXPORT_MAX_ROWS) throw new AppError(409, 'EXPORT_TOO_LARGE', `More than ${EXPORT_MAX_ROWS} rows; narrow the range`, { rows: built.rows.length, max: EXPORT_MAX_ROWS });
  req.staffCtx = undefined;
  const me = await requireStaff(req);
  const now = clock.now();
  const scope = visibleBarangays(me.person, tabByKey(TAB[page]));
  const barangay = q.barangay_id ? (await store.repo(C.barangays).get(q.barangay_id))?.name ?? q.barangay_id : null;
  const range = built.filters['range'] as { from?: string; to?: string } | undefined;
  const title = `Milagros, Masbate · ${TITLES[page]}${page === 'payments' ? ' (test payments only)' : ''}`;
  const meta = [
    ...(forWhom ? [`Prepared for: ${forWhom}`] : []),
    `Dates ${range?.from ?? q.from ?? 'default'} to ${range?.to ?? q.to ?? 'today'} (Asia/Manila)${barangay ? `; barangay ${barangay}${q.barangay_id ? ` [${q.barangay_id}]` : ''}` : ''}${q.service_key ? `; service ${q.service_key}` : ''}`,
    `Generated ${manilaStamp(now.toISOString())} (Asia/Manila) by ${me.actor.name}; scope: ${scope === null ? 'all barangays' : scope.join(', ')}`,
    `Figures from stored records only. Included: ${built.included.join('; ') || 'none'}.${built.excluded.length ? ` Not included: ${built.excluded.join('; ')}.` : ''}`,
    'Test or synthetic data: every figure in this environment is test data.',
  ];
  const footer = `${TITLES[page]} · generated ${manilaStamp(now.toISOString())} Asia/Manila`;
  const bytes = format === 'xlsx'
    ? xlsx({ sheet: TITLES[page].slice(0, 31), title, meta, columns: built.columns, rows: built.rows }, now)
    : format === 'docx'
      ? docx({ title, meta, columns: built.columns, rows: built.rows.map((r) => r.map(text)), footer }, now)
      : Buffer.from(await pdfTable({ title, meta, columns: built.columns, rows: built.rows.map((r) => r.map(text)), footer }, now));
  await store.run((tx) => appendAudit(tx, req, {
    action: 'overview.export', entity: 'overview_export', entity_id: page,
    after: { page, format, filters: { from: q.from ?? null, to: q.to ?? null, barangay_id: q.barangay_id ?? null, service_key: q.service_key ?? null }, prepared_for: forWhom, rows: built.rows.length, sources_included: built.included, sources_excluded: built.excluded },
  }));
  return { bytes, rows: built.rows.length, filename: `milagros-overview-${page}-${manilaDate(now)}.${format}` };
}
