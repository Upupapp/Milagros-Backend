import { z } from 'zod';
import { StockUnit } from '../relief/stock-schemas.ts';

const id = z.uuid();
export const Source = z.enum(['centers', 'damage']);
const Can = z.object({ make: z.boolean(), approve: z.boolean(), hand_out: z.boolean() });
/** On one list: also why somebody with Approve relief can't approve this one. */
const CanHere = Can.extend({
  approve_needs: z.enum(['WHOLE_TOWN', 'ASSIGNMENT']).nullable().meta({
    description:
      'Somebody with Approve relief who still can’t approve this list: they cover only some barangays, or are not assigned to the program. Otherwise null',
  }),
});
export const List = z.object({
  id,
  version: z.number().int(),
  cycle_id: id,
  name: z.string(),
  status: z.enum(['draft', 'approved', 'discarded']),
  program: z.object({ key: z.string(), label: z.string() }),
  item: z.object({ id, label: z.string() }),
  unit: StockUnit,
  quantity: z.string().meta({ description: 'For a family of the usual size; each family’s own amount is on its row' }),
  allowance: z.string(),
  sources: z.array(Source),
  made_by: z.string(),
  made_at: z.string(),
  approved_by: z.string().nullable(),
  approved_at: z.string().nullable(),
  families: z.number().int(),
  given: z.number().int(),
});
export const Lists = z.object({
  items: z.array(List),
  can: Can,
  why_not: z.enum(['NO_DISASTER', 'DISASTER_ENDED', 'OPERATION_NOT_OPEN', 'NO_PROGRAM']).nullable().meta({
    description: 'Why no list can be made in this operation now',
  }),
  served_family_ids: z.array(id).meta({
    description: 'The families that got a pack by list in this operation, in the barangays the person covers',
  }),
  programs: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      item: z.object({ id, label: z.string() }),
      unit: StockUnit,
      quantity: z.string(),
      allowance: z.string(),
    }),
  ),
});
export const Handout = z.object({
  id,
  at: z.string(),
  by: z.string(),
  received_by: z.string(),
  warehouse: z.string(),
  batch: z.string(),
  quantity: z.string(),
  can_undo: z.boolean(),
});
export const ListPage = z.object({
  list: List,
  can: CanHere,
  stopped: z.enum(['NOT_APPROVED', 'OPERATION_NOT_OPEN', 'PROGRAM_NOT_PUBLISHED', 'RELIEF_STOPPED']).nullable(),
  batches: z.array(
    z.object({
      id,
      label: z.string(),
      warehouse: z.string(),
      expires_on: z.string().nullable(),
      available: z.string().nullable(),
      usable: z.boolean(),
    }),
  ),
  families: z.array(
    z.object({
      id,
      version: z.number().int(),
      family_id: id,
      name: z.string().nullable().meta({ description: 'Null when the household record was deleted' }),
      head: z.string(),
      people: z.number().int(),
      barangay: z.string(),
      source: z.enum(['centers', 'damage', 'hand']),
      reason: z.string(),
      quantity: z.string(),
      handout: Handout.nullable(),
    }),
  ),
});
export const Found = z.object({
  items: z.array(z.object({ family_id: id, name: z.string(), head: z.string(), people: z.number().int(), barangay: z.string() })),
  next_cursor: z.string().nullable().meta({ description: 'Set: not every family was read yet; send it to search on' }),
});
export const Counter = z.object({
  id,
  members: z.array(z.object({ id, name: z.string(), is_head: z.boolean() })),
  quantity: z.string(),
  can_get_now: z.boolean(),
  reason: z.string().nullable(),
  next_pack_date: z.string().nullable(),
  last_pack: z.object({ date: z.string(), quantity: z.string() }).nullable(),
});
export const Make = z
  .object({
    client_uuid: id,
    program_key: z.string().min(1).max(200),
    name: z.string().trim().max(100).default(''),
    sources: z.array(Source).max(2).meta({ description: 'Empty: an empty list, for families added by hand' }),
    barangay_ids: z.array(id).max(100).default([]).meta({ description: 'Empty: every barangay the person covers' }),
  })
  .strict();
export const Version = z.object({ expected_version: z.number().int().positive() }).strict();
export const Approve = z.object({ expected_version: z.number().int().positive(), families: z.number().int().min(0) }).strict();
export const AddFamily = z.object({ family_id: id, reason: z.string().trim().min(1).max(500) }).strict();
export const HandOut = z.object({ client_uuid: id, lot_id: id, receiver_member_id: id }).strict();
export const Undo = z.object({ reason: z.string().trim().min(1).max(500) }).strict();
