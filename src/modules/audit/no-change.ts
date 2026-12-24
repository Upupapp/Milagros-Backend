import { isDeepStrictEqual } from 'node:util';
import type { FastifyRequest } from 'fastify';
import { type Patch, type Repository, type RepositoryFactory, type Row, VersionConflictError } from '../../ports/repository.ts';
import { undoOnRerun } from '../../lib/unit-objects.ts';
import { appendAudit } from './audit.ts';

declare module 'fastify' {
  interface FastifyRequest {
    /** v1.1.2: this staff write changed nothing, so it leaves no audit row (the invariant allows zero). */
    auditNoChange?: boolean;
  }
}

/**
 * v1.1.2 no-op rule for staff edits. A PATCH or PUT whose body changes nothing (empty body, or every value already
 * stored) answers 200 with the current record, without bumping `version` and without an audit row.
 * `expected_version` is still checked first, so a stale edit is a 409 even when it would change nothing.
 */
export function markNoChange(req: FastifyRequest): void {
  const before = req.auditNoChange;
  req.auditNoChange = true;
  undoOnRerun(() => {
    req.auditNoChange = before;
  });
}

/** The entries of `patch` that differ from `row` (deep comparison; `undefined` values are ignored). */
export function changedOnly<T extends object>(row: T, patch: Partial<T>): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(patch) as [keyof T & string, unknown][]) {
    if (v === undefined) continue;
    if (!isDeepStrictEqual((row as Record<string, unknown>)[k], v)) (out as Record<string, unknown>)[k] = v;
  }
  return out;
}

/**
 * Throws 409 VERSION_CONFLICT when the caller sent a version (0 included) that is not the stored one. `name` goes out in
 * the refusal (`details.record.name`), so give it only after checking that the person may see the record.
 */
export function assertVersion(
  entity: string,
  row: { id: string; version: number },
  expected: number | undefined | null,
  name?: string,
): void {
  if (expected !== undefined && expected !== null && expected !== row.version)
    throw new VersionConflictError(entity, row.id, expected, row.version, name);
}

interface SaveChangeOptions<T extends Row> {
  /** The version the caller last read (checked even when nothing changes). */
  expectedVersion?: number | undefined;
  /** Written only along with a real change (edited_by, updated_by, is_sample = false, …). */
  meta?: Partial<T> | undefined;
  /** The audit row for a real change. */
  audit: (saved: T, changed: Partial<T>) => Parameters<typeof appendAudit>[2];
}

/**
 * Applies `patch` to `row` only if it changes something: then the row is updated (version guard on the row read in
 * this unit of work) and one audit row is written. Otherwise the request is marked as a no-op and `row` is returned.
 */
export async function saveChange<T extends Row>(
  tx: RepositoryFactory,
  req: FastifyRequest,
  repo: Repository<T>,
  row: T,
  patch: Partial<T>,
  opts: SaveChangeOptions<T>,
): Promise<{ saved: T; changed: boolean }> {
  assertVersion('record', row, opts.expectedVersion);
  const diff = changedOnly(row, patch);
  if (!Object.keys(diff).length) {
    markNoChange(req);
    return { saved: row, changed: false };
  }
  const saved = await repo.update(row.id, { ...diff, ...(opts.meta ?? {}) } as Patch<T>, row.version);
  await appendAudit(tx, req, opts.audit(saved, diff));
  return { saved, changed: true };
}
