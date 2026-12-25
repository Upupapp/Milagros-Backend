import { isDeepStrictEqual } from 'node:util';
import { definedOnly } from '../../lib/objects.ts';
import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { C, type BarangayHallRow, type DirectoryOfficeRow, type OfficeHoursRow, type OfficialRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { CollectionSpec, DataStore, NewRow, RepositoryFactory, Row } from '../../ports/repository.ts';
import { assertCan, assertSub, requireStaff } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, changedOnly, markNoChange, saveChange } from '../audit/no-change.ts';
import { publicFilePath } from '../appcontent/service.ts';
import { attachFile } from '../files/service.ts';
import { BARANGAYS } from '../reference/data.ts';
import { formatClock } from '../../lib/format-date.ts';

const DIR_TAB = 'directory';
const SET_TAB = 'settings';
export const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const;
const LOCATION = 'Municipal Government Center, Bacolod, Milagros, Masbate';

async function staffFor(req: FastifyRequest, tab: string, sub: string, action: 'View' | 'Edit') {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, tab, sub);
  if (action === 'Edit') assertCan(ctx.person, tab, sub, 'Edit');
  return ctx;
}

// ---------------------------------------------------------------- generic directory CRUD (Edit on the sub)
interface CrudSpec<T extends Row> {
  spec: CollectionSpec<T>;
  sub: string;
  entity: string;
  label: string;
  photoField?: keyof T & string;
  unique?: keyof T & string;
}

/**
 * The Mayor's and the Vice Mayor's offices read their head from Elected officials, so one change there shows on the office
 * for staff and residents alike (desk-X01). An office whose official is missing or hidden keeps what is stored on it.
 */
export function withElectedHead(office: DirectoryOfficeRow, officials: OfficialRow[]): DirectoryOfficeRow {
  if (office.key !== 'mayors-office' && office.key !== 'vice-mayor') return office;
  const vice = office.key === 'vice-mayor';
  const o = [...officials]
    .sort((a, b) => a.sort - b.sort)
    .find((x) => x.shown && x.kind === 'executive' && x.name.trim() && /mayor/i.test(x.position) && /vice/i.test(x.position) === vice);
  if (!o) return office;
  const name = o.name.trim();
  return {
    ...office,
    subtitle: `${name} · ${o.position.split(' · ')[0]!.trim()}`,
    head_name: name,
    head_title: o.position,
    // The office's own photo is of the head stored on it.
    head_photo_file_id: name === office.head_name ? office.head_photo_file_id : null,
  };
}
/** What staff see of a directory row: an office with its present head. */
async function shownRows<T extends Row>(store: RepositoryFactory, c: CrudSpec<T>, rows: T[]): Promise<T[]> {
  if (c.entity !== 'directory_office') return rows;
  const officials = await store.repo(C.officials).all();
  return rows.map((r) => withElectedHead(r as unknown as DirectoryOfficeRow, officials) as unknown as T);
}

export async function listRows<T extends Row & { sort?: number }>(req: FastifyRequest, c: CrudSpec<T>) {
  await staffFor(req, DIR_TAB, c.sub, 'View');
  const { store } = req.server.deps;
  const rows = await shownRows(store, c, await store.repo(c.spec).all());
  return { items: rows.sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0)) };
}
/** v1.1.5: one office (id or key) or official, for the portal's edit forms. */
export async function getRow<T extends Row>(req: FastifyRequest, c: CrudSpec<T>, id: string) {
  await staffFor(req, DIR_TAB, c.sub, 'View');
  const { store } = req.server.deps;
  const repo = store.repo(c.spec);
  const r = (await repo.get(id)) ?? (c.unique ? await repo.findOne({ [c.unique]: id } as Partial<T>) : null);
  if (!r) throw new AppError(404, 'NOT_FOUND', `No ${c.label} "${id}"`);
  return (await shownRows(store, c, [r]))[0]!;
}
/**
 * DIR-01 (25 Dec 2026): the portal asks for no key, so it is made from the name. An office the app knows by its key (the
 * seeded ones), deleted and added back under its name, gets that key again. A key already taken gets -2, -3, …
 */
