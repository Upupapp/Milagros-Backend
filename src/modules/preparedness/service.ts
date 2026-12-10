import { isDeepStrictEqual } from 'node:util';
import type { FastifyRequest } from 'fastify';
import { C, type AssessmentRow, type BarangayRow, type ChecklistRow, type ResidentAccountRow } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { uuidV5 } from '../reference/barangay-ref.ts';
import { ensureHousehold } from '../residents/households.ts';
import { Domain, type Task, type PublicRisk } from './schemas.ts';
import type { z } from 'zod';

export async function ensureAssessment(tx: RepositoryFactory, barangay: BarangayRow) {
  const old = await tx.repo(C.preparednessAssessments).findOne({ barangay_id: barangay.id });
  if (old) return old;
  const id = uuidV5(`preparedness:${barangay.id}`);
  return tx.repo(C.preparednessAssessments).insert({
    id,
    barangay_id: barangay.id,
    barangay: barangay.name,
    hazard: '',
    risk: 'unassessed',
    source: '',
    assessed_on: null,
    method: '',
    expires_on: null,
    exposed_households: null,
    vulnerable_groups: '',
    household_refs: [],
    assets: '',
    assets_source: '',
    capacity: null,
    capacity_source: '',
    gaps: '',
    validation: { state: 'draft', source: '', actor_user_id: null, at: null },
    publication: null,
    actions: Domain.options.map((domain) => ({
      id: `${id}:${domain}`,
      domain,
      owner: '',
      evidence: '',
      status: 'unknown',
      confirmed: null,
    })),
  });
}

export function freshness(a: AssessmentRow, today: string): 'current' | 'stale' | 'unknown' {
  if (!a.assessed_on || !a.expires_on) return 'unknown';
  return a.assessed_on <= today && today <= a.expires_on ? 'current' : 'stale';
}
export function assessmentGroup(a: AssessmentRow, today: string): 'validated' | 'pending' | 'unassessed' | 'stale' {
  if (a.risk === 'unassessed') return 'unassessed';
  if (a.validation.state !== 'validated') return 'pending';
  return freshness(a, today) === 'current' ? 'validated' : 'stale';
}
export const staffBundle = (a: AssessmentRow, today: string) => ({
  assessment: a,
  freshness: freshness(a, today),
  group: assessmentGroup(a, today),
  planning_only: true as const,
});

export async function recordHistory(
  tx: RepositoryFactory,
  entity: 'assessment' | 'checklist',
  before: { id: string },
  after: unknown,
  reason: string,
  req?: FastifyRequest,
) {
  await tx.repo(C.preparednessHistory).insert({
    entity,
    entity_id: before.id,
    before,
    after,
    reason,
    actor_user_id: req?.auth?.user?.id ?? null,
    // E2E 10 Dec 2026: who acted and their role then, as audit rows keep them (the signed-in staff person, also while
    // viewing as someone); none for a resident's own save or the system.
    actor_name: req?.staffCtx?.actor.name ?? null,
    actor_role: req?.staffCtx?.actor.role ?? null,
    request_id: req?.id ?? null,
  });
}

export async function ensureChecklist(tx: RepositoryFactory, account: ResidentAccountRow, today: string, req?: FastifyRequest) {
  const family = (await tx.repo(C.families).findOne({ owner_account_id: account.id })) ?? (await ensureHousehold(tx, account)).family;
  const current = await tx.repo(C.preparednessChecklists).findOne({ owner_account_id: account.id });
  const risk = await publicRisk(tx, account, today);
  const risk_context = `${risk.barangay_id ?? 'none'}:${risk.state}:${risk.revision ?? 0}:${risk.freshness}`;
  if (current) {
    if (current.risk_context === risk_context) return current;
    const tasks = { ...current.tasks };
    for (const key of ['plan', 'centre'] as const) if (tasks[key] === 'done') tasks[key] = 'todo';
    const saved = await tx
      .repo(C.preparednessChecklists)
      .update(current.id, { tasks, risk_context, context_revision: current.context_revision + 1 }, current.version);
    await recordHistory(tx, 'checklist', current, saved, 'context:public-risk-revision-or-currentness', req);
    return saved;
  }
  return tx.repo(C.preparednessChecklists).insert({
    owner_account_id: account.id,
    family_id: family.id,
    household_id: family.household_id,
    barangay_id: account.barangay_id,
    tasks: { contact: 'unknown', support: 'unknown', plan: 'unknown', essentials: 'unknown', centre: 'unknown' },
    context_revision: 1,
    risk_context,
  });
}

