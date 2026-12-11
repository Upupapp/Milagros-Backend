import type { RequestRow } from '../../data/collections.ts';
import { C } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { can, canOpenSub, type Person } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import { lentByRuling } from '../access/role-rulings.ts';
import { KIND_SUBS, definitionAt } from '../catalog/service.ts';
import { item as COMMAND_ITEM } from '../command/access.ts';
import { PICKUP_SUBS, wrongLevel } from '../requests/staff.ts';

/**
 * Who answers a request chat (owner decision 1, 12 Nov 2026): staff who can open the request (its queue or pickup
 * list, View on its item, its barangay in scope: requests/staff.ts `requestForStaff`) and who work it: one of the
 * tab's working actions on the item, at the right level. View alone reads the chat but shows no composer, as View
 * alone shows no action buttons anywhere in the portal (ACCESS_MODEL.md). No new grantable action is added: the
 * vendored portal nav.ts lists Dokyu and Tulong actions, and a new one would be held by no role until granted.
 */
const CHAT_REPLY_ACTIONS = ['Process', 'Approve', 'Release'] as const;

/** Whether the person may reply in the chat of a request they can open. */
export function canReply(p: Person, r: Pick<RequestRow, 'kind' | 'item' | 'handled_by'>): boolean {
  return !wrongLevel(p, r) && CHAT_REPLY_ACTIONS.some((a) => can(p, r.kind, r.item, a));
}

/** 403 for someone who can read the chat but not reply (WRONG_LEVEL for barangay staff on a municipal service). */
export function assertCanReply(p: Person, r: Pick<RequestRow, 'kind' | 'item' | 'handled_by' | 'type_name'>): void {
  if (wrongLevel(p, r))
    throw new AppError(
      403,
      'WRONG_LEVEL',
      `${r.type_name} is handled by the municipal office; barangay staff can read its chat but not reply`,
      { handled_by: r.handled_by },
    );
  if (!canReply(p, r))
    throw new AppError(403, 'MISSING_ACTION', `Replying needs the Process, Approve or Release action on ${r.item}`, {
      tab: r.kind,
      item: r.item,
      action: 'Process',
    });
}

interface OfficeItem {
  kind: 'dokyu' | 'tulong' | 'sakuna';
  item: string;
  handled_by: 'barangay' | 'lgu';
}

/** The working actions that answer an office's chats: Dokyu and Tulong as above; Sakuna incident reports, Respond. */
const replyActions = (kind: OfficeItem['kind']): readonly string[] => (kind === 'sakuna' ? ['Respond'] : CHAT_REPLY_ACTIONS);

/**
 * Whether the person opens chats of that kind at all (owner, 23 Nov 2026: no tab, no chats): the Dokyu or Tulong queue
 * or pickup/payout list, as the staff chat list and `requestForStaff` ask; Sakuna › Command & response for incident reports.
 */
function opensChats(p: Person, kind: OfficeItem['kind']): boolean {
  if (kind === 'sakuna') return canOpenSub(p, 'sakuna', subSlug(COMMAND_ITEM));
  return canOpenSub(p, kind, subSlug(KIND_SUBS[kind].queue)) || canOpenSub(p, kind, subSlug(PICKUP_SUBS[kind]));
}

/**
 * Office label → the Dokyu and Tulong items whose services it runs (the label requests carry as `office`). Read from the
 * catalogue (a few dozen services), at the published version, else the draft. Owner, 23 Nov 2026: the office the app
 * files incident reports under (the MDRRMO, command/cases.ts) also has chats, on Sakuna › Command & response, so its
 * staff keep quick replies and an after-hours automatic reply the same way.
 */
export async function officeItems(tx: RepositoryFactory): Promise<Map<string, OfficeItem[]>> {
  const out = new Map<string, OfficeItem[]>();
  for (const kind of ['dokyu', 'tulong'] as const) {
    for (const s of await tx.repo(C.services).find({ where: { kind } })) {
      const v = s.published_version ?? s.draft_version;
      if (v === null) continue;
      const def = await definitionAt(tx, s.key, v);
      const list = out.get(def.office) ?? out.set(def.office, []).get(def.office)!;
      if (!list.some((x) => x.kind === kind && x.item === s.item)) list.push({ kind, item: s.item, handled_by: def.handledBy });
    }
  }
  const intake = await tx.repo(C.offices).findOne({ key: 'mdrrmo' });
  if (intake)
    (out.get(intake.name) ?? out.set(intake.name, []).get(intake.name)!).push({ kind: 'sakuna', item: COMMAND_ITEM, handled_by: 'lgu' });
  return out;
}

/**
 * Whether the person reads an office's chat tools (View on one of its items) and edits them (a working action on one of
 * the services the office handles itself). Some municipal offices' documents are worked at the barangay (Certificate of
 * Indigency is an MSWDO document): barangay staff use that office's quick replies, but its own staff keep its tools.
 */
export function officeAccess(p: Person, offices: Map<string, OfficeItem[]>, office: string): { view: boolean; edit: boolean } {
  const items = offices.get(office) ?? [];
  const own = items.some((i) => i.handled_by === 'lgu') ? items.filter((i) => i.handled_by === 'lgu') : items;
  return {
    view: items.some((i) => opensChats(p, i.kind) && can(p, i.kind, i.item, 'View')),
    // BE-12: an item an owner ruling lent to the person's role (MSWDO on the Civil Registrar's two documents) does not
    // make that office's tools theirs: they reply with its quick replies, its own staff keep them.
    edit: own.some(
      (i) => opensChats(p, i.kind) && !lentByRuling(p, i.kind, i.item) && replyActions(i.kind).some((a) => can(p, i.kind, i.item, a)),
    ),
  };
}

/** The office, known and open to the person (404 unknown office, 403 NO_ACCESS). */
export async function assertOffice(tx: RepositoryFactory, p: Person, office: string, need: 'view' | 'edit'): Promise<void> {
  const offices = await officeItems(tx);
  if (!offices.has(office))
    throw new AppError(404, 'NOT_FOUND', `No office "${office}" has chats (a Dokyu or Tulong service, or incident reports)`, {
      field: 'office',
    });
  const access = officeAccess(p, offices, office);
  if (!access[need]) {
    throw new AppError(
      403,
      need === 'view' ? 'NO_ACCESS' : 'MISSING_ACTION',
      need === 'view'
        ? `No access to the chats of ${office}`
        : `Editing the chat tools of ${office} needs the action that answers its chats (Process, Approve or Release on one of its services; Respond on Command & response for incident reports)`,
      { office },
    );
  }
}