function officeKey(name: string, taken: ReadonlySet<string>): string {
  const known = OFFICE_DIRECTORY_SEED.find((o) => o.name.toLowerCase() === name.trim().toLowerCase())?.key;
  if (known && !taken.has(known)) return known;
  const slug = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f'’]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 36)
    .replace(/^-+|-+$/g, '');
  const base = slug.length >= 2 ? slug : 'office';
  let key = base;
  for (let n = 2; taken.has(key); n++) key = `${base}-${n}`;
  return key;
}
export async function createRow<T extends Row>(req: FastifyRequest, c: CrudSpec<T>, input: Record<string, unknown>) {
  await staffFor(req, DIR_TAB, c.sub, 'Edit');
  return req.server.deps.store.run(async (tx) => {
    const repo = tx.repo(c.spec);
    const data = { ...input };
    if (c.unique && !data[c.unique])
      data[c.unique] = officeKey(String(data['name']), new Set((await repo.all()).map((r) => String(r[c.unique!]))));
    if (c.unique && (await repo.findOne({ [c.unique]: data[c.unique] } as Partial<T>)))
      throw new AppError(409, 'DUPLICATE', `A ${c.label} with that ${c.unique} exists`);
    const row = await repo.insert(definedOnly(data) as NewRow<T>);
    if (c.photoField && typeof data[c.photoField] === 'string')
      await attachFile(
        tx,
        data[c.photoField] as string,
        { entity: c.entity, entity_id: row.id },
        { purposes: ['portrait'], field: c.photoField },
      );
    await appendAudit(tx, req, { action: `${c.entity}.create`, entity: c.entity, entity_id: row.id, before: null, after: row });
    return (await shownRows(tx, c, [row]))[0]!;
  });
}
export async function updateRow<T extends Row>(req: FastifyRequest, c: CrudSpec<T>, id: string, input: Record<string, unknown>) {
  await staffFor(req, DIR_TAB, c.sub, 'Edit');
  const { expected_version, ...patch } = input as Record<string, unknown> & { expected_version?: number };
  return req.server.deps.store.run(async (tx) => {
    const repo = tx.repo(c.spec);
    const r = (await repo.get(id)) ?? (c.unique ? await repo.findOne({ [c.unique]: id } as Partial<T>) : null);
    if (!r) throw new AppError(404, 'NOT_FOUND', `No ${c.label} "${id}"`);
    assertVersion(c.entity, r, expected_version);
    const diff = changedOnly(r, definedOnly(patch) as Partial<T>);
    if (c.photoField && typeof diff[c.photoField as keyof T] === 'string')
      await attachFile(
        tx,
        patch[c.photoField] as string,
        { entity: c.entity, entity_id: r.id },
        { purposes: ['portrait'], field: c.photoField },
      );
    const { saved } = await saveChange(tx, req, repo, r, diff, {
      audit: (saved) => ({ action: `${c.entity}.update`, entity: c.entity, entity_id: r.id, before: r, after: saved }),
    });
    return (await shownRows(tx, c, [saved]))[0]!;
  });
}
export async function deleteRow<T extends Row>(req: FastifyRequest, c: CrudSpec<T>, id: string, expectedVersion?: number | undefined) {
  await staffFor(req, DIR_TAB, c.sub, 'Edit');
  return req.server.deps.store.run(async (tx) => {
    const repo = tx.repo(c.spec);
    const r = (await repo.get(id)) ?? (c.unique ? await repo.findOne({ [c.unique]: id } as Partial<T>) : null);
    if (!r) throw new AppError(404, 'NOT_FOUND', `No ${c.label} "${id}"`);
    assertVersion(c.entity, r, expectedVersion);
    await repo.delete(r.id);
    await appendAudit(tx, req, { action: `${c.entity}.delete`, entity: c.entity, entity_id: r.id, before: r, after: null });
    return { deleted: true as const };
  });
}
export const OFFICES: CrudSpec<DirectoryOfficeRow> = {
  spec: C.directoryOffices,
  sub: 'Offices & heads',
  entity: 'directory_office',
  label: 'office',
  photoField: 'head_photo_file_id',
  unique: 'key',
};
export const OFFICIALS: CrudSpec<OfficialRow> = {
  spec: C.officials,
  sub: 'Elected officials',
  entity: 'official',
  label: 'official',
  photoField: 'photo_file_id',
};

