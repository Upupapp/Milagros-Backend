/**
 * Sakuna restructure step 7 (Kim, 20 Nov 2026: "decide it yourself"; decisions taken on the owner's behalf): barangay
 * updates. Barangay staff (the barangay secretary, the Punong Barangay) send a birth, a death or a move in or out for
 * their own barangay; the municipality reviews it before anything in the registry changes.
 *
 * - Births and deaths are decided by the Municipal Civil Registrar's office (head and staff), and so are moves (Kim, 27 Dec 2026);
 *   the Super Admin can do everything. Nobody decides an update they sent.
 * - A death needs proof: the registered death certificate (Municipal Form 103), or a barangay certification of death
 *   with one supporting document (a medical or hospital certificate of death, or a burial permit). Births and moves
 *   may carry proof.
 * - Approving: a death marks the person deceased, a move out marks them moved out (nothing is deleted), a birth adds the
 *   child to the chosen family, and a move in is recorded for the barangay to register through the usual registration.
 *   Rejecting changes nothing and needs a reason. Every change is in the audit log and the resident's profile history.
 */
import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  C,
  type BarangayUpdateKind,
  type BarangayUpdatePerson,
  type BarangayUpdateRow,
  type FamilyMemberRow,
  type FamilyRow,
  type IndividualRow,
} from '../../data/collections.ts';
import { hasWords } from '../../lib/fold-text.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { pageAfterId } from '../../lib/pagination.ts';
import { manilaDate } from '../../lib/time.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import type { Person } from '../access/portal/types.ts';
import { assertInScope, requireStaff, scopeIn, staffGuard } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { attachFile } from '../files/service.ts';
import { tellNext } from '../next-person/people.ts';
import { notifyStaff } from '../staff-notices/service.ts';
import { fullName } from '../../lib/format-name.ts';
import { resolveBarangayRef } from '../reference/barangay-ref.ts';
import {
  assertMemberRoom,
  assertNotDuplicate,
  combinedAlready,
  currentFamily,
  membersOf,
  nextPosition,
  OPEN_HOMES,
} from '../residents/households.ts';
import { ensureIndividual } from '../residents/profile.ts';
import { applyIndividualPatch } from '../residents/service.ts';
import { SUB, SUBMIT, TAB, canDecideKind, canSubmit, decidingAction, guard, readable, updateWaits } from './access.ts';
import { formatDate } from '../../lib/format-date.ts';

const KINDS = ['born', 'died', 'moved_in', 'moved_out'] as const;
const STATUSES = ['Pending Review', 'Approved', 'Rejected'] as const;
const PROOF_KINDS = ['death_certificate', 'barangay_certification', 'birth_certificate', 'other'] as const;
const SUPPORTING_KINDS = ['medical_certificate', 'burial_permit'] as const;
/** A newborn's place in the family, from the household relationship list (default: son or daughter of the head). */
const CHILD_RELATIONSHIPS = ['Son', 'Daughter', 'Grandchild', 'Other Relative', 'Non-Relative'] as const;
const MAX_PROOF = 5;

const KIND_LABEL: Record<BarangayUpdateKind, string> = {
  born: 'birth',
  died: 'death',
  moved_in: 'move into the barangay',
  moved_out: 'move out of the barangay',
};
const day = formatDate;

const bearer = [{ bearerAuth: [] }];
const base = { tags: ['residents'], security: bearer };
const text = (max: number) => z.string().trim().min(1).max(max);

const PersonRef = z
  .object({ kind: z.enum(['individual', 'member']), id: z.string().min(1) })
  .strict()
  .meta({
    description:
      '`individual`: a resident account holder (resident account id); `member`: a household member without an account of their own (member id)',
  });
const Child = z
  .object({
    full_name: text(160),
    sex: z.enum(['Male', 'Female']),
    relationship_to_head: z.enum(CHILD_RELATIONSHIPS).optional().meta({ description: 'Default: Son or Daughter of the family head' }),
  })
  .strict();
const Arrival = z
  .object({
    head_name: text(160),
    people: z.number().int().min(1).max(50),
    came_from: text(200),
    purok: z.string().trim().max(100).default(''),
  })
  .strict();

