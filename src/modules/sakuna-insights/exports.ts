import type { FastifyRequest } from 'fastify';
import { C } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { manilaDate } from '../../lib/time.ts';
import { xlsx, type Cell, type Column } from '../../lib/xlsx.ts';
import { pdfTable } from '../../lib/pdf-table.ts';
import { can, visibleBarangays } from '../access/engine.ts';
import { tabByKey } from '../access/portal/nav.ts';
import { requireStaff } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { advisoryAnalytics, centreAnalytics, incidentAnalytics, centreListing, centreProfiles, managedCentres } from './analytics.ts';
import { registerRows, type RegisterFilters, type RegisterItem } from './register.ts';
import { visibleIds } from '../alerts/access.ts';
import { inScope } from '../access/engine.ts';

/**
 * Sakuna v2 §4: server-side .xlsx and .pdf of what a Sakuna page shows, with the page's own filters, permission and
 * scope (the same service functions the page reads). Record datasets need the page's View plus Export reports on the
 * same Sakuna sub (no built-in role holds it: Q-17 / Q-01); analytics datasets need only View. Actual actor only. Above
 * 5,000 rows: 409 EXPORT_TOO_LARGE, never truncated. Each export is audited (dataset, format, filters, rows; the search
 * text by its length only). Reporter names only with SAKUNA_EXPORT_PERSONAL=on; the report description is never exported.
 */
export const EXPORT_MAX_ROWS = 5000;
export const DATASETS = ['incident-register', 'incident-analytics', 'evacuation-centres', 'centre-analytics', 'advisories', 'advisory-analytics'] as const;
export type Dataset = (typeof DATASETS)[number];
type Built = { title: string; columns: Column[]; rows: Cell[][]; included: string[]; excluded: string[]; filters: Record<string, unknown> };

const at = (iso: string | null | undefined): Cell => (iso ? { datetime: iso } : null);
const pdfCell = (c: Cell): string => c === null || c === undefined ? '' : typeof c === 'object' ? ('datetime' in c ? manilaStamp(c.datetime) : c.date) : String(c);
const manilaStamp = (iso: string) => new Date(Date.parse(iso) + 8 * 3600_000).toISOString().slice(0, 16).replace('T', ' ');
const exportable = (req: FastifyRequest, sub: string) => { const p = req.staffCtx!.person; return can(p, 'sakuna', sub, 'Export reports'); };

async function incidentRegister(req: FastifyRequest, q: RegisterFilters): Promise<Built> {
  const { rows, sources, range } = await registerRows(req, q);
  const personal = req.server.config.SAKUNA_EXPORT_PERSONAL === 'on';
  const allowed = { command: exportable(req, 'Command & response'), legacy: exportable(req, 'Incident reports') };
  const included: string[] = [], excluded: string[] = [];
  for (const k of ['command', 'legacy'] as const) {
    if (sources[k].status !== 'available') excluded.push(`${k}: ${sources[k].reasons.join(', ')}`);
    else if (!allowed[k]) excluded.push(`${k}: Export reports not granted`);
    else included.push(k);
  }
  if (!included.length) throw new AppError(403, 'EXPORT_NOT_GRANTED', 'Exporting incident reports needs Export reports on Incident reports or Command & response (Q-17)');
  const kept = rows.filter((r) => included.includes(r.kind));
  if (kept.length > EXPORT_MAX_ROWS) throw new AppError(409, 'EXPORT_TOO_LARGE', `More than ${EXPORT_MAX_ROWS} rows; narrow the range`, { rows: kept.length, max: EXPORT_MAX_ROWS });
  const source = (r: RegisterItem) => ({ resident_app: 'Resident (app)', staff_intake: 'Staff intake', legacy_resident: 'Older app report', legacy_adopted: 'Older app report (adopted)' })[r.source.channel];
  const columns: Column[] = [
    { header: 'Ref', width: 15 }, { header: 'Received (Manila)', width: 17 }, { header: 'Store', width: 9 }, { header: 'Type', width: 10 }, { header: 'Title', width: 30 },
    { header: 'Barangay', width: 16 }, { header: 'Location description', width: 30 }, { header: 'Reported urgency', width: 11 }, { header: 'Reviewed severity', width: 11 },
    { header: 'Phase / status', width: 14 }, { header: 'Resolution', width: 14 }, { header: 'Source', width: 18 }, { header: 'Staff channel', width: 11 },
    { header: 'Event', width: 12 }, { header: 'Evidence files', width: 9 }, { header: 'Last updated (Manila)', width: 17 },
    ...(personal ? [{ header: 'Reporter name', width: 22 }] : []),
  ];
  return {
    title: 'Sakuna: Incident reports', columns, included, excluded, filters: { ...q, q: undefined, q_length: q.q?.length ?? 0, range },
    rows: kept.map((r) => [r.ref, at(r.received_at), r.kind, r.type, r.title, r.barangay, r.location.description, r.reported_urgency, r.reviewed_severity, r.phase ?? r.legacy_status, r.resolution, source(r), r.source.staff_channel, r.event_id, r.evidence_count, at(r.updated_at), ...(personal ? [r.reporter_name] : [])]),
  };
}

