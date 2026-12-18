import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { physicalFixture } from './relief-physical-fixtures.ts';
import { verifiedCitizen } from './request-helpers.ts';
import { isAdjustable } from '../src/ports/clock.ts';
const advance = (app: FastifyInstance, ms: number) => {
  if (!isAdjustable(app.deps.clock)) throw new Error('the audit app needs an adjustable clock');
  app.deps.clock.advance(ms);
};
type Case = (c: { app: FastifyInstance }) => Promise<{ method: string; url: string; headers: Record<string, string>; payload: unknown }>;
let subject = 0;
export const physicalAuditCases: Record<string, Case> = Object.fromEntries(
  ['reservations', 'pre-release-cancellations', 'reservation-expiries', 'releases', 'deliveries', 'receipts', 'variance-resolutions'].map(
    (path) => [
      'POST /staff/relief-operations/{intake_id}/' + path,
      async ({ app }: { app: FastifyInstance }) => {
        const n = ++subject,
          who = await verifiedCitizen(app, {
            first: 'Physical' + n,
            last: 'Audit',
            mobile: '0998666' + String(n).padStart(4, '0'),
            barangay: 'Matanglad',
          }),
          f = await physicalFixture(app, { email: who.email, ...(path === 'reservation-expiries' ? { duration: 1 } : {}) }),
          a = await f.approved();
        let payload: unknown;
        if (path === 'reservations') payload = await f.reserveBody(a.id);
        else {
          await f.reserve(a.id);
          // The one-second reservation expires: move the app's clock past it rather than wait on the real one.
          if (path === 'reservation-expiries') advance(app, 1100);
          if (['deliveries', 'receipts', 'variance-resolutions'].includes(path)) await f.release(a.id);
          if (path === 'variance-resolutions') await f.okay('POST', a.root + '/receipts', f.reviewer, await f.receiveBody(a.id));
          const c = await f.context(a.id);
          if (path === 'pre-release-cancellations')
            payload = {
              ...f.expected(c),
              expected_reservation: { id: c.reservation.id, version: c.reservation.version },
              expected_lot_version: c.reservation.lot.lot_version,
              reason: 'SYNTHETIC audit cancellation',
              citizen_reason: 'SYNTHETIC assistance cancelled',
            };
          if (path === 'reservation-expiries')
            payload = {
              ...f.expected(c),
              expected_reservation: { id: c.reservation.id, version: c.reservation.version },
              expected_lot_version: c.reservation.lot.lot_version,
              source: 'SYNTHETIC explicit expiry audit',
            };
          if (path === 'releases') payload = await f.releaseBody(a.id);
          if (path === 'deliveries')
            payload = {
              ...f.expected(c),
              ...f.attest(),
              expected_release: { id: c.release.id, version: c.release.version },
              quantity: c.release.quantity,
              unit: c.release.unit,
            };
          if (path === 'receipts') payload = await f.receiveBody(a.id);
          if (path === 'variance-resolutions')
            payload = {
              ...f.expected(c),
              expected_receipt: { id: c.receipt.id, version: c.receipt.version },
              expected_variance: { id: c.variance.id, version: c.variance.version },
              resolution: {
                kind: 'acknowledged_no_stock_change',
                source: 'SYNTHETIC audit evidence',
                citizen_reason: 'SYNTHETIC acknowledged follow-up',
              },
            };
        }
        return { method: 'POST', url: a.root + '/' + path, headers: f.reviewer, payload };
      },
    ],
  ),
);

export const qrResolveAuditCase: Case = async ({ app }: { app: FastifyInstance }) => {
  const n = ++subject,
    who = await verifiedCitizen(app, {
      first: 'QrAudit' + n,
      last: 'Synthetic',
      mobile: '0998666' + String(n).padStart(4, '0'),
      barangay: 'Matanglad',
    }),
    f = await physicalFixture(app, { email: who.email }),
    a = await f.approved(),
    current = await f.context(a.id);
  const generated = await f.okay('POST', '/citizen/own-relief-intakes/' + a.id + '/distribution-reference', f.citizen, {
    contract: 'S07-RELIEF-QR-1',
    client_uuid: randomUUID(),
    expected_intake_version: current.intake.version,
    replace_reference: null,
  });
  return {
    method: 'POST',
    url: '/staff/relief-distribution-references/resolve',
    headers: f.reviewer,
    payload: {
      contract: 'S07-RELIEF-QR-1',
      reference: generated.current.reference.code,
      expected_program_key: f.svc.key,
      expected_cycle_id: f.cycle.id,
    },
  };
};

/** Relief plan 4.5: a family that collected today asks again; staff put the request on the waiting list. */
export const waitingListAuditCase: Case = async ({ app }: { app: FastifyInstance }) => {
  const n = ++subject,
    who = await verifiedCitizen(app, {
      first: 'WaitAudit' + n,
      last: 'Synthetic',
      mobile: '0998666' + String(n).padStart(4, '0'),
      barangay: 'Matanglad',
    }),
    f = await physicalFixture(app, {
      email: who.email,
      stock: '20.000',
      rule: { allowance_period: 'rolling_days', allowance_days_raw: '1', allowance_count_from: 'received', repeat_rule: '' },
    }),
    first = await f.approved();
  await f.reserve(first.id);
  await f.release(first.id);
  await f.okay('POST', first.root + '/receipts', f.reviewer, await f.receiveBody(first.id));
  const second = await f.intake(),
    d = await f.reviewed(second);
  return {
    method: 'POST',
    url: '/staff/relief-operations/' + second + '/waiting-list',
    headers: f.reviewer,
    payload: {
      contract: 'S07-RELIEF-DECISION-1',
      client_uuid: randomUUID(),
      attempt_id: randomUUID(),
      expected_intake_version: d.intake.version,
      note: null,
    },
  };
};
