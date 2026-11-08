import type { FastifyInstance, FastifyRequest } from 'fastify';
import { C, type AuditLogRow } from '../../data/collections.ts';
import type { RepositoryFactory, RowData } from '../../ports/repository.ts';
import { undoOnRerun } from '../../lib/unit-objects.ts';

declare module 'fastify' {
  interface FastifyRequest {
    /** Audit rows appended while handling this request (the one-row-per-staff-write invariant). */
    auditCount?: number;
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
}

/**
 * Appends one audit row inside the caller's unit of work (rolled back with it). The actor is always the person who
 * signed in; while a Super Admin views as someone, that person is recorded in viewing_as_* (ACCESS_MODEL.md).
 */
export async function appendAudit(tx: RepositoryFactory, req: FastifyRequest, entry: AuditEntry): Promise<AuditLogRow> {
  const ctx = req.staffCtx;
  const user = req.auth?.user ?? null;
  const viewing = entry.viewingAs !== undefined
    ? entry.viewingAs
    : ctx?.viewingAs ? { person_id: ctx.viewingAs.person_id, name: ctx.viewingAs.display_name } : null;
  const row: RowData<AuditLogRow> = {
    actor_user_id: user?.id ?? null,
    actor_person_id: ctx?.actor.id ?? user?.person_id ?? null,
    actor_name: ctx?.actor.name ?? user?.display_name ?? 'system',
    viewing_as_person_id: viewing?.person_id ?? null,
    viewing_as_name: viewing?.name ?? null,
    action: entry.action,
    entity: entry.entity,
    entity_id: entry.entity_id,
    before: entry.before === undefined ? null : structuredClone(entry.before),
    after: entry.after === undefined ? null : structuredClone(entry.after),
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

const WRITE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** True for routes whose successful writes must leave exactly one audit row. */
function isAuditedStaffWrite(method: string, url: string, prefix: string): boolean {
  return WRITE.has(method) && url.startsWith(`${prefix}/staff/`);
}

/**
 * Invariant: every successful staff write leaves exactly one audit row (none for a no-change edit, see no-change.ts). Outside production a violation turns the
 * response into 500 AUDIT_INVARIANT so a route that forgets (or double-writes) fails its own tests; in production it
 * is logged. Read-only staff routes and citizen routes are not audited.
 */
export function registerAuditInvariant(app: FastifyInstance, prefix: string): void {
  app.addHook('onSend', async (req, reply, payload) => {
    const path = req.routeOptions.url ?? req.url;
    if (!isAuditedStaffWrite(req.method, path, prefix)) return payload;
    if (reply.statusCode >= 300) return payload;
    const n = req.auditCount ?? 0;
    if (n === 1) return payload;
    // v1.1.2: an edit that changed nothing (markNoChange in no-change.ts) leaves no row.
    if (n === 0 && req.auditNoChange) return payload;
    req.log.error({ route: path, auditRows: n }, 'staff write did not leave exactly one audit row');
    if (app.config.NODE_ENV === 'production') return payload;
    reply.code(500).header('content-type', 'application/json; charset=utf-8');
    return JSON.stringify({ error: { code: 'AUDIT_INVARIANT', message: `Staff write left ${n} audit rows (expected 1)`, details: { route: path } } });
  });
}