// ---------------------------------------------------------------- hours & halls
const fmt = formatClock;
const hoursDto = (r: OfficeHoursRow) => ({
  day: r.day,
  open: r.open,
  close: r.close,
  closed: r.open === null,
  label: r.open && r.close ? `${fmt(r.open)} – ${fmt(r.close)}` : 'No office hours',
});
/** The open days: three or more in a row as a range, others one by one ("Mon–Fri", "Mon, Tue, Thu"; DIR-02, 25 Dec 2026). */
function openDays(open: OfficeHoursRow[]): string {
  const runs: OfficeHoursRow[][] = [];
  for (const r of open) {
    const run = runs.at(-1);
    if (run && r.sort === run.at(-1)!.sort + 1) run.push(r);
    else runs.push([r]);
  }
  const short = (r: OfficeHoursRow) => r.day.slice(0, 3);
  return runs.map((run) => (run.length > 2 ? `${short(run[0]!)}–${short(run.at(-1)!)}` : run.map(short).join(', '))).join(', ');
}
function summary(rows: OfficeHoursRow[]): string {
  const open = rows.filter((r) => r.open).sort((a, b) => a.sort - b.sort);
  if (!open.length) return 'No office hours';
  const same = open.every((r) => r.open === open[0]!.open && r.close === open[0]!.close);
  return same
    ? `${openDays(open)} · ${fmt(open[0]!.open!)} – ${fmt(open[0]!.close!)}`
    : open.map((r) => `${r.day.slice(0, 3)} ${fmt(r.open!)}–${fmt(r.close!)}`).join(', ');
}
/**
 * v1.1.5: a week's version is the sum of its seven day rows' versions; every real change raises it, a no-op does not.
 * PUT takes it back as `expected_version`.
 */
