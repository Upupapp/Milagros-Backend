import type { FastifyRequest } from 'fastify';
import { C, type CommandCaseRow, type IncidentRow, type IncidentStatus } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { foldText, hasWords } from '../../lib/fold-text.ts';
import { manilaDate, manilaDays } from '../../lib/time.ts';
import { keysetPageDesc, byKeyDesc } from '../../lib/pagination.ts';
import type { Person } from '../access/engine.ts';
import { canOpenSub, canOpenTab } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import { assertInScope, requireStaff, scopeIn } from '../access/service.ts';
import { viewableFilters } from '../command/access.ts';
import { reviewedNoTeam } from '../command/work.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { tooManyRecords } from '../../lib/row-limits.ts';

/**
 * Sakuna v2 §2: one read-only register over both incident stores, each under its own permission and scope.
 * - command: every Command & response case (resident app, staff intake, adopted legacy, imported past reports), with the same office, event and
 *   barangay filters as GET /staff/command-incidents (viewableFilters). Its received time is the mirrored `incidents`
 *   row's created_at, which for an adopted legacy case is the original report, not the adoption.
 * - legacy: unadopted rows of `incidents` (command_managed not true), under Incident reports, as GET /staff/incidents.
 * Nothing is written; workflows stay on their own endpoints.
 */

/** Rows one source may contribute before the request has to be narrowed; never truncated. */
const REGISTER_LIMIT = 5000;
export const COMMAND_TYPES = ['sos', 'rescue', 'flood', 'fire', 'landslide', 'medical', 'road', 'other'] as const;
export const COMMAND_PHASES = ['received', 'validated', 'dispatched', 'responding', 'closure_review', 'closed', 'legacy_closed'] as const;
export const LEGACY_STATUSES = ['New', 'Acknowledged', 'Closed'] as const;
/** `open_only` (Sakuna review, 23 Dec 2026): the steps and older statuses of a report that is not closed. */
const OPEN_PHASES = COMMAND_PHASES.filter((p) => p !== 'closed' && p !== 'legacy_closed');
const OPEN_STATUSES = LEGACY_STATUSES.filter((s) => s !== 'Closed');
export const SOURCES = ['resident', 'staff', 'legacy', 'imported'] as const;
export type RegisterSource = (typeof SOURCES)[number];
/** `imported`: a past report brought in from a file (Sakuna history imports, Kim, 20 Nov 2026); the portal labels it "Imported". */
export type Channel = 'resident_app' | 'staff_intake' | 'legacy_resident' | 'legacy_adopted' | 'imported';

export interface RegisterFilters {
  from?: string | undefined;
  to?: string | undefined;
  source?: RegisterSource | undefined;
  phase?: (typeof COMMAND_PHASES)[number] | undefined;
  legacy_status?: IncidentStatus | undefined;
  open_only?: 'true' | undefined;
  type?: string | undefined;
  barangay_id?: string | undefined;
  event_id?: string | undefined;
  q?: string | undefined;
}

export interface RegisterItem {
  kind: 'command' | 'legacy';
  id: string;
  ref: string;
  title: string;
  type: string;
  barangay_id: string | null;
  barangay: string;
  location: { description: string | null; lat: number | null; lng: number | null; mode: string | null };
  reported_urgency: string | null;
  reviewed_severity: string | null;
  phase: string | null;
  /** The review's decision on a command case (validate, needs_information, duplicate, not_actionable); null before one. */
  decision: NonNullable<CommandCaseRow['triage']>['decision'] | null;
  legacy_status: IncidentStatus | null;
  resolution: string | null;
  source: { channel: Channel; staff_channel: string | null };
  reporter_name: string | null;
  evidence_count: number;
  event_id: string | null;
  received_at: string;
  adopted_at: string | null;
  updated_at: string;
  version: number;
  open: { route: string };
}

export interface SourceBlock<T> {
  status: 'available' | 'partial' | 'denied' | 'unavailable';
  reasons: string[];
  complete: boolean;
  checked_at: string;
  data: T | null;
}

/** Who may read each store (the existing pages' gates). */
export function canCommand(person: Person) {
  return canOpenTab(person, 'sakuna') && canOpenSub(person, 'sakuna', subSlug('Command & response'));
}
export function canLegacy(person: Person) {
  return canOpenTab(person, 'sakuna') && canOpenSub(person, 'sakuna', subSlug('Incident reports'));
}