const Submit = z
  .object({
    client_uuid: z.uuid().meta({ description: 'New for each update; sending the same one again returns the update already saved' }),
    kind: z.enum(KINDS),
    barangay_id: z.string().min(1),
    event_on: z.iso.date().meta({ description: 'The day of the birth, death or move (Manila date, not in the future)' }),
    person: PersonRef.nullable().optional().meta({ description: 'died, moved_out: who (from GET /staff/barangay-updates/people)' }),
    family_id: z
      .string()
      .min(1)
      .nullable()
      .optional()
      .meta({ description: 'born: the family the child joins (from GET /staff/barangay-updates/families)' }),
    child: Child.nullable().optional().meta({ description: 'born: the child' }),
    moved_to: text(200).nullable().optional().meta({ description: 'moved_out: where to' }),
    arrival: Arrival.nullable()
      .optional()
      .meta({ description: 'moved_in: who arrived (recorded only; they register through the usual registration)' }),
    proof_kind: z.enum(PROOF_KINDS).nullable().optional(),
    supporting_kind: z
      .enum(SUPPORTING_KINDS)
      .nullable()
      .optional()
      .meta({ description: 'died with a barangay certification: the supporting document' }),
    proof_file_ids: z.array(z.uuid()).max(MAX_PROOF).default([]).meta({ description: '`barangay_update_proof` uploads (POST /files)' }),
    note: z.string().trim().max(1000).default(''),
  })
  .strict();
type SubmitBody = z.infer<typeof Submit>;

const Update = z
  .object({
    id: z.uuid(),
    version: z.number().int(),
    kind: z.enum(KINDS),
    status: z.enum(STATUSES),
    barangay_id: z.string(),
    barangay: z.string(),
    event_on: z.string(),
    person: z.object({ kind: z.enum(['individual', 'member']), id: z.string(), name: z.string() }).nullable(),
    family_id: z.string().nullable(),
    child: z.object({ full_name: z.string(), sex: z.string(), relationship_to_head: z.string() }).nullable(),
    moved_to: z.string().nullable(),
    arrival: z.object({ head_name: z.string(), people: z.number().int(), came_from: z.string(), purok: z.string() }).nullable(),
    proof_kind: z.enum(PROOF_KINDS).nullable(),
    supporting_kind: z.enum(SUPPORTING_KINDS).nullable(),
    proof_file_ids: z.array(z.string()),
    note: z.string(),
    submitted_by_name: z.string(),
    submitted_at: z.string(),
    reviewed_by_name: z.string().nullable(),
    reviewed_at: z.string().nullable(),
    decision_reason: z.string().nullable(),
    effect: z.string().nullable().meta({ description: 'What approval changed, in a plain sentence' }),
    can_decide: z.boolean().meta({ description: 'The signed-in staff member may approve or reject it now' }),
  })
  .meta({ id: 'BarangayUpdate' });
const PickPerson = z.object({
  kind: z.enum(['individual', 'member']),
  id: z.string(),
  name: z.string(),
  family_id: z.string().nullable(),
  family_name: z.string().nullable(),
  birthdate: z.string().nullable(),
  deceased_on: z.string().nullable(),
  moved_out_on: z.string().nullable(),
});
const Subject = z.object({
  person: PickPerson.extend({ barangay: z.string(), sex: z.string().nullable(), moved_to: z.string().nullable() })
    .nullable()
    .meta({ description: 'died, moved_out: the person’s current record (null if it is no longer in the registry)' }),
  family: z
    .object({ id: z.string(), family_name: z.string(), head_name: z.string(), members: z.number().int(), barangay: z.string() })
    .nullable()
    .meta({ description: 'born: the family' }),
});
const Detail = Update.extend({
  subject: Subject,
  proof: z.array(z.object({ id: z.string(), name: z.string(), mime: z.string(), size: z.number().int() })),
}).meta({ id: 'BarangayUpdateDetail' });
const Counts = z.object({
  all: z.number().int(),
  born: z.number().int(),
  died: z.number().int(),
  moved_in: z.number().int(),
  moved_out: z.number().int(),
});
const Decision = z
  .object({
    expected_version: z.number().int().min(1),
    decision: z.enum(['approve', 'reject']),
    reason: z.string().trim().max(500).optional().meta({ description: 'Required to reject' }),
  })
  .strict();

const out = (r: BarangayUpdateRow, p: Person, userId: string) => ({
  id: r.id,
  version: r.version,
  kind: r.kind,
  status: r.status,
  barangay_id: r.barangay_id,
  barangay: r.barangay,
  event_on: r.event_on,
  person: r.person,
  family_id: r.family_id,
  child: r.child,
  moved_to: r.moved_to,
  arrival: r.arrival,
  proof_kind: r.proof_kind,
  supporting_kind: r.supporting_kind,
  proof_file_ids: r.proof_file_ids,
  note: r.note,
  submitted_by_name: r.submitted_by_name,
  submitted_at: r.created_at,
  reviewed_by_name: r.reviewed_by_name,
  reviewed_at: r.reviewed_at,
  decision_reason: r.decision_reason,
  effect: r.effect,
  can_decide: r.status === 'Pending Review' && r.actor_user_id !== userId && canDecideKind(p, r.kind),
});

const invalid = (path: string, message: string) => new AppError(400, 'VALIDATION_FAILED', message, [{ path, message }]);
/** A death or a move out already recorded on the person. */
const gone = (r: { deceased_on?: string | null; moved_out_on?: string | null }) =>
  r.deceased_on ? 'is already recorded as deceased' : r.moved_out_on ? 'is already recorded as moved out' : null;

