import { isDeepStrictEqual } from 'node:util';
import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { C, type ImprovementHistoryRow, type ImprovementRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { manilaDate } from '../../lib/time.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { hash } from '../damage/service.ts';
import { reportAccess } from './access.ts';
import type { Close, ImprovementCreate, ImprovementSave, Plan } from './schemas.ts';

/** `kept`: the role the plan is in charge of already. It stays valid when that role was deleted or moved to another office since. */
async function validatePlan(
  req: FastifyRequest,
  tx: RepositoryFactory,
  eventId: string,
  officeId: string,
  plan: z.infer<typeof Plan>,
  kept?: string,
) {
  const now = req.server.deps.clock.now();
  const event = await tx.repo(C.damageEvents).require(eventId);
  if (
    Date.parse(plan.observed_at) > now.getTime() ||
    manilaDate(new Date(plan.observed_at)) < event.started_on ||
    plan.due < manilaDate(new Date(plan.observed_at))
  )
    throw new AppError(
      400,
      'INVALID_IMPROVEMENT_DATE',
      'Observation must be nonfuture, on/after event start, and due day cannot precede it',
    );
  if (plan.owner_role_id === kept) return;
  const role = await tx.repo(C.roles).get(plan.owner_role_id);
  if (!role || role.deleted_at)
    throw new AppError(400, 'INVALID_ACCOUNTABLE_ROLE', 'That role isn’t in the list of roles any more. Choose another one.');
  const office = await tx.repo(C.offices).require(officeId);
  if (role.office !== office.name) throw new AppError(400, 'INVALID_ACCOUNTABLE_ROLE', 'Choose a role from the office you selected.');
}
/**
 * Live test F4.20 (25 Dec 2026): each history entry names who made it. The name only, as the center team history shows it,
 * to whoever may read the history; the signed-in person comes first, as in the audit log, when they were viewing as someone.
 */
export async function namedHistory(tx: RepositoryFactory, rows: ImprovementHistoryRow[]) {
  if (!rows.length) return [];
  const profiles = tx.repo(C.staffProfiles),
    fields = ['user_id', 'person_id', 'display_name'] as const;
  const [actors, acting] = await Promise.all([
    profiles.project({ in: { user_id: [...new Set(rows.map((r) => r.actor_user_id))] } }, fields),
    profiles.project({ in: { person_id: [...new Set(rows.map((r) => r.acting_person_id))] } }, fields),
  ]);
  return rows.map((r) => {
    const actor = actors.find((p) => p.user_id === r.actor_user_id),
      as = acting.find((p) => p.person_id === r.acting_person_id);
    const name = actor?.display_name ?? 'Unknown staff';
    return { ...r, by_name: r.acting_person_id === actor?.person_id || !as ? name : `${name} (viewing as ${as.display_name})` };
  });
}
export async function writeImprovement(
  req: FastifyRequest,
  tx: RepositoryFactory,
  action: 'create' | 'save' | 'close',
  id: string | null,
  body: z.infer<typeof ImprovementCreate> | z.infer<typeof ImprovementSave> | z.infer<typeof Close>,
) {
  const original = id ? await tx.repo(C.improvements).require(id) : null;
  const create = body as z.infer<typeof ImprovementCreate>;
  const reportId = original?.report_id ?? create.report_id;
  const { report, ctx } = await reportAccess(req, tx, reportId, action === 'close' ? 'Close improvements' : 'Edit improvements');
  const digest = hash({ action, id, body, acting_person_id: ctx.person.id });
  const prior = await tx.repo(C.improvementCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid });
  if (prior) {
    if (prior.request_hash !== digest)
      throw new AppError(
        409,
        'IDEMPOTENCY_CONFLICT',
        'This improvement request was already used for a different action. Start again from the page.',
      );
    await reportAccess(req, tx, prior.result.report_id);
    markNoChange(req);
    return prior.result;
  }
  let result: ImprovementRow;
  if (!original) {
    if (!report.office_ids.includes(create.office_id) || !report.barangay_ids.includes(create.barangay_id))
      throw new AppError(403, 'IMPROVEMENT_OUT_OF_SCOPE', 'Finding must use a report office and barangay');
    const plan = { ...create.plan, observed_at: new Date(create.plan.observed_at).toISOString() };
    await validatePlan(req, tx, report.event_id, create.office_id, plan);
    result = await tx.repo(C.improvements).insert({
      report_id: report.id,
      event_id: report.event_id,
      barangay_id: create.barangay_id,
      office_id: create.office_id,
      plan,
      stage: 'open',
      completion: '',
      completed_at: null,
    });
  } else {
    assertVersion('report_improvements', original, (body as z.infer<typeof ImprovementSave>).expected_version);
    if (action === 'save') {
      const plan = {
        ...(body as z.infer<typeof ImprovementSave>).plan,
        observed_at: new Date((body as z.infer<typeof ImprovementSave>).plan.observed_at).toISOString(),
      };
      await validatePlan(req, tx, report.event_id, original.office_id, plan, original.plan.owner_role_id);
      if (isDeepStrictEqual(plan, original.plan)) {
        markNoChange(req);
        result = original;
      } else
        result = await tx
          .repo(C.improvements)
          .update(original.id, { plan, stage: 'in_progress', completion: '', completed_at: null }, original.version);
    } else {
      const close = body as z.infer<typeof Close>;
      await validatePlan(req, tx, report.event_id, original.office_id, original.plan, original.plan.owner_role_id);
      if (original.stage === 'completed') {
        if (original.completion !== close.evidence)
          throw new AppError(409, 'IMPROVEMENT_ALREADY_COMPLETED', 'Edit/reopen the plan before replacing completion evidence');
        markNoChange(req);
        result = original;
      } else
        result = await tx
          .repo(C.improvements)
          .update(
            original.id,
            { stage: 'completed', completion: close.evidence, completed_at: req.server.deps.clock.now().toISOString() },
            original.version,
          );
    }
  }
  if (result !== original) {
    const at = req.server.deps.clock.now().toISOString();
    await tx.repo(C.improvementHistory).insert({
      improvement_id: result.id,
      event_id: result.event_id,
      report_id: result.report_id,
      office_id: result.office_id,
      barangay_id: result.barangay_id,
      actor_user_id: ctx.user.id,
      acting_person_id: ctx.person.id,
      action,
      recorded_at: at,
      snapshot: result,
    });
    await appendAudit(tx, req, {
      action: `report.improvement_${action}`,
      entity: 'report_improvement',
      entity_id: result.id,
      before: original,
      after: result,
    });
  }
  await tx.repo(C.improvementCommands).insert({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid, request_hash: digest, result });
  return result;
}
