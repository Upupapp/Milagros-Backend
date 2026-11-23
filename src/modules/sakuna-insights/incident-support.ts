import type { FastifyRequest } from 'fastify';
import { C } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { assertInScope, assertSub, requireStaff } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { scoped } from '../command/access.ts';
import { bytes } from '../command/media.ts';

/**
 * The legacy report's photo, under the record's own gate (Incident reports + barangay scope), as authenticated bytes.
 * The older signed-URL read (GET /files/:id/url) is gated at Sakuna-tab level only, so the portal's legacy detail uses
 * this one. Command-managed rows answer 409: their evidence has its own route.
 */
export async function legacyPhoto(req: FastifyRequest, idOrRef: string) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'sakuna', 'Incident reports');
  const { store } = req.server.deps;
  const r = (await store.repo(C.incidents).get(idOrRef)) ?? (await store.repo(C.incidents).findOne({ ref: idOrRef }));
  if (!r) throw new AppError(404, 'NOT_FOUND', `No incident report "${idOrRef}"`);
  // Scope first: an out-of-scope caller learns nothing about whether the report is command-managed.
  assertInScope(ctx.person, 'sakuna', r.barangay);
  if (r.command_managed) throw new AppError(409, 'COMMAND_ENDPOINT_REQUIRED', 'Use the command incident evidence route');
  if (!r.photo_file_id) throw new AppError(404, 'NO_PHOTO', 'This report has no photo');
  const file = await store.repo(C.files).get(r.photo_file_id);
  const data = file && file.attached_to?.entity === 'incident' && file.attached_to.entity_id === r.id ? await bytes(req, file) : null;
  if (!file || !data) throw new AppError(404, 'EVIDENCE_UNAVAILABLE', 'The photo bytes are unavailable');
  return { file, data };
}

/**
 * A resident reporter's name and mobile for a call-back, nothing more (Q-17). Off unless INCIDENT_REPORTER_CONTACT=on; then Command & response
 * Respond on an in-scope case. Every read leaves an audit row naming the fields returned, never their values.
 */
export async function commandReporter(req: FastifyRequest, id: string) {
  await requireStaff(req);
  if (req.server.config.INCIDENT_REPORTER_CONTACT !== 'on')
    throw new AppError(403, 'POLICY_PENDING', 'Reporter contact is withheld until the data privacy decision (Q-17)');
  const { store } = req.server.deps;
  return store.run(async (tx) => {
    const { incident } = await scoped(req, tx, id, 'Respond');
    if (!incident.owner_user_id) throw new AppError(404, 'NO_RESIDENT_REPORTER', 'Staff intake: the reporter is recorded on the case');
    const account = await tx.repo(C.residentAccounts).findOne({ user_id: incident.owner_user_id });
    if (!account) throw new AppError(404, 'NO_RESIDENT_REPORTER', 'The reporting account is no longer available');
    const out = {
      name: [account.first_name, account.middle_name, account.last_name, account.suffix].filter(Boolean).join(' '),
      mobile: account.mobile,
    };
    await appendAudit(tx, req, {
      action: 'command.reporter_read',
      entity: 'command_incident',
      entity_id: incident.id,
      after: { fields: ['name', 'mobile'] },
    });
    return out;
  });
}