const weekVersion = (rows: OfficeHoursRow[]) => rows.reduce((n, r) => n + r.version, 0);
export async function getHours(req: FastifyRequest) {
  await staffFor(req, DIR_TAB, 'Office hours', 'View');
  const rows = await req.server.deps.store.repo(C.officeHours).all();
  const of = (s: OfficeHoursRow['schedule']) => rows.filter((r) => r.schedule === s).sort((a, b) => a.sort - b.sort);
  return {
    standard: of('standard').map(hoursDto),
    five_day: of('five_day').map(hoursDto),
    versions: { standard: weekVersion(of('standard')), five_day: weekVersion(of('five_day')) },
  };
}
/** v1.1.5: one week of hours with its version. */
export async function getWeek(req: FastifyRequest, schedule: OfficeHoursRow['schedule']) {
  await staffFor(req, DIR_TAB, 'Office hours', 'View');
  const rows = (await req.server.deps.store.repo(C.officeHours).all({ schedule })).sort((a, b) => a.sort - b.sort);
  return { schedule, days: rows.map(hoursDto), version: weekVersion(rows) };
}
export async function putHours(
  req: FastifyRequest,
  schedule: OfficeHoursRow['schedule'],
  days: { day: (typeof DAYS)[number]; open: string | null; close: string | null }[],
  expectedVersion?: number | undefined,
) {
  await staffFor(req, DIR_TAB, 'Office hours', 'Edit');
  if (new Set(days.map((d) => d.day)).size !== 7)
    throw new AppError(400, 'VALIDATION_FAILED', 'Send all seven days once each', { field: 'days' });
  for (const d of days) {
    if ((d.open === null) !== (d.close === null))
      throw new AppError(400, 'VALIDATION_FAILED', `${d.day}: send both open and close, or neither (closed)`, { field: 'days' });
    if (d.open && d.close && d.close <= d.open)
      throw new AppError(400, 'VALIDATION_FAILED', `${d.day}: close must be after open`, { field: 'days' });
  }
  return req.server.deps.store.run(async (tx) => {
    const repo = tx.repo(C.officeHours);
    const rows = await repo.all({ schedule });
    assertVersion('office_hours', { id: schedule, version: weekVersion(rows) }, expectedVersion);
    const before = rows.map(hoursDto);
    // v1.1.2: the same seven days again → no-op (no audit row).
    if (rows.length === 7 && days.every((d) => rows.some((r) => r.day === d.day && r.open === d.open && r.close === d.close))) {
      markNoChange(req);
      return { schedule, days: [...rows].sort((a, b) => a.sort - b.sort).map(hoursDto), version: weekVersion(rows) };
    }
    for (const d of days) {
      const r = await repo.findOne({ schedule, day: d.day });
      if (r) await repo.update(r.id, { open: d.open, close: d.close });
      else await repo.insert({ schedule, day: d.day, open: d.open, close: d.close, sort: DAYS.indexOf(d.day) });
    }
    const saved = (await repo.all({ schedule })).sort((a, b) => a.sort - b.sort);
    const after = saved.map(hoursDto);
    await appendAudit(tx, req, { action: 'office_hours.update', entity: 'office_hours', entity_id: schedule, before, after });
    return { schedule, days: after, version: weekVersion(saved) };
  });
}
export async function listHalls(req: FastifyRequest) {
  await staffFor(req, DIR_TAB, 'Barangay halls', 'View');
  return { items: (await req.server.deps.store.repo(C.barangayHalls).all()).sort((a, b) => a.barangay.localeCompare(b.barangay)) };
}
/** v1.1.5: one barangay hall (id or barangay name). */
export async function getHall(req: FastifyRequest, barangay: string) {
  await staffFor(req, DIR_TAB, 'Barangay halls', 'View');
  const r = (await req.server.deps.store.repo(C.barangayHalls).all()).find(
    (h) => h.id === barangay || h.barangay.toLowerCase() === barangay.toLowerCase(),
  );
  if (!r) throw new AppError(404, 'NOT_FOUND', `No barangay hall for "${barangay}"`);
  return r;
}
export async function updateHall(
  req: FastifyRequest,
  barangay: string,
  input: Partial<Pick<BarangayHallRow, 'hall_name' | 'address' | 'captain' | 'contact' | 'hours_note' | 'shown'>> & {
    expected_version?: number | undefined;
  },
) {
  await staffFor(req, DIR_TAB, 'Barangay halls', 'Edit');
  const { expected_version, ...patch } = input;
  return req.server.deps.store.run(async (tx) => {
    const all = await tx.repo(C.barangayHalls).all();
    const r = all.find((h) => h.id === barangay || h.barangay.toLowerCase() === barangay.toLowerCase());
    if (!r) throw new AppError(404, 'NOT_FOUND', `No barangay hall for "${barangay}"`);
    const { saved } = await saveChange(tx, req, tx.repo(C.barangayHalls), r, definedOnly(patch) as Partial<BarangayHallRow>, {
      expectedVersion: expected_version,
      audit: (saved) => ({ action: 'barangay_hall.update', entity: 'barangay_hall', entity_id: r.id, before: r, after: saved }),
    });
    return saved;
  });
}

// ---------------------------------------------------------------- public directory
export async function directory(store: DataStore) {
  const [offices, officials, hours, halls] = await Promise.all([
    store.repo(C.directoryOffices).all(),
    store.repo(C.officials).all(),
    store.repo(C.officeHours).all(),
    store.repo(C.barangayHalls).all(),
  ]);
  const sched = (s: OfficeHoursRow['schedule']) => hours.filter((r) => r.schedule === s).sort((a, b) => a.sort - b.sort);
  const std = summary(sched('standard'));
  const five = summary(sched('five_day'));
  const body = {
    location: LOCATION,
    hours: {
      standard: sched('standard').map(hoursDto),
      five_day: sched('five_day').map(hoursDto),
      standard_label: std,
      five_day_label: five,
    },
    offices: offices
      .filter((o) => o.shown)
      .sort((a, b) => a.sort - b.sort)
      .map((o) => withElectedHead(o, officials))
      .map((o) => ({
        id: o.key,
        name: o.name,
        subtitle: o.subtitle,
        headName: o.head_name,
        headTitle: o.head_title,
        headPhoto: o.head_photo_file_id ? publicFilePath(o.head_photo_file_id) : null,
        handlesHeading: o.handles_heading,
        handles: o.handles,
        fiveDays: o.five_days,
        hours: o.five_days ? five : std,
        location: o.location,
        phone: o.phone,
        email: o.email,
      })),
    officials: officials
      .filter((o) => o.shown)
      .sort((a, b) => a.sort - b.sort)
      .map((o) => ({
        id: o.id,
        name: o.name,
        position: o.position,
        kind: o.kind,
        term: o.term,
        photo: o.photo_file_id ? publicFilePath(o.photo_file_id) : null,
      })),
    barangay_halls: halls
      .filter((h) => h.shown)
      .sort((a, b) => a.barangay.localeCompare(b.barangay))
      .map((h) => ({
        barangay: h.barangay,
        name: h.hall_name,
        address: h.address,
        captain: h.captain,
        contact: h.contact,
        hours: h.hours_note,
      })),
  };
  const etag = `"${createHash('sha1').update(JSON.stringify(body)).digest('base64url').slice(0, 27)}"`;
  return { body, etag };
}

