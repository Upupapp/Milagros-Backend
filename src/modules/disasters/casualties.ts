/**
 * The dead, injured and missing people of a disaster (S15, decided 26 Dec 2026 on the owner's behalf; NDRRMC MC 19 s.2016 asks for a
 * checked list with age, sex, place and cause). One row per person.
 *
 * - The MDRRMO records each person ("Record casualties").
 * - The Municipal Health Officer checks the dead and the injured ("Check dead and injured"); the MSWDO head the missing ("Certify
 *   missing people"). Never the one who recorded or last changed the row.
 * - The MDRRMO head approves the checked list ("Approve casualty list"): it is frozen and numbered, and a SitRep takes its numbers.
 *
 * Names, ages and what happened are read only with "View casualty names"; everybody else who can open the disaster sees counts.
 * Papers (a death certificate, a police report) are ticked as seen, never uploaded: the originals stay with their office.
 */
import { isDeepStrictEqual } from 'node:util';
import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { C, type CasualtyListRow, type CasualtyRow } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { foldText } from '../../lib/fold-text.ts';
import { sortedName } from '../../lib/format-name.ts';
import { formatDate } from '../../lib/format-date.ts';
import { findWithin } from '../../lib/row-limits.ts';
import { manilaDate } from '../../lib/time.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { can } from '../access/engine.ts';
import type { Person } from '../access/portal/types.ts';
import { assertInScope, requireStaff, scopeList, staffGuard } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { hash } from '../damage/service.ts';
import { tellNext, type Waits } from '../next-person/people.ts';
import { activeStaff, notifyStaff } from '../staff-notices/service.ts';
import { canReadDisasters, opensSakuna } from './access.ts';

const SUB = 'Reports & executive';
/** People one disaster may list; past it 409 TOO_MANY_RECORDS rather than a list that is cut off. */
const MAX = 5000;
const Kind = z.enum(['dead', 'injured', 'missing']);
type KindName = z.infer<typeof Kind>;
const KINDS = Kind.options;
const WORD: Record<KindName, string> = { dead: 'dead', injured: 'injured', missing: 'missing' };

const holds = (p: Person, action: string) => p.superAdmin || (opensSakuna(p, SUB) && can(p, 'sakuna', SUB, action));
const checkRight = (kind: KindName) => (kind === 'missing' ? 'Certify missing people' : 'Check dead and injured');
const seesNames = (p: Person) =>
  ['View casualty names', 'Record casualties', 'Check dead and injured', 'Certify missing people', 'Approve casualty list'].some((a) =>
    holds(p, a),
  );

const text = (max: number) => z.string().trim().max(max);
const Fields = z
  .object({
    kind: Kind,
    /** Both empty: nobody knows the name yet. */
    last_name: text(100),
    first_name: text(100),
    middle_name: text(100).nullable(),
    age: z.number().int().min(0).max(130).nullable().meta({ description: 'As far as known' }),
    sex: z.enum(['Male', 'Female']).nullable(),
    barangay_id: z.uuid().meta({ description: 'Where the person lives, or was found when that is not known' }),
    happened_on: z.iso.date().meta({ description: 'The day of the death or injury, or the day the person was last seen' }),
    place: text(300).min(1),
    what_happened: text(1000).min(1),
    care: text(1000).meta({ description: 'For an injured person: where they are treated' }),
    source: z.enum(['responders', 'hospital', 'police', 'barangay', 'family']),
    papers: z.array(z.enum(['death_certificate', 'medical_certificate', 'police_report', 'identification'])).max(4),
  })
  .strict();
const Row = z.object({
  id: z.uuid(),
  version: z.number().int(),
  kind: Kind,
  barangay: z.string(),
  barangay_id: z.uuid(),
  status: z.enum(['waiting', 'returned', 'checked']),
  /** Null for somebody who sees only the counts. */
  person: Fields.omit({ kind: true, barangay_id: true }).extend({ name: z.string().nullable() }).nullable(),
  return_reason: z.string(),
  recorded_by: z.string(),
  recorded_at: z.string(),
  checked_by: z.string().nullable(),
  checked_at: z.string().nullable(),
  /** Whether the reader may check it: the right for its kind, and somebody else recorded it. */
  can_check: z.boolean(),
});
const Count = z.object({ checked: z.number().int(), waiting: z.number().int() });
const Counts = z.object({ dead: Count, injured: Count, missing: Count });
const ListOut = z.object({
  number: z.number().int(),
  approved_at: z.string(),
  approved_by: z.string(),
  dead: z.number().int(),
  injured: z.number().int(),
  missing: z.number().int(),
  /** Somebody was checked, changed or taken off since. */
  changed_since: z.boolean(),
});
const Out = z.object({
  can: z.object({ record: z.boolean(), check: z.array(Kind), approve: z.boolean(), names: z.boolean() }),
  counts: Counts,
  items: z.array(Row),
  list: ListOut.nullable(),
});
const Key = z.object({ expected_version: z.number().int().positive() });

