import { ownPhysical } from '../relief-physical/own.ts';
import { z } from 'zod';
import type { FastifyRequest } from 'fastify';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { C } from '../../data/collections.ts';
import { OwnIntake, OwnQuery } from '../relief-intake/schemas.ts';
import { ownDetail, ownList } from '../relief-intake/service.ts';
import { publicTrackingRevision } from '../relief-intake/tracking.ts';
import { Decimal } from '../relief/schemas.ts';

export const OWN = 'S07-OWN-RELIEF-2';
const text = z.string(),
  instant = z.iso.datetime({ offset: true }),
  v = z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  stage = OwnIntake.shape.stage;
const historyKind = z.enum([
  'draft_created',
  'need_edited',
  'submitted',
  'assessment_started',
  'review_updated',
  'reservation_expired',
  'approved',
  'declined',
  'reserved',
  'released',
  'delivery_recorded',
  'receipt_recorded',
  'variance_resolved',
  'cancelled',
  // Relief plan 4.5 and 4.8 (18 Dec 2026).
  'waiting_listed',
  'appeal_sent',
]);
export const Tracking = z.object({
  contract: z.literal(OWN),
  id: z.uuid(),
  version: v,
  tracking_version: v,
  need: text,
  program: OwnIntake.shape.program,
  stage,
  item: OwnIntake.shape.item,
  requested_quantity: Decimal.nullable(),
  approved_quantity: Decimal.nullable(),
  reserved_quantity: Decimal.nullable(),
  released_quantity: Decimal.nullable(),
  delivery_quantity: Decimal.nullable(),
  received_quantity: Decimal.nullable(),
  assessment: z
    .object({
      status: z.enum(['not_evaluated', 'eligible', 'ineligible', 'needs_configuration', 'needs_verification']),
      checked_at: instant.nullable(),
      citizen_reasons: z.array(text),
    })
    .nullable(),
  decision: OwnIntake.shape.decision,
  delivery: z.object({ recorded_at: instant, quantity: Decimal }).nullable(),
  receipt_breakdown: z
    .object({
      issued_quantity: Decimal,
      usable_received_quantity: Decimal,
      damaged_received_quantity: Decimal,
      missing_quantity: Decimal,
      recorded_at: instant,
    })
    .nullable(),
  variance: z
    .object({
      state: z.enum(['none', 'follow_up_pending', 'resolved']),
      damaged_received_quantity: Decimal,
      missing_quantity: Decimal,
      citizen_reason: text.nullable(),
      recorded_at: instant,
      resolved_at: instant.nullable(),
    })
    .nullable(),
  capabilities: z.object({ edit_draft: z.boolean(), submit_draft: z.boolean() }),
  dependency: z.object({ status: z.enum(['available', 'needs_configuration', 'needs_verification']), citizen_reasons: z.array(text) }),
  history_complete: z.boolean(),
  history: z.array(
    z.object({
      id: z.uuid(),
      sequence: v,
      kind: historyKind,
      stage,
      recorded_at: instant,
      quantity: Decimal.nullable(),
      citizen_reason: text.nullable(),
    }),
  ),
  server_time: instant,
});
export const Query = OwnQuery.extend({ contract: z.literal(OWN) }).strict();
export const TrackingPage = z.object({
  contract: z.literal(OWN),
  items: z.array(Tracking),
  next_cursor: text.nullable(),
  complete_page: z.literal(true),
  server_time: instant,
});
async function tracking(req: FastifyRequest, tx: RepositoryFactory, own: z.infer<typeof OwnIntake>) {
  // ownDetail/ownList authorize current session, exact account and canonical family before this join. What the resident may
  // know of the decision is in `own` (nothing while a make-up pack waits for its second approval).
  const intake = await tx.repo(C.reliefIntakes).require(own.id),
    trackingVersion = await publicTrackingRevision(tx, own.id, own.version),
    program = intake.program_key ? { key: intake.program_key, label: intake.program_label ?? intake.program_key } : null;
  const physical = await ownPhysical(tx, own);
  const kinds: Record<z.infer<typeof stage>, z.infer<typeof historyKind>> = {
    draft: 'draft_created',
    requested: 'submitted',
    under_review: 'assessment_started',
    approved: 'approved',
    declined: 'declined',
    reserved: 'reserved',
    released: 'released',
    delivery_recorded: 'delivery_recorded',
    received: 'receipt_recorded',
    cancelled: 'cancelled',
    waiting: 'waiting_listed',
    // A make-up pack waits for a second person's approval; the resident reads it as still under review.
    make_up_pending: 'review_updated',
    appeal_under_review: 'appeal_sent',
  };
  return Tracking.parse({
    contract: OWN,
    id: own.id,
    version: own.version,
    tracking_version: trackingVersion,
    need: own.need,
    program,
    stage: own.stage,
    item: own.item,
    requested_quantity: own.requested_quantity,
    approved_quantity: own.approved_quantity,
    reserved_quantity: null,
    released_quantity: null,
    delivery_quantity: null,
    received_quantity: null,
    assessment: own.decision?.kind === 'approve' ? { status: 'eligible', checked_at: own.decision.recorded_at, citizen_reasons: [] } : null,
    decision: own.decision,
    delivery: null,
    receipt_breakdown: null,
    variance: null,
    capabilities: { edit_draft: own.capabilities.edit, submit_draft: own.capabilities.submit },
    dependency: { status: own.dependency.status, citizen_reasons: own.dependency.reasons },
    history_complete: own.history_complete,
    history: [
      ...own.history
        .filter((h) => !physical?.replaced.has(h.version))
        .map((h, i, all) => ({
          id: h.id,
          sequence: h.version,
          kind:
            h.kind === 'draft' && i > 0
              ? 'need_edited'
              : // Under review again is no second start of the check (26 Dec 2026: "Assessment started" stood there twice).
                h.kind === 'under_review' && all.slice(0, i).some((x) => x.kind === 'under_review')
                ? 'review_updated'
                : kinds[h.kind],
          stage: h.kind,
          recorded_at: h.recorded_at,
          quantity: h.kind === 'approved' ? own.approved_quantity : null,
          citizen_reason: ['approved', 'declined'].includes(h.kind) ? (own.decision?.citizen_reason ?? null) : null,
        })),
      ...(physical?.events ?? []),
    ].sort((a, b) => a.sequence - b.sequence),
    ...(physical?.tracking ?? {}),
    server_time: req.server.deps.clock.now().toISOString(),
  });
}
export async function trackingDetail(req: FastifyRequest, tx: RepositoryFactory, id: string) {
  return tracking(req, tx, await ownDetail(req, tx, id));
}
export async function trackingList(req: FastifyRequest, tx: RepositoryFactory, q: z.infer<typeof Query>) {
  const result = await ownList(req, tx, { ...q, contract: 'S07-OWN-RELIEF-1' });
  return TrackingPage.parse({ ...result, contract: OWN, items: await Promise.all(result.items.map((row) => tracking(req, tx, row))) });
}