// ---------------------------------------------------------------- settings
export const RETENTION_RECORDS: Record<string, string> = {
  resident_profiles: 'Resident profiles',
  verification_documents: 'Verification documents',
  document_requests: 'Document requests',
  assistance_applications: 'Assistance applications',
  incident_reports: 'Incident reports',
  payments: 'Payments',
  audit_log: 'Audit log',
};
export interface RetentionRule {
  record: string;
  label: string;
  keep_days: number | null;
  action: 'archive' | 'delete' | 'keep';
  basis: string | null;
  status: 'To be set' | 'Set';
  set_by: string | null;
  set_at: string | null;
  /** v1.1.5 (absent on rules set before it). */ version?: number;
}
interface Branding {
  app_name: string;
  brand_line: string;
  primary_color: string;
  seal_file_id: string | null;
  seal_approved: boolean;
}
const DEFAULT_BRANDING: Branding = {
  app_name: 'Milagros',
  brand_line: 'Munisipalidad ng Milagros, Masbate',
  primary_color: '#1D4ED8',
  seal_file_id: null,
  seal_approved: false,
};

async function setting<T>(store: DataStore, key: string, fallback: T): Promise<T> {
  const r = await store.repo(C.systemSettings).findOne({ key });
  return (r?.value as T | undefined) ?? fallback;
}
export const retentionRules = (store: DataStore) => setting<Record<string, RetentionRule>>(store, 'retention', {});
const branding = (store: DataStore) => setting<Branding>(store, 'branding', DEFAULT_BRANDING);

