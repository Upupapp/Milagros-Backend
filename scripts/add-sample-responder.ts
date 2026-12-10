// E2E 10 Dec 2026 (flow 05): adds a second synthetic responder, so a response team can be sent while the only other
// responder is still deployed on another incident. Staging signs in through Firebase, so POST /staff/users cannot create
// a staff member there (501 NOT_SUPPORTED); this writes the person directly to the data store, with one system audit
// row per record. The person cannot sign in (no Firebase account): they only appear on rosters.
//
// What it writes, and nothing else (no incident, assignment, reservation or existing roster is read for change):
//   users + staff_profiles   person `sample-responder-2`, "Sample Responder Two (test)", scope lgu, no grants
//   command_office_access    the MDRRMO office (so the person can be on that office's rosters)
// It is idempotent: a second run finds the person and changes nothing. The new team itself is created afterwards through
// the API (POST /staff/command-resources), so it gets the normal checks, history and audit.
//
// Reads the same settings as the server (environment, or ENV_FILE / .env.local). The data store must be the file store,
// and the server must be STOPPED (the store holds a lock on its folder):
//
//   npx tsx scripts/add-sample-responder.ts --dry-run    say what it would write, change nothing
//   npx tsx scripts/add-sample-responder.ts              write it
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDataStore } from '../src/adapters/data/index.ts';
import { loadConfig } from '../src/config/env.ts';
import { C } from '../src/data/collections.ts';
import { systemClock } from '../src/ports/clock.ts';
import { randomIdGen } from '../src/ports/idgen.ts';
import type { RepositoryFactory } from '../src/ports/repository.ts';

export const SAMPLE_RESPONDER = {
  person_id: 'sample-responder-2',
  name: 'Sample Responder Two (test)',
  role_title: 'Sample responder (test data)',
} as const;
const ACTOR = 'System: add-sample-responder (E2E 10 Dec 2026)';

async function audit(tx: RepositoryFactory, action: string, entity: string, id: string, after: unknown) {
  await tx.repo(C.auditLog).insert({
    actor_user_id: null,
    actor_person_id: null,
    actor_name: ACTOR,
    viewing_as_person_id: null,
    viewing_as_name: null,
    action,
    entity,
    entity_id: id,
    before: null,
    after,
    request_id: null,
    ip: null,
  });
}

/** Adds the sample responder if missing. Returns what was (or, with `dry`, would be) written. */
export async function addSampleResponder(tx: RepositoryFactory, dry: boolean) {
  const { person_id, name, role_title } = SAMPLE_RESPONDER;
  const done: string[] = [];
  const office = await tx.repo(C.offices).findOne({ key: 'mdrrmo' });
  if (!office) throw new Error('No MDRRMO office in this dataset; nothing written.');
  let profile = await tx.repo(C.staffProfiles).findOne({ person_id });
  if (!profile) {
    done.push(`staff member ${person_id} "${name}" (scope: whole LGU, no permissions, cannot sign in)`);
    if (!dry) {
      const user = await tx.repo(C.users).insert({
        auth_uid: `no-sign-in:${person_id}:${randomUUID()}`,
        kind: 'staff',
        email: null,
        mobile: null,
        display_name: name,
        person_id,
        disabled_at: null,
        token_version: 0,
        demo: true,
      });
      profile = await tx.repo(C.staffProfiles).insert({
        user_id: user.id,
        person_id,
        display_name: name,
        role_title,
        role_key: null,
        super_admin: false,
        scope: 'lgu',
      });
      await audit(tx, 'sample_responder.staff_created', 'staff_profile', profile.id, { person_id, name, user_id: user.id });
    }
  }
  const acl = await tx.repo(C.commandAccess).findOne({ person_id });
  if (!acl?.office_ids.includes(office.id)) {
    done.push(`command office access: ${office.name}`);
    if (!dry) {
      const office_ids = [...new Set([...(acl?.office_ids ?? []), office.id])].sort();
      const row = acl
        ? await tx.repo(C.commandAccess).update(acl.id, { office_ids }, acl.version)
        : await tx.repo(C.commandAccess).insert({ person_id, office_ids, event_ids: null });
      await audit(tx, 'sample_responder.command_office_access', 'command_office_access', row.id, { person_id, office_ids });
    }
  }
  return { person_id, office_id: office.id, office_name: office.name, written: done };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dry = process.argv.includes('--dry-run');
  const config = loadConfig({ BACKGROUND_WORKER: 'off', LOG_LEVEL: 'silent' });
  if (config.DATA_ADAPTER !== 'file') throw new Error(`Expected the file data store; this dataset uses ${config.DATA_ADAPTER}.`);
  const store = createDataStore(config, systemClock, randomIdGen);
  try {
    const r = dry ? await store.read((tx) => addSampleResponder(tx, true)) : await store.run((tx) => addSampleResponder(tx, false));
    console.log(JSON.stringify(r, null, 2));
    console.log(
      r.written.length
        ? dry
          ? `\nWould write ${r.written.length} item(s). Run again without --dry-run to write them.`
          : `\nWrote ${r.written.length} item(s), each with a system audit row (sample_responder.*).`
        : '\nNothing to do: the sample responder is already there.',
    );
  } finally {
    await store.close();
  }
}
