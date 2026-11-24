import { C } from '../../data/collections.ts';
import { manilaYear, type Clock } from '../../ports/clock.ts';
import type { UnitOfWork } from '../../ports/repository.ts';

/**
 * Server-assigned reference kinds: Dokyu, Tulong (assistance), Sakuna (incident), payments, resident numbers.
 * The kind is the counter key; the printed format is config-driven (REF_FORMAT_*), e.g. `PAY-{YYYY}-{####}`.
 * Owner decision (24 Nov 2026): Dokyu and Tulong references print DOK- and TUL-. The keys stay DR and AR (so the
 * counters, and REF_FORMAT_DR / REF_FORMAT_AR, carry on); requests filed earlier keep their DR-/AR- numbers, and nothing
 * reads the prefix: a request is found by its whole `reference_no` and its kind is the row's `kind`.
 */
const REFERENCE_PREFIXES = ['DR', 'AR', 'IR', 'PAY', 'MM-RES', 'PR', 'DP', 'IMP'] as const;
type ReferencePrefix = (typeof REFERENCE_PREFIXES)[number];

type ReferenceFormats = Record<ReferencePrefix, string>;

export const DEFAULT_REFERENCE_FORMATS: ReferenceFormats = {
  DR: 'DOK-{YYYY}-{####}',
  AR: 'TUL-{YYYY}-{####}',
  IR: 'IR-{YYYY}-{####}',
  PAY: 'PAY-{YYYY}-{####}',
  PR: 'PR-{YYYY}-{####}',
  DP: 'DP-{YYYY}-{####}',
  /** Historical imports (Kim, 20 Nov 2026): one imported file. */
  IMP: 'IMP-{YYYY}-{####}',
  'MM-RES': 'MM-RES-{YYYY}-{####}',
};

const TOKEN = /\{(#+)\}/;

/** A format must contain `{YYYY}` (counters restart each Manila year) and one `{#…#}` (minimum digits). */
export function validateReferenceFormat(format: string): string | null {
  if (!format.includes('{YYYY}')) return 'must contain {YYYY}';
  const m = format.match(/\{#+\}/g);
  if (!m || m.length !== 1) return 'must contain exactly one {#…#} counter';
  if (/[{}]/.test(format.replace('{YYYY}', '').replace(TOKEN, ''))) return 'unknown {token}';
  return null;
}

export function formatReference(format: string, year: number, n: number): string {
  return format.replace('{YYYY}', String(year)).replace(TOKEN, (_all, hashes: string) => String(n).padStart(hashes.length, '0'));
}

/** A regex matching references printed with `format` (for validation and tests). */
export function referencePattern(format: string): RegExp {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const [before, after] = format.split(TOKEN.exec(format)![0]) as [string, string];
  const part = (s: string) => esc(s).replace(esc('{YYYY}'), '\\d{4}');
  const digits = TOKEN.exec(format)![1]!.length;
  return new RegExp(`^${part(before)}\\d{${digits},}${part(after)}$`);
}

/**
 * Gapless per-(kind, Manila year) counters. Runs inside the caller's unit of work when there is one, so a failed
 * submission does not burn a number.
 */
export class ReferenceSequences {
  readonly formats: ReferenceFormats;
  constructor(
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
    formats: Partial<ReferenceFormats> = {},
  ) {
    this.formats = { ...DEFAULT_REFERENCE_FORMATS, ...formats };
    for (const [k, f] of Object.entries(this.formats)) {
      const err = validateReferenceFormat(f);
      if (err) throw new Error(`reference format for ${k} ${err}: ${f}`);
    }
  }

  next(prefix: ReferencePrefix): Promise<string> {
    if (!REFERENCE_PREFIXES.includes(prefix)) throw new Error(`unknown reference prefix ${prefix}`);
    return this.uow.run(async (tx) => {
      const year = manilaYear(this.clock.now());
      const seqs = tx.repo(C.referenceSequences);
      const row = await seqs.findOne({ prefix, year });
      if (!row) {
        await seqs.insert({ prefix, year, next_val: 2 });
        return formatReference(this.formats[prefix], year, 1);
      }
      await seqs.update(row.id, { next_val: row.next_val + 1 }, row.version);
      return formatReference(this.formats[prefix], year, row.next_val);
    });
  }
}
