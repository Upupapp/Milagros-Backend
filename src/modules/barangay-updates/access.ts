/**
 * Sakuna step 7 (Kim, 20 Nov 2026): who may read, send and decide barangay updates, and who may open their proof files.
 * Kept apart from the routes so the files module can check proof access without importing a routes file.
 */
import type { FastifyRequest } from 'fastify';
import { C, type BarangayUpdateKind, type BarangayUpdateRow, type FileRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { can, canOpenSub, inScope } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import type { Person } from '../access/portal/types.ts';
import { assertCan, assertInScope, assertSub, requireStaff } from '../access/service.ts';
import type { Waits } from '../next-person/people.ts';

export const TAB = 'residents';
/** The Residents sub function (and, as Residents has no item list, the grant item). */
export const SUB = 'Barangay updates';
export const SUBMIT = 'Submit barangay updates';
const APPROVE_VITAL = 'Approve births and deaths';
const APPROVE_MOVES = 'Approve moves';
export const guard = { tab: TAB, sub: SUB, item: SUB, action: 'View' } as const;

/** The action that decides an update of this kind: births and deaths need one action, moves another. The Civil Registrar holds both. */
export const decidingAction = (kind: BarangayUpdateKind) => (kind === 'born' || kind === 'died' ? APPROVE_VITAL : APPROVE_MOVES);
export const canSubmit = (p: Person) => can(p, TAB, SUB, SUBMIT);
export const canDecideKind = (p: Person, kind: BarangayUpdateKind) => can(p, TAB, SUB, decidingAction(kind));
/** Who approves or rejects this update: whoever decides its kind in that barangay, never the one who sent it. */
export const updateWaits = (row: BarangayUpdateRow): Waits => ({
  waiting: row.status === 'Pending Review',
  needs: { item: SUB, action: decidingAction(row.kind) },
  may: (p) => canOpenSub(p, TAB, subSlug(SUB)) && can(p, TAB, SUB, 'View') && canDecideKind(p, row.kind) && inScope(p, TAB, row.barangay),
  did: (m) => m.user_id === row.actor_user_id,
});

/** The update, for someone who may open Barangay updates and whose barangays include it. */
export async function readable(
  req: FastifyRequest,
  tx: RepositoryFactory,
  id: string,
): Promise<{ ctx: Awaited<ReturnType<typeof requireStaff>>; row: BarangayUpdateRow }> {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, TAB, SUB);
  assertCan(ctx.person, TAB, SUB, 'View');
  const row = await tx.repo(C.barangayUpdates).get(id);
  if (!row) throw new AppError(404, 'NOT_FOUND', 'This barangay update can’t be found');
  assertInScope(ctx.person, TAB, row.barangay);
  return { ctx, row };
}

/**
 * Proof files open only through their update: once attached, whoever may read the update; before that, only the staff
 * member who uploaded it, while they may still send updates.
 */
export async function assertProofAccess(req: FastifyRequest, file: FileRow): Promise<void> {
  if (file.deleted_at) throw new AppError(404, 'NOT_FOUND', 'File not found');
  if (file.attached_to?.entity === 'barangay_update') {
    await readable(req, req.server.deps.store, file.attached_to.entity_id);
    return;
  }
  const ctx = await requireStaff(req);
  if (file.owner_user_id !== ctx.user.id || !canSubmit(ctx.person)) throw new AppError(403, 'FILE_FORBIDDEN', 'You cannot open this file');
}
