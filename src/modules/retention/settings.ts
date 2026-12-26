import type { FastifyRequest } from 'fastify';
import { C } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { nextManilaMidnight } from '../../lib/time.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { assertCan, assertSub, requireStaff } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { queueRuleNotices } from './notices.ts';
import { countDue, isSwept, recordTotals, savedRules } from './records.ts';
import {
  minDays,
  RETENTION_RECORDS,
  ruleState,
  savedAs,
  startOf,
  stopped,
  type RetentionRule,
  type RuleState,
  type SavedRule,
} from './rules.ts';
import type { SweepResult } from './sweep.ts';

/** Settings > Data retention: what the page shows, and the three things staff can do with a rule. */

async function staffFor(req: FastifyRequest, action: 'View' | 'Edit') {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'settings', 'Data retention');
  if (action === 'Edit') assertCan(ctx.person, 'settings', 'Data retention', 'Edit');
  return ctx;
}

/** A rule as the page reads it: the one that waits, if there is one, with the one that still counts beside it. */
function ruleView(record: string, { counts, next, version }: RuleState) {
  const { record: _r, label: _l, ...previous } = counts;
  return {
    ...(next ?? counts),
    version,
    min_days: minDays(record),
    starts_at: next?.starts_at ?? null,
    previous: next ? previous : null,
  };
}

export async function getRetention(req: FastifyRequest) {
  await staffFor(req, 'View');
  const { store, clock } = req.server.deps;
  return store.read(async (tx) => {
    const rules = await savedRules(tx);
    const totals = await recordTotals(tx);
    const last = await tx.repo(C.systemSettings).findOne({ key: 'retention_sweep' });
    return {
      note: 'These periods are a legal decision for the LGU (RA 10173, NPC and NAP schedules). Nothing is deleted until a period is set.',
      safe_delete: true,
      items: Object.keys(RETENTION_RECORDS).map((k) => ({ ...ruleView(k, ruleState(rules, k, clock.now())), ...totals[k] })),
      last_sweep: (last?.value as SweepResult | undefined) ?? null,
    };
  });
}

function assertRecord(record: string): void {
  if (!Object.hasOwn(RETENTION_RECORDS, record))
    throw new AppError(404, 'NOT_FOUND', `Unknown record "${record}"; use one of ${Object.keys(RETENTION_RECORDS).join(', ')}`);
}
/** Records are not deleted after a few days by mistake (owner's safe side, 26 Dec 2026). */
function assertLongEnough(record: string, keepDays: number): void {
  const min_days = minDays(record);
  if (min_days === null || keepDays >= min_days) return;
  const name = RETENTION_RECORDS[record]!.toLowerCase();
  const shortest = min_days === 365 ? '1 year' : `${min_days} days`;
  throw new AppError(400, 'RETENTION_PERIOD_TOO_SHORT', `Keep ${name} for at least ${shortest}.`, { field: 'keep_days', min_days });
}

/**
 * What the first clean-up would take if this period were saved now: the one at midnight after the rule starts. Reads only,
 * and by the clean-up's own rule.
 */
export async function retentionDue(req: FastifyRequest, record: string, keepDays: number) {
  await staffFor(req, 'Edit');
  assertRecord(record);
  assertLongEnough(record, keepDays);
  const { store, clock } = req.server.deps;
  const now = clock.now();
  return store.read(async (tx) => {
    const state = ruleState(await savedRules(tx), record, now);
    const starts_at = record === 'audit_log' ? null : startOf(state, keepDays, now);
    const rule: RetentionRule = { ...state.counts, action: 'delete', keep_days: keepDays, status: 'Set' };
    const due = isSwept(record)
      ? await countDue(tx, record, rule, nextManilaMidnight(starts_at ? new Date(starts_at) : now))
      : { count: 0, oldest_at: null, kept_back: 0, kept_for_payment: 0 };
    return { record, keep_days: keepDays, starts_at, ...due };
  });
}