/** The person an update names, as the registry has them now (null when the record is no longer there). */
async function personRecord(tx: RepositoryFactory, ref: { kind: 'individual' | 'member'; id: string }) {
  if (ref.kind === 'individual') {
    const account = await tx.repo(C.residentAccounts).get(ref.id);
    if (!account) return null;
    const ind = await tx.repo(C.individuals).findOne({ account_id: account.id });
    const own = await tx.repo(C.families).findOne({ owner_account_id: account.id });
    const family = own
      ? // Somebody whose household was combined into another one (2 Jan 2027) is in that family now.
        await currentFamily(tx, own.id)
      : await (async () => {
          const m = await tx.repo(C.familyMembers).findOne({ linked_account_id: account.id });
          return m ? tx.repo(C.families).get(m.family_id) : null;
        })();
    return {
      kind: 'individual' as const,
      id: account.id,
      name: fullName(account),
      barangay: account.barangay,
      barangay_id: account.barangay_id,
      family_id: family?.id ?? null,
      family_name: family?.family_name ?? null,
      birthdate: ind?.birthdate ?? account.birthdate ?? null,
      sex: ind?.sex ?? account.sex ?? null,
      deceased_on: ind?.deceased_on ?? null,
      moved_out_on: ind?.moved_out_on ?? null,
      moved_to: ind?.moved_to ?? null,
    };
  }
  const m = await tx.repo(C.familyMembers).get(ref.id);
  const family = m ? await tx.repo(C.families).get(m.family_id) : null;
  if (!m || !family) return null;
  return {
    kind: 'member' as const,
    id: m.id,
    name: m.full_name,
    barangay: family.barangay,
    barangay_id: family.barangay_id,
    family_id: family.id,
    family_name: family.family_name,
    birthdate: m.birthdate,
    sex: m.sex,
    deceased_on: m.deceased_on ?? null,
    moved_out_on: m.moved_out_on ?? null,
    moved_to: m.moved_to ?? null,
  };
}

async function familyRecord(tx: RepositoryFactory, id: string) {
  const f = await tx.repo(C.families).get(id);
  if (!f) return null;
  const head = await tx.repo(C.residentAccounts).get(f.owner_account_id);
  return {
    id: f.id,
    family_name: f.family_name,
    head_name: head ? fullName(head) : '',
    members: (await tx.repo(C.familyMembers).count({ family_id: f.id })) + 1,
    barangay: f.barangay,
    barangay_id: f.barangay_id,
    row: f,
  };
}

/** A child joins the household the family is in now: a family that was combined into another one (2 Jan 2027) takes nobody. */
async function refuseClosed(tx: RepositoryFactory, family: FamilyRow): Promise<void> {
  if (!family.combined_into) return;
  const household = await tx.repo(C.households).require(family.household_id);
  throw await combinedAlready(tx, household, 'Send the birth for that family.');
}

/** The kind's own fields, and only those; the death-proof rule. */
function checkShape(b: SubmitBody, today: string): void {
  if (b.event_on > today) throw invalid('/event_on', 'The date cannot be in the future.');
  const only = (allowed: string[]) => {
    for (const f of ['person', 'family_id', 'child', 'moved_to', 'arrival'] as const) {
      if (!allowed.includes(f) && b[f] !== undefined && b[f] !== null)
        throw invalid(`/${f}`, `Leave ${f.replace('_', ' ')} out of a ${KIND_LABEL[b.kind]}.`);
    }
  };
  const files = b.proof_file_ids.length;
  if (new Set(b.proof_file_ids).size !== files) throw invalid('/proof_file_ids', 'The same file is attached twice.');
  if (b.supporting_kind && !(b.kind === 'died' && b.proof_kind === 'barangay_certification'))
    throw invalid('/supporting_kind', 'A supporting document goes only with a barangay certification of death.');
  switch (b.kind) {
    case 'died':
    case 'moved_out':
      only(b.kind === 'died' ? ['person'] : ['person', 'moved_to']);
      if (!b.person) throw invalid('/person', 'Choose the person from the barangay’s residents.');
      if (b.kind === 'moved_out' && !b.moved_to) throw invalid('/moved_to', 'Say where the person moved to.');
      break;
    case 'born':
      only(['family_id', 'child']);
      if (!b.family_id) throw invalid('/family_id', 'Choose the family the child belongs to.');
      if (!b.child) throw invalid('/child', 'Enter the child’s name and sex.');
      break;
    case 'moved_in':
      only(['arrival']);
      if (!b.arrival) throw invalid('/arrival', 'Enter who arrived, how many, and where they came from.');
      break;
  }
  if (b.kind === 'died') {
    const RULE =
      'A death needs proof: the registered death certificate (Municipal Form 103), or a barangay certification of death with a medical or hospital certificate of death or a burial permit.';
    if (b.proof_kind === 'death_certificate') {
      if (files < 1) throw new AppError(400, 'PROOF_REQUIRED', 'Attach the registered death certificate (Municipal Form 103).');
    } else if (b.proof_kind === 'barangay_certification') {
      if (!b.supporting_kind)
        throw new AppError(
          400,
          'PROOF_REQUIRED',
          'A barangay certification of death needs a supporting document: a medical or hospital certificate of death, or a burial permit. Say which one you attach.',
        );
      if (files < 2)
        throw new AppError(400, 'PROOF_REQUIRED', 'Attach both the barangay certification of death and the supporting document.');
    } else throw new AppError(400, 'PROOF_REQUIRED', RULE);
    return;
  }
  const allowed = b.kind === 'born' ? ['birth_certificate', 'other'] : ['barangay_certification', 'other'];
  if (b.proof_kind && !allowed.includes(b.proof_kind))
    throw invalid('/proof_kind', `That kind of proof does not go with a ${KIND_LABEL[b.kind]}.`);
  if (b.proof_kind && files < 1) throw new AppError(400, 'PROOF_REQUIRED', 'Attach the proof file, or leave the kind of proof empty.');
}

