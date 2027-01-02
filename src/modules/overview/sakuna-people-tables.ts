import { formatCount } from '../../lib/format-money.ts';
import { COMMAND_PHASE_WORD, residentStatusLabel } from '../../lib/status-labels.ts';
import type { Cell } from '../../lib/xlsx.ts';
import { CENTRE_REASON_WORDS, DIMENSION_WORDS, plainWords, wordOf } from '../sakuna-insights/words.ts';
import { cols, dataOf, figure, listName, measured, summaryTable, type ReportTable } from './report-tables.ts';
import { waited as waitedFor } from './summary.ts';
import type { SuppressedTable } from './suppress.ts';

/**
 * The Sakuna and People overview files as people read them (30 Dec 2026): short tables of the page's own figures, with
 * names, Manila dates and the page's words. Until then both files printed every stored field, with id numbers and codes.
 * A block the person cannot read or export has no data here, so it has no table; the file lists it as not included.
 */
type Body = Record<string, unknown>;
type Rows = Array<Record<string, unknown>>;
type Counts = Record<string, number>;

/** A block's figures; null when it is not readable or not exportable, or when a filter of the page leaves it out whole. */
const block = (body: Body, key: string) => {
  const data = dataOf(body, key);
  return data && !('excluded_by_filter' in data) ? data : null;
};

const num = (v: unknown) => (typeof v === 'number' ? v : 0);
/** "2 of 7"; the first figure alone when the other is not known. */
const outOf = (n: unknown, all: unknown): Cell =>
  typeof n === 'number' && typeof all === 'number' ? `${formatCount(n)} of ${formatCount(all)}` : figure(n);
const time = (iso: unknown): Cell => (typeof iso === 'string' ? { datetime: iso } : '');
const day = (v: unknown): Cell => (typeof v === 'string' ? { date: v.slice(0, 10) } : '');
/** A stored quantity ("7", "2.500") as a number, so a spreadsheet can add it up. */
const quantity = (v: unknown): Cell => (typeof v === 'string' && /^\d{1,12}(\.\d{1,3})?$/.test(v) ? Number(v) : (v as Cell));
const biggest = (a: Cell[], b: Cell[]) => num(b[1]) - num(a[1]) || String(a[0]).localeCompare(String(b[0]));
const inWords = (dimension: string, key: string) => wordOf(DIMENSION_WORDS[dimension] ?? {}, key) ?? key;

/** Minutes the way people say them: "Under 1 minute", "25 minutes", "2 hours 10 minutes", "3 days 4 hours". */
export function durationWords(minutes: number): string {
  const m = Math.round(minutes);
  const of = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
  if (m < 1) return 'Under 1 minute';
  if (m < 60) return of(m, 'minute');
  if (m < 1440) return [of(Math.floor(m / 60), 'hour'), ...(m % 60 ? [of(m % 60, 'minute')] : [])].join(' ');
  const hours = Math.floor((m % 1440) / 60);
  return [of(Math.floor(m / 1440), 'day'), ...(hours ? [of(hours, 'hour')] : [])].join(' ');
}

/** A category table of what was counted, the biggest first; categories with nothing in them are left out. */
const counted = (name: string, what: string, of: string, dimension: string, counts: Counts | undefined): ReportTable => ({
  name,
  columns: cols([what, 60], [of, 40]),
  rows: Object.entries(counts ?? {})
    .filter(([, n]) => n > 0)
    .map(([k, n]): Cell[] => [inWords(dimension, k), n])
    .sort(biggest),
});

const STEPS: Record<string, string> = {
  received_to_validated: 'Received to validated',
  validated_to_dispatched: 'Validated to dispatched',
  dispatched_to_responding: 'Dispatched to responding',
  responding_to_closure_review: 'Responding to closure review',
  closure_review_to_closed: 'Closure review to closed',
};
const SOURCES: Record<string, string> = {
  resident_app: 'Resident app',
  staff_intake: 'Staff intake',
  legacy_adopted: 'Older app report, adopted',
  imported: 'Imported',
};
const ENDINGS: Record<string, string> = {
  closed_resolved: 'Resolved',
  closed_referred: 'Referred to another office',
  closed_unable_to_complete: 'Could not be completed',
  legacy_closed: COMMAND_PHASE_WORD.legacy_closed,
};
const TOO_FEW = 'Too few incidents to say';