function flatten(prefix: string, v: unknown, out: Array<[string, Cell]>) {
  if (v === null || v === undefined) { out.push([prefix, null]); return; }
  if (typeof v !== 'object') { out.push([prefix, v as Cell]); return; }
  if (Array.isArray(v)) { v.forEach((x, i) => flatten(`${prefix}[${i + 1}]`, x, out)); return; }
  for (const [k, x] of Object.entries(v)) flatten(prefix ? `${prefix}.${k}` : k, x, out);
}
/** Analytics as a two-column table (figure, value) per block, with each block's status; nothing is reshaped or estimated. */
function analyticsTable(title: string, body: Record<string, unknown>, blocks: string[]): Built {
  const rows: Cell[][] = [];
  const included: string[] = [], excluded: string[] = [];
  for (const b of blocks) {
    const block = body[b] as { status: string; reasons: string[]; data: unknown };
    rows.push([b, 'status', block.status + (block.reasons.length ? ` (${block.reasons.join(', ')})` : '')]);
    if (block.status === 'denied' || block.status === 'unavailable') { excluded.push(`${b}: ${block.reasons.join(', ')}`); continue; }
    included.push(b);
    const flat: Array<[string, Cell]> = [];
    flatten('', block.data, flat);
    for (const [k, v] of flat) rows.push([b, k, v]);
  }
  for (const na of (body['not_available'] as Array<{ metric: string; reason: string }>) ?? []) rows.push(['not available', na.metric, na.reason]);
  return { title, columns: [{ header: 'Block', width: 14 }, { header: 'Figure', width: 60 }, { header: 'Value', width: 40 }], rows, included, excluded, filters: { ...(body['filters'] as object), range: body['range'] } };
}

async function centreList(req: FastifyRequest, q: { barangay_id?: string | undefined }): Promise<Built> {
  const person = req.staffCtx!.person;
  const store = req.server.deps.store;
  const included: string[] = [], excluded: string[] = [];
  const rows: Cell[][] = [];
  const { filterBarangay } = await import('./register.ts');
  const barangay = await filterBarangay(store, person, q.barangay_id);
  const tryBlock = async (name: string, sub: string, read: () => Promise<void>) => {
    if (!exportable(req, sub)) { excluded.push(`${name}: Export reports not granted`); return; }
    try { await read(); included.push(name); } catch (e) { if (e instanceof AppError && [403, 409, 503].includes(e.statusCode)) excluded.push(`${name}: ${e.code}`); else throw e; }
  };
  await tryBlock('legacy listing', 'Evacuation centres', async () => {
    const l = await centreListing(store, person, barangay);
    for (const c of l.manual_occupancy.items) rows.push([c.name, c.barangay, 'Legacy listing', c.is_sample ? 'Sample' : '', c.reported_status, c.capacity, c.reported_occupancy, 'reported (manual)', null, null, null]);
  });
  let managedById = new Map<string, { present: number; reserved: number; capacity: number; residual: number }>();
  try { const m = await managedCentres(req, store, barangay); managedById = new Map(m.by_centre.map((c) => [c.centre_id, c])); } catch (e) { if (!(e instanceof AppError && [403, 409, 503].includes(e.statusCode))) throw e; excluded.push(`approved occupancy: ${e.code}`); }
  req.staffCtx = undefined;
  await requireStaff(req);
  await tryBlock('centre profiles', 'Centre profiles', async () => {
    await centreProfiles(req, store, barangay);
    const rowsP = (await store.repo(C.evacuationCentres).find({ where: { managed_profile: true }, limit: 1001 })).filter((r) => r.profile_state && inScope(person, 'sakuna', r.barangay) && (!barangay || r.barangay === barangay));
    for (const r of rowsP.sort((a, b) => a.profile_state!.profile.name.localeCompare(b.profile_state!.profile.name))) {
      const p = r.profile_state!.profile, m = managedById.get(r.id);
      rows.push([p.name, r.barangay, 'Managed profile', r.profile_state!.sample_origin ? 'Sample' : '', p.reported_status, p.reported_capacity, null, m ? 'approved readiness counter' : 'not available', m?.capacity ?? null, m?.present ?? null, m?.residual ?? null]);
    }
  });
  req.staffCtx = undefined;
  await requireStaff(req);
  if (!included.length) throw new AppError(403, 'EXPORT_NOT_GRANTED', 'Exporting evacuation centres needs Export reports on Evacuation centres or Centre profiles (Q-17)');
  return {
    title: 'Sakuna: Evacuation centres', included, excluded, filters: { barangay_id: q.barangay_id ?? null }, rows,
    columns: [{ header: 'Centre', width: 30 }, { header: 'Barangay', width: 16 }, { header: 'Kind', width: 15 }, { header: 'Sample?', width: 8 }, { header: 'Reported status', width: 12 },
      { header: 'Reported capacity', width: 11 }, { header: 'Reported occupancy (manual)', width: 13 }, { header: 'Occupancy source', width: 22 }, { header: 'Approved capacity', width: 11 }, { header: 'Present (admissions)', width: 11 }, { header: 'Residual', width: 10 }],
  };
}

