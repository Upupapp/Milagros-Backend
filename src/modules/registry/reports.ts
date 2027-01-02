/**
 * Registry reports modelled on Esperanza's (Kim, 24 Nov 2026), tailored to Milagros:
 * - Population Summary: Esperanza's printable `brgy_population` (residents by age and sex, sectors, households and
 *   families, "As of" the day made, an executive summary, signatures), for one barangay or the whole municipality
 *   (then also by barangay). Milagros sectors: its seven registry flags, and everyone 60 or older as a senior citizen.
 * - Profiling Coverage: Esperanza's data export `resident_profiling_coverage` (per barangay, totals, summary).
 * Counts are exact, as in Esperanza (Kim chose this over Milagros' "<5"): only staff with Export on the Resident
 * registry make them, and every one is audited. Deceased and moved-out people are left out of the counts.
 */
import { AGE_GROUPS, SECTORS, SECTOR_LABELS, isProfiled, type Registry, type RegistryPerson } from './people.ts';
import { formatLongDate } from '../../lib/format-date.ts';
import { NOT_STATED, notStatedLine } from '../../lib/display-words.ts';

export interface ReportSection {
  title: string;
  columns: string[];
  rows: Array<Array<string | number>>;
  total?: Array<string | number>;
  note?: string;
}
export interface Signature {
  label: string;
  name: string;
  position: string;
}
export interface PrintableReport {
  key: string;
  title: string;
  office: string | null;
  subOffice: string | null;
  period: string;
  summary: string[];
  sections: ReportSection[];
  signatures: Signature[];
  generated: string;
}

/** Registry reports are printed LGU reports (signature block): "As of 24 November 2026" (standards batch 1). */
const longDate = formatLongDate;
const n = (x: number) => x.toLocaleString('en-PH');
const pct = (a: number, b: number) => (b ? Math.round((a / b) * 100) : 0);
const plural = (k: number, one: string, many: string) => `${n(k)} ${k === 1 ? one : many}`;

export interface ReportOptions {
  day: string;
  barangay: string | null;
  barangays: string[];
  preparedBy: string;
  preparedPosition: string;
  notedBy: string;
  approvedBy: string;
  generated: string;
}

function signatures(o: ReportOptions): Signature[] {
  if (o.barangay)
    return [
      { label: 'Prepared by:', name: o.preparedBy, position: o.preparedPosition },
      { label: 'Approved by:', name: o.approvedBy, position: 'Punong Barangay' },
    ];
  return [
    { label: 'Prepared by:', name: o.preparedBy, position: o.preparedPosition },
    { label: 'Noted by:', name: o.notedBy, position: 'Head of Office' },
    { label: 'Approved by:', name: o.approvedBy, position: 'Municipal Mayor' },
  ];
}

const office = (o: ReportOptions) =>
  o.barangay ? { office: `Barangay ${o.barangay}`, subOffice: 'Office of the Punong Barangay' } : { office: null, subOffice: null };