function incidentTables(body: Body): ReportTable[] {
  const out: ReportTable[] = [];
  const c = block(body, 'command');
  if (c) {
    const active = body['active'] as { total: number; items: Rows } | null | undefined;
    if (active)
      out.push({
        name: listName('Active incidents', active.items.length, active.total),
        columns: cols(['Reference', 18], ['Type', 20], ['Barangay', 20], ['Step', 18], ['Last update', 24]),
        rows: active.items.map((i) => [
          i['reference_no'] as string,
          inWords('by_type', i['type'] as string),
          i['barangay'] as string,
          inWords('by_phase', i['phase'] as string),
          time(i['updated_at']),
        ]),
      });
    out.push(
      {
        name: 'Disasters with active incidents',
        columns: cols(['Disaster', 50], ['Since', 25], ['Active incidents', 25]),
        rows: ((c['active_events'] as Rows | undefined) ?? []).map((e) => [
          e['name'] as string,
          day(e['started_on']),
          e['active_cases'] as number,
        ]),
      },
      counted('Reports by type', 'Type', 'Reports', 'by_type', c['by_type'] as Counts),
      {
        name: 'Reports by barangay',
        columns: cols(['Barangay', 60], ['Reports', 40]),
        rows: (c['by_barangay'] as Rows).map((b): Cell[] => [b['barangay'] as string, b['count'] as number]).sort(biggest),
      },
      {
        name: 'Reports by step',
        columns: cols(['Step', 60], ['Reports', 40]),
        // The reviewed ones that need no team have no step; the page's own words for them. The column adds up to the reports.
        rows: [
          ...Object.entries(c['by_phase'] as Counts).map(([k, n]): [string, number] => [inWords('by_phase', k), n]),
          ['Reviewed, ready to close', Object.values((c['received_decided'] as Counts | undefined) ?? {}).reduce((s, n) => s + n, 0)],
        ].filter(([, n]) => num(n) > 0),
      },
    );
    const asked = c['by_reported_urgency'] as Counts,
      reviewed = c['by_reviewed_severity'] as Counts;
    out.push({
      name: 'Reports by urgency',
      columns: cols(['Urgency', 40], ['As reported', 30], ['After the review', 30]),
      rows: Object.keys({ ...asked, ...reviewed })
        .filter((k) => num(asked[k]) + num(reviewed[k]) > 0)
        .map((k) => [inWords('by_reported_urgency', k), k === 'not_triaged' ? '' : num(asked[k]), num(reviewed[k])]),
    });
    // Staff intake is told by its channels, so the column adds up to the reports; what names no channel stays one row.
    const channels = Object.entries((c['by_staff_channel'] as Counts | undefined) ?? {}).filter(([, n]) => n > 0),
      named = channels.reduce((sum, [, n]) => sum + n, 0);
    out.push({
      name: 'Where the reports came from',
      columns: cols(['Source', 60], ['Reports', 40]),
      rows: Object.entries(c['by_source'] as Counts)
        .filter(([, n]) => n > 0)
        .flatMap(([k, n]): Cell[][] => {
          const name = SOURCES[k] ?? plainWords(k);
          if (k !== 'staff_intake' || !named || named > n) return [[name, n]];
          return [
            ...channels.map(([ch, m]): Cell[] => [`${name}: ${inWords('by_staff_channel', ch)}`, m]),
            ...(named < n ? [[`${name}: no channel recorded`, n - named]] : []),
          ];
        }),
    });
    out.push({
      name: 'How closed incidents ended',
      columns: cols(['Outcome', 60], ['Incidents', 40]),
      rows: Object.entries(c['resolution'] as Counts)
        .filter(([k, n]) => k !== 'active' && n > 0)
        .map(([k, n]) => [ENDINGS[k] ?? plainWords(k), n]),
    });
    const least = num(c['step_timings_min_n']) || 1;
    const timing = (name: string, t: Body | undefined): Cell[][] => {
      if (!t || !num(t['n'])) return [];
      const known = num(t['n']) >= least && typeof t['median_minutes'] === 'number' && typeof t['p90_minutes'] === 'number';
      return [
        [
          name,
          t['n'] as number,
          known ? durationWords(t['median_minutes'] as number) : TOO_FEW,
          known ? durationWords(t['p90_minutes'] as number) : '',
        ],
      ];
    };
    const whole = c['timings'] as Record<string, Body>;
    out.push({
      name: 'How long each step took',
      columns: cols(['Step', 40], ['Incidents', 15], ['Usual time (median)', 25], ['9 in 10 were done within', 25]),
      rows: [
        ...(c['step_timings'] as Rows).flatMap((s) => timing(STEPS[s['step'] as string] ?? plainWords(s['step'] as string), s)),
        ...timing('From the report to dispatch', whole['to_first_dispatch']),
        ...timing('From the report to closing', whole['to_closure_approved']),
      ],
    });
  }
  const old = block(body, 'legacy');
  if (old && num(old['total']) > 0)
    out.push({
      name: 'Older app reports',
      columns: cols(['Counted by', 25], ['Kind', 45], ['Reports', 30]),
      rows: [
        ...Object.entries(old['by_status'] as Counts)
          .filter(([, n]) => n > 0)
          .map(([k, n]): Cell[] => ['Status', k, n]),
        ...Object.entries(old['by_type'] as Counts)
          .filter(([, n]) => n > 0)
          .map(([k, n]): Cell[] => ['Type', inWords('by_type', k), n]),
        ...(old['by_barangay'] as Rows).map((b): Cell[] => ['Barangay', b['barangay'] as string, b['count'] as number]),
      ],
    });
  return out;
}