async function advisoryList(req: FastifyRequest, q: { from?: string | undefined; to?: string | undefined; office_id?: string | undefined; level?: 'info' | 'warning' | 'danger' | undefined }): Promise<Built> {
  const person = req.staffCtx!.person;
  const store = req.server.deps.store;
  if (!exportable(req, 'Advisories & alerts')) throw new AppError(403, 'EXPORT_NOT_GRANTED', 'Exporting advisories needs Export reports on Advisories & alerts (Q-17)');
  const { rangeOf } = await import('./analytics.ts');
  const range = rangeOf(req, q, 'created_at');
  const inRange = (t: string) => { const d = manilaDate(new Date(t)); return d >= range.from && d <= range.to; };
  const rows: Cell[][] = [], included: string[] = [], excluded: string[] = [];
  try {
    const { access } = await import('../alerts/access.ts');
    const ctx = await access(req, store);
    if (ctx.offices && ctx.offices.length === 0) throw new AppError(403, 'ALERT_OFFICE_UNASSIGNED', 'No advisory office is assigned to you');
    req.staffCtx = undefined;
    const ids = await visibleIds(req, store, { ...(q.office_id ? { office_id: q.office_id } : {}), ...(q.level ? { level: q.level } : {}) });
    const list = ids.length ? await store.repo(C.alertAdvisories).find({ in: { id: ids } }) : [];
    const offices = new Map((await store.repo(C.offices).find({})).map((o) => [o.id, o.name]));
    for (const a of list.filter((x) => inRange(x.created_at))) rows.push([a.content.title, 'S04', a.state, a.content.level, a.content.audience, offices.get(a.office_id) ?? null, at(a.content.issued_at), at(a.published_at), at(a.content.expires_at), at(a.created_at)]);
    included.push('S04 advisories');
  } catch (e) { if (e instanceof AppError && [403, 409].includes(e.statusCode)) excluded.push(`S04 advisories: ${e.code}`); else throw e; }
  req.staffCtx = undefined;
  await requireStaff(req);
  const legacy = (await store.repo(C.advisories).find({ in: { alert_managed: [false, undefined] }, ...(q.level ? { where: { level: q.level } } : {}), limit: EXPORT_MAX_ROWS + 1 }))
    .filter((a) => (a.audience_barangays.length === 0 || a.audience_barangays.some((b) => inScope(person, 'sakuna', b))) && inRange(a.created_at));
  for (const a of legacy) rows.push([a.title, 'Legacy', a.status, a.level, a.audience_barangays.length ? a.audience_barangays.join(', ') : 'All barangays', null, null, at(a.published_at), at(a.expires_at), at(a.created_at)]);
  included.push('legacy advisories');
  if (rows.length > EXPORT_MAX_ROWS) throw new AppError(409, 'EXPORT_TOO_LARGE', `More than ${EXPORT_MAX_ROWS} rows; narrow the range`, { rows: rows.length, max: EXPORT_MAX_ROWS });
  return {
    title: 'Sakuna: Advisories and alerts', included, excluded, filters: { ...q, range }, rows,
    columns: [{ header: 'Title', width: 34 }, { header: 'Kind', width: 8 }, { header: 'State', width: 12 }, { header: 'Level', width: 9 }, { header: 'Audience', width: 22 }, { header: 'Office', width: 22 },
      { header: 'Issued (Manila)', width: 17 }, { header: 'Published (Manila)', width: 17 }, { header: 'Expires (Manila)', width: 17 }, { header: 'Created (Manila)', width: 17 }],
  };
}