export async function publicRisk(tx: RepositoryFactory, account: ResidentAccountRow, today: string): Promise<z.infer<typeof PublicRisk>> {
  const barangay = await tx.repo(C.barangays).get(account.barangay_id);
  const empty: z.infer<typeof PublicRisk> = {
    state: 'unavailable',
    reason: 'location_unavailable',
    barangay_id: barangay?.id ?? null,
    barangay: barangay?.name ?? null,
    hazard: null,
    risk: null,
    source: null,
    assessed_on: null,
    method: null,
    expires_on: null,
    revision: null,
    freshness: 'unknown',
  };
  if (!barangay) return empty;
  const a = await tx.repo(C.preparednessAssessments).findOne({ barangay_id: barangay.id });
  if (!a || a.risk === 'unassessed') return { ...empty, reason: 'unassessed' };
  if (!a.publication || a.validation.state !== 'validated') return { ...empty, reason: 'not_published' };
  if (freshness(a, today) !== 'current')
    return {
      ...empty,
      state: 'stale',
      reason: 'review_expired',
      freshness: 'stale',
      revision: a.publication.revision,
      expires_on: a.expires_on,
    };
  return {
    state: 'published',
    reason: null,
    barangay_id: barangay.id,
    barangay: barangay.name,
    hazard: a.hazard,
    risk: a.risk,
    source: a.source,
    assessed_on: a.assessed_on,
    method: a.method,
    expires_on: a.expires_on,
    revision: a.publication.revision,
    freshness: 'current',
  };
}

/** Reopen self-checks after authoritative context edits; never completes anything or restores on reverts. */
export async function invalidateChecklistContext(
  tx: RepositoryFactory,
  collection: string,
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
  req?: FastifyRequest,
) {
  const value = after ?? before;
  if (!value) return;
  const changed = (fields: string[]) => !before || !after || fields.some((f) => !isDeepStrictEqual(before[f], after[f]));
  const owner = (value.owner_account_id ?? value.account_id ?? (collection === C.residentAccounts.name ? value.id : undefined)) as
    string | undefined;
  if (!owner) return;
  let tasks: z.infer<typeof Task>[] = [];
  if (collection === C.emergencyContacts.name && changed(['id', 'name', 'number', 'relationship'])) tasks = ['contact'];
  if (collection === C.familyMembers.name && changed(['id', 'birthdate', 'is_pwd', 'is_senior_citizen', 'linked_account_id']))
    tasks = ['support', 'plan'];
  if (collection === C.vulnerability.name && before && after) {
    if (changed(['members'])) tasks.push('support', 'plan');
    if (changed(['preferences', 'plan'])) tasks.push('plan', 'centre');
  }
  if (collection === C.families.name && changed(['id', 'household_id', 'head_individual_id', 'barangay_id']))
    tasks = ['contact', 'support', 'plan', 'essentials', 'centre'];
  if (collection === C.residentAccounts.name && changed(['barangay_id', 'address', 'purok'])) tasks = ['plan', 'centre'];
  if (collection === C.individuals.name) {
    const location = (v: Record<string, unknown> | null) => [
      v?.barangay_id,
      (v?.household as Record<string, unknown> | undefined)?.complete_address ?? v?.complete_address,
      (v?.household as Record<string, unknown> | undefined)?.sitio_purok ?? v?.sitio_purok,
    ];
    if (!isDeepStrictEqual(location(before), location(after))) tasks.push('plan', 'centre');
    if (changed(['birthdate', 'is_pwd', 'is_senior_citizen'])) tasks.push('support', 'plan');
  }
  if (collection === C.households.name) {
    const ind = await tx.repo(C.individuals).findOne({ account_id: owner });
    const location = (v: Record<string, unknown> | null) => [
      v?.barangay_id,
      (v?.info as Record<string, unknown> | undefined)?.complete_address ?? ind?.complete_address,
      (v?.info as Record<string, unknown> | undefined)?.sitio_purok ?? ind?.sitio_purok,
    ];
    if (!isDeepStrictEqual(location(before), location(after))) tasks = ['plan', 'centre'];
  }
  if (!tasks.length) return;
  const state = await tx.repo(C.preparednessChecklists).findOne({ owner_account_id: owner });
  const states = state ? [state] : [];
  if (collection === C.households.name) {
    for (const shared of await tx.repo(C.preparednessChecklists).find({ where: { household_id: value.id as string } }))
      if (!states.some((s) => s.id === shared.id)) states.push(shared);
  }
  for (const affected of states) await reopen(tx, affected, [...new Set(tasks)], `${collection}:${String(value.id)}`, req);
}

async function reopen(tx: RepositoryFactory, state: ChecklistRow, affected: z.infer<typeof Task>[], reason: string, req?: FastifyRequest) {
  const tasks = { ...state.tasks };
  for (const task of affected) if (tasks[task] === 'done') tasks[task] = 'todo';
  const family = await tx.repo(C.families).findOne({ owner_account_id: state.owner_account_id });
  const account = await tx.repo(C.residentAccounts).require(state.owner_account_id);
  const updated = await tx.repo(C.preparednessChecklists).update(
    state.id,
    {
      tasks,
      context_revision: state.context_revision + 1,
      ...(family ? { family_id: family.id, household_id: family.household_id } : {}),
      barangay_id: account.barangay_id,
    },
    state.version,
  );
  await recordHistory(tx, 'checklist', state, updated, `context:${reason}:${affected.join(',')}`, req);
}