/** One rule in the audit log: only what it says, and nothing for a rule that was never set. */
function audited({ counts, next }: RuleState) {
  const { status, action, keep_days, basis } = next ?? counts;
  return status === 'Set'
    ? { action, keep_days, basis, starts_at: next?.starts_at ?? null }
    : { action: null, keep_days: null, basis: null, starts_at: null };
}

/**
 * Changes one rule in one unit of work: read, check the version, write, note the old and the new value. Two rules saved
 * in the same moment are both kept, and of two changes to one rule the second is refused.
 */
async function changeRule(
  req: FastifyRequest,
  record: string,
  expectedVersion: number | undefined,
  action: 'update' | 'stop',
  change: (state: RuleState, now: Date) => SavedRule | null,
) {
  const { store, clock, jobs } = req.server.deps;
  const { user } = await requireStaff(req);
  const now = clock.now();
  return store.run(async (tx: RepositoryFactory) => {
    const repo = tx.repo(C.systemSettings);
    const rules = await savedRules(tx);
    const state = ruleState(rules, record, now);
    assertVersion('retention_rule', { id: record, version: state.version }, expectedVersion);
    const saved = change(state, now);
    if (!saved) {
      markNoChange(req);
      return ruleView(record, state);
    }
    const value = { ...rules, [record]: saved };
    const row = await repo.findOne({ key: 'retention' });
    if (row) await repo.update(row.id, { value }, row.version);
    else await repo.insert({ key: 'retention', value });
    const after = ruleState(value, record, now);
    await appendAudit(tx, req, {
      action: `settings.retention.${action}`,
      entity: 'system_setting',
      entity_id: `retention:${record}`,
      before: audited(state),
      after: audited(after),
    });
    await queueRuleNotices(jobs, tx, value, now, { record, except: user.id });
    return ruleView(record, after);
  });
}

export async function putRetention(
  req: FastifyRequest,
  record: string,
  body: { keep_days: number | null; action: 'archive' | 'delete' | 'keep'; basis: string; expected_version?: number | undefined },
) {
  const ctx = await staffFor(req, 'Edit');
  assertRecord(record);
  const basis = body.basis.trim();
  if (basis.length < 5)
    throw new AppError(400, 'BASIS_REQUIRED', 'Cite the legal basis or LGU decision (at least 5 characters)', { field: 'basis' });
  // Archive never did anything: an older portal may still send it, and it is kept as what it was, keep for good.
  const deletes = body.action === 'delete';
  if (deletes && record === 'audit_log')
    throw new AppError(400, 'RETENTION_NOT_DELETED', 'Audit entries are never deleted. They show who did what.', { field: 'action' });
  if (deletes && body.keep_days === null)
    throw new AppError(400, 'VALIDATION_FAILED', 'Say how many days to keep the records before they are deleted.', { field: 'keep_days' });
  if (deletes) assertLongEnough(record, body.keep_days!);
  return changeRule(req, record, body.expected_version, 'update', (state, now) =>
    savedAs(
      state,
      {
        record,
        label: RETENTION_RECORDS[record]!,
        keep_days: deletes ? body.keep_days : null,
        action: deletes ? 'delete' : 'keep',
        basis,
        status: 'Set',
        set_by: ctx.actor.name,
        set_at: now.toISOString(),
      },
      now,
    ),
  );
}

/** Stops a Delete rule that has not started: the rule that still counts comes back as it was. */
export async function stopRetention(req: FastifyRequest, record: string, expectedVersion: number | undefined) {
  await staffFor(req, 'Edit');
  assertRecord(record);
  return changeRule(req, record, expectedVersion, 'stop', (state) => {
    if (!state.next) throw new AppError(409, 'RETENTION_ALREADY_STARTED', 'This rule has already started. Change it with Edit.');
    return stopped(state);
  });
}