export function populationSummary(reg: Registry, o: ReportOptions): PrintableReport {
  const people = reg.people.filter((p) => p.life === 'living');
  const where = o.barangay ? `Barangay ${o.barangay}` : 'the Municipality of Milagros';
  const male = people.filter((p) => p.sex === 'Male').length;
  const female = people.filter((p) => p.sex === 'Female').length;
  // 2 Jan 2027: one column for everyone without "Male" or "Female", so each row adds up; the line below it says who they are.
  const noSex = people.length - male - female;
  const prefer = people.filter((p) => p.sex === 'Prefer not').length;
  const notStated = notStatedLine(noSex - prefer, prefer);
  const sexGaps: string[] = [];
  if (noSex > prefer) sexGaps.push(`${n(noSex - prefer)} with sex not recorded`);
  if (prefer) sexGaps.push(`${n(prefer)} who prefer not to say`);
  const row = (list: RegistryPerson[]) => {
    const m = list.filter((p) => p.sex === 'Male').length,
      f = list.filter((p) => p.sex === 'Female').length;
    return [m, f, list.length - m - f, list.length];
  };
  const ageRows: Array<Array<string | number>> = AGE_GROUPS.map((g) => [g.label, ...row(people.filter((p) => p.age_group === g.key))]);
  const unknownAge = people.filter((p) => p.age_group === 'unknown');
  if (unknownAge.length) ageRows.push(['Age not recorded', ...row(unknownAge)]);
  const sectorRows = SECTORS.map((s) => [SECTOR_LABELS[s], people.filter((p) => p.sectors.includes(s)).length]);
  const households = reg.households.length;
  const families = reg.households.reduce((s, h) => s + h.families, 0);
  const residents = people.filter((p) => p.kind === 'resident').length;

  const summary: string[] = [];
  summary.push(
    `As of ${longDate(o.day)}, ${where} has ${plural(people.length, 'resident', 'residents')} in the registry: ${n(female)} female and ${n(male)} male` +
      `${sexGaps.length ? `, and ${sexGaps.join(' and ')}` : ''}, in ${plural(households, 'household', 'households')} and ${plural(families, 'family', 'families')}.`,
  );
  if (people.length) {
    summary.push(
      `${plural(residents, 'is a registered resident', 'are registered residents')} with a resident number; ${plural(people.length - residents, 'is a household member', 'are household members')} listed in a household.`,
    );
    const known = AGE_GROUPS.map((g) => ({ g, k: people.filter((p) => p.age_group === g.key).length })).sort((a, b) => b.k - a.k)[0]!;
    const kids = people.filter((p) => p.age !== null && p.age <= 17).length,
      seniors = people.filter((p) => p.age !== null && p.age >= 60).length;
    if (known.k)
      summary.push(
        `The largest age group is ${known.g.label} (${n(known.k)}, ${pct(known.k, people.length)}%). Children (0-17) number ${n(kids)} and residents 60 and over number ${n(seniors)}.`,
      );
    if (unknownAge.length)
      summary.push(`${plural(unknownAge.length, 'resident has', 'residents have')} no date of birth on record, so their age is not known.`);
  }
  const sections: ReportSection[] = [
    {
      title: 'Residents by age and sex',
      columns: ['Age group', 'Male', 'Female', NOT_STATED, 'Total'],
      rows: ageRows,
      total: ['Total', male, female, noSex, people.length],
      note: `${notStated ? `${notStated} ` : ''}Living residents in the registry: registered residents and household members. Ages as of the day printed.`,
    },
    {
      title: 'Sectors',
      columns: ['Sector', 'Persons'],
      rows: sectorRows,
      note: 'From the sector marks on each record, and everyone 60 or older as a senior citizen. A person can be in more than one sector.',
    },
    {
      title: 'Households and families',
      columns: ['Item', 'Number'],
      rows: [
        ['Households', households],
        ['Families', families],
      ],
    },
  ];
  if (!o.barangay) {
    const byB = o.barangays.map((b) => {
      const list = people.filter((p) => p.barangay === b);
      return [b, ...row(list), reg.households.filter((h) => h.barangay === b).length];
    });
    sections.push({
      title: 'Residents by barangay',
      columns: ['Barangay', 'Male', 'Female', NOT_STATED, 'Total', 'Households'],
      rows: byB,
      total: ['Total', male, female, noSex, people.length, households],
      ...(notStated ? { note: notStated } : {}),
    });
  }
  return {
    key: 'population-summary',
    title: 'POPULATION SUMMARY',
    ...office(o),
    period: `As of ${longDate(o.day)}`,
    summary,
    sections,
    signatures: signatures(o),
    generated: o.generated,
  };
}

export interface CoverageRow {
  barangay: string;
  residents: number;
  profiled: number;
  pct: number;
  households: number;
  households_profiled: number;
  households_pct: number;
  status: string;
}

/** Esperanza's coverage status: Not Started with none profiled, Complete when everyone and every household is. */
const coverageStatus = (r: Omit<CoverageRow, 'status'>) =>
  r.profiled === 0 ? 'Not Started' : r.profiled === r.residents && r.households_profiled === r.households ? 'Complete' : 'In Progress';

export function profilingCoverage(reg: Registry, o: ReportOptions) {
  const people = reg.people.filter((p) => p.life === 'living');
  const rows: CoverageRow[] = o.barangays.map((b) => {
    const list = people.filter((p) => p.barangay === b);
    const hh = reg.households.filter((h) => h.barangay === b);
    const base = {
      barangay: b,
      residents: list.length,
      profiled: list.filter(isProfiled).length,
      pct: 0,
      households: hh.length,
      households_profiled: hh.filter((h) => h.profiled).length,
      households_pct: 0,
    };
    base.pct = pct(base.profiled, base.residents);
    base.households_pct = pct(base.households_profiled, base.households);
    return { ...base, status: coverageStatus(base) };
  });
  const total = {
    residents: rows.reduce((s, r) => s + r.residents, 0),
    profiled: rows.reduce((s, r) => s + r.profiled, 0),
    households: rows.reduce((s, r) => s + r.households, 0),
    households_profiled: rows.reduce((s, r) => s + r.households_profiled, 0),
  };
  const summary: string[] = [
    `As of ${longDate(o.day)}, ${o.barangay ? `Barangay ${o.barangay}` : 'Milagros'} has ${plural(total.residents, 'resident', 'residents')} in the registry, ${n(total.profiled)} of them profiled (${pct(total.profiled, total.residents)}%), and ${plural(total.households, 'household', 'households')}, ${n(total.households_profiled)} of them profiled (${pct(total.households_profiled, total.households)}%).`,
  ];
  const withPeople = rows.filter((r) => r.residents > 0);
  if (rows.length > 1 && withPeople.length) {
    const best = [...withPeople].sort((a, b) => b.pct - a.pct || b.residents - a.residents)[0]!;
    summary.push(`Barangay ${best.barangay} is the most complete (${best.pct}%).`);
    const low = withPeople.filter((r) => r.pct < 50).length,
      none = rows.length - withPeople.length;
    summary.push(
      `${plural(low, 'barangay is', 'barangays are')} below half profiled${none ? `, and ${plural(none, 'barangay has', 'barangays have')} no residents in the registry yet` : ''}.`,
    );
  }
  summary.push(
    'A resident counts as profiled when the record has a date of birth, sex (“Prefer not to say” counts), civil status, barangay and household; a household when its housing ownership and house type are filled in.',
  );
  return { rows, total, summary };
}
