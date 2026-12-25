import { C, type ServiceRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { Clock } from '../../ports/clock.ts';
import type { DataStore, RepositoryFactory } from '../../ports/repository.ts';
import type { Person } from '../access/engine.ts';
import type { ServiceDefinition } from './portal/service-def.ts';
import { APP_DESCRIPTIONS, DOKYU_INITIAL_OFFER, MOBILE_CATALOG, SAMPLE_SUFFIX, SAMPLE_VALUES, hasSampleText } from './seed.ts';
import { canonicalServiceKey } from './keys.ts';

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
const offered = (s: Pick<ServiceRow, 'status' | 'published_version'>) =>
  s.published_version !== null && (s.status === 'Published' || s.status === 'Paused');

/** A published Dokyu service that has been taken out of the app (Archived). */
export const switchedOff = (s: Pick<ServiceRow, 'kind' | 'status' | 'published_version'>) =>
  s.kind === 'dokyu' && s.status === 'Archived' && s.published_version !== null;

/** 409 for any new Dokyu request (app, walk-in, draft sent, re-application) under a switched-off service. */
export function assertDokyuOffered(s: Pick<ServiceRow, 'key' | 'kind' | 'status' | 'published_version'>, name: string) {
  if (s.kind === 'dokyu' && !offered(s)) {
    throw new AppError(
      409,
      'DOKYU_SERVICE_NOT_OFFERED',
      `${name} is no longer offered, so it cannot be requested. Requests already filed are still being handled.`,
      { service_key: s.key, status: s.status },
    );
  }
}

type DokyuAdminAction = 'add' | 'copy' | 'publish' | 'restore';
const ACTION_WORDS: Record<DokyuAdminAction, string> = { add: 'add', copy: 'copy', publish: 'publish', restore: 'switch back on' };

/**
 * Kim's answer 4: only the Super Admin may add, copy or switch back on a Dokyu service, or publish one that is not in the
 * app (a brand-new draft, a switched-off service). Kim, 11 Nov: the managers of an active service publish its new
 * versions (catalog/service.ts mayPublish). Tulong is unchanged.
 */
export const mayDokyuAdmin = (p: Person, kind: string) => kind !== 'dokyu' || p.superAdmin;
export function assertDokyuAdmin(p: Person, kind: string, action: DokyuAdminAction) {
  if (!mayDokyuAdmin(p, kind)) {
    throw new AppError(403, 'SUPER_ADMIN_ONLY', `Only the Super Admin can ${ACTION_WORDS[action]} a Dokyu service`, {
      tab: 'dokyu',
      action,
    });
  }
}

// ---- the one-time migration for existing data (file adapter and Postgres alike: it goes through the repository port)

export const DOKYU_TWO_SETTING = 'catalog_dokyu_two_services';
const NOTE = 'Status set to Archived (Dokyu limited to two documents, DOKYU-TWO-SERVICES.md)';

export const SAMPLE_MARKS_SETTING = 'catalog_template_sample_marks';

/**
 * Once per environment (Kim, 11 Nov): the template fee and processing time of an offered service seeded before the
 * change (SAMPLE_VALUES, the live-birth copy) get the sample suffix in its stored versions, so they never read as fact.
 * Only text still equal to the app template is changed; anything staff wrote is left alone. The amount stays (parseFee
 * ignores the suffix). One system audit row per service changed (service.mark_sample).
 */
export async function markTemplateSamples(store: DataStore, clock: Clock): Promise<string[] | null> {
  return store.run(async (tx) => {
    if (await tx.repo(C.systemSettings).findOne({ key: SAMPLE_MARKS_SETTING })) return null;
    const changed: string[] = [];
    for (const m of MOBILE_CATALOG.documentTypes.filter((x) => SAMPLE_VALUES.has(x.key))) {
      const key = canonicalServiceKey(m.key);
      let touched = false;
      for (const v of await tx.repo(C.serviceVersions).all({ service_key: key })) {
        const def = v.definition as unknown as ServiceDefinition;
        const fee = def.fee === m.fee ? `${m.fee}${SAMPLE_SUFFIX}` : def.fee;
        const days = def.days === m.days ? `${m.days}${SAMPLE_SUFFIX}` : def.days;
        if (fee === def.fee && days === def.days) continue;
        await tx.repo(C.serviceVersions).update(v.id, { definition: { ...def, fee, days } as unknown as Record<string, unknown> });
        touched = true;
      }
      if (touched) {
        await systemAudit(
          tx,
          'service.mark_sample',
          'service',
          key,
          { fee: m.fee, days: m.days },
          { fee: `${m.fee}${SAMPLE_SUFFIX}`, days: `${m.days}${SAMPLE_SUFFIX}`, reason: 'template_values_not_confirmed' },
        );
        changed.push(key);
      }
    }
    await tx.repo(C.systemSettings).insert({ key: SAMPLE_MARKS_SETTING, value: { applied_at: clock.now().toISOString(), changed } });
    return changed;
  });
}

export const APP_DESCRIPTIONS_SETTING = 'catalog_app_descriptions';
/** The description the seed gave the death certificate before 26 Dec 2026. Staff never wrote it. */
export const OLD_SEEDED_DESCRIPTION =
  "Sample service: the fee, processing time and requirements are samples until the Municipal Civil Registrar's Office confirms them.";

/**
 * Once per environment (T30, 26 Dec 2026): a service in the catalogue (Archived ones too) that never had a description,
 * in any version, gets the app's own text (APP_DESCRIPTIONS), in the live version and in an open draft. The draft is
 * filled with it so a Dokyu manager, who may not publish a changed description, can still publish the rest. Staff text
 * stays; a description staff emptied stays empty, because an older version still has it. The seed's own sentence on the
 * death certificate counts as not written by staff, and is replaced as long as the service still reads as a sample
 * without it. No new version, no publish event, no notice; one system audit row per service (service.fill_description).
 */
export async function fillAppDescriptions(store: DataStore, clock: Clock): Promise<string[] | null> {
  return store.run(async (tx) => {
    if (await tx.repo(C.systemSettings).findOne({ key: APP_DESCRIPTIONS_SETTING })) return null;
    const filled: string[] = [];
    for (const [key, description] of Object.entries(APP_DESCRIPTIONS)) {
      const svc = await tx.repo(C.services).findOne({ key });
      if (!svc || svc.published_version === null) continue;
      const versions = await tx.repo(C.serviceVersions).all({ service_key: key });
      const textOf = (v: (typeof versions)[number]) => ((v.definition as unknown as ServiceDefinition).description ?? '').trim();
      const live = versions.find((v) => v.number === svc.published_version);
      if (!live) continue;
      const before = textOf(live);
      if (before === OLD_SEEDED_DESCRIPTION) {
        const def = live.definition as unknown as ServiceDefinition;
        if (hasSampleText(def) && !hasSampleText({ ...def, description })) continue;
      } else if (versions.some((v) => textOf(v) !== '')) continue;
      // Only the live version and an open draft, and only where the text is still the one being replaced.
      for (const v of versions) {
        if ((v.number !== svc.published_version && v.number !== svc.draft_version) || textOf(v) !== before) continue;
        await tx.repo(C.serviceVersions).update(v.id, { definition: { ...v.definition, description } });
      }
      const reason = 'app_description';
      await systemAudit(tx, 'service.fill_description', 'service', key, { description: before }, { description, reason });
      filled.push(key);
    }
    const value = { applied_at: clock.now().toISOString(), filled };
    await tx.repo(C.systemSettings).insert({ key: APP_DESCRIPTIONS_SETTING, value });
    return filled;
  });
}

/** A system audit row: there is no HTTP request at boot, so it is written directly with the system as actor. */
async function systemAudit(tx: RepositoryFactory, action: string, entity: string, entityId: string, before: unknown, after: unknown) {
  await tx.repo(C.auditLog).insert({
    actor_user_id: null,
    actor_person_id: null,
    actor_name: 'system',
    viewing_as_person_id: null,
    viewing_as_name: null,
    action,
    entity,
    entity_id: entityId,
    before,
    after,
    request_id: null,
    ip: null,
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
        await tx.repo(C.serviceVersions).update(row.id, {
          definition: {
            ...def,
            status: 'Archived',
            history: [...(def.history ?? []), { version: def.version, by: 'system', note: NOTE }],
          } as unknown as Record<string, unknown>,
        });
      }
      await tx.repo(C.services).update(svc.id, { status: 'Archived' });
      await systemAudit(
        tx,
        'service.archive',
        'service',
        svc.key,
        { status: svc.status },
        { status: 'Archived', reason: 'dokyu_two_services' },
      );
      switched.push(svc.key);
    }
    const value = { applied_at: at, offered: [...DOKYU_INITIAL_OFFER], switched_off: switched };
    await tx.repo(C.systemSettings).insert({ key: DOKYU_TWO_SETTING, value });
    await systemAudit(tx, 'settings.catalog_dokyu_two_services.apply', 'system_setting', DOKYU_TWO_SETTING, null, value);
    return switched;
  });
}