export async function settingsBarangays(req: FastifyRequest) {
  await staffFor(req, SET_TAB, 'Barangays', 'View');
  const { store } = req.server.deps;
  const [brgys, accounts, profiles] = await Promise.all([
    store.repo(C.barangays).all(),
    store.repo(C.residentAccounts).all(),
    store.repo(C.staffProfiles).all(),
  ]);
  return {
    editable: false,
    note: 'The 27 barangays (PSA 2020) are fixed reference data; names and codes cannot change here.',
    items: brgys
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((b) => ({
        id: b.id,
        code: b.code,
        name: b.name,
        alt_name: b.alt_name,
        population_2020: b.population_2020,
        residents: accounts.filter((a) => a.barangay === b.name).length,
        scoped_staff: profiles.filter((p) => Array.isArray(p.scope) && p.scope.includes(b.name)).length,
      })),
  };
}
export async function settingsStatusLabels(req: FastifyRequest) {
  await staffFor(req, SET_TAB, 'Status labels', 'View');
  const rows = (await req.server.deps.store.repo(C.statusLabels).all()).sort((a, b) => a.sort - b.sort);
  return {
    editable: false,
    note: 'New labels cannot be invented here; the app checks this list.',
    items: rows.map(({ key, label, kind, is_done, allows_citizen_cancel }) => ({ key, label, kind, is_done, allows_citizen_cancel })),
  };
}
/** v1.1.6: the branding setting's row version (0 before it was ever stored), for `expected_version`. */
const brandingVersion = async (store: DataStore) => (await store.repo(C.systemSettings).findOne({ key: 'branding' }))?.version ?? 0;
export async function getBranding(req: FastifyRequest) {
  await staffFor(req, SET_TAB, 'Branding', 'View');
  const { store } = req.server.deps;
  return { ...(await branding(store)), version: await brandingVersion(store) };
}
async function putSetting(req: FastifyRequest, key: string, value: unknown, before: unknown) {
  const { store } = req.server.deps;
  return store.run(async (tx) => {
    const repo = tx.repo(C.systemSettings);
    const r = await repo.findOne({ key });
    if (r) await repo.update(r.id, { value });
    else await repo.insert({ key, value });
    await appendAudit(tx, req, { action: `settings.${key}.update`, entity: 'system_setting', entity_id: key, before, after: value });
    return value;
  });
}
export async function putBranding(
  req: FastifyRequest,
  input: Partial<Omit<Branding, 'seal_approved'>> & { expected_version?: number | undefined },
) {
  await staffFor(req, SET_TAB, 'Branding', 'Edit');
  const { expected_version, ...patch } = input;
  const { store } = req.server.deps;
  const version = await brandingVersion(store);
  assertVersion('branding', { id: 'branding', version }, expected_version);
  const cur = await branding(store);
  const next: Branding = { ...cur, ...(definedOnly(patch) as Partial<Branding>) };
  if (patch.seal_file_id && patch.seal_file_id !== cur.seal_file_id) {
    await store.run((tx) =>
      attachFile(
        tx,
        patch.seal_file_id!,
        { entity: 'branding', entity_id: 'seal' },
        { purposes: ['portrait', 'banner'], field: 'seal_file_id' },
      ),
    );
  }
  next.seal_approved = req.server.config.OUTPUT_SEAL_APPROVED;
  if (isDeepStrictEqual(next, cur)) {
    markNoChange(req);
    return { ...cur, version };
  }
  await putSetting(req, 'branding', next, cur);
  return { ...next, version: await brandingVersion(store) };
}
export async function getRetention(req: FastifyRequest) {
  await staffFor(req, SET_TAB, 'Data retention', 'View');
  const rules = await retentionRules(req.server.deps.store);
  return {
    note: 'These periods are a legal decision for the LGU (RA 10173, NPC and NAP schedules). Nothing is deleted until a period is set.',
    items: Object.keys(RETENTION_RECORDS).map((k) => ruleOf(rules, k)),
    last_sweep: await setting<{
      at: string;
      files_expired: number;
      staff_notices_removed?: number;
      deleted: Record<string, number>;
      skipped: string[];
    } | null>(req.server.deps.store, 'retention_sweep', null),
  };
}
type RuleView = RetentionRule & { version: number };
const blankRule = (k: string): RuleView => ({
  record: k,
  label: RETENTION_RECORDS[k]!,
  keep_days: null,
  action: 'keep',
  basis: null,
  status: 'To be set',
  set_by: null,
  set_at: null,
  version: 0,
});
/** v1.1.5: each rule carries a version (0 = never set; a rule set before 1.1.5 reads as 1). */
const ruleOf = (rules: Record<string, RetentionRule>, k: string): RuleView => {
  const r = rules[k];
  return r ? { ...r, version: r.version ?? 1 } : blankRule(k);
};
export async function putRetention(
  req: FastifyRequest,
  record: string,
  body: { keep_days: number | null; action: 'archive' | 'delete' | 'keep'; basis: string; expected_version?: number | undefined },
) {
  const ctx = await staffFor(req, SET_TAB, 'Data retention', 'Edit');
  if (!RETENTION_RECORDS[record])
    throw new AppError(404, 'NOT_FOUND', `Unknown record "${record}"; use one of ${Object.keys(RETENTION_RECORDS).join(', ')}`);
  if (body.basis.trim().length < 5)
    throw new AppError(400, 'BASIS_REQUIRED', 'Cite the legal basis or LGU decision (at least 5 characters)', { field: 'basis' });
  if (body.action !== 'keep' && body.keep_days === null)
    throw new AppError(400, 'VALIDATION_FAILED', 'Say how many days to keep the records before they are archived or deleted.', {
      field: 'keep_days',
    });
  if (record === 'audit_log' && body.action === 'delete')
    throw new AppError(400, 'VALIDATION_FAILED', 'Audit entries are never deleted; archive them instead', { field: 'action' });
  const { store, clock } = req.server.deps;
  const rules = await retentionRules(store);
  const cur = ruleOf(rules, record);
  assertVersion('retention_rule', { id: record, version: cur.version }, body.expected_version);
  const had = rules[record] ? cur : undefined;
  const keep = body.action === 'keep' ? null : body.keep_days;
  // v1.1.2: the rule already reads like this → no-op (set_by/set_at stay as they were).
  if (had && had.status === 'Set' && had.keep_days === keep && had.action === body.action && had.basis === body.basis.trim()) {
    markNoChange(req);
    return had;
  }
  const rule: RuleView = {
    record,
    label: RETENTION_RECORDS[record]!,
    keep_days: body.action === 'keep' ? null : body.keep_days,
    action: body.action,
    basis: body.basis.trim(),
    status: 'Set',
    set_by: ctx.actor.name,
    set_at: clock.now().toISOString(),
    version: cur.version + 1,
  };
  await putSetting(req, 'retention', { ...rules, [record]: rule }, rules[record] ?? null);
  return rule;
}

