/**
 * Backend-only (NOT vendored). Owner rulings that change a built-in role people may already hold. The role itself changes
 * in the Admin Portal's roles.ts and is re-vendored (portal/roles.ts); the stored roles follow on the next boot
 * (seed/reference.ts). But giving a role copies its grant to the person (grants.ts applyRoleTo), so people who already
 * hold it keep the old access until the role is applied again. A ruling here names what changed, read from the vendored
 * role list (never written out by hand), and applyRoleRulings brings existing holders up to it once per environment.
 *
 * A ruling is an owner decision, recorded with its date. It is not a legal source: which office does what in this app is
 * the owner's and the LGU's call (portal docs/ROLES.md, "What does NOT come from a source").
 */
import { isDeepStrictEqual } from 'node:util';
import { C } from '../../data/collections.ts';
import type { Clock } from '../../ports/clock.ts';
import type { DataStore, RepositoryFactory } from '../../ports/repository.ts';
import { roleByKey } from './portal/roles.ts';
import { TABS, tabByKey } from './portal/nav.ts';
import type { Person, TabGrant } from './portal/types.ts';

type Grant = Record<string, TabGrant>;

interface RoleRuling {
  /** Stable id; the setting `access_ruling_<id>` records that existing holders were brought up to it. */
  id: string;
  /** The day the owner decided (YYYY-MM-DD). */
  decided: string;
  /** The decision, as recorded. */
  decision: string;
  /** Role key → the part of its (vendored) grant the ruling added. */
  adds: Record<string, Grant>;
  /**
   * True when the items stay another office's: working them lets the role answer their chats with that office's quick
   * replies, but not edit that office's quick replies, office hours or automatic reply (request-chat/offices.ts).
   */
  officeToolsStay: boolean;
}

/** The two Dokyu documents the owner kept (DOKYU-TWO-SERVICES.md), by their portal item; roles.ts calls them MSWDO_CIVIL. */
export const CIVIL_DOCS_FOR_MSWDO = ['Live Birth copy', 'Death Certificate copy'] as const;
/** The Dokyu sub functions the MSWDO works them in: the request queue and pickup. */
const MSWDO_DOKYU_SUBS = ['Request queue', 'Release & pickup'];

/** The vendored role's grant narrowed to the given Dokyu items and sub functions. */
function dokyuPart(roleKey: string, items: readonly string[], subs: string[]): Grant {
  const g = roleByKey(roleKey)?.grant['dokyu'];
  if (!g) return {};
  const slugs = tabByKey('dokyu')!.subs.filter((s) => subs.includes(s.label)).map((s) => s.slug);
  return { dokyu: { subs: g.subs.filter((s) => slugs.includes(s)), items: Object.fromEntries(items.filter((i) => g.items[i]).map((i) => [i, [...g.items[i]!]])) } };
}

export const ROLE_RULINGS: readonly RoleRuling[] = [
  {
    id: 'mswdo_dokyu_civil_docs',
    decided: '2026-11-17',
    decision:
      'Owner, 17 Nov 2026: "Dokyu should only be for birth and death cert" and "it is also part of MSWDO". MSWDO staff process '
      + 'the Certificate of Live Birth (certified copy) and Death Certificate (certified copy) requests; the issuing office stays '
      + 'the Office of the Municipal Civil Registrar on the request, the catalogue, the resident\'s screens, chat and notices. '
      + 'Portal roles.ts (FE-19, 7799c6d): the MSWDO head gets View, Process, Approve and Release on them, its staff View, '
      + 'Process and Release, on the Request queue and Release & pickup. The Civil Registrar roles are unchanged.',
    adds: Object.fromEntries(['mswdo', 'mswdo-staff'].map((k) => [k, dokyuPart(k, CIVIL_DOCS_FOR_MSWDO, MSWDO_DOKYU_SUBS)])),
    officeToolsStay: true,
  },
];

/** `base` plus `add`: sub functions, items and actions joined, in the portal's tab, sub function and action order. */
function mergeGrant(base: Grant, add: Grant): Grant {
  const out: Grant = structuredClone(base);
  for (const [key, g] of Object.entries(add)) {
    const tab = tabByKey(key)!;
    const cur = out[key] ?? { subs: [], items: {} };
    const subs = new Set([...cur.subs, ...g.subs]);
    const items = { ...cur.items };
    for (const [item, actions] of Object.entries(g.items)) {
      const have = new Set([...(items[item] ?? []), ...actions]);
      items[item] = tab.actions.filter((a) => have.has(a));
    }
    out[key] = { subs: tab.subs.map((s) => s.slug).filter((s) => subs.has(s)), items };
  }
  return Object.fromEntries(TABS.filter((t) => out[t.key]).map((t) => [t.key, out[t.key]!]));
}

