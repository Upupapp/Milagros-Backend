import { C } from '../data/collections.ts';
import { BARANGAYS, OFFICE_SEEDS, STATUS_LABELS, SYSTEM_SETTINGS } from '../modules/reference/data.ts';
import { barangayId } from '../modules/reference/barangay-ref.ts';
import { ROLES } from '../modules/access/portal/roles.ts';
import { withBackendRulings } from '../modules/access/role-rulings.ts';
import { withCurrentSubs } from '../modules/access/retired-subs.ts';
import type { DataStore, Row, CollectionSpec, NewRow, RepositoryFactory } from '../ports/repository.ts';

/** Upsert by natural key: inserts what is missing, updates what drifted, never duplicates. Idempotent. */
async function upsert<T extends Row, K extends keyof T & string>(
  tx: RepositoryFactory,
  spec: CollectionSpec<T>,
  key: K,
  rows: NewRow<T>[],
  keep?: (existing: T) => boolean,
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
      await repo.update(existing.id, rest as never);
      updated++;
    }
  }
  return { inserted, updated };
}

/** Reference data every environment needs (barangays, offices, status labels, settings). Safe to run on every boot. */
export async function seedReference(store: DataStore) {
  return store.run(async (tx) => ({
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
      ROLES.map((r) => ({
        key: r.key,
        title: r.title,
        office: r.office,
        group: r.group,
        level: r.level,
        basis: r.basis,
        listed: r.listed,
        scope: r.scope,
        note: r.note ?? null,
        // A retired sub function the vendored list may still name is stored as the page it merged into (retired-subs.ts).
        // An owner ruling the vendored list does not carry is added here (role-rulings.ts, backendOnly).
        grant: withBackendRulings(r.key, withCurrentSubs(structuredClone(r.grant))),
      })),
      // Roles edited in the portal (v1.1) keep their edits across restarts (BE-12: applyRoleRulings adds an owner ruling to
      // an edited role and to the people who hold the role, once).
      (existing) => !!existing.customized_at,
    ),
    system_settings: await upsert(
      tx,
      C.systemSettings,
      'key',
      Object.entries(SYSTEM_SETTINGS).map(([key, value]) => ({ key, value })),
    ),
  }));
}
