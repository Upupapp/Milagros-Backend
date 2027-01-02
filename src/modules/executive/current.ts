import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { C, type FamilyMemberRow } from '../../data/collections.ts';
import type { RepositoryFactory, Row } from '../../ports/repository.ts';
import { AppError } from '../../lib/errors.ts';
import { ReadAhead } from '../../lib/read-ahead.ts';
import { manilaDate } from '../../lib/time.ts';
import { assertCan, assertInScope, assertSub, requireStaff } from '../access/service.ts';
import { inScope } from '../access/engine.ts';
import { access as commandAccess, caseAllowed, filters as commandFilters } from '../command/access.ts';
import { Phase } from '../command/schemas.ts';
import { assessmentGroup } from '../preparedness/service.ts';
import { OPEN_HOMES } from '../residents/households.ts';
import { aggregate } from '../residents/vulnerability.ts';
import { access as readinessAccess } from '../centre-readiness/basis.ts';
import { centres, view } from '../centre-readiness/service.ts';
import { checkedInBetween } from '../disasters/checked-in.ts';
import { access as reliefAccess, warehouse, office as reliefOffice } from '../relief/service.ts';
import { lotsAhead, stockContext, stockLot } from '../relief/stock.ts';
import { atoms, decimal } from '../relief/quantity.ts';
import { hash } from '../damage/service.ts';
import {
  CurrentManifest,
  type CurrentParams,
  type CurrentMetric,
  type CurrentSource,
  type SourceBinding,
  type SourceName,
} from './schemas.ts';

type P = z.infer<typeof CurrentParams>;
type Metric = z.infer<typeof CurrentMetric>;
type Source = z.infer<typeof CurrentSource>;
type Binding = z.infer<typeof SourceBinding>;
type Name = z.infer<typeof SourceName>;
const qualification =
  'Current scoped records at generation. Selected event is report context; these records are not attributed to that disaster.';
/** Families read at once, with their owner, head, household, members and support record. */
const FAMILIES_AT_ONCE = 500;
/**
 * The records a report was made from are kept with it, privately. Past this many only those a later reading rechecks
 * (currentSourceAccess) are kept: a whole town's families, members and support records would make each saved report
 * megabytes long. Its digest and its count of records are always of all of them.
 */
const LINEAGE_MAX = 10_000;
const RECHECKED = new Set<string>([
  C.commandCases.name,
  C.families.name,
  C.evacuationCentres.name,
  C.reliefWarehouses.name,
  C.reliefLots.name,
  C.reliefItems.name,
]);
const noOffice = (s: Name) => ['household_support', 'preparedness', 'centre_readiness'].includes(s);
const sourceKind = (s: Name) =>
  s === 'command' ? 'situation' : s === 'relief_inventory' ? 'relief' : s === 'centre_readiness' ? 'evacuation' : 'vulnerability';
async function bars(tx: RepositoryFactory, ids: string[]) {
  return Promise.all(ids.map((id) => tx.repo(C.barangays).require(id)));
}
async function simpleAuthority(req: FastifyRequest, tx: RepositoryFactory, p: P, s: 'household_support' | 'preparedness') {
  req.staffCtx = undefined;
  const ctx = await requireStaff(req),
    tab = s === 'household_support' ? 'residents' : 'sakuna',
    item = s === 'household_support' ? 'Household vulnerability' : 'Barangay preparedness';
  assertSub(ctx.person, tab, item);
  assertCan(ctx.person, tab, item, 'View');
  const selected = (await bars(tx, p.barangay_ids)).filter((b) => inScope(ctx.person, tab, b.name));
  if (!selected.length) throw new AppError(403, 'CURRENT_SOURCE_SCOPE_DENIED', 'No selected source barangay is authorized');
  return { ctx, selected };
}

