import { C } from '../data/collections.ts';
import { BARANGAYS, OFFICE_SEEDS, STATUS_LABELS, SYSTEM_SETTINGS } from '../modules/reference/data.ts';
import { barangayId } from '../modules/reference/barangay-ref.ts';
import { systemAudit } from '../modules/access/role-rulings.ts';
import { madeItems, withEveryProgram } from '../modules/access/made-items.ts';
import { shippedRoles } from '../modules/access/shipped-roles.ts';
import type { DataStore, Row, CollectionSpec, NewRow, RepositoryFactory } from '../ports/repository.ts';

/**
 * Upsert by natural key: inserts what is missing, updates what drifted, never duplicates. Idempotent. `keep` leaves a row as
 * it is; `changed` hears of each row it updated.
 */
async function upsert<T extends Row, K extends keyof T & string>(
  tx: RepositoryFactory,
  spec: CollectionSpec<T>,
  key: K,
  rows: NewRow<T>[],
  keep?: (existing: T) => boolean,
  changed?: (before: T, after: T) => Promise<void>,
) {
  const repo = tx.repo(spec);
  let inserted = 0;
  let updated = 0;
  for (const data of rows) {
    const existing = await repo.findOne({ [key]: (data as unknown as T)[key] } as unknown as Partial<T>);
    if (!existing) {
      await repo.insert(data);
      inserted++;
    } else if (keep?.(existing)) {
      continue;
    } else if (
      Object.entries(data)
        .filter(([k]) => k !== 'id')
        .some(([k, v]) => JSON.stringify((existing as Record<string, unknown>)[k]) !== JSON.stringify(v))
    ) {
      const { id: _id, ...rest } = data as NewRow<T> & { id?: string };
      const after = await repo.update(existing.id, rest as never);
      await changed?.(existing, after);
      updated++;
    }
  }
  return { inserted, updated };
}

/** Reference data every environment needs (barangays, offices, status labels, settings). Safe to run on every boot. */
export async function seedReference(store: DataStore) {
  return store.run(async (tx) => {
    const { tulong } = await madeItems(tx);
    return {
      barangays: await upsert(
        tx,
        C.barangays,
        'code',
        BARANGAYS.map((b) => ({ ...b, id: barangayId(b.code), hall_address: null })),
      ),
      offices: await upsert(tx, C.offices, 'key', OFFICE_SEEDS),
      status_labels: await upsert(
        tx,
        C.statusLabels,
        'key',
        STATUS_LABELS.map((s, sort) => ({ ...s, sort })),
      ),
      roles: await upsert(
        tx,
        C.roles,
        'key',
        // With the programs the LGU made since, for a role that has every program (decided 26 Dec 2026).
        shippedRoles().map((r) => ({ ...r, grant: withEveryProgram(r.grant, tulong) })),
        // Roles edited in the portal (v1.1) keep their edits across restarts (BE-12: applyRoleRulings adds an owner ruling to
        // an edited role and to the people who hold the role, once). A deleted one stays as it was when deleted.
        (existing) => !!existing.customized_at || !!existing.deleted_at,
        // A built-in role that this version calls something else: the audit log keeps what it was called, which tells who is
        // still called that (followRoleTitles, right after this).
        async (before, after) => {
          if (before.title !== after.title)
            await systemAudit(tx, 'role.update', 'role', after.key, { title: before.title }, { title: after.title });
        },
      ),
      system_settings: await upsert(
        tx,
        C.systemSettings,
        'key',
        Object.entries(SYSTEM_SETTINGS).map(([key, value]) => ({ key, value })),
      ),
    };
  });
}
