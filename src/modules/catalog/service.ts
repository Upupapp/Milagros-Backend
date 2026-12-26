import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { C, type ProgramWindowRow, type ServiceRow, type ServiceStatus } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { DataStore, RepositoryFactory } from '../../ports/repository.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { roleByKey } from '../access/portal/roles.ts';
import { can, canOpenSub, tabByKey, visibleBarangays, type Person } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import { handBackWork } from '../access/less-access.ts';
import { currentSubs } from '../access/retired-subs.ts';
import { assertSub, loadPerson, requireStaff, type StaffContext } from '../access/service.ts';
import { giveOwnService } from '../access/admin.ts';
import { dropMadeItem, giveNewProgram } from '../access/made-items.ts';
import { blankService, publishIssues, toKey, type ServiceDefinition } from './portal/service-def.ts';
import { schemaIssues } from './schema.ts';
import { canonicalServiceKey, mobileServiceKey, normalizeDefinitionKeys } from './keys.ts';
import { FEE_HELP, SAMPLE_SUFFIX, hasSampleText, isOptionalRequirement, seedDefinitions, settleFee } from './seed.ts';
import { assertDokyuAdmin, mayDokyuAdmin, switchedOff } from './dokyu-offer.ts';
import { applyOverride, slotsTaken, windowReason, windowRowFor } from '../tulong/windows.ts';
import { endProgramReviews, hasReliefRequests } from '../relief-intake/deleted-program.ts';
import { manilaDate } from '../../lib/time.ts';

export type Kind = 'dokyu' | 'tulong';
export const KIND_SUBS: Record<Kind, { queue: string; home: string }> = {
  dokyu: { queue: 'Request queue', home: 'Services catalogue' },
  tulong: { queue: 'Applications', home: 'Programs' },
};

/** Manila calendar date (YYYY-MM-DD): a window opens at local midnight. */

/** Fields the schema allows; anything else (e.g. the portal's local `granted`) is dropped before storing. */
const DEF_KEYS = new Set([
  'key',
  'kind',
  'name',
  'group',
  'office',
  'description',
  'fee',
  'payment',
  'days',
  'requirements',
  'process',
  'handledBy',
  'formSpec',
  'source',
  'status',
  'createdBy',
  'version',
  'output',
  'assistance',
  'window',
  'eligibility',
  'rejectionReasons',
  'staff',
  'history',
]);
const clean = (d: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(d).filter(([k]) => DEF_KEYS.has(k))) as unknown as ServiceDefinition;

// ---- seed

/**
 * Idempotent: inserts the catalogue where missing: 21 Dokyu (the app's 20 and the backend's sample death certificate; the two
 * in DOKYU_INITIAL_OFFER published, the other 19 switched off as Archived, DOKYU-TWO-SERVICES.md) and 11 Tulong published
 * (ERPAT included since v1.1.5). An archived seed service was published once (version 1), so a Super Admin can restore it.
 */
export async function seedCatalog(store: DataStore): Promise<number> {
  let n = 0;
  for (const { def, item, icon } of seedDefinitions()) {
    if (await store.repo(C.services).findOne({ key: def.key })) continue;
    await store.run(async (tx) => {
      const published = def.status === 'Published' || def.status === 'Archived';
      await tx.repo(C.services).insert({
        key: def.key,
        kind: def.kind,
        item,
        status: def.status,
        published_version: published ? 1 : null,
        draft_version: published ? null : 1,
        icon,
        created_by_user_id: null,
        created_by_person: null,
        granted: [],
      });
      await tx.repo(C.serviceVersions).insert({
        service_key: def.key,
        number: 1,
        definition: def as unknown as Record<string, unknown>,
        published_at: published ? new Date(0).toISOString() : null,
        published_by: published ? 'Seed' : null,
        optional_requirements: def.requirements.filter(isOptionalRequirement),
      });
    });
    n++;
  }
  await publishSeededErpat(store);
  await rewordSeededServices(store);
  return n;
}

/** The steps the two Dokyu documents were seeded with before 25 Dec 2026. */
const OLD_DOKYU_STEPS = ['Submit Request', 'Records Verification', 'Payment', 'Release'];
/**
 * Kim, 25 Dec 2026, for existing data: Educational Assistance is handled by the MSWDO, and the two Dokyu documents list
 * payment before records verification (it is online at submission or at the counter before release). Only a service still
 * exactly as seeded (its one version, published by the seed, never edited) is brought up to the seed's new wording, and
 * only the field named, while it still reads as the old seed had it. Anything staff changed is left alone.
 */