/** Rechecks frozen source boundaries without regenerating or exposing its private lineage. */
export async function currentSourceAccess(req: FastifyRequest, tx: RepositoryFactory, b: Binding) {
  const p = { office_ids: b.requested_office_ids, barangay_ids: b.requested_barangay_ids } as P;
  const made = (spec: { name: string }) => b.private_source_refs.filter((r) => r.collection === spec.name).map((r) => r.id);
  req.staffCtx = undefined;
  if (b.source === 'command') {
    const ctx = await commandAccess(req, tx);
    for (const id of p.office_ids)
      if (ctx.offices && !ctx.offices.includes(id))
        throw new AppError(403, 'CURRENT_REPORT_SOURCE_REVOKED', 'Command source office no longer assigned');
    for (const bar of await bars(tx, p.barangay_ids)) assertInScope(ctx.person, 'sakuna', bar.name);
    const cases = await tx.repo(C.commandCases).project({ in: { id: made(C.commandCases) } }, ['office_id', 'event_id', 'barangay']);
    for (const row of cases) caseAllowed(ctx, row);
  } else if (b.source === 'household_support' || b.source === 'preparedness') {
    const a = await simpleAuthority(req, tx, p, b.source);
    if (a.selected.length !== p.barangay_ids.length)
      throw new AppError(403, 'CURRENT_REPORT_SOURCE_REVOKED', 'Source barangay scope changed');
    if (b.source === 'household_support') {
      const families = await tx.repo(C.families).project({ in: { id: made(C.families) } }, ['barangay', 'owner_account_id']);
      const accounts = await tx
        .repo(C.residentAccounts)
        .project({ in: { id: [...new Set(families.map((f) => f.owner_account_id))] } }, ['id', 'barangay']);
      const owners = new Map(accounts.map((x) => [x.id, x]));
      for (const f of families) {
        const owner = owners.get(f.owner_account_id);
        assertInScope(a.ctx.person, 'residents', f.barangay);
        if (!owner) throw new AppError(403, 'CURRENT_REPORT_SOURCE_REVOKED', 'Source owner unavailable');
        assertInScope(a.ctx.person, 'residents', owner.barangay);
      }
    }
  } else if (b.source === 'centre_readiness') {
    const ctx = await readinessAccess(req, tx, 'View readiness private');
    for (const bar of await bars(tx, p.barangay_ids)) assertInScope(ctx.person, 'sakuna', bar.name);
    const readable = await centres(req, tx, { limit: 500 }, true);
    for (const ref of b.private_source_refs)
      if (ref.collection === C.evacuationCentres.name) {
        if (!readable.items.some((c) => c.id === ref.id))
          throw new AppError(403, 'CURRENT_REPORT_SOURCE_REVOKED', 'Center assignment no longer available');
        await view(req, tx, ref.id);
      }
  } else {
    const ctx = await reliefAccess(req, tx);
    for (const id of p.office_ids)
      if (ctx.offices && !ctx.offices.includes(id))
        throw new AppError(403, 'CURRENT_REPORT_SOURCE_REVOKED', 'Inventory source office no longer assigned');
    for (const bar of await bars(tx, p.barangay_ids)) assertInScope(ctx.person, 'sakuna', bar.name);
    const lots = await tx.repo(C.reliefLots).project({ in: { id: made(C.reliefLots) } }, ['warehouse_id']);
    for (const id of new Set([...made(C.reliefWarehouses), ...lots.map((l) => l.warehouse_id)])) await warehouse(tx, ctx, id);
    for (const item of await tx.repo(C.reliefItems).project({ in: { id: made(C.reliefItems) } }, ['office_id']))
      reliefOffice(ctx, item.office_id);
  }
}

