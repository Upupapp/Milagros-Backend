import type { FastifyRequest } from 'fastify';
import type { VersionConflictError } from '../ports/repository.ts';

/**
 * The public word for a record named in a version conflict, by the name its check or its collection gives it. Only the
 * records a request can send several versions of, or that a page shows beside others; anything else has no word, so an
 * internal record (a lock, a counter) is never named.
 */
const TYPES: Record<string, string> = {
  command_cases: 'incident',
  command_resources: 'resource',
  command_handoffs: 'handoff',
  alert_advisory: 'advisory',
  alert_advisories: 'advisory',
  alert_followup: 'advisory_followup',
  alert_followups: 'advisory_followup',
  damage_event: 'disaster',
  damage_assessments: 'damage_report',
  evacuation_families: 'evacuation_family',
  evacuation_drafts: 'evacuation_draft',
  relief_intake: 'relief_request',
  relief_intakes: 'relief_request',
  relief_cycle: 'relief_operation',
  relief_cycles: 'relief_operation',
  relief_lot: 'stock_batch',
  relief_lots: 'stock_batch',
};

/** Whether the request itself names this id: in its address, its query, or anywhere in its JSON body (keys too). */
function names(req: Pick<FastifyRequest, 'params' | 'query' | 'body'>, id: string): boolean {
  try {
    return [req.params, req.query, req.body].some((part) => part != null && JSON.stringify(part).includes(JSON.stringify(id)));
  } catch {
    return false; // a body that is not plain JSON (a file upload)
  }
}

/**
 * `details` of a 409 VERSION_CONFLICT: the two versions, and which record changed (portal batch, 25 Dec 2026: a dispatch
 * sends a version for the incident and for every unit, and the refusal said only that "the record" changed). It tells
 * the person nothing new: the id is given only when their request named it, and the name only when the code that checked
 * the version had already checked that they may see the record.
 */
export function conflictDetails(err: VersionConflictError, req: Pick<FastifyRequest, 'params' | 'query' | 'body'>) {
  const type = TYPES[err.collection],
    record = {
      ...(type ? { type } : {}),
      ...(names(req, err.id) ? { id: err.id } : {}),
      ...(err.recordName ? { name: err.recordName } : {}),
    };
  return { expected: err.expected, actual: err.actual, ...(Object.keys(record).length ? { record } : {}) };
}
