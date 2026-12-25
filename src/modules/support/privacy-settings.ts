import { isDeepStrictEqual } from 'node:util';
import type { FastifyRequest } from 'fastify';
import { C, type SystemSettingRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { assertSub, requireStaff } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';

/**
 * S1: who the LGU's Data Protection Officer is and whether the app lets residents send privacy requests. Nothing is
 * seeded: until the Super Admin fills it in, the officer is not named anywhere and the app says to write by e-mail.
 */
const KEY = 'privacy_officer';
interface PrivacyFields {
  officer_name: string | null;
  office_email: string | null;
  office_phone: string | null;
  in_app_requests: boolean;
}
type PrivacyOfficer = PrivacyFields & { updated_by: string | null };
const NOT_SET: PrivacyOfficer = { officer_name: null, office_email: null, office_phone: null, in_app_requests: false, updated_by: null };
const DETAILS = ['officer_name', 'office_email', 'office_phone'] as const;

const rowOf = (tx: RepositoryFactory) => tx.repo(C.systemSettings).findOne({ key: KEY });
const valueOf = (row: SystemSettingRow | null): PrivacyOfficer => ({ ...NOT_SET, ...(row?.value as Partial<PrivacyOfficer> | undefined) });
const dto = (row: SystemSettingRow | null, can_edit: boolean) => ({
  ...valueOf(row),
  version: row?.version ?? 0,
  updated_at: row?.updated_at ?? null,
  can_edit,
});

/** The officer's name for the staff list's note, or null while it is not set. */
export const officerName = async (tx: RepositoryFactory) => valueOf(await rowOf(tx)).officer_name;

export async function privacySettings(req: FastifyRequest) {
  const { person } = await requireStaff(req);
  assertSub(person, 'support', 'Privacy requests');
  return dto(await rowOf(req.server.deps.store), person.superAdmin);
}

/** What the app shows. The officer goes out only while requests are on, so a half-filled setting never reaches residents. */
export async function privacyContact(req: FastifyRequest) {
  const v = valueOf(await rowOf(req.server.deps.store));
  return {
    in_app_requests: v.in_app_requests,
    officer:
      v.in_app_requests && v.officer_name && v.office_email && v.office_phone
        ? { name: v.officer_name, email: v.office_email, phone: v.office_phone }
        : null,
  };
}

export async function putPrivacySettings(req: FastifyRequest, input: PrivacyFields & { expected_version: number }) {
  const { person, actor } = await requireStaff(req);
  if (!person.superAdmin) throw new AppError(403, 'SUPER_ADMIN_ONLY', 'Only the Super Admin can change this.');
  const next: PrivacyFields = {
    officer_name: input.officer_name || null,
    office_email: input.office_email || null,
    office_phone: input.office_phone || null,
    in_app_requests: input.in_app_requests,
  };
  return req.server.deps.store.run(async (tx) => {
    const row = await rowOf(tx);
    assertVersion('privacy_settings', { id: KEY, version: row?.version ?? 0 }, input.expected_version);
    const missing = DETAILS.filter((k) => next[k] === null);
    if (next.in_app_requests && missing.length)
      throw new AppError(400, 'OFFICER_DETAILS_REQUIRED', "Fill in the officer's name, e-mail and phone first.", { missing });
    const { updated_by: _by, ...before } = valueOf(row);
    if (isDeepStrictEqual(before, next)) {
      markNoChange(req);
      return dto(row, true);
    }
    const repo = tx.repo(C.systemSettings);
    const value = { ...next, updated_by: actor.name };
    const saved = row ? await repo.update(row.id, { value }, row.version) : await repo.insert({ key: KEY, value });
    await appendAudit(tx, req, {
      action: 'privacy_settings.update',
      entity: 'privacy_settings',
      entity_id: KEY,
      before,
      after: next,
    });
    return dto(saved, true);
  });
}