function checkDates(from?: string, to?: string, maxDays?: number) {
  if (from && to && from > to) throw new AppError(400, 'VALIDATION_FAILED', '`from` is after `to`', { field: 'from' });
  if (maxDays && from && to && (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1 > maxDays) {
    throw new AppError(400, 'VALIDATION_FAILED', `Choose a range of at most ${maxDays} days`, { field: 'to' });
  }
}

export const channelOf = (r: Pick<CommandCaseRow, 'intake_source'>): { channel: Channel; staff_channel: string | null } =>
  r.intake_source === 'citizen'
    ? { channel: 'resident_app', staff_channel: null }
    : r.intake_source.startsWith('legacy:')
      ? { channel: 'legacy_adopted', staff_channel: null }
      : r.intake_source.startsWith('import:')
        ? { channel: 'imported', staff_channel: null }
        : { channel: 'staff_intake', staff_channel: r.intake_source };
/** The register's `source` filter on a command case's channel. */
export const sourceMatches = (source: RegisterSource | undefined, ch: Channel) =>
  !source || ch === ({ resident: 'resident_app', staff: 'staff_intake', legacy: 'legacy_adopted', imported: 'imported' } as const)[source];

function commandItem(r: CommandCaseRow, receivedAt: string): RegisterItem {
  const a = r.assessment;
  return {
    kind: 'command',
    id: r.id,
    ref: r.ref,
    title: a.title,
    type: a.type,
    barangay_id: r.barangay_id,
    barangay: r.barangay,
    location: { description: a.location.description, lat: a.location.lat, lng: a.location.lng, mode: a.location.mode },
    reported_urgency: a.reported_urgency,
    reviewed_severity: r.triage?.severity ?? null,
    phase: r.phase,
    decision: r.triage?.decision ?? null,
    legacy_status: null,
    resolution: r.phase === 'closed' ? (r.closure?.outcome ?? null) : null,
    source: channelOf(r),
    reporter_name: r.reporter,
    evidence_count: r.retained_evidence_ids.length,
    event_id: r.event_id,
    received_at: receivedAt,
    adopted_at: r.legacy_origin ? r.created_at : null,
    updated_at: r.updated_at,
    version: r.version,
    open: { route: `/sakuna/command-and-response/incident/${r.id}` },
  };
}

function legacyItem(r: IncidentRow, barangayId: string | null): RegisterItem {
  return {
    kind: 'legacy',
    id: r.id,
    ref: r.ref,
    title: r.title,
    type: r.type_key,
    barangay_id: barangayId,
    barangay: r.barangay,
    location: { description: r.sitio, lat: r.lat, lng: r.lng, mode: null },
    reported_urgency: r.severity,
    reviewed_severity: null,
    phase: null,
    decision: null,
    legacy_status: r.status,
    resolution: null,
    source:
      r.source === 'Staff intake' ? { channel: 'staff_intake', staff_channel: null } : { channel: 'legacy_resident', staff_channel: null },
    reporter_name: r.reporter_name,
    evidence_count: r.photo_file_id ? 1 : 0,
    event_id: null,
    received_at: r.created_at,
    adopted_at: null,
    updated_at: r.updated_at,
    version: r.version,
    open: { route: `/sakuna/incident-reports/${r.id}` },
  };
}

function matchesText(item: RegisterItem, q: string | undefined) {
  if (!q) return true;
  const n = foldText(q);
  // What happened and where are found as typed; the person who reported it by any of their names, in any order.
  return [item.ref, item.title, item.location.description ?? ''].some((v) => foldText(v).includes(n)) || hasWords(item.reporter_name, q);
}

const tooMany = (source: string) => {
  const e = tooManyRecords(REGISTER_LIMIT, `${source} reports`, {
    legacy: { code: 'REGISTER_LOCAL_LIMIT', status: 409 },
    message: `More than ${REGISTER_LIMIT} ${source} reports match; narrow the date range or filters`,
  });
  // The register's details always named the source; kept for the Admin Portal.
  return new AppError(e.statusCode, e.code, e.message, { source, max: REGISTER_LIMIT, what: `${source} reports` });
};

/**
 * Command cases for the filters with their received times, or null when a filter rules the whole store out.
 * The mirror row carries the original receipt time for every case (adopted ones included), so the date range is pushed
 * down there; the case query then applies the command scope, office and event filters (viewableFilters).
 */
export async function loadCommand(
  tx: RepositoryFactory,
  person: Person,
  f: RegisterFilters,
  barangay: string | undefined,
  limit = REGISTER_LIMIT,
) {
  if (f.legacy_status) return null;
  const filters = await viewableFilters(person, tx);
  if (!filters) throw new AppError(403, 'NO_ACCESS', 'No access to Command & response');
  // View with no command office assignment can read nothing: say so (denied), never an empty "available" list.
  if (filters.office_id && filters.office_id.length === 0)
    throw new AppError(403, 'COMMAND_OFFICE_UNASSIGNED', 'No Command & response office is assigned to you');
  // Only id and created_at are read from the mirror rows: their copies of the reporter's mobile and description are
  // never projected here (Q-17).
  const mirrors = await tx.repo(C.incidents).project(
    {
      in: { command_managed: [true], ...scopeIn<IncidentRow>(person, 'sakuna'), ...(barangay ? { barangay: [barangay] } : {}) },
      range: { field: 'created_at', ...manilaDays(f.from, f.to) },
      limit: limit + 1,
    },
    ['id', 'created_at'],
  );
  if (mirrors.length > limit) throw tooMany('command');
  const received = new Map(mirrors.map((m) => [m.id, m.created_at]));
  const where: Partial<CommandCaseRow> = {};
  if (f.phase) where.phase = f.phase;
  if (f.event_id) where.event_id = f.event_id === 'none' ? null : f.event_id;
  const open = f.open_only ? { phase: [...OPEN_PHASES] } : {};
  const cases = (
    mirrors.length ? await tx.repo(C.commandCases).find({ in: { ...filters, ...open, id: [...received.keys()] }, where }) : []
  ).filter((c) => (!f.type || c.assessment.type === f.type) && sourceMatches(f.source, channelOf(c).channel));
  return { cases, received };
}

/** Unadopted legacy reports for the filters, or null when a filter rules the store out. */
export async function loadLegacy(
  tx: RepositoryFactory,
  person: Person,
  f: RegisterFilters,
  barangay: string | undefined,
  limit = REGISTER_LIMIT,
) {
  if (f.phase || (f.event_id && f.event_id !== 'none') || f.source === 'resident' || f.source === 'staff' || f.source === 'imported')
    return null;
  const rows = await tx.repo(C.incidents).find({
    in: {
      command_managed: [false, undefined],
      ...scopeIn<IncidentRow>(person, 'sakuna'),
      ...(barangay ? { barangay: [barangay] } : {}),
      ...(f.open_only ? { status: [...OPEN_STATUSES] } : {}),
    },
    where: { ...(f.legacy_status ? { status: f.legacy_status } : {}), ...(f.type ? { type_key: f.type } : {}) },
    range: { field: 'created_at', ...manilaDays(f.from, f.to) },
    limit: limit + 1,
  });
  if (rows.length > limit) throw tooMany('legacy');
  return rows;
}

/** The received reports already reviewed as a duplicate or not actionable, by decision: beside `by_phase`, not in it. */
export const receivedDecided = (rows: Parameters<typeof reviewedNoTeam>[0][]) => {
  const of = (decision: string) => rows.filter((r) => reviewedNoTeam(r) && r.triage?.decision === decision).length;
  return { duplicate: of('duplicate'), not_actionable: of('not_actionable') };
};

async function commandRows(tx: RepositoryFactory, person: Person, f: RegisterFilters, barangay: string | undefined) {
  const got = await loadCommand(tx, person, f, barangay);
  return got && got.cases.map((c) => commandItem(c, got.received.get(c.id)!));
}

async function legacyRows(tx: RepositoryFactory, person: Person, f: RegisterFilters, barangay: string | undefined) {
  const rows = await loadLegacy(tx, person, f, barangay);
  if (!rows) return null;
  const names = [...new Set(rows.map((r) => r.barangay))];
  const ids = new Map((names.length ? await tx.repo(C.barangays).find({ in: { name: names } }) : []).map((b) => [b.name, b.id]));
  return rows.map((r) => legacyItem(r, ids.get(r.barangay) ?? null));
}

/** The barangay a `barangay_id` filter names, after checking it exists and is in the caller's Sakuna scope. */
export async function filterBarangay(tx: RepositoryFactory, person: Person, id: string | undefined) {
  if (!id) return undefined;
  const b = await tx.repo(C.barangays).get(id);
  if (!b) throw new AppError(400, 'VALIDATION_FAILED', `Unknown barangay "${id}"`, { field: 'barangay_id' });
  assertInScope(person, 'sakuna', b.name);
  return b.name;
}

export function checkType(type: string | undefined) {
  if (type && !(COMMAND_TYPES as readonly string[]).includes(type))
    throw new AppError(400, 'VALIDATION_FAILED', `Unknown incident type "${type}"`, { field: 'type' });
}

/** Days the register covers when the request names no range (the page stays usable however many rows exist). */
const REGISTER_DEFAULT_DAYS = 90;
/** The requested range; with no `from` and no `to`, the last 90 Manila days ending today. One open end stays open. */
function registerRange(req: FastifyRequest, f: RegisterFilters): { from: string | null; to: string | null; defaulted: boolean } {
  if (f.from || f.to) return { from: f.from ?? null, to: f.to ?? null, defaulted: false };
  // Sakuna step 6: a chosen disaster lists all its reports, whenever they came in (a past disaster is older than 90 days).
  if (f.event_id && f.event_id !== 'none') return { from: null, to: null, defaulted: false };
  const to = manilaDate(req.server.deps.clock.now());
  return {
    from: new Date(Date.parse(`${to}T00:00:00Z`) - (REGISTER_DEFAULT_DAYS - 1) * 86_400_000).toISOString().slice(0, 10),
    to,
    defaulted: true,
  };
}

type Matched = { matched: number; excluded_by_filter: boolean };
/**
 * Every register row the caller may open for the filters, newest first, plus a block per store. 403 NO_ACCESS when the
 * caller can read neither store. A store the caller cannot read, including Command & response View without an office
 * assignment, is `denied` with the reason (never an empty "available" list).
 */
export async function registerRows(req: FastifyRequest, f: RegisterFilters) {
  const { person } = await requireStaff(req);
  checkDates(f.from, f.to);
  const command = canCommand(person),
    legacy = canLegacy(person);
  if (!command && !legacy) throw new AppError(403, 'NO_ACCESS', 'No access to Incident reports or Command & response');
  checkType(f.type);
  const { store, clock } = req.server.deps;
  const at = clock.now().toISOString();
  const barangay = await filterBarangay(store, person, f.barangay_id);
  const range = registerRange(req, f);
  const g: RegisterFilters = { ...f, from: range.from ?? undefined, to: range.to ?? undefined };
  const read = async (
    allowed: boolean,
    load: () => Promise<RegisterItem[] | null>,
  ): Promise<{ items: RegisterItem[] | null; block: SourceBlock<Matched> }> => {
    const denied = (code: string) => ({
      items: null,
      block: { status: 'denied' as const, reasons: [code], complete: false, checked_at: at, data: null },
    });
    if (!allowed) return denied('NO_ACCESS');
    try {
      const items = await load();
      return {
        items,
        block: {
          status: 'available',
          reasons: [],
          complete: true,
          checked_at: at,
          data: { matched: 0, excluded_by_filter: items === null },
        },
      };
    } catch (e) {
      if (e instanceof AppError && e.statusCode === 403 && e.code !== 'OUT_OF_SCOPE') return denied(e.code);
      throw e;
    }
  };
  const c = await read(command, () => commandRows(store, person, g, barangay));
  const l = await read(legacy, () => legacyRows(store, person, g, barangay));
  const rows = [...(c.items ?? []), ...(l.items ?? [])].filter((i) => matchesText(i, f.q)).sort(byKeyDesc((i) => i.received_at));
  for (const [kind, x] of [
    ['command', c],
    ['legacy', l],
  ] as const)
    if (x.block.data) x.block.data.matched = rows.filter((r) => r.kind === kind).length;
  return { rows, range, sources: { command: c.block, legacy: l.block } };
}

export async function listRegister(req: FastifyRequest, q: RegisterFilters & { limit?: number | undefined; cursor?: string | undefined }) {
  const { rows, range, sources } = await registerRows(req, q);
  const page = keysetPageDesc(rows, (i) => i.received_at, q.cursor, q.limit ?? 25, 'error');
  return { items: page.items, next_cursor: page.next_cursor, range, sources };
}

export async function registerCounts(req: FastifyRequest, q: RegisterFilters) {
  const { rows, range, sources } = await registerRows(req, q);
  const tally = (list: RegisterItem[], key: (i: RegisterItem) => string) =>
    list.reduce<Record<string, number>>((o, i) => {
      const k = key(i);
      o[k] = (o[k] ?? 0) + 1;
      return o;
    }, {});
  const cmd = rows.filter((r) => r.kind === 'command'),
    reviewed = cmd.map((r) => ({ phase: r.phase as CommandCaseRow['phase'], triage: r.decision && { decision: r.decision } })),
    old = rows.filter((r) => r.kind === 'legacy');
  return {
    range,
    sources: {
      command: {
        ...sources.command,
        data: sources.command.data && {
          total: cmd.length,
          by_phase: tally(
            cmd.filter((_, i) => !reviewedNoTeam(reviewed[i]!)),
            (i) => i.phase!,
          ),
          received_decided: receivedDecided(reviewed),
          by_source: tally(cmd, (i) => i.source.channel),
        },
      },
      legacy: { ...sources.legacy, data: sources.legacy.data && { total: old.length, by_status: tally(old, (i) => i.legacy_status!) } },
    },
  };
}