/**
 * The centers: the approved ones with their places, the others with people in them, and why some are not counted. With a
 * barangay chosen the page counts two things: the centers standing in it (everyone inside, from any barangay), and its
 * own people wherever they stay. Each then has a list of its own that says which.
 */
function centreTables(body: Body, barangay: boolean): ReportTable[] {
  const out: ReportTable[] = [];
  const roster = block(body, 'roster'),
    managed = block(body, 'managed');
  const inside = ((roster?.['by_centre'] as Rows | undefined) ?? []).map((c): [string, Rows[number]] => [c['centre_id'] as string, c]);
  const centres = (managed?.['by_centre'] as Rows | undefined) ?? [];
  if (centres.length)
    out.push({
      name: barangay ? 'Centers in this barangay' : 'Evacuation centers',
      columns: cols(
        ['Center', 32],
        ['Barangay', 16],
        ['Status', 10],
        ['People', 10],
        ['Families', 10],
        ['Places', 10],
        ['Reserved', 10],
        ['Places left', 12],
      ),
      rows: centres.map((c) => [
        c['name'] as string,
        c['barangay'] as string,
        c['reported_status'] as string,
        c['present'] as number,
        figure(c['present_families']),
        c['capacity'] as number,
        figure(c['reserved']),
        c['residual'] as number,
      ]),
    });
  const left = (managed?.['excluded'] as Rows | undefined) ?? [];
  const known = new Set([...centres, ...left].map((c) => c['centre_id'] as string));
  // People in a center that neither list names are still people in a center: they have a list of their own.
  const others = barangay ? inside : inside.filter(([id]) => !known.has(id));
  if (others.length)
    out.push({
      name: barangay ? 'Where its people are staying' : known.size ? 'People in other centers' : 'People in evacuation centers',
      columns: cols(['Center', 50], ['People', 25], ['Families', 25]),
      rows: others.map(([, c]) => [
        (c['name'] as string | null) ?? 'Unnamed center',
        c['present_people'] as number,
        figure(c['present_families']),
      ]),
    });
  const roll = new Map(inside);
  out.push({
    name: 'Centers not counted, and why',
    columns: cols(['Center', 32], ['People', 12], ['Families', 12], ['Why its places are not counted', 50]),
    rows: left.map((c) => {
      // Where its readiness could not be read, the list of who is inside still knows; with a barangay it knows only its own.
      const seen = barangay ? undefined : roll.get(c['centre_id'] as string);
      const said = (n: unknown, listed: unknown): Cell => (typeof n === 'number' ? n : typeof listed === 'number' ? listed : 'Not known');
      return [
        c['label'] as string,
        said(c['present'], seen?.['present_people']),
        said(c['present_families'], seen?.['present_families']),
        sentence((c['reasons'] as string[]).map((r) => CENTRE_REASON_WORDS[r] ?? plainWords(r).toLowerCase()).join('; ')),
      ];
    }),
  });
  const needs = roster ? (body['support_needs'] as { needs: Rows; by_centre: Rows } | null | undefined) : null;
  if (needs?.by_centre.length) {
    const names = new Map(inside.map(([id, c]) => [id, (c['name'] as string | null) ?? 'Unnamed center']));
    out.push({
      name: 'Needs of families in centers',
      columns: cols(['Center', 34], ...needs.needs.map((n): [string, number] => [n['label'] as string, 16])),
      rows: [
        ...needs.by_centre.map((c): Cell[] => [
          names.get(c['centre_id'] as string) ?? 'Unnamed center',
          ...needs.needs.map((n) => num((c['needs'] as Counts)[n['key'] as string])),
        ]),
        ['All centers', ...needs.needs.map((n) => n['families'] as number)],
      ],
    });
  }
  return out;
}
const sentence = (v: string) => v.charAt(0).toUpperCase() + v.slice(1);