const SEED_REWORDS: ReadonlyArray<{ key: string; field: 'office' | 'process'; was: unknown }> = [
  { key: 'tulong_educational', field: 'office', was: 'Office of the Mayor' },
  { key: 'dokyu_mcro_live_birth', field: 'process', was: OLD_DOKYU_STEPS },
  { key: 'dokyu_mcro_death_certificate', field: 'process', was: OLD_DOKYU_STEPS },
];
/** Questions that were free text and are a list of choices now (Kim, 27 Dec 2026), for existing data in the same way. */
const SEED_CHOICES: ReadonlyArray<{ key: string; question: string }> = [{ key: 'tulong_educational', question: 'year_or_grade_level' }];
/** The seed's own single version of a service nobody edited; null for any other. */
async function untouchedSeed(store: DataStore, key: string) {
  const svc = await store.repo(C.services).findOne({ key });
  if (!svc || svc.created_by_user_id !== null || svc.published_version !== 1 || svc.draft_version !== null) return null;
  if ((await store.repo(C.serviceVersions).count({ service_key: key })) !== 1) return null;
  const v1 = await store.repo(C.serviceVersions).findOne({ service_key: key, number: 1 });
  return v1?.published_by === 'Seed' ? v1 : null;
}
async function rewordSeededServices(store: DataStore): Promise<void> {
  const seeded = new Map(seedDefinitions().map(({ def }) => [def.key, def]));
  for (const { key, field, was } of SEED_REWORDS) {
    const seed = seeded.get(key);
    const v1 = await untouchedSeed(store, key);
    if (!seed || !v1 || !isDeepStrictEqual(v1.definition[field], was)) continue;
    await store.repo(C.serviceVersions).update(v1.id, { definition: { ...v1.definition, [field]: structuredClone(seed[field]) } });
  }
  for (const { key, question } of SEED_CHOICES) {
    const now = seeded
      .get(key)
      ?.formSpec.steps.flatMap((s) => s.fields)
      .find((f) => f.key === question);
    const v1 = await untouchedSeed(store, key);
    if (!now || !v1) continue;
    const formSpec = structuredClone(v1.definition['formSpec']) as ServiceDefinition['formSpec'];
    const step = formSpec.steps.find((s) => s.fields.some((f) => f.key === question && f.type === 'text'));
    if (!step) continue;
    step.fields = step.fields.map((f) => (f.key === question ? structuredClone(now) : f));
    await store.repo(C.serviceVersions).update(v1.id, { definition: { ...v1.definition, formSpec } });
  }
}

/**
 * v1.1.5 upgrade for existing data: ERPAT was seeded as a draft (no portal item). If it is still exactly that untouched
 * seed draft (version 1, never published, not created or edited by staff), publish it under the portal item "ERPAT".
 * Anything staff changed is left alone.
 */
async function publishSeededErpat(store: DataStore): Promise<void> {
  const key = 'tulong_erpat_registration';
  const svc = await store.repo(C.services).findOne({ key });
  if (!svc || svc.status !== 'Draft' || svc.published_version !== null || svc.draft_version !== 1 || svc.created_by_user_id !== null)
    return;
  const v1 = await store.repo(C.serviceVersions).findOne({ service_key: key, number: 1 });
  if (!v1 || v1.published_at !== null || (await store.repo(C.serviceVersions).count({ service_key: key })) !== 1) return;
  await store.run(async (tx) => {
    await tx.repo(C.serviceVersions).update(v1.id, {
      definition: { ...v1.definition, status: 'Published' },
      published_at: new Date(0).toISOString(),
      published_by: 'Seed',
    });
    await tx.repo(C.services).update(svc.id, { status: 'Published', published_version: 1, draft_version: null, item: 'ERPAT' });
  });
}

// ---- reads

export async function definitionAt(tx: RepositoryFactory, key: string, version: number): Promise<ServiceDefinition> {
  const row = await tx.repo(C.serviceVersions).findOne({ service_key: key, number: version });
  if (!row) throw new AppError(404, 'NOT_FOUND', `No version ${version} of service "${key}"`);
  return row.definition as unknown as ServiceDefinition;
}

/** Requirements of a pinned version that are not mandatory (decision 7). */
export async function optionalAt(tx: RepositoryFactory, key: string, version: number): Promise<string[]> {
  return (await tx.repo(C.serviceVersions).findOne({ service_key: key, number: version }))?.optional_requirements ?? [];
}

/** Each requirement with whether it must be given (decision 7: mandatory unless marked optional). */
const requirementsDetail = (def: Pick<ServiceDefinition, 'requirements'>, optional: string[]) =>
  def.requirements.map((label) => ({ label, mandatory: !optional.includes(label) }));

/** Residents never pay for Tulong (decision 5): a Tulong definition carries no fee. */
function assertTulongFree(def: ServiceDefinition) {
  if (def.kind === 'tulong' && (def.payment.required || !/^free$/i.test(def.fee.trim()))) {
    throw new AppError(400, 'TULONG_NO_FEE', 'Residents never pay for Tulong: set the fee to "Free" and payment to not required', {
      fee: def.fee,
    });
  }
}

/** The definition residents see, with the live status applied. Null when never published. */
export async function liveDefinition(tx: RepositoryFactory, svc: ServiceRow): Promise<ServiceDefinition | null> {
  if (svc.published_version === null) return null;
  const saved = { ...(await definitionAt(tx, svc.key, svc.published_version)), status: svc.status, version: svc.published_version };
  // A version published before 25 Dec 2026 can hold a fee text and a payment that disagree (D01): the text decides.
  const def = saved.kind === 'dokyu' ? (settleFee(saved, saved.fee) ?? saved) : saved;
  // Sprint 18: staff edit a program's window and eligibility without a new version.
  return applyOverride(def, await windowRowFor(tx, svc.key));
}

