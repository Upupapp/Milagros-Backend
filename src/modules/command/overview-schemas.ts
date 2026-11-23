import { z } from 'zod';
const n = z.number().int().nonnegative().safe(),
  qty = z
    .string()
    .regex(/^\d+(\.\d+)?$/)
    .nullable();
export const SourceTimes = z.object({
  oldest_source_updated_at: z.string().nullable(),
  newest_source_updated_at: z.string().nullable(),
  earliest_source_expires_at: z.string().nullable(),
});
const quantities = { on_hand: qty, reserved: qty, quarantined: qty, ledger_unheld: qty };
const CentreData = z.object({
  assigned_centres: n,
  evaluated_centres: n,
  current_approved_centres: n,
  reported_open_centres: n,
  comparable_centres: n,
  unknown_centres: n,
  recorded_present_people: n.nullable(),
  recorded_reserved_people: n.nullable(),
  approved_capacity_people: n.nullable(),
  capacity_residual_people: n.nullable(),
  excluded: z.array(z.object({ centre_id: z.uuid(), label: z.string(), reasons: z.array(z.string()) })),
  source_times: SourceTimes,
});
const StockLot = z.object({
  ...quantities,
  lot_id: z.uuid(),
  lot_code: z.string(),
  opening_known: z.boolean(),
  expiry_kind: z.enum(['known', 'unknown', 'not_applicable']),
  expires_on: z.string().nullable(),
  expired: z.boolean(),
  unit_matches_current_item: z.boolean(),
  references_active: z.boolean(),
  low_buffer: qty,
  low_stock: z.boolean().nullable(),
  reasons: z.array(z.string()),
});
const StockGroup = z.object({
  ...quantities,
  warehouse_id: z.uuid(),
  warehouse_label: z.string(),
  item_id: z.uuid(),
  item_label: z.string(),
  unit_code: z.string(),
  precision: n,
  lot_count: n,
  known_opening_lots: n,
  unknown_opening_lots: n,
  lots: z.array(StockLot),
});
const StockData = z.object({
  scoped_warehouses: n,
  evaluated_warehouses: n,
  evaluated_lots: n,
  groups: z.array(StockGroup),
  source_times: SourceTimes,
});
const AdvisoryData = z.object({
  visible_canonical_communities: n,
  current_canonical_communities: n,
  current_published_advisories: n,
  current_municipality_public_advisories: n,
  targeted_current_communities: n,
  untargeted_current_communities: n,
  unknown_source_communities: n,
  source_times: SourceTimes,
});
const source = <T extends z.ZodType>(data: T) =>
  z.object({
    status: z.enum(['available', 'partial', 'denied', 'unavailable']),
    checked_at: z.string(),
    scope: z.object({ kind: z.string(), event_association: z.literal('not_available') }).nullable(),
    complete: z.boolean(),
    reasons: z.array(z.string()),
    can_drilldown: z.boolean(),
    data: data.nullable(),
  });
export const CentreSource = source(CentreData),
  StockSource = source(StockData),
  AdvisorySource = source(AdvisoryData);
export const OperationalFields = {
  contract: z.literal('command-operational-overview-v1'),
  checked_at: z.string(),
  active_incidents: n.nullable(),
  affected_barangays: n.nullable(),
  command_counts_complete: z.boolean(),
  command_counts_reasons: z.array(z.string()),
  centres: CentreSource,
  stock: StockSource,
  advisory_coverage: AdvisorySource,
};
export type CentreOverview = z.infer<typeof CentreData>;
export type StockOverview = z.infer<typeof StockData>;
export type AdvisoryOverview = z.infer<typeof AdvisoryData>;
export type OverviewSource<T> = {
  status: 'available' | 'partial' | 'denied' | 'unavailable';
  checked_at: string;
  scope: { kind: string; event_association: 'not_available' } | null;
  complete: boolean;
  reasons: string[];
  can_drilldown: boolean;
  data: T | null;
};
