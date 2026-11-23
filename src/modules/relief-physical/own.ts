import type { z } from 'zod';
import { C } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { AppError } from '../../lib/errors.ts';
import { isDeepStrictEqual } from 'node:util';
import type { OwnIntake } from '../relief-intake/schemas.ts';
import { atoms, decimal } from '../relief/quantity.ts';
import { bounded } from '../relief-coverage/authority.ts';
import { State } from './schemas.ts';

/** Internal only. Callers must authorize exact own intake before any join. Never return staff state. */
export async function ownPhysical(tx: RepositoryFactory, own: Pick<z.infer<typeof OwnIntake>, 'id' | 'item'>) {
  const row = await tx.repo(C.reliefPhysicalStates).findOne({ intake_id: own.id });
  if (!row) return null;
  const commands = await tx.repo(C.reliefPhysicalCommands).find({ where: { intake_id: own.id }, limit: 501 });
  bounded(commands.length);
  commands.sort((a, b) => a.original.physical_version - b.original.physical_version);
  if (
    commands.length !== row.version ||
    commands.some((r, i) => r.original.physical_version !== i + 1) ||
    !isDeepStrictEqual(State.parse(commands.at(-1)?.original), row.data)
  )
    throw new AppError(503, 'PHYSICAL_HISTORY_UNAVAILABLE', 'Normal complete physical event history required');
  const data = row.data,
    r = data.receipt,
    p = r?.unit.precision ?? own.item?.precision ?? 0,
    received = r ? decimal(atoms(r.usable_received_quantity, p) + atoms(r.damaged_received_quantity, p), p) : null,
    v = data.variance;
  const lastReceive = commands.find((c) => c.kind === 'receive'),
    reason = v?.resolution?.citizen_reason ?? lastReceive?.public_event.citizen_reason ?? null;
  const kinds = {
    reserve: 'reserved',
    cancel: 'cancelled',
    expire: 'reservation_expired',
    release: 'released',
    deliver: 'delivery_recorded',
    receive: 'receipt_recorded',
    resolve_variance: 'variance_resolved',
  } as const;
  const replaced = new Set(
    commands.filter((c) => c.original.intake_version > c.original.before_intake_version).map((c) => c.original.intake_version),
  );
  return {
    v1: {
      released_quantity: data.release?.quantity ?? null,
      received_quantity: received,
      variance: v
        ? {
            recorded: decimal(atoms(v.damaged_received_quantity, p) + atoms(v.missing_quantity, p), p),
            follow_up_pending: v.state === 'follow_up_pending',
          }
        : null,
      dependency: { status: 'available' as const, reasons: [] },
    },
    tracking: {
      reserved_quantity: data.reservation
        ? data.reservation.state === 'active'
          ? data.reservation.quantity
          : decimal(0n, own.item!.precision)
        : null,
      released_quantity: data.release?.quantity ?? null,
      delivery_quantity: data.delivery?.quantity ?? null,
      received_quantity: received,
      delivery: data.delivery ? { recorded_at: data.delivery.recorded_at, quantity: data.delivery.quantity } : null,
      receipt_breakdown: r
        ? {
            issued_quantity: r.issued_quantity,
            usable_received_quantity: r.usable_received_quantity,
            damaged_received_quantity: r.damaged_received_quantity,
            missing_quantity: r.missing_quantity,
            recorded_at: r.recorded_at,
          }
        : null,
      variance: v
        ? {
            state: v.state,
            damaged_received_quantity: v.damaged_received_quantity,
            missing_quantity: v.missing_quantity,
            citizen_reason: reason,
            recorded_at: r!.recorded_at,
            resolved_at: v.resolution?.recorded_at ?? null,
          }
        : null,
    },
    replaced,
    events: commands.map((c) => ({
      id: c.id,
      sequence: c.public_event.sequence,
      kind: kinds[c.kind],
      stage: c.public_event.stage,
      recorded_at: c.original.recorded_at,
      quantity: c.public_event.quantity,
      citizen_reason: c.public_event.citizen_reason,
    })),
  };
}