/** The mobile CatalogItem JSON (+ the definition's extra fields) for one published or paused service. */
/** QA6-03: a restored service's fee and processing time carry the sample suffix until a manager publishes a new version. */
const marked = (t: string) => (t.includes(SAMPLE_SUFFIX.slice(3)) ? t : `${t}${SAMPLE_SUFFIX}`);
function catalogItemDto(
  svc: ServiceRow,
  raw: ServiceDefinition,
  now: Date,
  taken = 0,
  optional: string[] = [],
  win: ProgramWindowRow | null = null,
) {
  const def = svc.sample_values && raw.kind === 'dokyu' ? { ...raw, fee: marked(raw.fee), days: marked(raw.days) } : raw;
  const reason = windowReason(def, win, manilaDate(now), taken, true);
  return {
    key: def.key,
    mobile_key: mobileServiceKey(def.key),
    kind: def.kind,
    name: def.name,
    office: def.office,
    fee: def.fee,
    days: def.days,
    requirements: def.requirements,
    requirements_detail: requirementsDetail(def, optional),
    process: def.process,
    amount: def.kind === 'tulong' && def.assistance.amount ? def.assistance.amount : null,
    icon: svc.icon,
    formSpec: def.formSpec.steps.length ? def.formSpec : null,
    group: def.group,
    item: svc.item,
    description: def.description,
    handledBy: def.handledBy,
    payment: def.payment,
    output: def.kind === 'dokyu' ? def.output : null,
    assistance: def.kind === 'tulong' ? def.assistance : null,
    window: def.window,
    eligibility: def.eligibility,
    status: svc.status as 'Published' | 'Paused',
    version: def.version,
    sample: hasSampleText(def),
    accepting_requests: reason === '',
    closed_reason: reason || null,
  };
}

/** Published and paused services (paused: listed but closed to new requests), app catalogue order. */
export async function catalog(store: DataStore, now: Date, kind?: Kind) {
  const services = (await store.repo(C.services).all(kind ? { kind } : {})).filter(
    (s) => s.status === 'Published' || s.status === 'Paused',
  );
  const order = new Map(seedDefinitions().map((s, i) => [s.def.key, i]));
  services.sort((a, b) => (order.get(a.key) ?? 1e6) - (order.get(b.key) ?? 1e6) || a.created_at.localeCompare(b.created_at));
  const wins = new Map((await store.repo(C.programWindows).all()).map((w) => [w.service_key, w]));
  const items = [];
  for (const s of services) {
    const def = (await liveDefinition(store, s))!;
    items.push(
      catalogItemDto(
        s,
        def,
        now,
        // Slots are counted the way filing and approving count them, and only where the window has any.
        def.window.slots === null ? 0 : await slotsTaken(store, s.key),
        await optionalAt(store, s.key, s.published_version!),
        wins.get(s.key) ?? null,
      ),
    );
  }
  const etag = `"${createHash('sha1').update(JSON.stringify(items)).digest('base64url')}"`;
  return { items, etag };
}

// ---- staff permissions (portal service-builder canAdd / service-detail canManage)

const canManage = (p: Person, s: ServiceRow) =>
  p.superAdmin || (s.status === 'Draft' && s.created_by_person === p.id) || can(p, s.kind, s.item, 'Approve');
// DOKYU-TWO-SERVICES.md: in Dokyu only the Super Admin adds, copies, publishes or restores (mayDokyuAdmin); Tulong unchanged.
const canAdd = (p: Person, kind: Kind) =>
  p.superAdmin || (mayDokyuAdmin(p, kind) && Object.values(p.tabs[kind]?.items ?? {}).some((a) => a.includes('Approve')));
function assertCanAdd(p: Person, kind: Kind) {
  if (!canAdd(p, kind))
    throw new AppError(
      403,
      'MISSING_ACTION',
      `Adding a service needs the Approve action on something in ${kind === 'dokyu' ? 'Dokyu' : 'Tulong'}`,
      { tab: kind, action: 'Approve' },
    );
}
/** A draft is seen by its author and the Super Admin; anything else by whoever can View its item. */
const canSee = (p: Person, s: ServiceRow) =>
  p.superAdmin || (s.published_version === null ? s.created_by_person === p.id : can(p, s.kind, s.item, 'View'));

/**
 * Kim (11 Nov 2026, DOKYU-TWO-SERVICES.md): the managers of an active Dokyu service (Approve on it, as today) may publish
 * a new version of it (fees, times, requirements). A brand-new draft, or a switched-off service, is the Super Admin's.
 */
const managerMayPublish = (p: Person, s: ServiceRow) =>
  s.published_version !== null && s.status !== 'Archived' && s.status !== 'Draft' && lguWide(p, s.kind);
/** Publishing a new service takes what adding one takes, also from the author of its draft (publishService). */
const mayPublish = (p: Person, s: ServiceRow) =>
  s.published_version === null ? canAdd(p, s.kind) : mayDokyuAdmin(p, s.kind) || managerMayPublish(p, s);
/** QA6-01: Q-57's rule: an office manager who publishes for the whole LGU must have LGU-wide scope. */
const lguWide = (p: Person, kind: string) => visibleBarangays(p, tabByKey(kind)) === null;
/**
 * QA6-01 (Kim): a manager publishes updated fees, processing times and requirements only. The fields of a draft that
 * differ from the live version outside those (and outside the publish bookkeeping: version, status, history, staff,
 * which needs Grant anyway) need the Super Admin. payment.required and payment.amount follow the fee; the payment
 * methods do not.
 */