/**
 * Whether the person works the item only because a ruling lent it to their role while it stays another office's
 * (officeToolsStay): MSWDO staff on the two Civil Registrar documents.
 */
export function lentByRuling(p: Pick<Person, 'roleKey' | 'superAdmin'>, kind: string, item: string): boolean {
  if (p.superAdmin || !p.roleKey) return false;
  return ROLE_RULINGS.some((r) => r.officeToolsStay && !!r.adds[p.roleKey!]?.[kind]?.items[item]);
}

export const rulingSetting = (r: Pick<RoleRuling, 'id'>) => `access_ruling_${r.id}`;

/** A system audit row: there is no HTTP request at boot, so it is written directly with the system as actor. */
async function systemAudit(tx: RepositoryFactory, action: string, entity: string, entityId: string, before: unknown, after: unknown) {
  await tx.repo(C.auditLog).insert({
    actor_user_id: null, actor_person_id: null, actor_name: 'system', viewing_as_person_id: null, viewing_as_name: null,
    action, entity, entity_id: entityId, before, after, request_id: null, ip: null,
  });
}

interface RulingOutcome { id: string; roles: string[]; holders: string[] }

/**
 * Existing holders. Giving a role copies its grant to the person (grants.ts applyRoleTo); a later change to the role does
 * not reach them until the role is applied again. So, once per environment and ruling, at boot after the reference seed:
 * - every stored role the ruling names that staff edited (customized_at; the reference seed leaves those alone, while it
 *   brings unedited built-in roles up to the vendored list) gets the ruling's access added;
 * - every staff member whose role_key is one of those roles (not the Super Admin) gets it added to their own grants.
 * Additive only: nothing anyone holds is taken away, scope is untouched, and someone who already has it is left as is.
 * One system audit row per role and per person changed (`role.ruling` / `staff_user.grants.ruling`) and one for the run.
 * The setting row records that it ran, so a later boot changes nothing and access removed afterwards stays removed.
 * Returns what changed per ruling applied now (null for a ruling already applied).
 */
export async function applyRoleRulings(store: DataStore, clock: Clock): Promise<Array<RulingOutcome | null>> {
  const out: Array<RulingOutcome | null> = [];
  for (const ruling of ROLE_RULINGS) {
    out.push(await store.run(async (tx) => {
      const setting = rulingSetting(ruling);
      if (await tx.repo(C.systemSettings).findOne({ key: setting })) return null;
      const roles: string[] = [];
      const holders: string[] = [];
      for (const [roleKey, add] of Object.entries(ruling.adds)) {
        const role = await tx.repo(C.roles).findOne({ key: roleKey });
        if (role) {
          const grant = mergeGrant(role.grant, add);
          if (!isDeepStrictEqual(grant, role.grant)) {
            await tx.repo(C.roles).update(role.id, { grant });
            await systemAudit(tx, 'role.ruling', 'role', roleKey, { grant: role.grant }, { grant, ruling: ruling.id });
            roles.push(roleKey);
          }
        }
        for (const profile of await tx.repo(C.staffProfiles).all({ role_key: roleKey })) {
          if (profile.super_admin) continue;
          const rows = await tx.repo(C.staffGrants).all({ staff_id: profile.id });
          const before: Grant = Object.fromEntries(rows.map((g) => [g.tab, { subs: g.subs, items: g.items }]));
          const after = mergeGrant(before, add);
          if (isDeepStrictEqual(after, mergeGrant(before, {}))) continue;
          for (const tab of Object.keys(add)) {
            const row = rows.find((g) => g.tab === tab);
            const next = after[tab]!;
            if (row) await tx.repo(C.staffGrants).update(row.id, { subs: [...next.subs], items: structuredClone(next.items) });
            else await tx.repo(C.staffGrants).insert({ staff_id: profile.id, tab, subs: [...next.subs], items: structuredClone(next.items) });
          }
          await systemAudit(tx, 'staff_user.grants.ruling', 'staff_user', profile.person_id, { tabs: before }, { tabs: after, ruling: ruling.id });
          holders.push(profile.person_id);
        }
      }
      const value = { applied_at: clock.now().toISOString(), decided: ruling.decided, roles, holders };
      await tx.repo(C.systemSettings).insert({ key: setting, value });
      await systemAudit(tx, `settings.${setting}.apply`, 'system_setting', setting, null, value);
      return { id: ruling.id, roles, holders };
    }));
  }
  return out;
}