const bearer = [{ bearerAuth: [] }];
const errors = errorResponses(400, 401, 403, 404, 409);
const base = { tags: ['Sakuna'], security: bearer };
const params = z.object({ id: z.uuid() });

/** On the list: not taken off, and not found alive. */
const listed = (r: CasualtyRow) => !r.removed_at && !r.found_alive_at;
const fingerprint = (rows: CasualtyRow[]) =>
  hash(
    rows
      .filter((r) => listed(r) && r.status === 'checked')
      .map((r) => `${r.id}:${r.version}`)
      .sort(),
  );
function countsOf(rows: CasualtyRow[]): z.infer<typeof Counts> {
  const of = (kind: KindName) => {
    const mine = rows.filter((r) => r.kind === kind);
    return { checked: mine.filter((r) => r.status === 'checked').length, waiting: mine.filter((r) => r.status !== 'checked').length };
  };
  return { dead: of('dead'), injured: of('injured'), missing: of('missing') };
}
const latest = async (tx: RepositoryFactory, eventId: string): Promise<CasualtyListRow | null> =>
  (await tx.repo(C.casualtyLists).find({ where: { event_id: eventId } })).sort((a, b) => b.number - a.number)[0] ?? null;

/**
 * What a SitRep says of a disaster's dead, injured and missing: the numbers of the list the MDRRMO head approved last, and how many
 * people are still to be checked or approved. Null while nobody was recorded.
 */
export async function casualtyFigures(tx: RepositoryFactory, eventId: string) {
  const rows = (await findWithin(tx.repo(C.casualties), { where: { event_id: eventId } }, MAX, 'dead, injured and missing people')).filter(
      listed,
    ),
    list = await latest(tx, eventId);
  if (!rows.length && !list) return null;
  const approved = new Set((list?.people ?? []).map((p) => `${p.id}:${p.version}`)),
    on = new Set(rows.map((r) => r.id));
  return {
    dead: list?.dead ?? 0,
    injured: list?.injured ?? 0,
    missing: list?.missing ?? 0,
    list_number: list?.number ?? null,
    // Added or changed since, and those on the approved list who came off it (found alive, or recorded by mistake).
    waiting: rows.filter((r) => !approved.has(`${r.id}:${r.version}`)).length + (list?.people ?? []).filter((p) => !on.has(p.id)).length,
  };
}

/** On a disaster's figures: its approved numbers, and what waits for this person (the row on "Waiting for me"). */
export const CasualtyFigures = z.object({
  dead: z.number().int(),
  injured: z.number().int(),
  missing: z.number().int(),
  list_number: z.number().int().nullable(),
  waiting: z.number().int().meta({ description: 'Entries added, changed or taken off since the list was approved last' }),
  to_check: z.number().int().meta({ description: 'People this person may check now' }),
  to_correct: z.number().int().meta({ description: 'Returned entries this person recorded' }),
  to_approve: z.boolean().meta({ description: 'Everybody is checked, and this person may approve the list' }),
});
export async function casualtyFiguresFor(
  tx: RepositoryFactory,
  person: Person,
  eventId: string,
): Promise<z.infer<typeof CasualtyFigures> | null> {
  if (!person.superAdmin && person.scope !== 'lgu') return null;
  const f = await casualtyFigures(tx, eventId);
  if (!f) return null;
  const rows = f.waiting ? (await tx.repo(C.casualties).find({ where: { event_id: eventId } })).filter(listed) : [];
  return {
    ...f,
    to_check: rows.filter((r) => r.status === 'waiting' && holds(person, checkRight(r.kind)) && r.recorded_by_person_id !== person.id)
      .length,
    to_correct: rows.filter((r) => r.status === 'returned' && r.recorded_by_person_id === person.id).length,
    to_approve: f.waiting > 0 && rows.every((r) => r.status === 'checked') && holds(person, 'Approve casualty list'),
  };
}