const MANAGER_FIELDS = new Set(['fee', 'days', 'requirements', 'version', 'status', 'history', 'staff']);
function superAdminFields(draft: ServiceDefinition, live: ServiceDefinition | null): string[] {
  if (!live) return ['the whole service (it was never published)'];
  const d = draft as unknown as Record<string, unknown>,
    l = live as unknown as Record<string, unknown>;
  const out: string[] = [];
  for (const k of [...new Set([...Object.keys(d), ...Object.keys(l)])].sort()) {
    if (MANAGER_FIELDS.has(k)) continue;
    if (k === 'payment') {
      if (!isDeepStrictEqual(draft.payment?.methods, live.payment?.methods)) out.push('payment methods');
      continue;
    }
    if (!isDeepStrictEqual(d[k], l[k])) out.push(k === 'formSpec' ? 'form' : k === 'handledBy' ? 'handled by' : k);
  }
  return out;
}

/** What the portal may offer on a service it can manage: the Dokyu Super Admin rule on top (DOKYU-TWO-SERVICES.md). */
const adminFlags = (p: Person, s: ServiceRow, manage: boolean) => ({
  // The list's flag: the rule without the draft's content (the detail checks the changed fields too).
  can_publish: manage && s.draft_version !== null && mayPublish(p, s),
  can_restore: manage && mayDokyuAdmin(p, s.kind) && s.status === 'Archived',
  can_copy: manage && mayDokyuAdmin(p, s.kind),
  switched_off: switchedOff(s),
});

function assertManage(ctx: StaffContext, s: ServiceRow) {
  if (!canManage(ctx.person, s))
    throw new AppError(403, 'MISSING_ACTION', `Needs the Approve action on ${s.item}`, { tab: s.kind, item: s.item, action: 'Approve' });
}

async function requireService(tx: RepositoryFactory, ctx: StaffContext, key: string, expectedVersion?: number) {
  const s = await tx.repo(C.services).findOne({ key: canonicalServiceKey(key) });
  if (!s || !canSee(ctx.person, s)) throw new AppError(404, 'NOT_FOUND', `No service "${key}"`);
  assertSub(ctx.person, s.kind, KIND_SUBS[s.kind as Kind].home);
  // v1.1.2: catalogue writes take the service `version` they last read (0 is checked too; 409 VERSION_CONFLICT).
  assertVersion(C.services.name, s, expectedVersion);
  return s;
}

/**
 * v1.1.2 walk-in access to one service's form: staff without the catalogue page who may file walk-ins for it, i.e.
 * the queue page (Request queue / Applications) and Process on the service's item, for a live service at their level
 * (a Barangay role cannot file for a service the municipal office handles). Mirrors POST /staff/requests/walk-in.
 */
function walkInAccess(p: Person, s: ServiceRow, live: ServiceDefinition | null): boolean {
  if (!live || s.status === 'Archived') return false;
  if (!canOpenSub(p, s.kind, subSlug(KIND_SUBS[s.kind as Kind].queue))) return false;
  if (!can(p, s.kind, s.item, 'Process')) return false;
  return !(live.handledBy === 'lgu' && !p.superAdmin && roleByKey(p.roleKey ?? '')?.group === 'Barangay');
}

async function staffServiceDto(tx: RepositoryFactory, s: ServiceRow, p: Person, access: 'catalogue' | 'walk_in' = 'catalogue') {
  const live = await liveDefinition(tx, s);
  const draft = s.draft_version !== null ? await definitionAt(tx, s.key, s.draft_version) : null;
  const versions = (await tx.repo(C.serviceVersions).all({ service_key: s.key }))
    .sort((a, b) => a.number - b.number)
    .map((v) => ({ version: v.number, published_at: v.published_at, published_by: v.published_by }));
  const walkIn = access === 'walk_in';
  return {
    key: s.key,
    kind: s.kind,
    item: s.item,
    status: s.status,
    published_version: s.published_version,
    draft_version: walkIn ? null : s.draft_version,
    icon: s.icon,
    live: live as unknown as Record<string, unknown> | null,
    draft:
      draft && !walkIn ? ({ ...draft, status: s.status === 'Draft' ? 'Draft' : draft.status } as unknown as Record<string, unknown>) : null,
    versions,
    optional_requirements: await optionalAt(tx, s.key, walkIn ? (s.published_version ?? 1) : (s.draft_version ?? s.published_version ?? 1)),
    can_manage: !walkIn && canManage(p, s),
    ...adminFlags(p, s, !walkIn && canManage(p, s)),
    // QA6-01: exact for the detail: a manager's publish must change only fees, times and requirements.
    ...(draft && !walkIn && canManage(p, s) && !mayDokyuAdmin(p, s.kind) && managerMayPublish(p, s)
      ? { can_publish: superAdminFields(draft, live).length === 0 }
      : {}),
    sample_values: s.sample_values === true,
    version: s.version,
    access,
  };
}

export async function listStaffServices(req: FastifyRequest, kind: Kind, status?: ServiceStatus) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, kind, KIND_SUBS[kind].home);
  const { store } = req.server.deps;
  let rows = (await store.repo(C.services).all({ kind })).filter((s) => canSee(ctx.person, s));
  if (status) rows = rows.filter((s) => s.status === status);
  const out = [];
  for (const s of rows) {
    const d = (await liveDefinition(store, s)) ?? (await definitionAt(store, s.key, s.draft_version!));
    out.push({
      key: s.key,
      kind: s.kind,
      item: s.item,
      name: d.name,
      group: d.group,
      office: d.office,
      fee: d.fee,
      days: d.days,
      status: s.status,
      published_version: s.published_version,
      has_draft: s.draft_version !== null,
      can_manage: canManage(ctx.person, s),
      ...adminFlags(ctx.person, s, canManage(ctx.person, s)),
      version: s.version,
    });
  }
  return { items: out, can_add: canAdd(ctx.person, kind) };
}

