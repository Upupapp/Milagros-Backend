import { z } from 'zod';
import { C, type StaffProfileRow, type UserRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { CollectionSpec, RepositoryFactory, Row } from '../../ports/repository.ts';
import type { StaffContext } from './service.ts';

/**
 * Shared rules and read model for the explicit office assignments of command, alert, damage and report access
 * (IG-09, P1-PRE-01). An assignment grants no action; who gets which office is the LGU's decision (Q-01).
 *
 * Writes follow the access-control rules the portal shows (`assertEditable` in admin.ts): never while viewing as
 * someone else, never for the Super Admin (who is never restricted) and never for oneself.
 * Reads need View on Access control › Permissions, the view level of the Grant and Revoke the writes need.
 */
export const officeAccessReadGuard = { tab: 'access', sub: 'Permissions', item: 'Permissions', action: 'View' } as const;

export const OfficeAccessPaging = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().optional(),
});

/** One person's current row: `version` is what the PUT checks as `expected_version`. */
export const OfficeAccessItem = z.object({
  person_id: z.string(),
  office_ids: z.array(z.uuid()),
  version: z.number().int().nonnegative(),
  updated_at: z.string(),
});

/** Current rows, paged; a person with no row has none (send `expected_version: 0`). `offices` is the full catalogue. */
export const officeAccessList = <T extends z.ZodTypeAny>(item: T) =>
  z.object({
    items: z.array(item),
    offices: z.array(z.object({ id: z.uuid(), name: z.string() })),
    next_cursor: z.string().nullable(),
  });

type AccessRow = Row & { person_id: string; office_ids: string[] };

/** A page of current assignment rows plus every office (reference data) so the assigner can name and choose them. */
export async function listOfficeAccess<T extends AccessRow, X extends object>(
  tx: RepositoryFactory,
  spec: CollectionSpec<T>,
  query: { limit: number; cursor?: string | undefined },
  extra: (row: T) => X,
) {
  const page = await tx.repo(spec).list({ limit: query.limit, cursor: query.cursor ?? null });
  const offices = await tx.repo(C.offices).all();
  return {
    items: page.items.map((r) => ({
      person_id: r.person_id,
      office_ids: [...r.office_ids].sort(),
      ...extra(r),
      version: r.version,
      updated_at: r.updated_at,
    })),
    offices: offices.map((o) => ({ id: o.id, name: o.name })).sort((a, b) => a.name.localeCompare(b.name)),
    next_cursor: page.next_cursor,
  };
}

export interface AssignmentTarget {
  profile: StaffProfileRow;
  user: UserRow;
  /** The account is turned off: offices can be taken away, never given. */
  disabled: boolean;
}

/** The staff member an assignment write is for, after the access-control rules. */
export async function assignmentTarget(tx: RepositoryFactory, ctx: StaffContext, personId: string): Promise<AssignmentTarget> {
  if (ctx.viewingAs)
    throw new AppError(403, 'OFFICE_ACCESS_ACTUAL_ACTOR_REQUIRED', 'Return to your own account to change office assignments');
  const profile = await tx.repo(C.staffProfiles).findOne({ person_id: personId });
  const user = profile ? await tx.repo(C.users).get(profile.user_id) : null;
  if (!profile || !user || user.kind !== 'staff') throw new AppError(404, 'NOT_FOUND', 'Registered staff required');
  if (profile.super_admin) throw new AppError(403, 'SUPER_ADMIN_IMMUTABLE', 'The Super Admin sees every office and takes no assignment');
  if (profile.person_id === ctx.actor.id || profile.person_id === ctx.person.id)
    throw new AppError(403, 'SELF_EDIT', 'Nobody changes their own office assignments');
  return { profile, user, disabled: !!user.disabled_at };
}

/**
 * The staff member an evacuation or relief scope write is for. Only the turned-off rule applies here: relief stock and
 * the evacuation receiving and arrival flows need an explicit scope even for the Super Admin, so the Super Admin may
 * still hold one (whether that should change is an owner decision, Q-01).
 */
export async function scopeTarget(tx: RepositoryFactory, profile: StaffProfileRow): Promise<AssignmentTarget> {
  const user = await tx.repo(C.users).get(profile.user_id);
  if (!user || user.kind !== 'staff') throw new AppError(404, 'NOT_FOUND', 'Registered staff required');
  return { profile, user, disabled: !!user.disabled_at };
}

/** Refuses a change that gives a turned-off account anything; taking offices away stays allowed. */
export function assertNoGrantToDisabled(target: AssignmentTarget, gives: boolean) {
  if (target.disabled && gives)
    throw new AppError(409, 'ASSIGNMENT_TARGET_DISABLED', 'A turned-off staff account can only have offices taken away');
}

/** Whether `after` adds an office that `before` did not have. */
export const addsOffice = (before: readonly string[], after: readonly string[]) => after.some((id) => !before.includes(id));