export async function sakunaExport(req: FastifyRequest, dataset: Dataset, format: 'xlsx' | 'pdf', q: Record<string, string | undefined>) {
  const ctx = await requireStaff(req);
  if (ctx.viewingAs) throw new AppError(403, 'ACTUAL_ACTOR_REQUIRED', 'Export as yourself, not while viewing as someone else');
  let built: Built;
  switch (dataset) {
    case 'incident-register': built = await incidentRegister(req, q as RegisterFilters); break;
    case 'incident-analytics': built = analyticsTable('Sakuna: Incident analytics', await incidentAnalytics(req, q as RegisterFilters), ['command', 'legacy']); break;
    case 'evacuation-centres': built = await centreList(req, q); break;
    case 'centre-analytics': built = analyticsTable('Sakuna: Evacuation centre analytics', await centreAnalytics(req, q), ['listing', 'profiles', 'roster', 'managed', 'flows']); break;
    case 'advisories': built = await advisoryList(req, q as Parameters<typeof advisoryList>[1]); break;
    case 'advisory-analytics': built = analyticsTable('Sakuna: Advisory analytics', await advisoryAnalytics(req, q as Parameters<typeof advisoryAnalytics>[1]), ['managed', 'legacy']); break;
  }
  if (built.rows.length > EXPORT_MAX_ROWS) throw new AppError(409, 'EXPORT_TOO_LARGE', `More than ${EXPORT_MAX_ROWS} rows; narrow the range`, { rows: built.rows.length, max: EXPORT_MAX_ROWS });
  req.staffCtx = undefined;
  const me = await requireStaff(req);
  const now = req.server.deps.clock.now();
  const scope = visibleBarangays(me.person, tabByKey('sakuna'));
  // Filters as people read them: a barangay by its name (id in brackets), not its id alone (QA m4).
  const named = async (k: string, v: unknown) => {
    if (k === 'barangay_id' && typeof v === 'string') { const b = await req.server.deps.store.repo(C.barangays).get(v); return `barangay=${b ? `${b.name} [${v}]` : v}`; }
    if (k === 'office_id' && typeof v === 'string') { const o = await req.server.deps.store.repo(C.offices).get(v); return `office=${o ? `${o.name} [${v}]` : v}`; }
    return `${k}=${String(v)}`;
  };
  const filterText = (await Promise.all(Object.entries(built.filters).filter(([k, v]) => v !== undefined && v !== null && k !== 'q_length' && k !== 'range').map(([k, v]) => named(k, v)))).join(', ');
  const range = built.filters['range'] as { from?: string | null; to?: string | null } | undefined;
  const meta = [
    `Filters: ${filterText || 'none'}${range ? `; dates ${range.from ?? 'open'} to ${range.to ?? 'open'} (Asia/Manila)` : ''}`,
    `Generated ${manilaStamp(now.toISOString())} (Asia/Manila) by ${me.actor.name}; scope: ${scope === null ? 'all barangays' : scope.join(', ')}`,
    `Rows: ${built.rows.length}. Included: ${built.included.join('; ') || 'none'}.${built.excluded.length ? ` Not included: ${built.excluded.join('; ')}.` : ''}`,
  ];
  const bytes = format === 'xlsx'
    ? xlsx({ sheet: built.title.replace(/^Sakuna: /, '').slice(0, 31), title: `Milagros, Masbate · ${built.title}`, meta, columns: built.columns, rows: built.rows }, now)
    : Buffer.from(await pdfTable({ title: `Milagros, Masbate · ${built.title}`, meta, columns: built.columns, rows: built.rows.map((r) => r.map(pdfCell)), footer: `${built.title} · generated ${manilaStamp(now.toISOString())} Asia/Manila` }, now));
  const { q_length: _ql, ...auditFilters } = built.filters as Record<string, unknown>;
  await req.server.deps.store.run((tx) => appendAudit(tx, req, { action: 'sakuna.export', entity: 'sakuna_export', entity_id: null, after: { dataset, format, filters: { ...auditFilters, q: undefined, q_length: typeof q['q'] === 'string' ? q['q'].length : 0 }, rows: built.rows.length, sources_included: built.included, sources_excluded: built.excluded } }));
  return { bytes, rows: built.rows.length, filename: `milagros-sakuna-${dataset}-${manilaDate(now)}.${format}` };
}