export async function getStaffService(req: FastifyRequest, key: string) {
  const ctx = await requireStaff(req);
  const { store } = req.server.deps;
  const s = await store.repo(C.services).findOne({ key: canonicalServiceKey(key) });
  // v1.1.2: without the catalogue page, staff who can file walk-ins for this service still load its live form.
  if (
    s &&
    !canOpenSub(ctx.person, s.kind, subSlug(KIND_SUBS[s.kind as Kind].home)) &&
    walkInAccess(ctx.person, s, await liveDefinition(store, s))
  ) {
    return staffServiceDto(store, s, ctx.person, 'walk_in');
  }
  return staffServiceDto(store, await requireService(store, ctx, key), ctx.person);
}

// ---- writes

async function nameTaken(tx: RepositoryFactory, kind: string, name: string, exceptKey?: string) {
  const n = name.trim().toLowerCase();
  for (const s of await tx.repo(C.services).all({ kind: kind as Kind })) {
    if (s.key === exceptKey) continue;
    if (s.item.toLowerCase() === n) return true;
    const d = (s.draft_version !== null ? await definitionAt(tx, s.key, s.draft_version) : null) ?? (await liveDefinition(tx, s));
    if (d && d.name.trim().toLowerCase() === n) return true;
  }
  return false;
}

async function uniqueKey(tx: RepositoryFactory, kind: string, name: string) {
  const base = `${kind}_${toKey(name)}`;
  let key = base;
  for (let n = 2; await tx.repo(C.services).findOne({ key }); n++) key = `${base}_${n}`;
  return key;
}

function assertSchema(def: ServiceDefinition) {
  assertTulongFree(def);
  const issues = schemaIssues(def);
  if (issues.length)
    throw new AppError(
      400,
      'INVALID_DEFINITION',
      'Some fields of this service are missing or not in the expected form. Check the service details and save again.',
      { issues },
    );
}

/** A Dokyu fee people can be charged from, with `payment` agreeing with it (settleFee); at least 1 slot when there is a limit. */
function settled(def: ServiceDefinition, keptFee?: string): ServiceDefinition {
  if (def.window.slots !== null && def.window.slots < 1)
    throw new AppError(400, 'WINDOW_INVALID', 'Set at least 1 slot, or leave the slots empty for no limit.', { field: 'window.slots' });
  if (def.kind !== 'dokyu') return def;
  const out = settleFee(def, keptFee);
  if (!out) throw new AppError(400, 'FEE_INVALID', FEE_HELP, { field: 'fee', fee: def.fee });
  return out;
}

/** Optional requirements must be requirements of the definition. */
function optionalFor(def: ServiceDefinition, list: string[] | undefined, fallback: string[]): string[] {
  const out = (list ?? fallback).filter((r) => def.requirements.includes(r));
  const unknown = (list ?? []).filter((r) => !def.requirements.includes(r));
  if (unknown.length) throw new AppError(400, 'UNKNOWN_REQUIREMENT', 'Optional requirements must be listed in requirements', { unknown });
  return out;
}

export async function createService(req: FastifyRequest, kind: Kind, input: Record<string, unknown>, optional?: string[]) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, kind, KIND_SUBS[kind].home);
  assertDokyuAdmin(ctx.person, kind, 'add');
  assertCanAdd(ctx.person, kind);
  const { store } = req.server.deps;
  return store.run(async (tx) => {
    const blank = blankService(kind, ctx.actor.name, String(input['group'] ?? ''));
    let def = normalizeDefinitionKeys(
      clean({ ...blank, ...input, kind, status: 'Draft', version: 1, createdBy: ctx.actor.name, history: [], key: '' }),
    );
    if (def.name.trim().length < 3 || !def.group.trim())
      throw new AppError(400, 'VALIDATION_ERROR', 'A draft needs a name (3+ characters) and a group');
    if (await nameTaken(tx, kind, def.name)) throw new AppError(409, 'NAME_TAKEN', `"${def.name}" is already in use in ${kind}`);
    const requested = typeof input['key'] === 'string' && input['key'] ? canonicalServiceKey(String(input['key'])) : null;
    if (requested && (await tx.repo(C.services).findOne({ key: requested })))
      throw new AppError(409, 'KEY_TAKEN', `Service key "${requested}" is already in use`);
    def.key = requested ?? (await uniqueKey(tx, kind, def.name));
    assertSchema(def);
    def = settled(def);
    const svc = await tx.repo(C.services).insert({
      key: def.key,
      kind,
      item: def.name.trim(),
      status: 'Draft',
      published_version: null,
      draft_version: 1,
      icon: null,
      created_by_user_id: ctx.user.id,
      created_by_person: ctx.person.id,
      granted: [],
    });
    await tx.repo(C.serviceVersions).insert({
      service_key: def.key,
      number: 1,
      definition: def as unknown as Record<string, unknown>,
      published_at: null,
      published_by: null,
      optional_requirements: optionalFor(def, optional, []),
    });
    await appendAudit(tx, req, { action: 'service.create', entity: 'service', entity_id: def.key, before: null, after: def });
    return staffServiceDto(tx, svc, ctx.person);
  });
}

