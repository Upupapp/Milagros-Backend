import { isDeepStrictEqual } from 'node:util';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { C, type AuditLogRow } from '../../data/collections.ts';
import type { RepositoryFactory, RowData } from '../../ports/repository.ts';
import { undoOnRerun } from '../../lib/unit-objects.ts';
import { minimise } from './policy.ts';

declare module 'fastify' {
  interface FastifyRequest {
    /** Audit rows appended while handling this request (the one-row-per-staff-write invariant). */
    auditCount?: number;
    /**
     * Set by a batch route whose rows are separate audited units (POST /staff/centre-imports/{id}/rows): the audit rows
     * its units left, each exactly one or none for a replay. The invariant then expects this many instead of one. Also
     * raised by `allowAuditRows`.
     */
    auditUnits?: number;
  }
}

interface AuditEntry {
  action: string;
  entity: string;
  entity_id: string | null;
  before?: unknown;
  after?: unknown;
  /** Overrides the viewing-as person (POST /staff/view-as names its target before any header is sent). */
  viewingAs?: { person_id: string; name: string } | null;
  /**
   * Item 16: a resident acting in the app (or just registered). The row names them by user id only, never by their
   * name (actor_name is "Resident").
   */
  resident?: { user_id: string | null };
}

/** actor_name of a resident's own audit row: the user id identifies them, the name is not copied into the audit. */
const RESIDENT_ACTOR = 'Resident';

const isPlain = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
/** A row's own bookkeeping, different after every save. */
const NOT_A_FIELD: ReadonlySet<string> = new Set(['id', 'version', 'created_at', 'updated_at']);

/** Which fields differ, by name. A household's facts are together under `info`: there the names inside it. */
function changedFields(before: unknown, after: unknown): string[] | null {
  if (!isPlain(after)) return null;
  // A handler that worked it out itself says so in `changed`; for a resident's own change there are the names they sent.
  const told = after['changed'] ?? (isPlain(before) ? undefined : after['fields']);
  if (Array.isArray(told) && told.length && told.every((f) => typeof f === 'string')) return told;
  if (!isPlain(before)) return null;
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((k) => !NOT_A_FIELD.has(k) && !isDeepStrictEqual(before[k] ?? null, after[k] ?? null))
    .flatMap((k) => (k === 'info' && isPlain(before[k]) && isPlain(after[k]) ? (changedFields(before[k], after[k]) ?? []) : [k]));
}

/** A row for what the system did by itself (26 Dec 2026): nobody signed in, no request. One per run, none when it did nothing. */
export async function appendSystemAudit(
  tx: RepositoryFactory,
  entry: Required<Pick<AuditEntry, 'action' | 'entity' | 'entity_id' | 'after'>>,
): Promise<void> {
  await tx.repo(C.auditLog).insert({
    actor_user_id: null,
    actor_person_id: null,
    actor_name: 'system',
    actor_role: null,
    viewing_as_person_id: null,
    viewing_as_name: null,
    action: entry.action,
    entity: entry.entity,
    entity_id: entry.entity_id,
    before: null,
    after: minimise(entry.entity, entry.after),
    changed: null,
    request_id: null,
    ip: null,
  });
}

/**
 * Appends one audit row inside the caller's unit of work (rolled back with it). The actor is always the person who
 * signed in; while a Super Admin views as someone, that person is recorded in viewing_as_* (ACCESS_MODEL.md).
 * Item 16 (RA 10173): before/after keep field names, ids and statuses but personal values are withheld (policy.ts
 * `minimise`), and a resident actor is recorded by user id with actor_name "Resident". One insert, no read.
 */
export async function appendAudit(tx: RepositoryFactory, req: FastifyRequest, entry: AuditEntry): Promise<AuditLogRow> {
  const ctx = req.staffCtx;
  const user = req.auth?.user ?? null;
  const viewing =
    entry.viewingAs !== undefined
      ? entry.viewingAs
      : ctx?.viewingAs
        ? { person_id: ctx.viewingAs.person_id, name: ctx.viewingAs.display_name }
        : null;
  const resident = entry.resident ?? (!ctx && user?.kind === 'citizen' ? { user_id: user.id } : null);
  const before: unknown = structuredClone(entry.before),
    after: unknown = structuredClone(entry.after);
  const row: RowData<AuditLogRow> = {
    actor_user_id: resident ? resident.user_id : (user?.id ?? null),
    actor_person_id: resident ? null : (ctx?.actor.id ?? user?.person_id ?? null),
    actor_name: resident ? RESIDENT_ACTOR : (ctx?.actor.name ?? user?.display_name ?? 'system'),
    // The role the signed-in staff person holds now, i.e. at the time of this action (null outside a staff context).
    actor_role: resident ? null : (ctx?.actor.role ?? null),
    viewing_as_person_id: viewing?.person_id ?? null,
    viewing_as_name: viewing?.name ?? null,
    action: entry.action,
    entity: entry.entity,
    entity_id: entry.entity_id,
    before: before === undefined ? null : minimise(entry.entity, before),
    after: after === undefined ? null : minimise(entry.entity, after),
    changed: changedFields(before, after),
    request_id: req.id,
    ip: req.ip ?? null,
  };
  const saved = await tx.repo(C.auditLog).insert(row);
  req.auditCount = (req.auditCount ?? 0) + 1;
  undoOnRerun(() => {
    req.auditCount = (req.auditCount ?? 1) - 1;
  });
  return saved;
}

/**
 * A staff write that rightly changes `n` other records as well, each with an audit row of its own (someone's account is
 * turned off: the requests in their name go back to the list). The invariant then expects that many more.
 */
export function allowAuditRows(req: FastifyRequest, n: number): void {
  req.auditUnits = (req.auditUnits ?? 1) + n;
  undoOnRerun(() => {
    req.auditUnits = (req.auditUnits ?? 1) - n;
  });
}

const WRITE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** True for routes whose successful writes must leave exactly one audit row. */
function isAuditedStaffWrite(method: string, url: string, prefix: string): boolean {
  return WRITE.has(method) && url.startsWith(`${prefix}/staff/`);
}

/**
 * Invariant: every successful staff write leaves exactly one audit row (none for a no-change edit, see no-change.ts). Outside production a violation turns the
 * response into 500 AUDIT_INVARIANT so a route that forgets (or double-writes) fails its own tests; in production it
 * is logged. Staff reads of personal data and residents' own writes are audited by personal.ts (item 16).
 */
export function registerAuditInvariant(app: FastifyInstance, prefix: string): void {
  app.addHook('onSend', async (req, reply, payload) => {
    const path = req.routeOptions.url ?? req.url;
    if (!isAuditedStaffWrite(req.method, path, prefix)) return payload;
    if (reply.statusCode >= 300) return payload;
    const n = req.auditCount ?? 0;
    if (req.auditUnits === undefined ? n === 1 : n === req.auditUnits) return payload;
    // v1.1.2: an edit that changed nothing (markNoChange in no-change.ts) leaves no row.
    if (n === 0 && req.auditNoChange) return payload;
    req.log.error({ route: path, auditRows: n }, 'staff write did not leave exactly one audit row');
    if (app.config.NODE_ENV === 'production') return payload;
    reply.code(500).header('content-type', 'application/json; charset=utf-8');
    return JSON.stringify({
      error: { code: 'AUDIT_INVARIANT', message: `Staff write left ${n} audit rows (expected 1)`, details: { route: path } },
    });
  });
}