// ---------------------------------------------------------------- seed (app discovery_catalog.dart + portal Directory pages)
const office = (
  key: string,
  name: string,
  subtitle: string,
  sort: number,
  o: Partial<DirectoryOfficeRow> = {},
): NewRow<DirectoryOfficeRow> => ({
  key,
  name,
  subtitle,
  head_name: null,
  head_title: null,
  head_photo_file_id: null,
  handles_heading: 'WHAT THEY HANDLE',
  handles: [],
  five_days: false,
  location: LOCATION,
  phone: null,
  email: null,
  shown: true,
  sort,
  ...o,
});
/** Office names as the LGU spells them (portal roles.ts; standards batch 2): the full name here, the acronym in the subtitle. */
const OFFICE_DIRECTORY_SEED: NewRow<DirectoryOfficeRow>[] = [
  office('mayors-office', 'Office of the Mayor', 'Hon. Natividad Isabel R. Magbalon · Municipal Mayor', 0, {
    head_name: 'Hon. Natividad Isabel R. Magbalon',
    head_title: 'Municipal Mayor',
  }),
  office('vice-mayor', 'Vice Mayor & Sangguniang Bayan', 'Hon. Oscar P. Alba, Jr. · Municipal Vice Mayor', 1, {
    head_name: 'Hon. Oscar P. Alba, Jr.',
    head_title: 'Municipal Vice Mayor · Presiding Officer',
    handles_heading: 'SANGGUNIANG BAYAN MEMBERS',
  }),
  office('civil-registrar', "Municipal Civil Registrar's Office", 'Birth, marriage and death records', 2, {
    handles: ['Birth records', 'Marriage records', 'Death records', 'Delayed registration', 'Certified copies'],
  }),
  office('mswdo', 'Municipal Social Welfare and Development Office', 'MSWDO · Social welfare · Tulong assistance programs', 3, {
    head_name: 'Ruth R. Sia',
    head_title: 'Municipal Social Welfare and Development Officer',
    five_days: true,
    handles: ['AICS assistance', 'Social Pension', 'Solo Parent ID', 'PWD ID', 'Case assessment'],
  }),
  office('mdrrmo', 'Municipal Disaster Risk Reduction Management Office', 'MDRRMO · Disaster risk reduction and preparedness', 4, {
    head_name: 'Engr. Rommel R. Magbalon',
    head_title: 'Local Disaster Risk Reduction and Management Officer',
    five_days: true,
  }),
  office('mho', 'Municipal Health Office', 'Rural health services and the RHU', 5, {
    head_name: 'Irene Grace G. Calucin',
    head_title: 'Municipal Health Officer',
    five_days: true,
    handles: ['Consultations', 'Immunization', 'Health certificates'],
  }),
  office('treasurer', "Municipal Treasurer's Office", 'Payments, cedula and tax clearances', 6),
];
/** BE-13 (QA-03 L5): the LGU page the names come from (portal Elected officials note; mobile README sources table). */
const SOURCE = 'LGU website (milagrosmasbate.gov.ph/elected-officials)';
/** What the seed said before BE-13: it pointed back at the app's own file. Untouched seeded rows are moved to SOURCE. */
const OLD_SOURCE = 'App directory (discovery_catalog.dart), as listed by the LGU';
const official = (name: string, position: string, kind: OfficialRow['kind'], sort: number): NewRow<OfficialRow> => ({
  name,
  position,
  kind,
  photo_file_id: null,
  term: null,
  source: SOURCE,
  shown: true,
  sort,
});
const OFFICIALS_SEED: NewRow<OfficialRow>[] = [
  official('Hon. Natividad Isabel R. Magbalon', 'Municipal Mayor', 'executive', 0),
  official('Hon. Oscar P. Alba, Jr.', 'Municipal Vice Mayor · Presiding Officer', 'executive', 1),
  ...[
    'Hon. Joseleo Tan',
    'Hon. Larry P. Dorongon',
    'Hon. Leopoldo D. Garra III',
    'Hon. Jemmery B. Madrilejos',
    'Hon. Jenil M. Rosero',
    'Hon. Allen Alba',
    'Hon. Ivan Jose R. Magbalon',
    'Hon. Jose Johnson A. Victoria',
  ].map((n, i) => official(n, 'Sangguniang Bayan Member', 'sb_member', 10 + i)),
  official('Hon. Ruth M. Beluso', 'ABC President (ex officio)', 'ex_officio', 30),
  official('Hon. Irvin Mathew G. Magbalon', 'SK Federation President (ex officio)', 'ex_officio', 31),
];
/** LGU Abiso Publiko, 30 Sep 2026: 4-day week (Mon–Thu 7–6) from 28 Sep 2026; MHO, MSWDO and MDRRMO stay on 5 days (Mon–Fri 8–5). */
const HOURS_SEED: NewRow<OfficeHoursRow>[] = DAYS.flatMap((day, i) => [
  { schedule: 'standard' as const, day, open: i < 4 ? '07:00' : null, close: i < 4 ? '18:00' : null, sort: i },
  { schedule: 'five_day' as const, day, open: i < 5 ? '08:00' : null, close: i < 5 ? '17:00' : null, sort: i },
]);

