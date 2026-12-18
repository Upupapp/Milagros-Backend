import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { C } from '../../data/collections.ts';
import { NotFoundError, type RepositoryFactory } from '../../ports/repository.ts';
import { AppError } from '../../lib/errors.ts';
import { ownDetail, currentUser, staffContext, bodyHash } from '../relief-intake/service.ts';
import { assertCan, assertSub, assertInScope } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { markNoChange } from '../audit/no-change.ts';
import { load } from '../relief-physical/authority.ts';
import { recipientBinding } from './binding.ts';
import { referenceRecord, validateReference } from './guard.ts';
import * as S from './schemas.ts';
const now = (req: FastifyRequest) => req.server.deps.clock.now().toISOString();
const fail = (code: string, message: string) => new AppError(409, code, message);

export async function presentation(req: FastifyRequest, tx: RepositoryFactory, id: string) {
  const own = await ownDetail(req, tx, id),
    head = await tx.repo(C.reliefDistributionHeads).findOne({ intake_id: id }),
    row = head ? await tx.repo(C.reliefDistributionReferences).require(head.reference_id) : null;
  let b: Awaited<ReturnType<typeof recipientBinding>> | null = null;
  const reasons: string[] = [];
  try {
    b = await recipientBinding(tx, id, now(req));
    reasons.push(...b.reasons);
  } catch (e) {
    if (e instanceof NotFoundError || (e instanceof AppError && [409, 503].includes(e.statusCode)))
      reasons.push('RELIEF_QR_SOURCE_UNAVAILABLE');
    else throw e;
  }
  const eligible = !!b?.eligible,
    current = !!(
      row &&
      !row.revoked &&
      b &&
      row.binding === b.binding &&
      b.sourceCurrent &&
      row.owner_user_id === b.intake.owner_user_id &&
      row.recipient_member_id === b.member_id
    );
  const state = row ? (row.revoked ? 'revoked' : current && eligible ? 'available' : 'stale') : 'unavailable';
  if (!row) reasons.push('RELIEF_QR_NOT_GENERATED');
  else if (state !== 'available') reasons.push(state === 'revoked' ? 'RELIEF_QR_REVOKED' : 'RELIEF_QR_STALE');
  if (own.stage === 'received') reasons.push('RELIEF_QR_ALREADY_RECEIVED');
  else if (['released', 'delivery_recorded'].includes(own.stage)) reasons.push('RELIEF_QR_ALREADY_RELEASED');
  reasons.push('RELIEF_QR_STAFF_VERIFICATION_REQUIRED');
  return S.Own.parse({
    contract: S.CONTRACT,
    intake: { id: own.id, version: own.version, stage: own.stage },
    program: b?.op ? b.op.mapping.program : own.program,
    state,
    reference: row ? { id: row.id, version: row.version, code: state === 'available' ? row.token : null } : null,
    account_binding: b?.recipientOkay && b.identity.identity === 'verified_account' ? 'verified_account_owner' : 'unresolved',
    requires_staff_recipient_verification: true,
    capabilities: { generate: eligible && !row, replace: eligible && !!row },
    reasons: [...new Set(reasons)],
    server_time: now(req),
  });
}
export async function generate(req: FastifyRequest, tx: RepositoryFactory, id: string, body: z.infer<typeof S.Generate>) {
  await ownDetail(req, tx, id);
  const user = await currentUser(req, tx),
    where = { actor_user_id: user.id, client_uuid: body.client_uuid },
    digest = bodyHash({ namespace: S.CONTRACT, id, body }),
    prior = await tx.repo(C.reliefCommands).findOne(where);
  if (prior) {
    if (prior.resource_kind !== 'distribution_reference' || prior.digest !== digest || prior.resource_id !== id)
      throw fail('IDEMPOTENCY_CONFLICT', 'UUID belongs to another invocation');
    markNoChange(req);
    return { original: S.Original.parse(prior.result), current: await presentation(req, tx, id) };
  }
  if (
    (await tx.repo(C.reliefIntakeCommands).findOne(where)) ||
    (await tx.repo(C.reliefRuleCommands).findOne(where)) ||
    (await tx.repo(C.reliefCoverageCommands).findOne(where)) ||
    (await tx.repo(C.reliefPhysicalCommands).findOne(where))
  )
    throw fail('IDEMPOTENCY_CONFLICT', 'This request was already used for a different relief action. Start again from the page.');
  const b = await recipientBinding(tx, id, now(req));
  if (body.expected_intake_version !== b.intake.version) throw fail('RELIEF_QR_VERSION_CONFLICT', 'Refresh current request');
  if (!b.eligible) throw fail('RELIEF_QR_SOURCE_UNAVAILABLE', 'Current approved verified account-owner binding required');
  const head = await tx.repo(C.reliefDistributionHeads).findOne({ intake_id: id }),
    old = head ? await tx.repo(C.reliefDistributionReferences).require(head.reference_id) : null;
  let row = old;
  if (body.replace_reference) {
    if (!old || old.id !== body.replace_reference.id || old.version !== body.replace_reference.version)
      throw fail('RELIEF_QR_VERSION_CONFLICT', 'Refresh exact reference generation');
  } else if (old && !old.revoked && old.binding === b.binding) {
    /* Reuse current reference, no rotation. */
  } else if (old) throw fail('RELIEF_QR_VERSION_CONFLICT', 'Explicit versioned replacement required');
  if (!old || body.replace_reference) {
    if (old) await tx.repo(C.reliefDistributionReferences).update(old.id, { revoked: true }, old.version);
    row = await tx.repo(C.reliefDistributionReferences).insert({
      intake_id: id,
      owner_user_id: user.id,
      token: 'MLG-RD1.' + randomUUID(),
      binding: b.binding,
      recipient_member_id: b.member_id,
      revoked: false,
    });
    if (head) await tx.repo(C.reliefDistributionHeads).update(head.id, { reference_id: row.id }, head.version);
    else await tx.repo(C.reliefDistributionHeads).insert({ intake_id: id, reference_id: row.id });
  }
  const original = S.Original.parse({
    client_uuid: body.client_uuid,
    reference_id: row!.id,
    reference_version: row!.version,
    recorded_at: now(req),
  });
  await tx.repo(C.reliefCommands).insert({ ...where, digest, resource_kind: 'distribution_reference', resource_id: id, result: original });
  await appendAudit(tx, req, {
    action: 'relief_qr.generate',
    entity: 'relief_distribution_reference',
    entity_id: row!.id,
    after: original,
  });
  return { original, current: await presentation(req, tx, id) };
}
export async function recover(req: FastifyRequest, tx: RepositoryFactory, uuid: string) {
  const user = await currentUser(req, tx);
  if (user.kind !== 'citizen') throw new AppError(403, 'CITIZEN_ONLY', 'Own resident command required');
  const cmd = await tx.repo(C.reliefCommands).findOne({ actor_user_id: user.id, client_uuid: uuid });
  if (!cmd || cmd.resource_kind !== 'distribution_reference')
    throw new AppError(
      404,
      'RELIEF_QR_NOT_AVAILABLE',
      'Your earlier request has no result yet. It may still have been recorded; check again shortly and do not send it again.',
    );
  return { original: S.Original.parse(cmd.result), current: await presentation(req, tx, cmd.resource_id) };
}
async function authorize(req: FastifyRequest, tx: RepositoryFactory, id: string) {
  const s = await staffContext(req, tx),
    p = req.staffCtx!.person;
  assertSub(p, 'sakuna', 'Relief & logistics');
  assertCan(p, 'sakuna', 'Relief & logistics', 'View');
  const intake = await tx.repo(C.reliefIntakes).get(id),
    op = await tx.repo(C.reliefOperations).findOne({ intake_id: id });
  if (!intake || !op) throw new AppError(404, 'RELIEF_QR_NOT_AVAILABLE', 'No available reference');
  const key = op.mapping.program.key,
    svc = await tx.repo(C.services).findOne({ key, kind: 'tulong' });
  if (!svc || !s.assignments.some((a) => a.scope.kind === 'tulong_overall' || a.scope.program.key === key))
    throw new AppError(403, 'RELIEF_QR_SCOPE', 'You need a current assignment to this program. Ask an administrator.');
  assertCan(p, 'tulong', svc.item, 'View');
  assertCan(p, 'tulong', svc.item, 'Approve');
  assertInScope(p, 'sakuna', (await tx.repo(C.barangays).require(intake.barangay_id)).name);
  const acl = await tx.repo(C.reliefAccess).findOne({ person_id: p.id });
  if (!acl?.office_ids.includes(op.mapping.line.item.office.id))
    throw new AppError(403, 'RELIEF_QR_SCOPE', 'Current original office required');
}
export async function resolve(req: FastifyRequest, tx: RepositoryFactory, body: z.infer<typeof S.Resolve>) {
  const s = await staffContext(req, tx);
  assertSub(req.staffCtx!.person, 'sakuna', 'Relief & logistics');
  assertCan(req.staffCtx!.person, 'sakuna', 'Relief & logistics', 'View');
  const row = await referenceRecord(tx, body.reference);
  let a: Awaited<ReturnType<typeof load>>;
  try {
    await authorize(req, tx, row.intake_id);
    a = await load(req, tx, row.intake_id);
  } catch (e) {
    if (e instanceof AppError && [403, 404].includes(e.statusCode))
      throw new AppError(404, 'RELIEF_QR_NOT_AVAILABLE', 'No available reference');
    throw e;
  }
  if (
    body.expected_program_key !== a.op.mapping.program.key ||
    (body.expected_cycle_id && body.expected_cycle_id !== a.op.mapping.cycle.id)
  )
    throw fail('RELIEF_QR_PROGRAM_CYCLE_MISMATCH', 'Use the current selected program and cycle');
  const b = await validateReference(req, tx, row),
    recipient = a.context.recipients.find((r) => r.member_id === b.member_id) ?? null;
  const received = a.intake.stage === 'received',
    released = ['released', 'delivery_recorded'].includes(a.intake.stage),
    blocked = a.intake.stage === 'cancelled' || !b.eligible;
  const result = received
    ? 'already_received'
    : released
      ? 'already_released'
      : blocked
        ? 'blocked'
        : !recipient
          ? 'recipient_unresolved'
          : 'matched';
  const reasons = [...b.reasons, ...a.context.approved.reasons.map((r) => r.code), 'RELIEF_QR_STAFF_VERIFICATION_REQUIRED'];
  if (received) reasons.push('RELIEF_QR_ALREADY_RECEIVED');
  else if (released) reasons.push('RELIEF_QR_ALREADY_RELEASED');
  // Audit only a safe record identity; never the scanned token or person/body text.
  await appendAudit(tx, req, {
    action: 'relief_qr.resolve',
    entity: 'relief_distribution_reference',
    entity_id: row.id,
    after: { version: row.version, result, actor_user_id: s.actor.user_id },
  });
  return S.Resolution.parse({
    contract: S.CONTRACT,
    reference: { id: row.id, version: row.version },
    result,
    intake: a.context.intake,
    program: a.op.mapping.program,
    cycle: { id: a.cycle.id, version: a.cycle.version, label: a.cycle.name },
    recipient,
    claim: a.claim,
    approval_source: a.context.approved.source_status,
    requires_staff_recipient_verification: true,
    capabilities: {
      open_physical: true,
      release: !blocked && !!recipient && a.context.capabilities.release.allowed,
      receive: !blocked && !!recipient && a.context.capabilities.receive.allowed,
    },
    reasons: [...new Set(reasons)],
    stock_effect: 'none_on_lookup',
    server_time: now(req),
  });
}