/** What happened on each day, week or month of the range; the ones with nothing in them are left out. */
function dayTable(incidents: Body | undefined, centres: Body | undefined, advisories: Body | undefined): ReportTable {
  type Points = { bucket: string; points: Rows } | undefined;
  const lines: Array<[string, Points, string]> = [
    ['Reports received', incidents && (block(incidents, 'command')?.['trend'] as Points), 'count'],
    ['Arrived at a center', centres && (block(centres, 'flows') as unknown as Points), 'arrived_people'],
    ['Checked out', centres && (block(centres, 'flows') as unknown as Points), 'checked_out_people'],
    ['Moved to another center', centres && (block(centres, 'flows') as unknown as Points), 'transfer_departed_people'],
    ['Advisories published', advisories && (block(advisories, 'managed')?.['published_trend'] as Points), 'count'],
  ];
  const readable = lines.filter((l): l is [string, NonNullable<Points>, string] => !!l[1]?.points);
  const at = new Map<string, number[]>();
  readable.forEach(([, p, field], i) => {
    for (const x of p.points) {
      const row = at.get(x['start'] as string) ?? readable.map(() => 0);
      row[i] = num(x[field]);
      at.set(x['start'] as string, row);
    }
  });
  const bucket = readable[0]?.[1].bucket;
  return {
    name: bucket === 'month' ? 'Month by month' : bucket === 'week' ? 'Week by week' : 'Day by day',
    columns: cols(
      [bucket === 'month' ? 'Month from' : bucket === 'week' ? 'Week from' : 'Day', 20],
      ...readable.map(([name]): [string, number] => [name, 18]),
    ),
    rows: [...at]
      .filter(([, row]) => row.some((n) => n > 0))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([start, row]) => [day(start), ...row]),
  };
}

function advisoryTables(body: Body): ReportTable[] {
  const m = block(body, 'managed');
  if (!m) return [];
  const some = (dimension: string, name: string): Cell[][] =>
    Object.entries((m[dimension] as Counts | undefined) ?? {})
      .filter(([, n]) => n > 0)
      .map(([k, n]) => [name, inWords(dimension, k), n]);
  const now = (body['in_effect_items'] as Rows | null | undefined) ?? [];
  return [
    {
      name: listName('Advisories in effect now', now.length, num(m['in_effect_now'])),
      columns: cols(['Advisory', 46], ['Level', 12], ['For', 30], ['Published', 24]),
      rows: now.map((a) => [
        a['title'] as string,
        inWords('by_level', a['level'] as string),
        a['area_label'] as string,
        time(a['published_at']),
      ]),
    },
    {
      name: 'Advisories made in these dates',
      columns: cols(['Counted by', 25], ['Kind', 45], ['Advisories', 30]),
      rows: [...some('by_state', 'Status'), ...some('by_level', 'Level'), ...some('by_audience', 'For whom')],
    },
  ];
}