/** Seeds each directory collection only when empty (staff edits survive restarts); halls fill any missing barangay. */
export async function seedDirectory(store: DataStore) {
  return store.run(async (tx) => {
    const out = { offices: 0, officials: 0, hours: 0, halls: 0, settings: 0 };
    if ((await tx.repo(C.directoryOffices).count()) === 0)
      for (const r of OFFICE_DIRECTORY_SEED) {
        await tx.repo(C.directoryOffices).insert(structuredClone(r));
        out.offices++;
      }
    if ((await tx.repo(C.officials).count()) === 0)
      for (const r of OFFICIALS_SEED) {
        await tx.repo(C.officials).insert(structuredClone(r));
        out.officials++;
      }
    else
      for (const r of await tx.repo(C.officials).all())
        if (r.source === OLD_SOURCE) await tx.repo(C.officials).update(r.id, { source: SOURCE }, r.version);
    if ((await tx.repo(C.officeHours).count()) === 0)
      for (const r of HOURS_SEED) {
        await tx.repo(C.officeHours).insert(structuredClone(r));
        out.hours++;
      }
    const halls = new Set((await tx.repo(C.barangayHalls).all()).map((h) => h.barangay));
    for (const { name } of BARANGAYS) {
      if (halls.has(name)) continue;
      await tx.repo(C.barangayHalls).insert({
        barangay: name,
        hall_name: `Barangay ${name} Hall`,
        address: null,
        captain: null,
        contact: null,
        hours_note: null,
        shown: true,
      });
      out.halls++;
    }
    for (const [key, value] of [
      ['branding', DEFAULT_BRANDING],
      ['retention', {}],
    ] as const) {
      if (!(await tx.repo(C.systemSettings).findOne({ key }))) {
        await tx.repo(C.systemSettings).insert({ key, value: structuredClone(value) });
        out.settings++;
      }
    }
    return out;
  });
}