async function reader(req: FastifyRequest) {
  const ctx = await requireStaff(req);
  if (!canReadDisasters(ctx.person))
    throw new AppError(403, 'NO_ACCESS', 'You need access to Reports & executive, Damage & needs or Incident reports to see disasters');
  return ctx;
}
async function holder(req: FastifyRequest, action: string) {
  const ctx = await reader(req);
  if (!holds(ctx.person, action)) throw new AppError(403, 'NO_ACCESS', `You need ${action} on ${SUB} for this`);
  return ctx;
}

async function view(tx: RepositoryFactory, person: Person, userId: string, eventId: string): Promise<z.infer<typeof Out>> {
  const all = await findWithin(tx.repo(C.casualties), { where: { event_id: eventId } }, MAX, 'dead, injured and missing people'),
    mine = scopeList(person, 'sakuna', all, (r) => r.barangay).filter(listed),
    names = seesNames(person),
    list = await latest(tx, eventId),
    town = person.superAdmin || person.scope === 'lgu';
  const check = KINDS.filter((k) => holds(person, checkRight(k)));
  return {
    can: {
      record: holds(person, 'Record casualties'),
      check,
      approve: town && holds(person, 'Approve casualty list'),
      names,
    },
    counts: countsOf(mine),
    items: names
      ? mine
          .sort(
            (a, b) =>
              Number(a.status === 'checked') - Number(b.status === 'checked') ||
              KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) ||
              b.recorded_at.localeCompare(a.recorded_at),
          )
          .map((r) => ({
            id: r.id,
            version: r.version,
            kind: r.kind,
            barangay: r.barangay,
            barangay_id: r.barangay_id,
            status: r.status,
            person: {
              name: r.last_name || r.first_name ? sortedName(r) : null,
              last_name: r.last_name,
              first_name: r.first_name,
              middle_name: r.middle_name,
              age: r.age,
              sex: r.sex,
              happened_on: r.happened_on,
              place: r.place,
              what_happened: r.what_happened,
              care: r.care,
              source: r.source,
              papers: r.papers,
            },
            return_reason: r.return_reason,
            recorded_by: r.recorded_by,
            recorded_at: r.recorded_at,
            checked_by: r.checked_by,
            checked_at: r.checked_at,
            can_check:
              r.status === 'waiting' && check.includes(r.kind) && r.recorded_by_user_id !== userId && r.recorded_by_person_id !== person.id,
          }))
      : [],
    // A barangay's staff see their own people; the approved list is the whole town's.
    list:
      list && town
        ? {
            number: list.number,
            approved_at: list.approved_at,
            approved_by: list.approved_by,
            dead: list.dead,
            injured: list.injured,
            missing: list.missing,
            changed_since: fingerprint(all) !== list.fingerprint,
          }
        : null,
  };
}

const link = (eventId: string) => `/sakuna/disasters/${eventId}/casualties`;
/** Who checks this person: the Health Officer or the MSWDO head for that barangay, never the one who recorded or last changed them. */
export const casualtyWaits = (row: CasualtyRow): Waits => ({
  waiting: row.status === 'waiting',
  needs: { item: SUB, action: checkRight(row.kind) },
  may: (p) => holds(p, checkRight(row.kind)) && (p.scope === 'lgu' || p.scope.includes(row.barangay)),
  did: (m) => m.user_id === row.recorded_by_user_id || m.person.id === row.recorded_by_person_id,
});
/** The row, for whoever may open its disaster and covers its barangay. */
export async function casualtyToCheck(req: FastifyRequest, tx: RepositoryFactory, id: string): Promise<CasualtyRow> {
  const ctx = await reader(req),
    row = await tx.repo(C.casualties).get(id);
  if (!row || !listed(row)) throw new AppError(404, 'NOT_FOUND', 'This person isn’t on the list any more');
  assertInScope(ctx.person, 'sakuna', row.barangay);
  return row;
}
/** Whoever checks this kind hears that somebody waits, once per disaster and kind until they read it. */
async function noticeWaiting(tx: RepositoryFactory, row: CasualtyRow, eventName: string, byUser: string): Promise<void> {
  await tellNext(
    tx,
    casualtyWaits(row),
    { user_id: byUser },
    {
      category: 'sakuna',
      level: 'warning',
      title:
        row.kind === 'missing' ? 'A missing person waits to be certified' : `Somebody recorded as ${WORD[row.kind]} waits for your check`,
      detail: `${eventName} · Barangay ${row.barangay}`,
      link: link(row.event_id),
      link_label: 'Open the list',
      key: `casualty:${row.id}:waiting:${row.version}`,
    },
  );
}
/** The last one waiting was checked: the MDRRMO head hears that the list can be approved. */
async function noticeReady(tx: RepositoryFactory, row: CasualtyRow, eventName: string, byUser: string): Promise<void> {
  const left = (await tx.repo(C.casualties).find({ where: { event_id: row.event_id } })).filter((r) => listed(r) && r.status !== 'checked');
  if (left.length) return;
  const to = await activeStaff(tx, (p) => !p.superAdmin && p.scope === 'lgu' && holds(p, 'Approve casualty list'));
  await notifyStaff(
    tx,
    to.map((s) => s.user_id).filter((id) => id !== byUser),
    {
      category: 'sakuna',
      level: 'info',
      title: 'The list of dead, injured and missing waits for your approval',
      detail: `${eventName} · everybody on it is checked`,
      link: link(row.event_id),
      link_label: 'Open the list',
      key: `casualty:${row.id}:ready:${row.version}`,
    },
  );
}