function damageStockRelief(body: Body): ReportTable[] {
  const damage = block(body, 'damage'),
    stock = block(body, 'stock'),
    relief = block(body, 'relief');
  const list = (d: Body | null, key: string) => (d?.[key] as Rows | undefined) ?? [];
  const given = list(relief, 'relief_by_barangay'),
    unnamed = num(relief?.['releases_in_range']) - given.reduce((s, b) => s + num(b['releases']), 0);
  return [
    {
      name: 'Damage reports by barangay',
      columns: cols(['Barangay', 60], ['Reports submitted', 40]),
      rows: list(damage, 'by_barangay').map((b) => [b['barangay'] as string, b['submitted'] as number]),
    },
    {
      name: 'Relief handed out by barangay',
      columns: cols(['Barangay', 50], ['Hand-outs', 25], ['Families', 25]),
      rows: [
        ...given.map((b): Cell[] => [b['barangay'] as string, b['releases'] as number, b['families'] as number]).sort(biggest),
        ...(unnamed > 0 ? [['Not recorded, or not in your barangays', unnamed, 'Not known'] as Cell[]] : []),
      ],
    },
    {
      name: 'Relief handed out by item',
      columns: cols(['Item', 50], ['Quantity', 25], ['Unit', 25]),
      // What was given to families outside the listed barangays is not split by item: said, or it reads as everything.
      rows: [
        ...list(relief, 'relief_by_item').map((i): Cell[] => [
          (i['item'] ?? i['label']) as string,
          quantity(i['quantity']),
          i['unit'] as string,
        ]),
        ...(unnamed > 0
          ? [[`${formatCount(unnamed)} more hand-out${unnamed === 1 ? '' : 's'}, not recorded or not in your barangays`, 'Not listed', '']]
          : []),
      ],
    },
    {
      name: 'Relief handed out by warehouse',
      columns: cols(['Warehouse', 60], ['Hand-outs', 40]),
      rows: list(relief, 'by_warehouse')
        .map((w): Cell[] => [w['warehouse'] as string, w['releases'] as number])
        .sort(biggest),
    },
    {
      name: 'Stock running low',
      columns: cols(['Item', 28], ['Batch', 20], ['Warehouse', 32], ['Free to give', 14], ['Low level', 12], ['Unit', 12]),
      rows: list(stock, 'items_low').map((s) => [
        s['item'] as string,
        s['lot_code'] as string,
        s['warehouse'] as string,
        quantity(s['available']),
        quantity(s['line']),
        s['unit_code'] as string,
      ]),
    },
  ];
}

export interface SakunaBodies {
  incidents?: Body | undefined;
  centres?: Body | undefined;
  advisories?: Body | undefined;
  summary?: Body | undefined;
}
/** The Sakuna overview's figures as tables, from the page's own four reads. `barangay`: one barangay was chosen. */
export function sakunaTables({ incidents, centres, advisories, summary }: SakunaBodies, barangay = false): ReportTable[] {
  const of = (b: Body | undefined, key: string) => (b ? block(b, key) : null);
  const c = of(incidents, 'command'),
    old = of(incidents, 'legacy'),
    roster = of(centres, 'roster'),
    managed = of(centres, 'managed'),
    moves = of(centres, 'flows')?.['totals'] as Counts | undefined,
    needs = centres?.['support_needs'] as Body | null | undefined,
    adv = of(advisories, 'managed'),
    oldAdv = of(advisories, 'legacy'),
    damage = of(summary, 'damage'),
    stock = of(summary, 'stock'),
    relief = of(summary, 'relief');
  const some = (name: string, n: unknown): Cell[][] => (num(n) > 0 ? [[name, n as number]] : []);
  const top: Cell[][] = [
    ...(c
      ? ([
          ['Incidents active now', figure(c['active_now'])],
          ['Reports received in these dates', figure(c['total'])],
        ] as Cell[][])
      : []),
    ...(old
      ? [...some('Older app reports still open', old['open_now']), ...some('Older app reports received in these dates', old['total'])]
      : []),
    ...(roster && centres
      ? ([
          [`People${barangay ? ' of this barangay' : ''} in evacuation centers now`, figure(roster['present_people'])],
          [`Families${barangay ? ' of this barangay' : ''} in evacuation centers now`, figure(centres['families_sheltered'])],
          [barangay ? 'Centers where they are staying' : 'Centers with people in them now', figure(centres['open_centres'])],
          ...(needs ? [['Families whose needs are recorded', outOf(needs['families_with_record'], centres['families_sheltered'])]] : []),
        ] as Cell[][])
      : []),
    ...(managed
      ? ([
          [
            barangay ? 'Centers in this barangay approved for use' : 'Centers approved for use',
            outOf(managed['current_approved_centres'], managed['assigned_centres']),
          ],
          ['Places left in the approved centers', outOf(managed['capacity_residual_people'], managed['approved_capacity_people'])],
          ...some('Places reserved in the approved centers', managed['reserved_people']),
        ] as Cell[][])
      : []),
    ...(moves
      ? ([
          ['People who arrived in these dates', figure(moves['arrived_people'])],
          ['People who checked out in these dates', figure(moves['checked_out_people'])],
        ] as Cell[][])
      : []),
    ...(moves ? some('People who moved to another center in these dates', moves['transfer_departed_people']) : []),
    ...(adv
      ? ([
          ['Advisories in effect now', figure(adv['in_effect_now'])],
          ['Advisories published in these dates', figure(adv['published_in_range'])],
        ] as Cell[][])
      : []),
    ...(oldAdv ? some('Older advisories in effect now', oldAdv['in_effect_now']) : []),
    ...(damage
      ? ([
          ['Barangays with a damage report in these dates', outOf(damage['barangays_assessed'], damage['barangays_in_scope'])],
          ['Damage reports submitted in these dates', figure(damage['assessments_submitted'])],
        ] as Cell[][])
      : []),
    ...(relief
      ? ([
          ['Relief hand-outs in these dates', figure(relief['releases_in_range'])],
          ...(typeof relief['pending_review'] === 'number' ? [['Relief requests waiting for review', relief['pending_review']]] : []),
        ] as Cell[][])
      : []),
    ...(stock
      ? [
          ['Batches running low', num(stock['lots']) ? outOf(stock['low_stock_lots'], stock['lots']) : 'No stock recorded'] as Cell[],
          ...some('Batches with no opening count yet', stock['unknown_lots']),
        ]
      : []),
  ];
  return [
    summaryTable('Summary', top),
    ...(incidents ? incidentTables(incidents) : []),
    ...(centres ? centreTables(centres, barangay) : []),
    ...(advisories ? advisoryTables(advisories) : []),
    ...(summary ? damageStockRelief(summary) : []),
    dayTable(incidents, centres, advisories),
  ].filter((t) => t.rows.length > 0);
}