/** Saves the draft: the first version of a new service, or the next version of a live one (residents keep seeing the live one). */
export async function saveDraft(
  req: FastifyRequest,
  key: string,
  input: Record<string, unknown>,
  optional?: string[],
  expectedVersion?: number,
) {
  const ctx = await requireStaff(req);
  const { store } = req.server.deps;
  return store.run(async (tx) => {
    const svc = await requireService(tx, ctx, key, expectedVersion);
    assertManage(ctx, svc);
    if (svc.status === 'Archived') throw new AppError(409, 'INVALID_SERVICE_STATUS', 'Restore the service before changing it');
    const base = svc.draft_version !== null ? await definitionAt(tx, key, svc.draft_version) : (await liveDefinition(tx, svc))!;
    const version = svc.published_version === null ? 1 : svc.published_version + 1;
    let def = normalizeDefinitionKeys(
      clean({
        ...base,
        ...input,
        key: svc.key,
        kind: svc.kind,
        version,
        status: svc.status,
        createdBy: base.createdBy,
        history: base.history,
      }),
    );
    const baseVersion = svc.draft_version ?? svc.published_version!;
    const optionalList = optionalFor(def, optional, await optionalAt(tx, svc.key, baseVersion));
    if (def.name !== base.name && (await nameTaken(tx, svc.kind, def.name, key)))
      throw new AppError(409, 'NAME_TAKEN', `"${def.name}" is already in use in ${svc.kind}`);
    assertSchema(def);
    def = settled(def, base.fee);
    // v1.1.2: the same definition and optional requirements again → no-op (no new draft, no version bump, no audit row).
    const comparable = (d: ServiceDefinition) => ({ ...d, version: 0, status: '', history: [] });
    if (
      isDeepStrictEqual(comparable(def), comparable(base)) &&
      isDeepStrictEqual(optionalList, await optionalAt(tx, svc.key, baseVersion))
    ) {
      markNoChange(req);
      return staffServiceDto(tx, svc, ctx.person);
    }
    const existing = await tx.repo(C.serviceVersions).findOne({ service_key: svc.key, number: version });
    if (existing)
      await tx
        .repo(C.serviceVersions)
        .update(existing.id, { definition: def as unknown as Record<string, unknown>, optional_requirements: optionalList });
    else
      await tx.repo(C.serviceVersions).insert({
        service_key: svc.key,
        number: version,
        definition: def as unknown as Record<string, unknown>,
        published_at: null,
        published_by: null,
        optional_requirements: optionalList,
      });
    const fresh = await tx.repo(C.services).update(svc.id, { draft_version: version });
    await appendAudit(tx, req, { action: 'service.save_draft', entity: 'service', entity_id: key, before: base, after: def });
    return staffServiceDto(tx, fresh, ctx.person);
  });
}

/** Makes the service's grants match the staff step: given to those listed, taken back from those dropped (portal ServiceStore.grant). */
async function syncGrants(
  tx: RepositoryFactory,
  req: FastifyRequest,
  svc: ServiceRow,
  staff: ServiceDefinition['staff'],
): Promise<string[]> {
  const now = staff.filter((g) => g.actions.length);
  const subs = [subSlug(KIND_SUBS[svc.kind as Kind].queue), subSlug(KIND_SUBS[svc.kind as Kind].home)];
  const ids = new Set([...svc.granted, ...now.map((g) => g.personId)]);
  for (const personId of ids) {
    const profile = await tx.repo(C.staffProfiles).findOne({ person_id: personId });
    if (!profile || profile.super_admin) continue;
    const grant = now.find((g) => g.personId === personId);
    const row = await tx.repo(C.staffGrants).findOne({ staff_id: profile.id, tab: svc.kind });
    const items = { ...(row?.items ?? {}) };
    delete items[svc.item];
    if (grant) items[svc.item] = Array.from(new Set(['View', ...grant.actions]));
    // A retired sub function still stored reads as the page it merged into (access/retired-subs.ts).
    const held = currentSubs(svc.kind, row?.subs ?? []);
    const nextSubs = grant ? Array.from(new Set([...held, ...subs])) : held;
    if (row) await tx.repo(C.staffGrants).update(row.id, { items, subs: nextSubs });
    else if (grant) await tx.repo(C.staffGrants).insert({ staff_id: profile.id, tab: svc.kind, subs: nextSubs, items });
    // Somebody who no longer works on it: what they had started goes back to the others.
    if (row?.items[svc.item]?.includes('Process') && !items[svc.item]?.includes('Process'))
      await handBackWork(tx, req, profile.user_id, await loadPerson(tx, profile));
  }
  return now.map((g) => g.personId);
}