export async function makeCurrentManifest(original: FastifyRequest, tx: RepositoryFactory, p: P, scopeKey: string) {
  const at = original.server.deps.clock.now().toISOString(),
    deps = { ...original.server.deps, clock: { now: () => new Date(at) } };
  const server = new Proxy(original.server, {
    get: (target, key, receiver) => (key === 'deps' ? deps : Reflect.get(target, key, receiver)),
  });
  const req = new Proxy(original, { get: (target, key, receiver) => (key === 'server' ? server : Reflect.get(target, key, receiver)) });
  const event = await tx.repo(C.damageEvents).require(p.event_id);
  if (event.created_at > at || manilaDate(new Date(p.through)) < event.started_on)
    throw new AppError(400, 'INVALID_REPORT_PERIOD', 'The period ends before the event started. Check the dates.', { field: 'through' });
  const metrics: Metric[] = [],
    sources: Source[] = [],
    bindings: Binding[] = [];
  const provenance: z.infer<typeof CurrentManifest>['provenance'] = [];
  const names: Name[] =
    p.kind === 'situation'
      ? ['command']
      : p.kind === 'vulnerability'
        ? ['household_support', 'preparedness']
        : ['centre_readiness', 'relief_inventory'];
  for (const name of names) {
    const base: Source = {
      source: name,
      status: 'available',
      checked_at: at,
      scope_basis: 'Authorized selected current records; not event attributed',
      office_application: noOffice(name) ? 'not_applicable' : 'filtered',
      office_ids: noOffice(name) ? null : p.office_ids,
      barangay_ids: p.barangay_ids,
      complete: true,
      known_records: 0,
      unknown_records: 0,
      reasons: [],
      oldest_updated_at: null,
      newest_updated_at: null,
      earliest_expires_at: null,
      provenance_ref: null,
      source_digest: null,
    };
    const refs: Binding['private_source_refs'] = [],
      updates: string[] = [],
      expiry: string[] = [],
      local: Metric[] = [],
      tracked = new Set<string>();
    const track = (collection: string, row: Pick<Row, 'id' | 'version' | 'updated_at'> | null | undefined, expires?: string | null) => {
      if (row) {
        const key = collection + ':' + row.id;
        if (!tracked.has(key)) refs.push({ collection, id: row.id, version: row.version });
        tracked.add(key);
        updates.push(row.updated_at);
      }
      if (expires) expiry.push(expires);
    };
    const metric = (
      key: string,
      value: number | string | null,
      unit: string,
      unknown = 0,
      dimensions: Metric['dimensions'] = null,
      extra = '',
      kind: Metric['kind'] = 'Snapshot',
    ) =>
      local.push({
        source: name,
        domain: sourceKind(name),
        metric: key,
        label: key.replaceAll('_', ' '),
        kind,
        unit,
        validation: value === null ? 'Unknown' : 'Preliminary',
        value: value === null ? null : String(value),
        known: base.known_records ?? 0,
        unknown,
        coverage: base.barangay_ids ?? [],
        qualification: qualification + ' ' + extra,
        dimensions,
      });
    const partial = (reason: string, n = 1) => {
      base.status = 'partial';
      base.complete = false;
      base.unknown_records = (base.unknown_records ?? 0) + n;
      base.reasons.push(reason);
    };
    try {
      req.staffCtx = undefined;
      if (name === 'command') {
        const ctx = await commandAccess(req, tx),
          permitted = await commandFilters(req, tx),
          selected = (await bars(tx, p.barangay_ids)).filter((b) => inScope(ctx.person, 'sakuna', b.name)),
          offices = p.office_ids.filter((id) => !ctx.offices || ctx.offices.includes(id));
        if (!selected.length || !offices.length) throw new AppError(403, 'CURRENT_SOURCE_SCOPE_DENIED', 'No selected command source scope');
        base.barangay_ids = selected.map((b) => b.id);
        base.office_ids = offices;
        const rows = await tx
          .repo(C.commandCases)
          .project({ in: { ...permitted, office_id: offices, barangay_id: base.barangay_ids } }, [
            'id',
            'version',
            'updated_at',
            'phase',
            'barangay_id',
          ]);
        base.known_records = rows.length;
        for (const r of rows) track(C.commandCases.name, r);
        const active = rows.filter((r) => !['closed', 'legacy_closed'].includes(r.phase));
        metric('active_incidents', active.length, 'incidents');
        metric('recorded_barangays_with_active_cases', new Set(active.map((r) => r.barangay_id)).size, 'barangays');
        for (const phase of Phase.options) metric('phase_' + phase, rows.filter((r) => r.phase === phase).length, 'incidents');
      } else if (name === 'preparedness') {
        const { selected } = await simpleAuthority(req, tx, p, name);
        base.barangay_ids = selected.map((b) => b.id);
        const rows = await tx.repo(C.preparednessAssessments).find({ in: { barangay_id: base.barangay_ids } });
        base.known_records = rows.length;
        const missing = selected.length - rows.length;
        if (missing) partial('PREPAREDNESS_ASSESSMENT_MISSING', missing);
        const groups = { validated: 0, pending: 0, stale: 0, unassessed: 0 };
        for (const r of rows) {
          track(
            C.preparednessAssessments.name,
            r,
            r.expires_on ? new Date(Date.parse(r.expires_on + 'T16:00:00.000Z')).toISOString() : null,
          );
          groups[assessmentGroup(r, manilaDate(new Date(at)))]++;
        }
        metric('selected_preparedness_barangays', selected.length, 'barangays');
        metric('recorded_preparedness_assessments', rows.length, 'barangays');
        metric('missing_preparedness_assessments', missing, 'barangays', missing);
        for (const [key, v] of Object.entries(groups))
          metric(key === 'validated' ? 'current_validated_preparedness_barangays' : key + '_preparedness_barangays', v, 'barangays');
      } else if (name === 'household_support') {
        const { ctx, selected } = await simpleAuthority(req, tx, p, name);
        base.barangay_ids = selected.map((b) => b.id);
        const families = await tx.repo(C.families).find({ in: { barangay_id: base.barangay_ids, ...OPEN_HOMES } });
        /** This family's records, read with those of the families around it. */
        let ahead = new ReadAhead(tx);
        let membersOf = new Map<string, FamilyMemberRow[]>();
        const readAhead = async (some: typeof families) => {
          ahead = new ReadAhead(tx);
          await ahead.byId(
            C.residentAccounts,
            some.map((f) => f.owner_account_id),
          );
          await ahead.byId(
            C.individuals,
            some.map((f) => f.head_individual_id),
          );
          await ahead.byId(
            C.households,
            some.map((f) => f.household_id),
          );
          const ids = some.map((f) => f.id);
          await ahead.oneEach(C.vulnerability, 'family_id', ids);
          membersOf = new Map(ids.map((id) => [id, []]));
          for (const m of await tx.repo(C.familyMembers).find({ in: { family_id: ids } })) membersOf.get(m.family_id)!.push(m);
        };
        let count = 0,
          recorded = 0,
          missing = 0,
          required = 0,
          none = 0,
          unknown = 0,
          location = 0,
          pickup = 0;
        for (const [i, f] of families.entries()) {
          if (i % FAMILIES_AT_ONCE === 0) await readAhead(families.slice(i, i + FAMILIES_AT_ONCE));
          const owner = await ahead.repo(C.residentAccounts).get(f.owner_account_id);
          if (owner && !inScope(ctx.person, 'residents', owner.barangay)) continue;
          count++;
          track(C.families.name, f);
          track(C.residentAccounts.name, owner);
          const head = await ahead.repo(C.individuals).get(f.head_individual_id),
            household = await ahead.repo(C.households).get(f.household_id),
            members = membersOf.get(f.id) ?? [];
          track(C.individuals.name, head);
          track(C.households.name, household);
          for (const m of members) track(C.familyMembers.name, m);
          const state = await ahead.repo(C.vulnerability).findOne({ family_id: f.id });
          track(C.vulnerability.name, state);
          if (state) recorded++;
          const ids = [f.head_individual_id, ...members.map((m) => m.id)].sort();
          const consistent = !!(
            owner &&
            head &&
            household &&
            household.barangay_id === f.barangay_id &&
            head.account_id === f.owner_account_id &&
            owner.barangay_id === f.barangay_id &&
            head.barangay_id === f.barangay_id &&
            state &&
            state.owner_account_id === f.owner_account_id &&
            state.household_id === f.household_id &&
            members.every((m) => m.household_id === f.household_id && m.owner_account_id === f.owner_account_id) &&
            state.members.length === ids.length &&
            new Set(state.members.map((m) => m.individual_id)).size === ids.length &&
            state.members.every((m) => ids.includes(m.individual_id))
          );
          if (!consistent) {
            missing++;
            unknown++;
            continue;
          }
          const assisted = aggregate(state!.members);
          if (assisted === 'required') required++;
          else if (assisted === 'none') none++;
          else unknown++;
          const check = (key: 'location' | 'pickup') =>
            !!state!.checks[key] && state!.checks[key]!.dependency_revision === state!.dependency_revision;
          if (check('location')) {
            location++;
            if (check('pickup') && state!.plan.pickup.trim()) pickup++;
          }
        }
        base.known_records = count - missing;
        if (missing) partial('SUPPORT_ASSESSMENT_MISSING_OR_INCONSISTENT', missing);
        for (const [key, v] of Object.entries({
          registered_families: count,
          recorded_support_assessments: recorded,
          missing_or_inconsistent_support_assessments: missing,
          assisted_required_families: required,
          assisted_none_families: none,
          assisted_unknown_families: unknown,
          current_location_checked_families: location,
          current_pickup_checked_families: pickup,
        }))
          metric(
            key,
            v,
            'families',
            key === 'assisted_unknown_families' ? unknown : 0,
            null,
            'Recorded family support, not hazard exposure or operational readiness.',
          );
        base.reasons.push('RESOURCE_CENTRE_HANDOFF_READINESS_UNAVAILABLE');
      } else if (name === 'centre_readiness') {
        await readinessAccess(req, tx, 'View readiness private');
        // The same centers as the Evacuation centers page and the dashboards: LGU-wide staff read every managed center,
        // anyone narrower only those assigned to them (owner, 1 Dec 2026). Live test F4.4: a report made by someone not
        // assigned to one of three centers said 85 places while the page said 125.
        const selected = await bars(tx, p.barangay_ids),
          readable = await centres(req, tx, { limit: 500 }, true),
          candidates = readable.items.filter((c) => selected.some((b) => b.name === c.barangay));
        let comparable = 0,
          unknown = 0,
          present: number | null = null,
          reserved: number | null = null,
          capacity: number | null = null,
          residual: number | null = null;
        for (const c of candidates) {
          let v: Awaited<ReturnType<typeof view>>;
          try {
            v = await view(req, tx, c.id);
          } catch (e) {
            // One center that can't be read is counted as unknown, as on the dashboards; it doesn't stop the report.
            if (!(e instanceof AppError && [403, 409, 503].includes(e.statusCode))) throw e;
            unknown++;
            base.reasons.push(e.code);
            continue;
          }
          const row = await tx.repo(C.evacuationCentres).require(c.id);
          track(C.evacuationCentres.name, row);
          track(C.readinessAssignments.name, v.assignment);
          track(C.readinessDeclarations.name, v.declaration, v.in_force?.expires ?? v.declaration?.material?.expires);
          track(C.readinessCounters.name, v.counter);
          if (v.basis) track(C.centreConfigurations.name, await tx.repo(C.centreConfigurations).require(v.basis.configuration_id));
          const max = v.in_force?.centre_limit,
            counts = v.counter?.counts;
          if (v.applicability.available && max != null && counts) {
            const left = max - counts.present - counts.reserved;
            if (left < 0) {
              unknown++;
              base.reasons.push('OVERVIEW_CAPACITY_INCONSISTENT');
              continue;
            }
            comparable++;
            present = (present ?? 0) + counts.present;
            reserved = (reserved ?? 0) + counts.reserved;
            capacity = (capacity ?? 0) + max;
            residual = (residual ?? 0) + left;
            if ([present, reserved, capacity, residual].some((n) => !Number.isSafeInteger(n)))
              throw new AppError(
                503,
                'OVERVIEW_COUNT_OUT_OF_RANGE',
                'The center totals are too large to add up exactly. Choose fewer centers.',
              );
          } else {
            unknown++;
            base.reasons.push(...v.applicability.reasons);
          }
        }
        base.known_records = comparable;
        if (unknown) partial('CENTRE_SOURCE_NOT_COMPARABLE', unknown);
        for (const [key, value] of Object.entries({
          evaluated_centres: candidates.length,
          comparable_current_approved_centres: comparable,
          unknown_centres: unknown,
          recorded_present_people: present,
          recorded_reserved_people: reserved,
          approved_capacity_people: capacity,
          capacity_residual_people: residual,
        }))
          metric(
            key,
            value,
            key.includes('centres') ? 'centres' : 'persons',
            unknown,
            null,
            'Current comparable centers the report maker can read; residual is not beds or guaranteed admission.',
          );
        // Live test S2.84 (25 Dec 2026): after everyone went home the terminal report read "0 in centers". Who was
        // checked in at these centers during the report period, each person once, from the check-in records.
        const came = await checkedInBetween(
          tx,
          { gte: new Date(p.from).toISOString(), lt: new Date(Date.parse(p.through) + 1).toISOString() },
          new Set(candidates.map((c) => c.id)),
        );
        if (!came) partial('CHECK_INS_TOO_MANY_TO_COUNT');
        for (const [key, value] of Object.entries({
          people_checked_in_in_period: came?.people ?? null,
          families_checked_in_in_period: came?.families ?? null,
        }))
          metric(
            key,
            value,
            key.startsWith('people') ? 'persons' : 'families',
            came ? 0 : 1,
            null,
            'Check-ins at these centers from the period start through its end, each person and family once, whoever has left since; a transfer received from another center counts as coming here. A check-in does not name a disaster.',
            'Flow',
          );
      } else {
        const context = await stockContext(req, tx),
          selected = context.warehouses.filter((w) => p.office_ids.includes(w.office_id) && p.barangay_ids.includes(w.barangay_id));
        const ctx = await reliefAccess(req, tx);
        const offices = p.office_ids.filter((id) => !ctx.offices || ctx.offices.includes(id));
        if (!offices.length) throw new AppError(403, 'CURRENT_SOURCE_SCOPE_DENIED', 'No selected inventory source office');
        base.office_ids = offices;
        const groups = new Map<
          string,
          {
            dims: NonNullable<Metric['dimensions']>;
            label: string;
            on: bigint;
            reserved: bigint;
            quarantined: bigint;
            unheld: bigint;
            known: number;
            unknown: number;
          }
        >();
        for (const w of selected) {
          track(C.reliefWarehouses.name, await tx.repo(C.reliefWarehouses).require(w.id));
          const lots = await tx.repo(C.reliefLots).find({ where: { warehouse_id: w.id } });
          const ahead = await lotsAhead(tx, lots),
            stockReq = ahead.request(req),
            openings = ahead.repo(C.reliefStockMovements);
          for (const lot of lots) {
            const v = await stockLot(stockReq, ahead, lot.id),
              item = await ahead.repo(C.reliefItems).require(lot.item_id);
            track(C.reliefLots.name, lot);
            track(C.reliefItems.name, item, item.provenance.expires_at);
            track(C.reliefStockMovements.name, await openings.findOne({ lot_id: lot.id, kind: 'stock_opening' }));
            const dims = { warehouse_id: w.id, item_id: item.id, unit_code: v.unit.unit_code, precision: v.unit.precision },
              key = JSON.stringify(dims);
            let g = groups.get(key);
            if (!g) {
              g = { dims, label: item.name + ' / ' + w.name, on: 0n, reserved: 0n, quarantined: 0n, unheld: 0n, known: 0, unknown: 0 };
              groups.set(key, g);
            }
            if (v.opening.state === 'unknown') {
              g.unknown++;
              partial('STOCK_OPENING_UNKNOWN');
            } else {
              g.known++;
              base.known_records = (base.known_records ?? 0) + 1;
              g.on += atoms(v.balance.on_hand!, dims.precision);
              g.reserved += atoms(v.balance.reserved!, dims.precision);
              g.quarantined += atoms(v.balance.quarantined!, dims.precision);
              g.unheld += atoms(v.balance.available!, dims.precision);
            }
            const why: string[] = v.receive.reasons.filter((r) => r !== 'ACTION_REQUIRED');
            // Such a batch takes deliveries (25 Dec 2026), but none of it can be given out yet, so the figures stay partial.
            if (v.expiry_kind === 'unknown') why.push('EXPIRY_UNKNOWN');
            base.reasons.push(...why);
            if (why.length) {
              base.status = 'partial';
              base.complete = false;
            }
          }
        }
        for (const g of groups.values()) {
          const start = local.length;
          for (const [key, value] of Object.entries({
            on_hand: g.on,
            reserved: g.reserved,
            quarantined: g.quarantined,
            ledger_unheld: g.unheld,
          }))
            metric(
              key,
              g.known ? decimal(value, g.dims.precision) : null,
              g.dims.unit_code,
              g.unknown,
              g.dims,
              'Known-opening inventory ledger only; not issuable or distributed aid.',
            );
          metric('known_opening_lots', g.known, 'lots', g.unknown, g.dims);
          metric('unknown_opening_lots', g.unknown, 'lots', g.unknown, g.dims);
          for (const m of local.slice(start)) m.label = g.label + ' — ' + m.label;
        }
      }
      local.sort((a, b) => (a.metric + JSON.stringify(a.dimensions)).localeCompare(b.metric + JSON.stringify(b.dimensions)));
      base.reasons = [...new Set(base.reasons)].sort();
      base.oldest_updated_at = updates.sort()[0] ?? null;
      base.newest_updated_at = updates.at(-1) ?? null;
      base.earliest_expires_at = expiry.sort()[0] ?? null;
      refs.sort((a, b) => (a.collection + ':' + a.id).localeCompare(b.collection + ':' + b.id));
      const digest = hash({ refs, metrics: local, scope: [base.office_ids, base.barangay_ids] });
      base.source_digest = digest;
      base.provenance_ref = hash({ source: name, digest });
      const binding: Binding = {
        source: name,
        requested_office_ids: base.office_ids ?? p.office_ids,
        requested_barangay_ids: base.barangay_ids ?? [],
        authority_basis: base.scope_basis,
        private_source_refs: refs.length > LINEAGE_MAX ? refs.filter((r) => RECHECKED.has(r.collection)) : refs,
        digest,
      };
      // Reuse the same current authority check for generation and later frozen access.
      await currentSourceAccess(req, tx, binding);
      bindings.push(binding);
      metrics.push(...local);
      provenance.push({
        ref: base.provenance_ref,
        source: name,
        checked_at: at,
        digest,
        record_count: refs.length,
        oldest_updated_at: base.oldest_updated_at,
        newest_updated_at: base.newest_updated_at,
        office_ids: base.office_ids,
        barangay_ids: base.barangay_ids ?? [],
        inspection: 'summary_only',
      });
    } catch (error) {
      if (!(error instanceof AppError && [403, 409, 503].includes(error.statusCode))) throw error;
      Object.assign(base, {
        status: error.statusCode === 403 ? 'denied' : 'unavailable',
        complete: false,
        office_ids: null,
        barangay_ids: null,
        known_records: null,
        unknown_records: null,
        reasons: [error.code],
        oldest_updated_at: null,
        newest_updated_at: null,
        earliest_expires_at: null,
        provenance_ref: null,
        source_digest: null,
      });
    }
    sources.push(base);
  }
  const manifest = CurrentManifest.parse({
    schema_version: 'S09-2',
    source_basis: 'current_scoped',
    event_role: 'filing_context_only',
    period_application: 'period_not_applied_to_current_snapshot',
    kind: p.kind,
    params: p,
    effective_cutoff: at,
    cutoff_mode: 'current_atomic',
    generated_at: at,
    event_name: event.name,
    display_timezone: 'Asia/Manila',
    interval_semantics: 'inclusive',
    scope_key: scopeKey,
    units_policy: 'separate_units_and_loss_categories',
    current_sources: sources,
    metrics,
    provenance,
    dependencies: sources.flatMap((s) => s.reasons.map((reason) => ({ domain: s.source, reason }))),
    improvements: [],
  });
  return { manifest, sourceDamage: false, sourceLinks: [], bindings };
}