export const casualtyRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store, clock } = app.deps;
  const now = () => clock.now().toISOString();

  /** The fields of a row as they are kept, and what the disaster and the calendar say against them. */
  async function checkedFields(tx: RepositoryFactory, person: Person, eventId: string, b: z.infer<typeof Fields>) {
    const event = await tx.repo(C.damageEvents).require(eventId),
      barangay = await tx.repo(C.barangays).require(b.barangay_id);
    assertInScope(person, 'sakuna', barangay.name);
    if (b.happened_on > manilaDate(clock.now()))
      throw new AppError(400, 'INVALID_CASUALTY_DATE', 'The day can’t be later than today.', { field: 'happened_on', reason: 'IN_FUTURE' });
    if (b.happened_on < event.started_on)
      throw new AppError(400, 'INVALID_CASUALTY_DATE', `The day can’t be before the disaster started (${formatDate(event.started_on)}).`, {
        field: 'happened_on',
        reason: 'BEFORE_DISASTER_STARTED',
        started_on: event.started_on,
      });
    return { event, fields: { ...b, middle_name: b.middle_name || null, papers: [...new Set(b.papers)].sort(), barangay: barangay.name } };
  }
  /** Somebody with the same name already on this disaster's list: named, so the same person isn't counted twice. */
  async function sameName(tx: RepositoryFactory, eventId: string, b: z.infer<typeof Fields>, except?: string) {
    const name = foldText(`${b.last_name} ${b.first_name}`);
    if (!name) return null;
    return (
      (await tx.repo(C.casualties).find({ where: { event_id: eventId } })).find(
        (r) => r.id !== except && listed(r) && foldText(`${r.last_name} ${r.first_name}`) === name,
      ) ?? null
    );
  }

  app.get(
    '/staff/disasters/:id/casualties',
    {
      preHandler: staffGuard({ tab: 'sakuna' }),
      schema: {
        ...base,
        operationId: 'listCasualties',
        summary:
          'The dead, injured and missing people of a disaster: counts for whoever can open it, names only with the right to see them',
        params,
        response: { 200: Out, ...errors },
      },
    },
    async (req) =>
      store.read(async (tx) => {
        const ctx = await reader(req);
        await tx.repo(C.damageEvents).require(req.params.id);
        return view(tx, ctx.person, ctx.user.id, req.params.id);
      }),
  );

  app.post(
    '/staff/disasters/:id/casualties',
    {
      preHandler: staffGuard({ tab: 'sakuna' }),
      schema: {
        ...base,
        operationId: 'recordCasualty',
        summary: 'Record one dead, injured or missing person; somebody else checks it',
        params,
        body: Fields.extend({
          client_uuid: z.uuid(),
          same_name_ok: z
            .boolean()
            .default(false)
            .meta({ description: 'True once staff said that it is another person with the same name' }),
        }).strict(),
        response: { 201: Out, ...errors },
      },
    },
    async (req, reply) => {
      const out = await store.run(async (tx) => {
        const ctx = await holder(req, 'Record casualties');
        const { client_uuid, same_name_ok, ...b } = req.body;
        const digest = hash({ event: req.params.id, ...b });
        const prior = await tx.repo(C.casualties).findOne({ actor_user_id: ctx.user.id, client_uuid });
        if (prior) {
          if (prior.request_hash !== digest)
            throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This was already sent with different details. Start again from the page.');
          markNoChange(req);
          return view(tx, ctx.person, ctx.user.id, req.params.id);
        }
        const { event, fields } = await checkedFields(tx, ctx.person, req.params.id, b);
        const same = same_name_ok ? null : await sameName(tx, event.id, b);
        if (same)
          throw new AppError(409, 'CASUALTY_ALREADY_LISTED', 'Somebody with this name is already on this disaster’s list.', {
            id: same.id,
            kind: same.kind,
            barangay: same.barangay,
            age: same.age,
          });
        const row = await tx.repo(C.casualties).insert({
          ...fields,
          event_id: event.id,
          status: 'waiting',
          return_reason: '',
          recorded_by_user_id: ctx.user.id,
          recorded_by_person_id: ctx.person.id,
          recorded_by: ctx.person.name,
          recorded_at: now(),
          checked_by: null,
          checked_at: null,
          found_alive_at: null,
          removed_at: null,
          removed_reason: '',
          actor_user_id: ctx.user.id,
          client_uuid,
          request_hash: digest,
        });
        await log(req, tx, row, 'record', '');
        await noticeWaiting(tx, row, event.name, ctx.user.id);
        return view(tx, ctx.person, ctx.user.id, event.id);
      });
      return reply.code(201).send(out);
    },
  );

  /** One line of the row's history, and of the activity log without the person's name. */
  async function log(req: FastifyRequest, tx: RepositoryFactory, row: CasualtyRow, action: string, note: string) {
    const ctx = await requireStaff(req);
    await tx.repo(C.casualtyHistory).insert({
      casualty_id: row.id,
      event_id: row.event_id,
      action,
      note,
      by_name: ctx.person.name,
      actor_user_id: ctx.user.id,
      at: now(),
      snapshot: row,
    });
    await appendAudit(tx, req, {
      action: `casualty.${action}`,
      entity: 'casualty',
      entity_id: row.id,
      after: { event_id: row.event_id, kind: row.kind, barangay: row.barangay, status: row.status },
    });
  }
  /** The row for a change: on the list, in the person's barangays, and as they saw it. */
  async function own(tx: RepositoryFactory, person: Person, id: string, expected: number) {
    const row = await tx.repo(C.casualties).require(id);
    assertInScope(person, 'sakuna', row.barangay);
    if (!listed(row)) throw new AppError(409, 'CASUALTY_NOT_LISTED', 'This person was taken off the list meanwhile. Read the list again.');
    assertVersion('casualties', row, expected);
    return { row, event: await tx.repo(C.damageEvents).require(row.event_id) };
  }

  app.patch(
    '/staff/casualties/:id',
    {
      preHandler: staffGuard({ tab: 'sakuna' }),
      schema: {
        ...base,
        operationId: 'changeCasualty',
        summary: 'Correct a person on the list (a missing person found dead too); it is checked again',
        params,
        body: Fields.extend({ ...Key.shape, same_name_ok: z.boolean().default(false) }).strict(),
        response: { 200: Out, ...errors },
      },
    },
    async (req) =>
      store.run(async (tx) => {
        const ctx = await holder(req, 'Record casualties');
        const { expected_version, same_name_ok, ...b } = req.body;
        const { row, event } = await own(tx, ctx.person, req.params.id, expected_version);
        const { fields } = await checkedFields(tx, ctx.person, row.event_id, b);
        // Saved without a change: what was checked stays checked. A returned entry sent back as it is waits for its check again.
        if (row.status !== 'returned' && Object.entries(fields).every(([k, v]) => isDeepStrictEqual(v, row[k as keyof CasualtyRow]))) {
          markNoChange(req);
          return view(tx, ctx.person, ctx.user.id, row.event_id);
        }
        const same = same_name_ok ? null : await sameName(tx, row.event_id, b, row.id);
        if (same)
          throw new AppError(409, 'CASUALTY_ALREADY_LISTED', 'Somebody with this name is already on this disaster’s list.', {
            id: same.id,
            kind: same.kind,
            barangay: same.barangay,
            age: same.age,
          });
        const saved = await tx.repo(C.casualties).update(
          row.id,
          {
            ...fields,
            status: 'waiting',
            return_reason: '',
            recorded_by_user_id: ctx.user.id,
            recorded_by_person_id: ctx.person.id,
            recorded_by: ctx.person.name,
            recorded_at: now(),
            checked_by: null,
            checked_at: null,
          },
          row.version,
        );
        await log(req, tx, saved, 'change', '');
        await noticeWaiting(tx, saved, event.name, ctx.user.id);
        return view(tx, ctx.person, ctx.user.id, row.event_id);
      }),
  );

  app.post(
    '/staff/casualties/:id/check',
    {
      preHandler: staffGuard({ tab: 'sakuna' }),
      schema: {
        ...base,
        operationId: 'checkCasualty',
        summary:
          'Confirm a person on the list, or return it with what to correct: the Health Officer for dead and injured, the MSWDO for missing',
        params,
        body: Key.extend({
          decision: z.enum(['confirm', 'return']),
          reason: text(500).default('').meta({ description: 'What to correct; needed for a return' }),
        }).strict(),
        response: { 200: Out, ...errors },
      },
    },
    async (req) =>
      store.run(async (tx) => {
        const first = await reader(req);
        const { row, event } = await own(tx, first.person, req.params.id, req.body.expected_version);
        const ctx = await holder(req, checkRight(row.kind));
        if (ctx.viewingAs) throw new AppError(403, 'ACTUAL_ACTOR_REQUIRED', 'Return to your own account to check this person');
        if (row.recorded_by_user_id === ctx.user.id || row.recorded_by_person_id === ctx.person.id)
          throw new AppError(403, 'CASUALTY_SELF_CHECK', 'You recorded this person, so somebody else checks it.');
        if (row.status !== 'waiting') throw new AppError(409, 'CASUALTY_NOT_WAITING', 'This person isn’t waiting to be checked any more.');
        const back = req.body.decision === 'return';
        if (back && !req.body.reason) throw new AppError(400, 'REASON_REQUIRED', 'Say what has to be corrected', { field: 'reason' });
        const saved = await tx
          .repo(C.casualties)
          .update(
            row.id,
            back
              ? { status: 'returned', return_reason: req.body.reason }
              : { status: 'checked', return_reason: '', checked_by: ctx.person.name, checked_at: now() },
            row.version,
          );
        await log(req, tx, saved, back ? 'return' : 'confirm', req.body.reason);
        if (back)
          await notifyStaff(tx, [row.recorded_by_user_id], {
            category: 'sakuna',
            level: 'warning',
            title: `A person recorded as ${WORD[row.kind]} was returned to be corrected`,
            detail: `${event.name} · Barangay ${row.barangay}. What to correct: ${req.body.reason}`,
            link: link(row.event_id),
            link_label: 'Open the list',
            key: `casualty:${row.id}:returned:${saved.version}`,
          });
        else await noticeReady(tx, saved, event.name, ctx.user.id);
        return view(tx, ctx.person, ctx.user.id, row.event_id);
      }),
  );

  app.post(
    '/staff/casualties/:id/take-off',
    {
      preHandler: staffGuard({ tab: 'sakuna' }),
      schema: {
        ...base,
        operationId: 'takeCasualtyOff',
        summary: 'Take a person off the list: a missing person found alive, or somebody recorded by mistake. The history stays',
        params,
        body: Key.extend({ why: z.enum(['found_alive', 'mistake']), note: text(500).min(1) }).strict(),
        response: { 200: Out, ...errors },
      },
    },
    async (req) =>
      store.run(async (tx) => {
        const ctx = await holder(req, 'Record casualties');
        const { row } = await own(tx, ctx.person, req.params.id, req.body.expected_version);
        if (req.body.why === 'found_alive' && row.kind !== 'missing')
          throw new AppError(409, 'CASUALTY_NOT_MISSING', 'Only a missing person can be marked as found alive.');
        const saved = await tx
          .repo(C.casualties)
          .update(
            row.id,
            req.body.why === 'found_alive' ? { found_alive_at: now() } : { removed_at: now(), removed_reason: req.body.note },
            row.version,
          );
        await log(req, tx, saved, req.body.why, req.body.note);
        return view(tx, ctx.person, ctx.user.id, row.event_id);
      }),
  );

  app.post(
    '/staff/disasters/:id/casualty-lists',
    {
      preHandler: staffGuard({ tab: 'sakuna' }),
      schema: {
        ...base,
        operationId: 'approveCasualtyList',
        summary: 'Approve the checked people as the next numbered list; it never changes, and a SitRep takes its numbers',
        params,
        body: z
          .object({
            client_uuid: z.uuid(),
            dead: z.number().int().min(0),
            injured: z.number().int().min(0),
            missing: z.number().int().min(0),
          })
          .strict()
          .meta({ description: 'The checked numbers the page showed; other numbers now: 409 CASUALTY_LIST_CHANGED' }),
        response: { 201: Out, ...errors },
      },
    },
    async (req, reply) => {
      const out = await store.run(async (tx) => {
        const ctx = await holder(req, 'Approve casualty list');
        if (ctx.viewingAs) throw new AppError(403, 'ACTUAL_ACTOR_REQUIRED', 'Return to your own account to approve the list');
        if (!ctx.person.superAdmin && ctx.person.scope !== 'lgu')
          throw new AppError(403, 'MUNICIPAL_REVIEW_REQUIRED', 'Only staff who cover the whole municipality can approve the list');
        const event = await tx.repo(C.damageEvents).require(req.params.id);
        const prior = await tx.repo(C.casualtyLists).findOne({ actor_user_id: ctx.user.id, client_uuid: req.body.client_uuid });
        if (prior) {
          if (prior.event_id !== event.id)
            throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This was already used for another disaster. Start again from the page.');
          markNoChange(req);
          return view(tx, ctx.person, ctx.user.id, event.id);
        }
        const all = await findWithin(tx.repo(C.casualties), { where: { event_id: event.id } }, MAX, 'dead, injured and missing people'),
          people = all.filter((r) => listed(r) && r.status === 'checked'),
          n = countsOf(people),
          last = await latest(tx, event.id);
        if (KINDS.some((k) => n[k].checked !== req.body[k]))
          throw new AppError(409, 'CASUALTY_LIST_CHANGED', 'The list changed after this page was opened. Read it again, then approve it.');
        if (last ? last.fingerprint === fingerprint(all) : !people.length)
          throw new AppError(409, 'CASUALTY_LIST_SAME', 'Nothing changed since the last approved list, so there is nothing to approve.');
        const saved = await tx.repo(C.casualtyLists).insert({
          event_id: event.id,
          number: (last?.number ?? 0) + 1,
          approved_at: now(),
          approved_by: ctx.person.name,
          actor_user_id: ctx.user.id,
          client_uuid: req.body.client_uuid,
          dead: n.dead.checked,
          injured: n.injured.checked,
          missing: n.missing.checked,
          fingerprint: fingerprint(all),
          people,
        });
        await appendAudit(tx, req, {
          action: 'casualty.list_approve',
          entity: 'casualty_list',
          entity_id: saved.id,
          after: { event_id: event.id, number: saved.number, dead: saved.dead, injured: saved.injured, missing: saved.missing },
        });
        return view(tx, ctx.person, ctx.user.id, event.id);
      });
      return reply.code(201).send(out);
    },
  );

  app.get(
    '/staff/casualties/:id/history',
    {
      preHandler: staffGuard({ tab: 'sakuna' }),
      schema: {
        ...base,
        operationId: 'casualtyHistory',
        summary: 'What happened to one person’s entry: recorded, checked, returned, changed, taken off',
        params,
        response: {
          200: z.object({ items: z.array(z.object({ action: z.string(), note: z.string(), by: z.string(), at: z.string() })) }),
          ...errors,
        },
      },
    },
    async (req) => {
      const ctx = await reader(req);
      const row = await store.repo(C.casualties).require(req.params.id);
      assertInScope(ctx.person, 'sakuna', row.barangay);
      if (!seesNames(ctx.person)) throw new AppError(403, 'NO_ACCESS', `You need View casualty names on ${SUB} for this`);
      const rows = await store.repo(C.casualtyHistory).find({ where: { casualty_id: row.id } });
      return {
        items: rows
          .sort((a, b) => a.at.localeCompare(b.at) || a.snapshot.version - b.snapshot.version)
          .map((h) => ({ action: h.action, note: h.note, by: h.by_name, at: h.at })),
      };
    },
  );
};
