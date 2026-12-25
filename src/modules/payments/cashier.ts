import type { RequestRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { Person } from '../access/engine.ts';
import { assertInScope } from '../access/service.ts';
import { roleByKey } from '../access/portal/roles.ts';

/**
 * v1.1.6: the cashier function (COA). Taking money at the counter, issuing the official receipt for it, and giving
 * money back (refunds) belong to the Treasurer's offices only, plus the Super Admin. Reconciliation stays with
 * Reconcile (Treasurer and Accountant: checking the books is not collecting), and Tulong payouts stay with MSWDO
 * (spec: a Tulong step, `docs/backend-sprint-plan.md:71`, `:203`, `:308`).
 *
 * The roles are the vendored core/roles.ts keys (`treasurer` and `barangay-treasurer`, and the `-staff` role the
 * municipal office gets); a person counts by the role last applied to them (`staff_profiles.role_key`). Per-person
 * grants cannot add this capability, and adjusting a Treasurer's tabs does not remove it.
 */
export const CASHIER_ROLE_KEYS = ['treasurer', 'treasurer-staff', 'barangay-treasurer'] as const;

export function isCashier(p: Person): boolean {
  return p.superAdmin || (CASHIER_ROLE_KEYS as readonly string[]).includes(p.roleKey ?? '');
}

/**
 * Throws unless the person may take this request's money at the counter:
 * - 403 `CASHIER_ROLE_REQUIRED` for anyone but the Super Admin and the Treasurer roles;
 * - 403 `WRONG_LEVEL` for a Barangay Treasurer on a service the municipal office handles (paid at the municipal
 *   Treasurer's Office), same rule as the request workflow;
 * - 403 `OUT_OF_SCOPE` outside the person's barangays (Payments tab scope).
 */
export function assertCashierFor(p: Person, r: Pick<RequestRow, 'handled_by' | 'barangay'>): void {
  if (p.superAdmin) return;
  if (!isCashier(p)) {
    throw new AppError(
      403,
      'CASHIER_ROLE_REQUIRED',
      "Only the Municipal Treasurer's Office (or a Barangay Treasurer for barangay fees) records payments and refunds",
      { required_roles: [...CASHIER_ROLE_KEYS], role: p.roleKey ?? null },
    );
  }
  if (r.handled_by === 'lgu' && roleByKey(p.roleKey ?? '')?.group === 'Barangay') {
    throw new AppError(403, 'WRONG_LEVEL', "This fee is paid at the Municipal Treasurer's Office", { handled_by: r.handled_by });
  }
  assertInScope(p, 'payments', r.barangay);
}

/** The same rule as a yes or no, for lists. */
export function isCashierFor(p: Person, r: Pick<RequestRow, 'handled_by' | 'barangay'>): boolean {
  try {
    assertCashierFor(p, r);
    return true;
  } catch {
    return false;
  }
}