const WAITED: Record<string, string> = {
  under_1_day: 'Under 1 day',
  '1_to_2_days': '1 to 2 days',
  '3_to_6_days': '3 to 6 days',
  '7_days_or_more': '7 days or more',
};
const CHANNELS: Record<string, string> = {
  app: 'In the app',
  walk_in: 'Walk-in',
  outreach: 'Outreach',
  not_recorded: 'Not recorded',
};

/** The People overview's figures as tables. Age by sex keeps its hidden counts exactly as the page shows them. */
export function peopleTables(body: Body, ages: SuppressedTable | null): ReportTable[] {
  const reg = block(body, 'registrations'),
    ver = block(body, 'verification'),
    way = block(body, 'funnel'),
    ids = block(body, 'digital_id'),
    how = block(body, 'channels'),
    homes = block(body, 'households');
  const barangays = (reg?.['by_barangay'] as Rows | undefined) ?? [];
  const waited = (v: Body): Cell => {
    const days = v['oldest_waiting_days'],
      hours = v['oldest_waiting_hours'];
    if (typeof days !== 'number') return 'Nobody is waiting';
    // Whole hours are all that is known on the first day: 50 minutes is "Under 1 hour", never "Under 1 minute".
    return days < 1 && typeof hours === 'number' ? sentence(waitedFor(hours)) : durationWords(Math.floor(days) * 1440);
  };
  const out: ReportTable[] = [];
  out.push(
    summaryTable('Summary', [
      ...(reg
        ? ([
            ['Registered residents', figure(reg['registered'])],
            ['Registered in these dates', figure(reg['registered_in_range'])],
            ['Barangays with registered residents', outOf(barangays.filter((b) => num(b['registered']) > 0).length, barangays.length)],
          ] as Cell[][])
        : []),
      ...(ver
        ? ([
            ['Waiting for verification now', figure(ver['waiting'])],
            ...(num((ver['by_status'] as Counts)['Resubmitted']) > 0
              ? [['Of these, sent again after a rejection (Resubmitted)', (ver['by_status'] as Counts)['Resubmitted']]]
              : []),
            ['Longest wait', waited(ver)],
            ['Verified in these dates', figure(ver['verified_in_range'])],
            ['Rejected in these dates', figure(ver['rejected_in_range'])],
            ['Usual days from sending the ID to the decision (median)', measured((ver['time_to_verify'] as Body)['median_days'])],
          ] as Cell[][])
        : []),
      ...(ids
        ? ([
            ['Resident IDs issued', figure(ids['issued'])],
            ['Resident IDs claimed (opened in the app)', figure(ids['claimed'])],
          ] as Cell[][])
        : []),
      ...(homes
        ? ([
            ['Households', figure(homes['households'])],
            ['Households with another member on the app', figure(homes['with_another_member_on_the_app'])],
          ] as Cell[][])
        : []),
    ]),
    {
      name: 'Residents by barangay',
      columns: cols(['Barangay', 60], ['Registered residents', 40]),
      rows: barangays
        .filter((b) => num(b['registered']) > 0)
        .map((b): Cell[] => [b['barangay'] as string, b['registered'] as number])
        .sort(biggest),
    },
  );
  if (ver && num(ver['waiting']) > 0)
    out.push({
      name: 'Waiting for verification',
      columns: cols(['Waiting for', 60], ['Residents', 40]),
      rows: (ver['waiting_by_age'] as Rows).map((b): Cell[] => [
        WAITED[b['band'] as string] ?? plainWords(b['band'] as string),
        b['count'] as number,
      ]),
    });
  if (way && num(way['signed_up']) > 0)
    out.push({
      name: 'From sign-up to Resident ID',
      columns: cols(['Step', 60], ['Residents who signed up in these dates', 40]),
      rows: [
        ['Signed up', figure(way['signed_up'])],
        ['Sent an ID for verification', figure(way['submitted_verification'])],
        ['Verified', figure(way['verified'])],
        ['Resident ID issued', figure(way['id_issued'])],
        ['Resident ID claimed (opened in the app)', figure(way['id_claimed'])],
      ],
    });
  if (ids)
    out.push(
      {
        name: 'Resident IDs by status',
        columns: cols(['Status', 60], ['Resident IDs', 40]),
        rows: Object.entries(ids['by_status'] as Counts).map(([s, n]) => [residentStatusLabel(s), n]),
      },
      {
        name: 'Resident IDs claimed',
        columns: cols(['Claimed', 60], ['Resident IDs', 40]),
        rows: [
          ['Opened in the app', figure(ids['claimed'])],
          ['Not opened yet', figure(ids['not_claimed'])],
          ['Not known: issued before this was recorded', figure(ids['not_recorded'])],
        ],
      },
    );
  if (how) {
    const added = (how['added_in_range'] as Rows | undefined) ?? [];
    out.push({
      name: 'How residents registered',
      columns: cols(['How', 60], ['All', 20], ['In these dates', 20]),
      rows: (how['groups'] as Array<{ key: string; label: string; rows: Rows }>).flatMap((g) =>
        g.rows.map((r): Cell[] => [
          g.rows.length > 1 ? `${g.label}: ${CHANNELS[r['channel'] as string] ?? plainWords(r['channel'] as string)}` : g.label,
          r['count'] as number,
          figure(added.find((a) => a['group'] === g.key && a['channel'] === r['channel'])?.['count']),
        ]),
      ),
    });
  }
  const over = reg?.['by_week'] as { bucket: string; points: Rows } | undefined;
  out.push({
    name: 'Registered over time',
    columns: cols([over?.bucket === 'month' ? 'Month from' : over?.bucket === 'week' ? 'Week from' : 'Day', 60], ['Residents', 40]),
    rows: (over?.points ?? []).filter((p) => num(p['count']) > 0).map((p) => [day(p['start']), p['count'] as number]),
  });
  if (ages)
    out.push(
      ages.hidden_table
        ? { name: 'Residents by age and sex', columns: cols(['Age and sex', 100]), rows: [[ages.sentence ?? 'Hidden']] }
        : {
            name: 'Residents by age and sex',
            columns: cols(['Age', 20], ...ages.columns.map((c): [string, number] => [c, 20]), ['All', 20]),
            rows: [
              ...ages.rows.map((r, i): Cell[] => [r, ...ages.cells[i]!.map((x) => x.display), ages.row_totals[i]!.display]),
              ['All', ...ages.column_totals.map((x) => x.display), ages.total],
            ],
          },
    );
  return out.filter((t) => t.rows.length > 0);
}
