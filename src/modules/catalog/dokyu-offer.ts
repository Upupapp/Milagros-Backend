import { C, type ServiceRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { Clock } from '../../ports/clock.ts';
import type { DataStore, RepositoryFactory } from '../../ports/repository.ts';
import type { Person } from '../access/engine.ts';
import type { ServiceDefinition } from './portal/service-def.ts';
import { DOKYU_INITIAL_OFFER } from './seed.ts';

/**
 * Dokyu limited to two documents (DOKYU-TWO-SERVICES.md, Kim 11 Nov 2026).
 *
 * The allow-list is the data: a Dokyu service is offered to residents while its stored status is Published or Paused
 * (Paused: listed, closed for now). A switched-off service is stored as Archived: out of the app, closed to new requests,
 * its versions, requests and audit trail kept. Only the Super Admin can put a Dokyu service into the app (add, copy,
 * publish a new service, restore), so the list changes only through them, and a restore needs no code change. The seed
 * (DOKYU_INITIAL_OFFER) and the one-time migration below set the initial state.
 */

/** Whether residents may file a new request for the service now (Paused services refuse later, with SERVICE_CLOSED). */
export const offered = (s: Pick<ServiceRow, 'status' | 'published_version'>) => s.published_version !== null && (s.status === 'Published' || s.status === 'Paused');

/** A published Dokyu service that has been taken out of the app (Archived). */
export const switchedOff = (s: Pick<ServiceRow, 'kind' | 'status' | 'published_version'>) => s.kind === 'dokyu' && s.status === 'Archived' && s.published_version !== null;

/** 409 for any new Dokyu request (app, walk-in, draft sent, re-application) under a switched-off service. */
export function assertDokyuOffered(s: Pick<ServiceRow, 'key' | 'kind' | 'status' | 'published_version'>, name: string) {
  if (s.kind === 'dokyu' && !offered(s)) {
    throw new AppError(409, 'DOKYU_SERVICE_NOT_OFFERED', `${name} is no longer offered, so it cannot be requested. Requests already filed are still being handled.`, { service_key: s.key, status: s.status });
  }
}

export type DokyuAdminAction = 'add' | 'copy' | 'publish' | 'restore';
const ACTION_WORDS: Record<DokyuAdminAction, string> = { add: 'add', copy: 'copy', publish: 'publish', restore: 'switch back on' };

/**
 * Kim's answer 4: only the Super Admin may add, copy or switch back on a Dokyu service, or publish one that is not in the
 * app (a brand-new draft, a switched-off service). Kim, 11 Nov: the managers of an active service publish its new
 * versions (catalog/service.ts mayPublish). Tulong is unchanged.
 */
export const mayDokyuAdmin = (p: Person, kind: string) => kind !== 'dokyu' || p.superAdmin;
export function assertDokyuAdmin(p: Person, kind: string, action: DokyuAdminAction) {
  if (!mayDokyuAdmin(p, kind)) {
    throw new AppError(403, 'SUPER_ADMIN_ONLY', `Only the Super Admin can ${ACTION_WORDS[action]} a Dokyu service`, { tab: 'dokyu', action });
  }
}

// ---- the one-time migration for existing data (file adapter and Postgres alike: it goes through the repository port)

export const DOKYU_TWO_SETTING = 'catalog_dokyu_two_services';
const NOTE = 'Status set to Archived (Dokyu limited to two documents, DOKYU-TWO-SERVICES.md)';

/** A system audit row: there is no HTTP request at boot, so it is written directly with the system as actor. */
async function systemAudit(tx: RepositoryFactory, action: string, entity: string, entityId: string, before: unknown, after: unknown) {
  await tx.repo(C.auditLog).insert({
    actor_user_id: null, actor_person_id: null, actor_name: 'system', viewing_as_person_id: null, viewing_as_name: null,
    action, entity, entity_id: entityId, before, after, request_id: null, ip: null,
  });
}

/**
 * Runs once per environment, at boot after the catalogue seed: switches off every Dokyu service in the app (Published or
 * Paused) that is not in DOKYU_INITIAL_OFFER, the way a staff archive does (status, the live version's status and history),
 * with one system audit row per service (`service.archive`, reason `dokyu_two_services`). Only Dokyu services are read or
 * written. Drafts are left alone (only the Super Admin can publish them). The setting row records that it ran, so a later
 * boot changes nothing and a service the Super Admin switches back on stays on. Returns the keys it switched off.
 */
export async function applyDokyuTwoServices(store: DataStore, clock: Clock): Promise<string[] | null> {
  return store.run(async (tx) => {
    if (await tx.repo(C.systemSettings).findOne({ key: DOKYU_TWO_SETTING })) return null;
    const at = clock.now().toISOString();
    const switched: string[] = [];
    const rows = (await tx.repo(C.services).all({ kind: 'dokyu' })).sort((a, b) => a.key.localeCompare(b.key));
    for (const svc of rows) {
      if (svc.kind !== 'dokyu' || !offered(svc) || DOKYU_INITIAL_OFFER.includes(svc.key)) continue;
      const row = await tx.repo(C.serviceVersions).findOne({ service_key: svc.key, number: svc.published_version! });
      if (row) {
        const def = row.definition as unknown as ServiceDefinition;
        await tx.repo(C.serviceVersions).update(row.id, { definition: { ...def, status: 'Archived', history: [...(def.history ?? []), { version: def.version, by: 'system', note: NOTE }] } as unknown as Record<string, unknown> });
      }
      await tx.repo(C.services).update(svc.id, { status: 'Archived' });
      await systemAudit(tx, 'service.archive', 'service', svc.key, { status: svc.status }, { status: 'Archived', reason: 'dokyu_two_services' });
      switched.push(svc.key);
    }
    const value = { applied_at: at, offered: [...DOKYU_INITIAL_OFFER], switched_off: switched };
    await tx.repo(C.systemSettings).insert({ key: DOKYU_TWO_SETTING, value });
    await systemAudit(tx, 'settings.catalog_dokyu_two_services.apply', 'system_setting', DOKYU_TWO_SETTING, null, value);
    return switched;
  });
}