export const barangayUpdateRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store, clock, ids, storage } = app.deps;

  /** Signed in as themselves (not viewing as someone): sending and deciding are theirs. */
  async function actor(req: FastifyRequest) {
    const ctx = await requireStaff(req);
    if (ctx.viewingAs) throw new AppError(403, 'ACTUAL_ACTOR_REQUIRED', 'Return to your own account to send or decide barangay updates');
    return ctx;
  }
  async function submitter(req: FastifyRequest, barangayId: string) {
    const ctx = await requireStaff(req);
    if (!canSubmit(ctx.person))
      throw new AppError(403, 'MISSING_ACTION', `Needs the ${SUBMIT} action on ${SUB}`, { tab: TAB, item: SUB, action: SUBMIT });
    const b = await resolveBarangayRef(store, { barangay_id: barangayId });
    assertInScope(ctx.person, TAB, b.name);
    return { ctx, barangay: b };
  }

  app.get(
    '/staff/barangay-updates',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listBarangayUpdates',
        summary: 'Births, deaths and moves the barangays sent, newest first (limited to your barangays)',
        description: '`counts` are per kind for the same status and barangay filters (the kind filter left out), for the tabs.',
        querystring: z.object({
          status: z.enum(STATUSES).optional(),
          kind: z.enum(KINDS).optional(),
          barangay_id: z.string().optional(),
          cursor: z.string().optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50),
        }),
        response: {
          200: z.object({ items: z.array(Update), next_cursor: z.string().nullable(), counts: Counts }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => {
      const ctx = await requireStaff(req);
      const q = req.query;
      const rows = (
        await store.repo(C.barangayUpdates).find({
          where: { ...(q.status ? { status: q.status } : {}), ...(q.barangay_id ? { barangay_id: q.barangay_id } : {}) },
          in: scopeIn<BarangayUpdateRow>(ctx.person, TAB),
        })
      ).sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
      const counts = { all: rows.length, born: 0, died: 0, moved_in: 0, moved_out: 0 };
      for (const r of rows) counts[r.kind]++;
      const page = pageAfterId(q.kind ? rows.filter((r) => r.kind === q.kind) : rows, q.cursor, q.limit);
      return { items: page.items.map((r) => out(r, ctx.person, ctx.user.id)), next_cursor: page.next_cursor, counts };
    },
  );

  app.get(
    '/staff/barangay-updates/people',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listBarangayUpdatePeople',
        summary: 'People in a barangay to name in a death or a move out (account holders and household members; 20 at most)',
        description:
          'Needs Submit barangay updates and the barangay in your scope. A household member who has an account of their own is listed once, as the account holder.',
        querystring: z.object({ barangay_id: z.string().min(1), q: z.string().trim().max(100).optional() }),
        response: { 200: z.object({ items: z.array(PickPerson) }), ...errorResponses(400, 401, 403) },
      },
    },
    async (req) => {
      const { barangay } = await submitter(req, req.query.barangay_id);
      const needle = req.query.q?.toLowerCase() ?? '';
      const accounts = await store.repo(C.residentAccounts).all({ barangay_id: barangay.id });
      const families = await store.repo(C.families).find({ where: { barangay_id: barangay.id }, in: OPEN_HOMES });
      const people: z.infer<typeof PickPerson>[] = [];
      for (const a of accounts) {
        if (needle && !hasWords(fullName(a), needle)) continue;
        const p = (await personRecord(store, { kind: 'individual', id: a.id }))!;
        people.push({
          kind: 'individual',
          id: p.id,
          name: p.name,
          family_id: p.family_id,
          family_name: p.family_name,
          birthdate: p.birthdate,
          deceased_on: p.deceased_on,
          moved_out_on: p.moved_out_on,
        });
      }
      for (const f of families) {
        for (const m of await store.repo(C.familyMembers).all({ family_id: f.id })) {
          if (m.linked_account_id || (needle && !hasWords(m.full_name, needle))) continue;
          people.push({
            kind: 'member',
            id: m.id,
            name: m.full_name,
            family_id: f.id,
            family_name: f.family_name,
            birthdate: m.birthdate,
            deceased_on: m.deceased_on ?? null,
            moved_out_on: m.moved_out_on ?? null,
          });
        }
      }
      people.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      return { items: people.slice(0, 20) };
    },
  );

  app.get(
    '/staff/barangay-updates/families',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listBarangayUpdateFamilies',
        summary: 'Families in a barangay a birth can be added to (20 at most)',
        description: 'Needs Submit barangay updates and the barangay in your scope. Matches the family name or the head’s name.',
        querystring: z.object({ barangay_id: z.string().min(1), q: z.string().trim().max(100).optional() }),
        response: {
          200: z.object({
            items: z.array(z.object({ id: z.string(), family_name: z.string(), head_name: z.string(), members: z.number().int() })),
          }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => {
      const { barangay } = await submitter(req, req.query.barangay_id);
      const needle = req.query.q?.toLowerCase() ?? '';
      const items = [];
      for (const f of await store.repo(C.families).find({ where: { barangay_id: barangay.id }, in: OPEN_HOMES })) {
        const r = (await familyRecord(store, f.id))!;
        if (needle && !hasWords(r.family_name, needle) && !hasWords(r.head_name, needle)) continue;
        items.push({ id: r.id, family_name: r.family_name, head_name: r.head_name, members: r.members });
      }
      items.sort((a, b) => a.family_name.localeCompare(b.family_name) || a.id.localeCompare(b.id));
      return { items: items.slice(0, 20) };
    },
  );

  app.get(
    '/staff/barangay-updates/:id',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'getBarangayUpdate',
        summary: 'One barangay update, with the person’s or family’s current record and the proof files, for the reviewer',
        params: z.object({ id: z.uuid() }),
        response: { 200: Detail, ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => {
      const { ctx, row } = await readable(req, store, req.params.id);
      const person = row.person ? await personRecord(store, row.person) : null;
      const family = row.family_id ? await familyRecord(store, row.family_id) : null;
      const proof = [];
      for (const id of row.proof_file_ids) {
        const f = await store.repo(C.files).get(id);
        if (f && !f.deleted_at) proof.push({ id: f.id, name: f.original_name ?? 'Proof file', mime: f.mime, size: f.size });
      }
      return {
        ...out(row, ctx.person, ctx.user.id),
        subject: {
          person: person
            ? {
                kind: person.kind,
                id: person.id,
                name: person.name,
                barangay: person.barangay,
                family_id: person.family_id,
                family_name: person.family_name,
                birthdate: person.birthdate,
                sex: person.sex,
                deceased_on: person.deceased_on,
                moved_out_on: person.moved_out_on,
                moved_to: person.moved_to,
              }
            : null,
          family: family
            ? {
                id: family.id,
                family_name: family.family_name,
                head_name: family.head_name,
                members: family.members,
                barangay: family.barangay,
              }
            : null,
        },
        proof,
      };
    },
  );

  app.get(
    '/staff/barangay-updates/:id/proof/:fileId',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'readBarangayUpdateProof',
        summary: 'One proof file of a barangay update (the bytes), for whoever may read the update',
        params: z.object({ id: z.uuid(), fileId: z.uuid() }),
        response: { 200: z.any().meta({ description: 'The file bytes' }), ...errorResponses(401, 403, 404) },
      },
    },
    async (req, reply) => {
      const { row } = await readable(req, store, req.params.id);
      const file = await store.repo(C.files).get(req.params.fileId);
      if (
        !file ||
        file.deleted_at ||
        !row.proof_file_ids.includes(file.id) ||
        file.attached_to?.entity !== 'barangay_update' ||
        file.attached_to.entity_id !== row.id
      ) {
        throw new AppError(404, 'NOT_FOUND', 'This file is not part of the barangay update');
      }
      const data = await storage.get(file.key);
      if (!data) throw new AppError(404, 'NOT_FOUND', 'The file content is missing');
      return reply
        .header('content-type', file.mime)
        .header('content-length', data.length)
        .header('cache-control', 'private, no-store')
        .header('x-content-type-options', 'nosniff')
        .header('content-disposition', `inline; filename="${file.id}.${file.key.split('.').pop()}"`)
        .send(data);
    },
  );

  app.post(
    '/staff/barangay-updates',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'submitBarangayUpdate',
        summary: 'Send a birth, death or move for your barangay; it waits for the municipality (Pending Review)',
        description:
          'Needs Submit barangay updates and the barangay in your scope. died and moved_out name a `person` of that barangay; born a `family_id` of that barangay and the `child`; ' +
          'moved_out a `moved_to`; moved_in an `arrival`. A death needs proof: `proof_kind` death_certificate with at least 1 file, or barangay_certification with `supporting_kind` ' +
          '(medical_certificate or burial_permit) and at least 2 files; otherwise 400 PROOF_REQUIRED. 409 ALREADY_RECORDED when the person is already recorded as deceased or moved out, ' +
          '409 DUPLICATE_PENDING when the same update is already waiting. Audited (barangay_update.submit).',
        body: Submit,
        response: { 201: Update, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req, reply) => {
      const b = req.body;
      const saved = await store.run(async (tx) => {
        const ctx = await actor(req);
        const prior = await tx.repo(C.barangayUpdates).findOne({ actor_user_id: ctx.user.id, client_uuid: b.client_uuid });
        if (prior) {
          if (prior.kind !== b.kind || prior.barangay_id !== b.barangay_id)
            throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This form was already sent for another update. Start again from the page.');
          markNoChange(req);
          return prior;
        }
        const { barangay } = await submitter(req, b.barangay_id);
        checkShape(b, manilaDate(clock.now()));
        const pending = await tx
          .repo(C.barangayUpdates)
          .find({ where: { barangay_id: barangay.id, status: 'Pending Review', kind: b.kind } });
        let person: BarangayUpdatePerson | null = null;
        if (b.person) {
          const p = await personRecord(tx, b.person);
          if (!p || p.barangay_id !== barangay.id)
            throw new AppError(404, 'NOT_FOUND', `This person is not on Barangay ${barangay.name}’s list of residents`);
          const already = gone(p);
          if (already) throw new AppError(409, 'ALREADY_RECORDED', `${p.name} ${already}.`);
          if (p.birthdate && b.event_on < p.birthdate) throw invalid('/event_on', `The date is before ${p.name}’s date of birth.`);
          if (pending.some((u) => u.person?.kind === p.kind && u.person.id === p.id))
            throw new AppError(409, 'DUPLICATE_PENDING', `A ${KIND_LABEL[b.kind]} for ${p.name} is already waiting for review.`);
          person = { kind: p.kind, id: p.id, name: p.name };
        }
        if (b.family_id) {
          const f = await familyRecord(tx, b.family_id);
          if (!f || f.barangay_id !== barangay.id)
            throw new AppError(404, 'NOT_FOUND', `This family is not on Barangay ${barangay.name}’s list of families`);
          await refuseClosed(tx, f.row);
          const name = b.child!.full_name.toLowerCase();
          if (pending.some((u) => u.family_id === f.id && u.child?.full_name.toLowerCase() === name))
            throw new AppError(409, 'DUPLICATE_PENDING', `The birth of ${b.child!.full_name} is already waiting for review.`);
        }
        const id = ids.uuid();
        const profile = await tx.repo(C.staffProfiles).findOne({ person_id: ctx.person.id });
        const row = await tx.repo(C.barangayUpdates).insert({
          id,
          kind: b.kind,
          status: 'Pending Review',
          barangay_id: barangay.id,
          barangay: barangay.name,
          event_on: b.event_on,
          person,
          family_id: b.family_id ?? null,
          child: b.child
            ? {
                full_name: b.child.full_name,
                sex: b.child.sex,
                relationship_to_head: b.child.relationship_to_head ?? (b.child.sex === 'Male' ? 'Son' : 'Daughter'),
              }
            : null,
          moved_to: b.moved_to ?? null,
          arrival: b.arrival
            ? { head_name: b.arrival.head_name, people: b.arrival.people, came_from: b.arrival.came_from, purok: b.arrival.purok }
            : null,
          proof_kind: b.proof_kind ?? (b.proof_file_ids.length ? 'other' : null),
          supporting_kind: b.supporting_kind ?? null,
          proof_file_ids: [...b.proof_file_ids],
          note: b.note,
          client_uuid: b.client_uuid,
          actor_user_id: ctx.user.id,
          acting_person_id: ctx.person.id,
          submitted_by_name: profile?.display_name ?? ctx.person.name,
          reviewed_by_user_id: null,
          reviewed_by_name: null,
          reviewed_at: null,
          decision_reason: null,
          effect: null,
        });
        for (const fileId of b.proof_file_ids) {
          await attachFile(
            tx,
            fileId,
            { entity: 'barangay_update', entity_id: id },
            { purposes: ['barangay_update_proof'], ownerUserId: ctx.user.id, field: 'proof_file_ids' },
          );
        }
        await appendAudit(tx, req, { action: 'barangay_update.submit', entity: 'barangay_update', entity_id: id, after: row });
        await tellNext(
          tx,
          updateWaits(row),
          { user_id: ctx.user.id },
          {
            category: 'system',
            level: 'info',
            title: `A barangay update from ${barangay.name} waits for your approval`,
            detail: `A ${KIND_LABEL[row.kind]}. Open it to approve or reject it.`,
            link: `/residents/barangay-updates/${id}`,
            link_label: 'Open the update',
            key: `barangay-update:${id}:sent`,
          },
        );
        return row;
      });
      const ctx = await requireStaff(req);
      return reply.code(201).send(out(saved, ctx.person, ctx.user.id));
    },
  );

  app.post(
    '/staff/barangay-updates/:id/decision',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'decideBarangayUpdate',
        summary: 'Approve or reject a barangay update; approving changes the registry in the same step',
        description:
          'Births and deaths need Approve births and deaths, moves need Approve moves (both the Municipal Civil Registrar’s Office). 403 SELF_REVIEW for an update you sent; ' +
          '409 when it is no longer Pending Review or the person is already recorded as deceased or moved out. Rejecting needs a `reason` (400 REASON_REQUIRED) and changes nothing. ' +
          'Approving: died → the person’s `deceased_on`; moved_out → `moved_out_on` and `moved_to`; born → a new household member (born on `event_on`); moved_in → recorded only. Audited (barangay_update.decide, with the registry change).',
        params: z.object({ id: z.uuid() }),
        body: Decision,
        response: { 200: Update, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => {
      const b = req.body;
      return store.run(async (tx) => {
        const ctx = await actor(req);
        const { row } = await readable(req, tx, req.params.id);
        const action = decidingAction(row.kind);
        if (!canDecideKind(ctx.person, row.kind))
          throw new AppError(
            403,
            'MISSING_ACTION',
            `Approving or rejecting a ${KIND_LABEL[row.kind]} needs the right “${action}”: the Municipal Civil Registrar's Office.`,
            { tab: TAB, item: SUB, action },
          );
        if (row.actor_user_id === ctx.user.id)
          throw new AppError(403, 'SELF_REVIEW', 'You sent this update, so someone else must approve or reject it.');
        assertVersion('barangay_update', row, b.expected_version);
        if (row.status !== 'Pending Review')
          throw new AppError(409, 'ALREADY_DECIDED', `This update was already ${row.status === 'Approved' ? 'approved' : 'rejected'}.`);
        const reason = b.reason?.trim() || null;
        if (b.decision === 'reject' && !reason)
          throw new AppError(400, 'REASON_REQUIRED', 'Say why the update is rejected; the barangay sees the reason.');
        const by = { source: 'staff' as const, user_id: ctx.user.id, label: ctx.actor.name };
        let effect: string | null = null;
        let record: { before: unknown; after: unknown } | null = null;
        if (b.decision === 'approve') ({ effect, record } = await apply(tx, row, by));
        const profile = await tx.repo(C.staffProfiles).findOne({ person_id: ctx.person.id });
        const saved = await tx.repo(C.barangayUpdates).update(
          row.id,
          {
            status: b.decision === 'approve' ? 'Approved' : 'Rejected',
            reviewed_by_user_id: ctx.user.id,
            reviewed_by_name: profile?.display_name ?? ctx.person.name,
            reviewed_at: clock.now().toISOString(),
            decision_reason: reason,
            effect,
          },
          row.version,
        );
        await appendAudit(tx, req, {
          action: 'barangay_update.decide',
          entity: 'barangay_update',
          entity_id: row.id,
          before: { update: row, record: record?.before ?? null },
          after: { update: saved, record: record?.after ?? null },
        });
        // dash-04 (25 Dec 2026): the sender is told. No names: the update itself says who and why.
        await notifyStaff(tx, [row.actor_user_id], {
          category: 'system',
          level: b.decision === 'approve' ? 'success' : 'warning',
          title: `Barangay update ${b.decision === 'approve' ? 'approved' : 'rejected'}`,
          detail:
            `The ${KIND_LABEL[row.kind]} you sent on ${day(row.created_at)} was ${b.decision === 'approve' ? 'approved' : 'rejected'}.` +
            (b.decision === 'reject' ? ' Open it to read the reason.' : ''),
          link: `/residents/barangay-updates/${row.id}`,
          link_label: 'Open the update',
          key: `barangay-update:${row.id}:decided`,
        });
        return out(saved, ctx.person, ctx.user.id);
      });
    },
  );

  /** What approving changes, in the same unit of work. Each registry change is also in the resident's profile history. */
  async function apply(
    tx: RepositoryFactory,
    row: BarangayUpdateRow,
    by: { source: 'staff'; user_id: string; label: string },
  ): Promise<{ effect: string; record: { before: unknown; after: unknown } | null }> {
    const log = (accountId: string, field: string, oldV: unknown, newV: unknown) =>
      tx.repo(C.profileChanges).insert({
        account_id: accountId,
        field,
        old_value: oldV,
        new_value: newV,
        source: 'staff',
        by_user_id: by.user_id,
        by_label: by.label,
      });
    if (row.kind === 'moved_in') {
      const a = row.arrival!;
      return {
        effect: `Arrival recorded: ${a.people} ${a.people === 1 ? 'person' : 'people'} with ${a.head_name}, from ${a.came_from}. Register them through the usual resident registration.`,
        record: null,
      };
    }
    if (row.kind === 'born') {
      const family = await tx.repo(C.families).get(row.family_id!);
      if (!family) throw new AppError(409, 'SUBJECT_GONE', 'This family is no longer in the registry.');
      await refuseClosed(tx, family);
      const child = row.child!;
      const members = await membersOf(tx, family.id);
      assertMemberRoom(members.length);
      assertNotDuplicate(members, child.full_name, row.event_on);
      const m = await tx.repo(C.familyMembers).insert({
        owner_account_id: family.owner_account_id,
        family_id: family.id,
        household_id: family.household_id,
        position: nextPosition(members),
        full_name: child.full_name,
        relationship_to_head: child.relationship_to_head,
        sex: child.sex,
        birthdate: row.event_on,
        civil_status: null,
        occupation: null,
        educational_attainment: null,
        is_senior_citizen: false,
        is_pwd: false,
        is_solo_parent: false,
        is_voter: false,
        is_four_ps_beneficiary: false,
        four_ps_since: null,
        is_farmer: false,
        is_fisherfolk: false,
        rsbsa_no: null,
        fishr_no: null,
        linked_account_id: null,
        source: 'Barangay update',
        registration_channel: null,
      });
      await tx.repo(C.households).update(family.household_id, {});
      const summary = {
        id: m.id,
        full_name: m.full_name,
        relationship_to_head: m.relationship_to_head,
        birthdate: m.birthdate,
        barangay_update_id: row.id,
      };
      await log(family.owner_account_id, 'family_member.added', null, summary);
      return {
        effect: `Added ${child.full_name} to the ${family.family_name} family, born ${day(row.event_on)}.`,
        record: { before: null, after: { member: m } },
      };
    }
    // died, moved_out: the person, and the same person's other record (an account holder listed as a member, or a member with an account).
    const died = row.kind === 'died';
    const patch = died ? { deceased_on: row.event_on } : { moved_out_on: row.event_on, moved_to: row.moved_to };
    const subject = row.person!;
    const gone409 = (name: string, what: string) => new AppError(409, 'ALREADY_RECORDED', `${name} ${what}.`);
    let accountId: string | null = subject.kind === 'individual' ? subject.id : null;
    const memberRows: FamilyMemberRow[] = [];
    if (subject.kind === 'member') {
      const m = await tx.repo(C.familyMembers).get(subject.id);
      if (!m) throw new AppError(409, 'SUBJECT_GONE', `${subject.name} is no longer in the registry.`);
      const already = gone(m);
      if (already) throw gone409(m.full_name, already);
      memberRows.push(m);
      accountId = m.linked_account_id;
    }
    let indBefore: IndividualRow | null = null;
    let indAfter: IndividualRow | null = null;
    if (accountId) {
      const account = await tx.repo(C.residentAccounts).get(accountId);
      if (!account) throw new AppError(409, 'SUBJECT_GONE', `${subject.name} is no longer in the registry.`);
      const ind = await ensureIndividual(tx, account);
      const already = gone(ind);
      if (already && subject.kind === 'individual') throw gone409(fullName(account), already);
      if (!already) {
        indBefore = ind;
        indAfter = (await applyIndividualPatch(tx, account, ind, patch, by)).ind;
      }
      if (subject.kind === 'individual')
        memberRows.push(...(await tx.repo(C.familyMembers).all({ linked_account_id: account.id })).filter((m) => !gone(m)));
    }
    const membersAfter: FamilyMemberRow[] = [];
    for (const m of memberRows) {
      const saved = await tx.repo(C.familyMembers).update(m.id, patch, m.version);
      membersAfter.push(saved);
      await log(
        m.owner_account_id,
        'family_member.updated',
        { id: m.id, ...Object.fromEntries(Object.keys(patch).map((k) => [k, (m as unknown as Record<string, unknown>)[k] ?? null])) },
        { id: m.id, ...patch, barangay_update_id: row.id },
      );
    }
    const effect = died
      ? `Marked as deceased on ${day(row.event_on)}.`
      : `Marked as moved out on ${day(row.event_on)}, to ${row.moved_to}.`;
    return {
      effect,
      record: { before: { individual: indBefore, members: memberRows }, after: { individual: indAfter, members: membersAfter } },
    };
  }
};
