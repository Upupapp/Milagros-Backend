import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { C, type CommandCaseRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { assertInScope } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { hash } from '../damage/service.ts';
import { access, officeAllowed, eventAllowed, scoped } from './access.ts';
import { legacySync, record } from './cases.ts';
import { staffBundle } from './media.ts';
import { canonicalPerson } from './resources.ts';
import type { Handoff, HandoffAck, HandoffRequest } from './schemas.ts';

type HandoffRow = z.infer<typeof Handoff>;
/**
 * Live test 24 Dec 2026 (E2.38, brief E item 4): the handoff with who sent it, from which office, and the office it is
 * for, by name. A handoff sent before the sender was stored takes it from the incident's "handoff requested" history
 * entry (its acting person, and the incident's office then).
 */
export async function handoffView(tx: RepositoryFactory, h: HandoffRow) {
  let sender = { user_id: h.sender_user_id ?? null, person_id: h.sender_person_id ?? null, office_id: h.sender_office_id ?? null };
  if (!sender.person_id) {
    const sent = (await tx.repo(C.commandHistory).find({ where: { incident_id: h.incident_id, action: 'handoff_requested' } })).find(
      (r) => r.snapshot.current_handoff_id === h.id,
    );
    if (sent) sender = { user_id: sent.actor_user_id, person_id: sent.acting_person_id, office_id: sent.snapshot.office_id };
  }
  const person = sender.person_id ? await tx.repo(C.staffProfiles).findOne({ person_id: sender.person_id }) : null,
    office = sender.office_id ? await tx.repo(C.offices).get(sender.office_id) : null,
    destination = await tx.repo(C.offices).get(h.destination_office_id);
  return {
    ...h,
    sender_user_id: sender.user_id,
    sender_person_id: sender.person_id,
    sender_office_id: sender.office_id,
    sender_name: person?.display_name ?? null,
    sender_office_name: office?.name ?? null,
    destination_office_name: destination?.name ?? null,
  };
}

export async function requestHandoff(req: FastifyRequest, tx: RepositoryFactory, id: string, body: z.infer<typeof HandoffRequest>) {
  const { ctx, incident } = await scoped(req, tx, id, 'Respond');
  const digest = hash({ action: 'request_handoff', id, body, acting_person_id: ctx.person.id });
  const prior = await tx.repo(C.commandCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid });
  if (prior) {
    if (prior.request_hash !== digest || prior.result_kind !== 'case')
      throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This handoff was already sent with different details. Start a new handoff.');
    markNoChange(req);
    return staffBundle(req, tx, prior.result as CommandCaseRow);
  }
  assertVersion('command_cases', incident, body.expected_version, incident.ref);
  if (incident.public_updates.length >= 1000) throw new AppError(409, 'COMMAND_LOCAL_HISTORY_LIMIT', 'Local command history limit reached');
  if (incident.phase !== 'responding' || !incident.last_response)
    throw new AppError(409, 'RESPONSE_REQUIRED', 'Record an actual response before requesting receiving-office handoff');
  await tx.repo(C.offices).require(body.destination_office_id);
  const receiver = await canonicalPerson(tx, body.receiver_person_id);
  const acl = await tx.repo(C.commandAccess).findOne({ person_id: receiver.person_id });
  if (!receiver.super_admin) eventAllowed(acl?.event_ids ?? null, incident.event_id);
  if (
    (!receiver.super_admin && !acl?.office_ids.includes(body.destination_office_id)) ||
    (receiver.scope !== 'lgu' && !receiver.scope.includes(incident.barangay))
  )
    throw new AppError(400, 'RECEIVER_OUT_OF_SCOPE', 'Receiver must be assigned to the destination office and incident barangay');
  const handoff = await tx.repo(C.commandHandoffs).insert({
    incident_id: id,
    event_id: incident.event_id,
    destination_office_id: body.destination_office_id,
    barangay_id: incident.barangay_id,
    receiver_user_id: receiver.user_id,
    receiver_person_id: receiver.person_id,
    response_revision: incident.response_revision,
    summary: body.summary,
    reference: body.reference,
    state: 'pending',
    acknowledged_at: null,
    acknowledged_by_user_id: null,
    sender_user_id: ctx.user.id,
    sender_person_id: ctx.person.id,
    sender_office_id: incident.office_id,
  });
  const now = req.server.deps.clock.now().toISOString();
  const saved = await tx.repo(C.commandCases).update(
    id,
    {
      current_handoff_id: handoff.id,
      receiving_status: 'pending',
      public_updates: [
        ...incident.public_updates,
        {
          phase: incident.phase,
          message: 'Receiving coordination requested; admission is not confirmed',
          occurred_at: now,
          recorded_at: now,
        },
      ],
    },
    incident.version,
  );
  await record(req, tx, saved, 'handoff_requested', body.reference, ctx);
  await appendAudit(tx, req, {
    action: 'command.handoff_request',
    entity: 'command_incident',
    entity_id: id,
    before: { handoff_id: incident.current_handoff_id },
    after: { handoff_id: handoff.id },
  });
  await tx
    .repo(C.commandCommands)
    .insert({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid, request_hash: digest, result_kind: 'case', result: saved });
  return staffBundle(req, tx, saved);
}
export async function acknowledgeHandoff(req: FastifyRequest, tx: RepositoryFactory, id: string, body: z.infer<typeof HandoffAck>) {
  const ctx = await access(req, tx, 'Respond');
  const h = await tx.repo(C.commandHandoffs).require(id);
  const incident = await tx.repo(C.commandCases).require(h.incident_id);
  officeAllowed(ctx.offices, h.destination_office_id);
  eventAllowed(ctx.events, incident.event_id);
  assertInScope(ctx.person, 'sakuna', incident.barangay);
  if (ctx.viewingAs || ctx.user.id !== h.receiver_user_id || ctx.person.id !== h.receiver_person_id)
    throw new AppError(
      403,
      'ACTUAL_RECEIVER_REQUIRED',
      'Only the staff member receiving this handoff, signed in as themselves, can acknowledge it.',
    );
  const digest = hash({ action: 'ack_handoff', id, body, acting_person_id: ctx.person.id });
  const prior = await tx.repo(C.commandCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid });
  if (prior) {
    if (prior.request_hash !== digest || prior.result_kind !== 'case')
      throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This handoff was already sent with different details. Start a new handoff.');
    markNoChange(req);
    return { handoff: h, incident_version: (prior.result as CommandCaseRow).version };
  }
  assertVersion('command_cases', incident, body.expected_version);
  assertVersion('command_handoffs', h, body.handoff_expected_version);
  if (incident.phase !== 'responding' || incident.current_handoff_id !== h.id || incident.response_revision !== h.response_revision)
    throw new AppError(409, 'HANDOFF_DEPENDENCY_CHANGED', 'Receiver must acknowledge the current response/handoff revision');
  if (h.state === 'acknowledged') {
    markNoChange(req);
    await tx
      .repo(C.commandCommands)
      .insert({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid, request_hash: digest, result_kind: 'case', result: incident });
    return { handoff: h, incident_version: incident.version };
  }
  if (incident.public_updates.length >= 1000) throw new AppError(409, 'COMMAND_LOCAL_HISTORY_LIMIT', 'Local command history limit reached');
  const now = req.server.deps.clock.now().toISOString();
  const handoff = await tx
    .repo(C.commandHandoffs)
    .update(id, { state: 'acknowledged', acknowledged_at: now, acknowledged_by_user_id: ctx.user.id }, h.version);
  const saved = await tx.repo(C.commandCases).update(
    incident.id,
    {
      current_handoff_id: h.id,
      receiving_status: 'acknowledged',
      public_updates: [
        ...incident.public_updates,
        {
          phase: incident.phase,
          message: 'Receiving office acknowledged coordination; admission status is unavailable',
          occurred_at: now,
          recorded_at: now,
        },
      ],
    },
    incident.version,
  );
  await legacySync(req, tx, saved, 'Receiving office acknowledged the response');
  await record(req, tx, saved, 'handoff_acknowledged', body.acknowledgement, ctx);
  await appendAudit(tx, req, {
    action: 'command.handoff_ack',
    entity: 'command_incident',
    entity_id: incident.id,
    after: { handoff_id: h.id },
  });
  await tx
    .repo(C.commandCommands)
    .insert({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid, request_hash: digest, result_kind: 'case', result: saved });
  return { handoff, incident_version: saved.version };
}
