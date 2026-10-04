import { C } from '../../data/collections.ts';
import { manilaYear, type Clock } from '../../ports/clock.ts';
import type { UnitOfWork } from '../../ports/repository.ts';

/** Server-assigned reference prefixes: Dokyu, Tulong (assistance), Sakuna (incident), payments, resident numbers. */
export const REFERENCE_PREFIXES = ['DR', 'AR', 'IR', 'PAY', 'MM-RES'] as const;
export type ReferencePrefix = (typeof REFERENCE_PREFIXES)[number];

export const REFERENCE_PATTERN = /^(DR|AR|IR|PAY|MM-RES)-(\d{4})-(\d{4,})$/;

export function formatReference(prefix: ReferencePrefix, year: number, n: number): string {
  return `${prefix}-${year}-${String(n).padStart(4, '0')}`;
}

/**
 * Gapless per-(prefix, Manila year) counters: `DR-2026-0001`, `DR-2026-0002`, … Runs inside the caller's unit of
 * work when there is one, so a failed submission does not burn a number.
 */
export class ReferenceSequences {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
  ) {}

  next(prefix: ReferencePrefix): Promise<string> {
    if (!REFERENCE_PREFIXES.includes(prefix)) throw new Error(`unknown reference prefix ${prefix}`);
    return this.uow.run(async (tx) => {
      const year = manilaYear(this.clock.now());
      const seqs = tx.repo(C.referenceSequences);
      const row = await seqs.findOne({ prefix, year });
      if (!row) {
        await seqs.insert({ prefix, year, next_val: 2 });
        return formatReference(prefix, year, 1);
      }
      await seqs.update(row.id, { next_val: row.next_val + 1 }, row.version);
      return formatReference(prefix, year, row.next_val);
    });
  }
}
