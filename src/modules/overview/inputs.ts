import type { FastifyRequest } from 'fastify';
import { C, type ProgrammeBudgetRow, type ServiceTargetRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { can } from '../access/engine.ts';
import { assertSub, requireStaff } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { markNoChange } from '../audit/no-change.ts';
import { KIND_SUBS } from '../catalog/service.ts';
import { canManageService } from './policy.ts';

/**
 * The two optional staff inputs behind the overviews: a service's processing time in working days (Q-58) and a Tulong
 * programme's budget per period (Q-49). Who may enter them is canManageService (Q-57). Every change is audited.
 */
async function managedService(req: FastifyRequest, key: string, kind?: 'dokyu' | 'tulong') {
  const ctx = await requireStaff(req);
  const s = await req.server.deps.store.repo(C.services).findOne({ key });
  if (!s || (kind && s.kind !== kind))
    throw new AppError(404, 'NOT_FOUND', `No ${kind === 'tulong' ? 'Tulong programme' : 'service'} "${key}"`);
  assertSub(ctx.person, s.kind, KIND_SUBS[s.kind].home);
  if (!can(ctx.person, s.kind, s.item, 'View')) throw new AppError(403, 'NO_ACCESS', `No access to ${s.item}`);
  return { ctx, s };
}
function assertManager(ctx: Awaited<ReturnType<typeof requireStaff>>, kind: 'dokyu' | 'tulong', item: string) {
  if (ctx.viewingAs) throw new AppError(403, 'ACTUAL_ACTOR_REQUIRED', 'Change this as yourself, not while viewing as someone else');
  if (!canManageService(ctx.person, kind, item))
    throw new AppError(
      403,
      'NOT_A_SERVICE_MANAGER',
      `Only an LGU-wide approver of ${item} or a Super Admin can change this (it applies to every barangay)`,
      { item },
    );
}
const assertExpected = (expected: number | undefined, row: { version: number } | null) => {
  if (expected !== undefined && expected !== (row?.version ?? 0))
    throw new AppError(409, 'VERSION_CONFLICT', 'This was changed by someone else; reload it', {
      expected_version: expected,
      version: row?.version ?? 0,
    });
};

const targetDto = (key: string, kind: string, t: ServiceTargetRow | null) => ({
  service_key: key,
  kind,
  processing_days_max: t?.processing_days_max ?? null,
  version: t?.version ?? 0,
  set_by: t?.set_by ?? null,
  updated_at: t?.updated_at ?? null,
});

export async function getProcessingDays(req: FastifyRequest, key: string) {
  const { s } = await managedService(req, key);
  return targetDto(s.key, s.kind, await req.server.deps.store.repo(C.serviceTargets).findOne({ service_key: s.key }));
}

export async function setProcessingDays(
  req: FastifyRequest,
  key: string,
  b: { processing_days_max: number | null; expected_version?: number | undefined },
) {
  const { ctx, s } = await managedService(req, key);
  assertManager(ctx, s.kind, s.item);
  return req.server.deps.store.run(async (tx) => {
    const before = await tx.repo(C.serviceTargets).findOne({ service_key: s.key });
    assertExpected(b.expected_version, before);
    if (before && before.processing_days_max === b.processing_days_max) {
      markNoChange(req);
      return targetDto(s.key, s.kind, before);
    }
    const data = { processing_days_max: b.processing_days_max, set_by: ctx.actor.name, set_by_user_id: ctx.user.id };
    const after = before
      ? await tx.repo(C.serviceTargets).update(before.id, data, before.version)
      : await tx.repo(C.serviceTargets).insert({ service_key: s.key, kind: s.kind, ...data });
    await appendAudit(tx, req, {
      action: 'service.processing_days_set',
      entity: 'service',
      entity_id: s.key,
      before: before ? targetDto(s.key, s.kind, before) : null,
      after: targetDto(s.key, s.kind, after),
    });
    return targetDto(s.key, s.kind, after);
  });
}

const budgetDto = (b: ProgrammeBudgetRow) => ({
  id: b.id,
  version: b.version,
  service_key: b.service_key,
  period: { from: b.period_from, to: b.period_to },
  amount_centavos: b.amount_centavos,
  note: b.note ?? null,
  set_by: b.set_by,
  updated_at: b.updated_at,
});

export async function listBudgets(req: FastifyRequest, key: string) {
  const { s } = await managedService(req, key, 'tulong');
  const { store } = req.server.deps;
  const rows = await store.repo(C.programmeBudgets).find({ where: { service_key: s.key } });
  // The change history comes from the audit rows the writes leave (who, when, from and to, the note).
  type Dto = ReturnType<typeof budgetDto> | null;
  const audit = await store.repo(C.auditLog).find({ where: { entity: 'tulong_programme', entity_id: s.key } });
  const history = audit
    .filter((a) => a.action === 'tulong.budget_set' || a.action === 'tulong.budget_removed')
    .map((a) => {
      const before = a.before as Dto,
        after = a.after as Dto,
        ref = after ?? before!;
      return {
        action: a.action === 'tulong.budget_set' ? ('set' as const) : ('removed' as const),
        at: a.created_at,
        by: a.actor_name,
        period: ref.period,
        from_centavos: before?.amount_centavos ?? null,
        to_centavos: after?.amount_centavos ?? null,
        note: after && 'change_note' in after ? (after as { change_note: string | null }).change_note : (after?.note ?? null),
      };
    })
    .sort((a, b) => b.at.localeCompare(a.at));
  return {
    service_key: s.key,
    item: s.item,
    items: rows.sort((a, b) => b.period_from.localeCompare(a.period_from)).map(budgetDto),
    history,
  };
}

/** One budget per programme and period start; periods of one programme may not overlap. */
export async function setBudget(
  req: FastifyRequest,
  key: string,
  b: { period_from: string; period_to: string; amount_centavos: number; note?: string | undefined; expected_version?: number | undefined },
) {
  const { ctx, s } = await managedService(req, key, 'tulong');
  assertManager(ctx, 'tulong', s.item);
  if (b.period_from > b.period_to)
    throw new AppError(400, 'VALIDATION_FAILED', 'The period starts after it ends', { field: 'period_from' });
  return req.server.deps.store.run(async (tx) => {
    const all = await tx.repo(C.programmeBudgets).find({ where: { service_key: s.key } });
    const before = all.find((x) => x.period_from === b.period_from) ?? null;
    const clash = all.find((x) => x !== before && x.period_from <= b.period_to && x.period_to >= b.period_from);
    if (clash)
      throw new AppError(409, 'BUDGET_PERIOD_OVERLAP', 'Another budget of this programme covers part of this period', {
        period: { from: clash.period_from, to: clash.period_to },
      });
    assertExpected(b.expected_version, before);
    const note = b.note === undefined ? (before?.note ?? null) : b.note.trim() || null;
    if (before && before.period_to === b.period_to && before.amount_centavos === b.amount_centavos && (before.note ?? null) === note) {
      markNoChange(req);
      return budgetDto(before);
    }
    const data = { period_to: b.period_to, amount_centavos: b.amount_centavos, note, set_by: ctx.actor.name, set_by_user_id: ctx.user.id };
    const after = before
      ? await tx.repo(C.programmeBudgets).update(before.id, data, before.version)
      : await tx.repo(C.programmeBudgets).insert({ service_key: s.key, period_from: b.period_from, ...data });
    await appendAudit(tx, req, {
      action: 'tulong.budget_set',
      entity: 'tulong_programme',
      entity_id: s.key,
      before: before ? budgetDto(before) : null,
      after: { ...budgetDto(after), change_note: b.note === undefined ? null : b.note.trim() || null },
    });
    return budgetDto(after);
  });
}

export async function removeBudget(req: FastifyRequest, key: string, periodFrom: string, expected?: number) {
  const { ctx, s } = await managedService(req, key, 'tulong');
  assertManager(ctx, 'tulong', s.item);
  return req.server.deps.store.run(async (tx) => {
    const before = await tx.repo(C.programmeBudgets).findOne({ service_key: s.key, period_from: periodFrom });
    if (!before) throw new AppError(404, 'NOT_FOUND', 'No budget for this programme starts on that date');
    assertExpected(expected, before);
    await tx.repo(C.programmeBudgets).delete(before.id, before.version);
    await appendAudit(tx, req, {
      action: 'tulong.budget_removed',
      entity: 'tulong_programme',
      entity_id: s.key,
      before: budgetDto(before),
      after: null,
    });
    return { removed: true as const };
  });
}