export async function publishService(req: FastifyRequest, key: string, expectedVersion?: number) {
  const ctx = await requireStaff(req);
  const { store, clock, events } = req.server.deps;
  return store.run(async (tx) => {
    const svc = await requireService(tx, ctx, key, expectedVersion);
    assertManage(ctx, svc);
    if (!mayDokyuAdmin(ctx.person, svc.kind)) {
      // Kim (11 Nov) and QA6-01: managers publish new versions of an active service, LGU-wide, fees, times and requirements only.
      if (svc.published_version === null || svc.status === 'Archived' || svc.status === 'Draft')
        assertDokyuAdmin(ctx.person, svc.kind, 'publish');
      if (!lguWide(ctx.person, svc.kind))
        throw new AppError(
          403,
          'LGU_SCOPE_REQUIRED',
          'Publishing a Dokyu service changes it for the whole LGU, so it needs LGU-wide access (or the Super Admin)',
          { tab: svc.kind },
        );
    }
    // Its first publish gives whoever does it View and Approve on it (below), so an author who lost Approve since they wrote
    // the draft would give it back to themselves.
    if (svc.published_version === null) assertCanAdd(ctx.person, svc.kind);
    if (svc.draft_version === null) throw new AppError(409, 'NOTHING_TO_PUBLISH', 'There is no saved draft to publish');
    const saved = await definitionAt(tx, key, svc.draft_version);
    // A draft saved before 25 Dec 2026 can hold a fee nobody could be charged from.
    const fee = saved.kind === 'dokyu' ? settleFee(saved, (await liveDefinition(tx, svc))?.fee) : saved;
    const draft = fee ?? saved;
    if (!mayDokyuAdmin(ctx.person, svc.kind)) {
      const fields = superAdminFields(draft, await liveDefinition(tx, svc));
      if (fields.length)
        throw new AppError(
          403,
          'SUPER_ADMIN_ONLY',
          `Only the Super Admin can publish changes to: ${fields.join(', ')}. An office manager publishes the fee, the processing time and the requirements.`,
          { tab: 'dokyu', action: 'publish', fields, allowed: ['fee', 'days', 'requirements'] },
        );
    }
    const issues = [...publishIssues(draft, await nameTaken(tx, svc.kind, draft.name, key)), ...(fee ? [] : [FEE_HELP])];
    if (issues.length) throw new AppError(422, 'PUBLISH_ISSUES', 'Fix these before publishing', { issues });
    const version = svc.draft_version;
    const live = await liveDefinition(tx, svc);
    // Giving people access is Access control's job: without Grant, the staff it has now are kept.
    const mayGrant = can(ctx.person, 'access', 'Permissions', 'Grant');
    const staff = mayGrant ? draft.staff : (live?.staff ?? []);
    const def: ServiceDefinition = {
      ...draft,
      staff,
      status: 'Published',
      version,
      history: [...draft.history, { version, by: ctx.actor.name, note: live ? `Published version ${version}` : 'Published' }],
    };
    assertSchema(def);
    const row = (await tx.repo(C.serviceVersions).findOne({ service_key: key, number: version }))!;
    await tx.repo(C.serviceVersions).update(row.id, {
      definition: def as unknown as Record<string, unknown>,
      published_at: clock.now().toISOString(),
      published_by: ctx.actor.name,
    });
    const granted = mayGrant ? await syncGrants(tx, req, svc, def.staff) : svc.granted;
    // QA6-03: a published version carries its own fee and time again (no longer the restore's sample marks).
    const fresh = await tx.repo(C.services).update(svc.id, {
      status: 'Published',
      published_version: version,
      draft_version: null,
      granted,
      ...(svc.sample_values ? { sample_values: false } : {}),
    });
    // A new program: whoever may work on all the others may work on it too, with the same actions (decided 26 Dec 2026).
    const all = svc.published_version === null && svc.kind === 'tulong' ? await giveNewProgram(tx, svc.item) : null;
    // A new service: whoever publishes it goes on working on it (View and Approve on it). Before, its maker lost it here.
    const own = svc.published_version === null ? await giveOwnService(tx, ctx, svc.kind, svc.item) : null;
    const given = [...(all?.people ?? []), ...(own ? [{ person_id: ctx.actor.id, added: own.added }] : [])];
    await events.emit(
      tx,
      { type: 'service.published', entity: 'service', entity_id: key, payload: { key, version } },
      { actor_user_id: ctx.user.id, request_id: req.id },
    );
    await appendAudit(tx, req, {
      action: 'service.publish',
      entity: 'service',
      entity_id: key,
      before: live,
      after: {
        ...def,
        ...(given.length ? { access_given: given } : {}),
        ...(all?.roles.length ? { roles_given: all.roles } : {}),
      },
    });
    // What the publisher may do is read again when it changed: the answer already says so.
    const mine = all?.people.some((p) => p.person_id === ctx.person.id) ? await loadPerson(tx, ctx.profile) : ctx.person;
    return staffServiceDto(tx, fresh, own?.person ?? mine);
  });
}

const MOVES: Record<string, { from: ServiceStatus[]; to: ServiceStatus }> = {
  pause: { from: ['Published'], to: 'Paused' },
  resume: { from: ['Paused'], to: 'Published' },
  archive: { from: ['Published', 'Paused'], to: 'Archived' },
  restore: { from: ['Archived'], to: 'Published' },
};
type StatusMove = keyof typeof MOVES;

/** Pause, resume, archive, restore. Never touches anyone's access (portal ServiceStore.setStatus). */
export async function moveService(req: FastifyRequest, key: string, move: StatusMove, expectedVersion?: number) {
  const ctx = await requireStaff(req);
  const { store } = req.server.deps;
  return store.run(async (tx) => {
    const svc = await requireService(tx, ctx, key, expectedVersion);
    assertManage(ctx, svc);
    if (move === 'restore') assertDokyuAdmin(ctx.person, svc.kind, 'restore');
    const m = MOVES[move]!;
    if (!m.from.includes(svc.status))
      throw new AppError(409, 'INVALID_SERVICE_STATUS', `Cannot ${move} a service that is ${svc.status}`, { status: svc.status });
    const row = (await tx.repo(C.serviceVersions).findOne({ service_key: key, number: svc.published_version! }))!;
    const def = row.definition as unknown as ServiceDefinition;
    await tx.repo(C.serviceVersions).update(row.id, {
      definition: {
        ...def,
        status: m.to,
        history: [...def.history, { version: def.version, by: ctx.actor.name, note: `Status set to ${m.to}` }],
      } as unknown as Record<string, unknown>,
    });
    // QA6-03: a Dokyu service the Super Admin switches back on shows its fee and time as samples until the next publish.
    const fresh = await tx
      .repo(C.services)
      .update(svc.id, { status: m.to, ...(move === 'restore' && svc.kind === 'dokyu' ? { sample_values: true } : {}) });
    await appendAudit(tx, req, {
      action: `service.${move}`,
      entity: 'service',
      entity_id: key,
      before: { status: svc.status },
      after: { status: m.to },
    });
    return staffServiceDto(tx, fresh, ctx.person);
  });
}

/** A new draft copied from a service (portal copyOf), saved under a unique key and name. */
export async function copyService(req: FastifyRequest, key: string) {
  const ctx = await requireStaff(req);
  const { store } = req.server.deps;
  return store.run(async (tx) => {
    const src = await requireService(tx, ctx, key);
    assertManage(ctx, src);
    assertDokyuAdmin(ctx.person, src.kind, 'copy');
    const base = (await liveDefinition(tx, src)) ?? (await definitionAt(tx, key, src.draft_version!));
    let name = `${base.name} (copy)`;
    for (let n = 2; await nameTaken(tx, src.kind, name); n++) name = `${base.name} (copy) ${n}`;
    const def: ServiceDefinition = {
      ...structuredClone(base),
      key: await uniqueKey(tx, src.kind, name),
      name,
      status: 'Draft',
      version: 1,
      createdBy: ctx.actor.name,
      history: [],
      staff: [],
    };
    assertSchema(def);
    const svc = await tx.repo(C.services).insert({
      key: def.key,
      kind: src.kind,
      item: name,
      status: 'Draft',
      published_version: null,
      draft_version: 1,
      icon: src.icon,
      created_by_user_id: ctx.user.id,
      created_by_person: ctx.person.id,
      granted: [],
    });
    await tx.repo(C.serviceVersions).insert({
      service_key: def.key,
      number: 1,
      definition: def as unknown as Record<string, unknown>,
      published_at: null,
      published_by: null,
      optional_requirements: await optionalAt(tx, src.key, src.published_version ?? src.draft_version!),
    });
    await appendAudit(tx, req, { action: 'service.copy', entity: 'service', entity_id: def.key, before: { from: key }, after: def });
    return staffServiceDto(tx, svc, ctx.person);
  });
}

/** Hook for Sprint 13: whether any request was filed for the service (then it can only be archived). */
type HasRequests = (tx: RepositoryFactory, key: string) => Promise<boolean>;
let hasRequests: HasRequests = async () => false;
export function setHasRequests(fn: HasRequests) {
  hasRequests = fn;
}

/**
 * Deletes a draft that was never published, or an archived service without requests (families' relief requests too). Nobody
 * keeps access to it, reviews its relief requests or finds its application dates when one of the same name is made later.
 */
export async function deleteService(req: FastifyRequest, key: string, expectedVersion?: number) {
  const ctx = await requireStaff(req);
  const { store, clock } = req.server.deps;
  await store.run(async (tx) => {
    const svc = await requireService(tx, ctx, key, expectedVersion);
    assertManage(ctx, svc);
    if (svc.status !== 'Draft' && svc.status !== 'Archived')
      throw new AppError(409, 'INVALID_SERVICE_STATUS', 'Only a draft or an archived service can be deleted');
    if (await hasRequests(tx, key)) throw new AppError(409, 'HAS_REQUESTS', 'A service with requests cannot be deleted, only archived');
    if (await hasReliefRequests(tx, key))
      throw new AppError(409, 'HAS_REQUESTS', 'Families’ relief requests belong to this program, so it cannot be deleted, only archived');
    await syncGrants(tx, req, { ...svc, granted: [...svc.granted] }, []);
    const held = await dropMadeItem(tx, svc.kind, svc.item);
    const reviewers = await endProgramReviews(tx, key, {
      user_id: ctx.user.id,
      person_id: ctx.person.id,
      at: clock.now().toISOString(),
    });
    const dates = await windowRowFor(tx, key);
    if (dates) await tx.repo(C.programWindows).delete(dates.id);
    for (const v of await tx.repo(C.serviceVersions).all({ service_key: key })) await tx.repo(C.serviceVersions).delete(v.id);
    await tx.repo(C.services).delete(svc.id);
    await appendAudit(tx, req, {
      action: 'service.delete',
      entity: 'service',
      entity_id: key,
      before: {
        status: svc.status,
        item: svc.item,
        ...(held.people.length || held.roles.length ? { access: held } : {}),
        ...(reviewers.length ? { relief_reviewers: reviewers } : {}),
      },
      after: null,
    });
  });
}
