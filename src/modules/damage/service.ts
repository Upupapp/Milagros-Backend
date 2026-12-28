import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { C, type DamageRow, type FileRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { formatDate } from '../../lib/format-date.ts';
import { objectIntact, readObject } from '../../lib/unit-objects.ts';
import { manilaDate } from '../../lib/time.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { attachFile } from '../files/service.ts';
import { can, canOpenSub, inScope } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import { requireStaff } from '../access/service.ts';
import { tellNext, type Waits } from '../next-person/people.ts';
import { activeStaff, notifyStaff } from '../staff-notices/service.ts';
import { guard, lastSent } from './access.ts';
import { notSeenYet } from './phoned.ts';
import type { ContentType } from './schemas.ts';

export const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const invalid = (message: string, details?: object) => new AppError(400, 'INVALID_DAMAGE_CONTENT', message, details);
/**
 * The first day a disaster typed by staff can start (edge check J2, 25 Dec 2026: 0026-12-24 and 1900-01-01 were saved). An earlier one is
 * a mistyped year; disasters of long ago come in through the old-records import, which is not checked here.
 */
export const EARLIEST_START = '2000-01-01';
export const startsTooEarly = () =>
  new AppError(400, 'DISASTER_START_TOO_EARLY', 'A disaster can’t start before the year 2000. Check the year.', {
    field: 'started_on',
    earliest: EARLIEST_START,
  });
export async function identity(tx: RepositoryFactory, data: ContentType, barangayId: string) {
  for (const ids of [data.family_ids, data.person_ids, data.evidence_ids])
    if (new Set(ids).size !== ids.length) throw invalid('Repeated canonical or evidence reference');
  const roster: Array<{ id: string; key: string }> = [];
  const fingerprint: unknown[] = [];
  for (const id of [...data.family_ids].sort()) {
    const family = await tx.repo(C.families).get(id);
    const household = family ? await tx.repo(C.households).get(family.household_id) : null;
    if (!family || family.barangay_id !== barangayId || !household || household.barangay_id !== barangayId)
      throw invalid('Family and household must belong to the canonical barangay');
    const head = await tx.repo(C.individuals).get(family.head_individual_id);
    if (!head) throw invalid('Canonical family head is unavailable');
    roster.push({ id: head.id, key: `account:${head.account_id}` });
    const members = await tx.repo(C.familyMembers).find({ where: { family_id: id } });
    for (const m of members) roster.push({ id: m.id, key: m.linked_account_id ? `account:${m.linked_account_id}` : `member:${m.id}` });
    fingerprint.push({
      family: id,
      household: household.id,
      barangay: household.barangay_id,
      head: head.id,
      account: head.account_id,
      members: members
        .map((m) => ({ id: m.id, household: m.household_id, linked: m.linked_account_id }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    });
  }
  const keys = data.person_ids.map((id) => {
    const p = roster.find((p) => p.id === id);
    if (!p) throw invalid('Person must be a canonical head/member of a selected family');
    return p.key;
  });
  if (new Set(keys).size !== keys.length) throw invalid('The same canonical person was selected more than once');
  if ((data.families !== null && data.families < data.family_ids.length) || (data.people !== null && data.people < keys.length))
    throw invalid('Reported counts cannot be smaller than identified coverage');
  if (
    data.complete_coverage &&
    (data.families !== data.family_ids.length || data.people !== keys.length || new Set(roster.map((p) => p.key)).size !== keys.length)
  )
    throw invalid('Complete coverage requires exact family/person counts and the entire selected canonical roster');
  return { fingerprint: hash(fingerprint), keys: keys.sort() };
}
/** Whether this person can follow up a need of the report: still here, account on, and working for its office and barangay. */
async function canFollowUp(tx: RepositoryFactory, row: DamageRow, personId: string): Promise<boolean> {
  const owner = await tx.repo(C.staffProfiles).findOne({ person_id: personId });
  if (!owner || (owner.scope !== 'lgu' && !owner.scope.includes(row.barangay))) return false;
  if ((await tx.repo(C.users).get(owner.user_id))?.disabled_at) return false;
  return owner.super_admin || !!(await tx.repo(C.damageAccess).findOne({ person_id: personId }))?.office_ids.includes(row.office_id);
}
/**
 * Each need names somebody who can follow it up. Asked of whoever writes or sends the report, not when it is decided: the
 * approver can't change it, so somebody who left since must not hold up the approval (noticeNeedsLeftBehind).
 */
export async function assertNeedOwners(tx: RepositoryFactory, row: DamageRow): Promise<void> {
  for (const [i, need] of row.data.needs.entries())
    if (!(await canFollowUp(tx, row, need.owner_person_id)))
      throw invalid(
        `Choose somebody else to follow up “${need.description}”. The person named there has left, or doesn’t work for this office and barangay.`,
        { field: 'needs', need: i },
      );
}
/**
 * A report was approved, and somebody who follows up a need left after it was sent: the people who write damage reports for
 * its office hear that nobody does it now (nobody there: the Super Admins). The need itself is only in the report.
 */
export async function noticeNeedsLeftBehind(tx: RepositoryFactory, row: DamageRow): Promise<void> {
  let left = 0;
  for (const need of row.data.needs) if (!(await canFollowUp(tx, row, need.owner_person_id))) left++;
  if (!left) return;
  const event = await tx.repo(C.damageEvents).require(row.event_id),
    offices = new Map((await tx.repo(C.damageAccess).find({})).map((a) => [a.person_id, a.office_ids])),
    staff = await activeStaff(tx),
    writers = staff.filter(
      ({ person: p }) =>
        (offices.has(p.id) ? offices.get(p.id)!.includes(row.office_id) : p.scope !== 'lgu') &&
        canOpenSub(p, guard.tab, subSlug(guard.item)) &&
        can(p, guard.tab, guard.item, 'Edit assessment') &&
        inScope(p, guard.tab, row.barangay),
    );
  const to = writers.length ? writers : staff.filter((s) => s.person.superAdmin);
  await notifyStaff(
    tx,
    to.map((s) => s.user_id),
    {
      category: 'sakuna',
      level: 'warning',
      title:
        left === 1
          ? `A need in ${row.barangay} has nobody to follow it up`
          : `${left} needs in ${row.barangay} have nobody to follow them up`,
      detail: `The damage report for ${event.name} is approved, but whoever was named there has left, or no longer works for this office and barangay. Choose somebody else. To change the name in the report, ask whoever approves damage reports to return it for correction.`,
      link: `/sakuna/damage-and-needs/review/${row.id}`,
      link_label: 'Open the report',
      key: `damage:${row.id}:needs:${row.version}`,
    },
  );
}
/** Who approves a damage report or sends it back: "Validate assessment" for the whole town with its office, never the last one who sent it. */
export async function reportWaits(tx: RepositoryFactory, row: DamageRow): Promise<Waits> {
  const offices = new Map((await tx.repo(C.damageAccess).find({})).map((a) => [a.person_id, a.office_ids])),
    last = await lastSent(tx, row);
  return {
    waiting: row.status === 'submitted',
    needs: { item: guard.item, action: 'Validate assessment' },
    may: (p) =>
      p.scope === 'lgu' &&
      (p.superAdmin || !!offices.get(p.id)?.includes(row.office_id)) &&
      canOpenSub(p, guard.tab, subSlug(guard.item)) &&
      can(p, guard.tab, guard.item, 'View') &&
      can(p, guard.tab, guard.item, 'Validate assessment'),
    did: (m) => !!last && (last.acting_person_id === m.person.id || last.actor_user_id === m.user_id),
  };
}
/**
 * A report was sent: whoever can approve it hears that it waits (S14, 26 Dec 2026: a barangay sends its own, so the MDRRMO isn't in
 * the same room any more). Not the one who sent it, who can't approve it.
 */
export async function noticeSent(tx: RepositoryFactory, row: DamageRow, sender: { person: { id: string }; user: { id: string } }) {
  const event = await tx.repo(C.damageEvents).require(row.event_id);
  await tellNext(
    tx,
    await reportWaits(tx, row),
    { user_id: sender.user.id },
    {
      category: 'sakuna',
      level: 'info',
      title: `The damage report of ${row.barangay} waits for your approval`,
      detail: notSeenYet(row.data)
        ? `${event.name}. It was given by phone or radio, and nobody has seen it on site yet. Call the barangay back to confirm it.`
        : event.name,
      link: `/sakuna/damage-and-needs/review/${row.id}`,
      link_label: 'Open the report',
      key: `damage:${row.id}:sent:${row.version}`,
    },
  );
}
/** A report was returned or approved: whoever sent it hears it, with the reason of a return. */
export async function noticeDecided(
  tx: RepositoryFactory,
  row: DamageRow,
  action: 'validate' | 'correction',
  by: { user: { id: string } },
) {
  const last = await lastSent(tx, row);
  if (!last || last.actor_user_id === by.user.id) return;
  const event = await tx.repo(C.damageEvents).require(row.event_id);
  await notifyStaff(tx, [last.actor_user_id], {
    category: 'sakuna',
    level: action === 'validate' ? 'info' : 'warning',
    title:
      action === 'validate'
        ? `Your damage report for ${row.barangay} is approved`
        : `Your damage report for ${row.barangay} was returned to be corrected`,
    detail: action === 'validate' ? event.name : `${event.name}. What to correct: ${row.correction_reason}`,
    link: action === 'validate' ? `/sakuna/damage-and-needs/review/${row.id}` : `/sakuna/damage-and-needs/capture/${row.id}`,
    link_label: 'Open the report',
    key: `damage:${row.id}:${action}:${row.version}`,
  });
}
export async function validateContent(req: FastifyRequest, tx: RepositoryFactory, row: DamageRow, complete = false) {
  const event = await tx.repo(C.damageEvents).require(row.event_id);
  const d = row.data;
  // Each date refusal names the box and why (server items, 25 Dec 2026), so the portal can point at Date and time.
  if (d.observed_at && Date.parse(d.observed_at) > req.server.deps.clock.now().getTime())
    throw invalid('Date and time can’t be later than now.', { field: 'observed_at', reason: 'IN_FUTURE' });
  if (d.observed_at && manilaDate(new Date(d.observed_at)) < event.started_on)
    throw invalid(`Date and time can’t be before the disaster started (${formatDate(event.started_on)}).`, {
      field: 'observed_at',
      reason: 'BEFORE_DISASTER_STARTED',
      started_on: event.started_on,
    });
  if (complete && (!d.observed_at || !d.source || !d.method || (!d.evidence_ids.length && !notSeenYet(d))))
    throw new AppError(409, 'SUBMISSION_EVIDENCE_REQUIRED', 'Observation, source, method and available original evidence are required');
  for (const c of d.categories)
    if (c.estimate_php !== null && (!c.source || !c.description)) throw invalid('Known category estimates require source and description');
  const identified = await identity(tx, d, row.barangay_id);
  for (const id of d.evidence_ids) {
    const file = await tx.repo(C.files).get(id);
    await attachFile(
      tx,
      id,
      { entity: 'damage_assessment', entity_id: row.id },
      { purposes: ['damage_evidence'], ...(!file?.attached_to ? { ownerUserId: (await requireStaff(req)).user.id } : {}) },
    );
  }
  const evidence = await evidenceBundle(req, tx, row);
  if (complete && evidence.evidence.some((f) => !f.available))
    throw new AppError(409, 'EVIDENCE_UNAVAILABLE', 'All referenced original bytes must be available; correction remains possible');
  return { ...identified, ...evidence };
}
export async function fileBytes(req: FastifyRequest, file: FileRow | null) {
  if (!file || file.deleted_at || file.purpose !== 'damage_evidence') return null;
  const bytes = await readObject(req.server.deps.storage, file.key);
  return bytes && bytes.length === file.size && createHash('sha256').update(bytes).digest('hex') === file.sha256 ? bytes : null;
}
/** Availability only (inside a unit of work no bytes are kept, see lib/unit-objects.ts). */
async function intact(req: FastifyRequest, file: FileRow | null) {
  return !!file && !file.deleted_at && file.purpose === 'damage_evidence' && (await objectIntact(req.server.deps.storage, file));
}
export async function evidenceBundle(req: FastifyRequest, tx: RepositoryFactory, row: DamageRow) {
  const evidence = [];
  for (const id of row.data.evidence_ids) {
    const file = await tx.repo(C.files).get(id);
    const available = !!(
      file?.attached_to?.entity === 'damage_assessment' &&
      file.attached_to.entity_id === row.id &&
      (await intact(req, file))
    );
    evidence.push({
      id,
      mime: file?.mime ?? '',
      size: file?.size ?? 0,
      sha256: file?.sha256 ?? '',
      original_name: file?.original_name ?? null,
      available,
    });
  }
  return { evidence, evidence_digest: hash(evidence) };
}
export async function bundle(req: FastifyRequest, tx: RepositoryFactory, row: DamageRow) {
  const evidence = await evidenceBundle(req, tx, row);
  const reasons: string[] = [];
  if (row.status !== 'validated' || row.validated_revision !== row.content_revision) reasons.push('current_revision_not_validated');
  if ((!evidence.evidence.length && !notSeenYet(row.data)) || evidence.evidence.some((f) => !f.available))
    reasons.push('evidence_unavailable');
  if (row.identity_fingerprint) {
    try {
      if ((await identity(tx, row.data, row.barangay_id)).fingerprint !== row.identity_fingerprint) reasons.push('identity_source_changed');
    } catch (error) {
      if (error instanceof AppError && error.code === 'INVALID_DAMAGE_CONTENT') reasons.push('identity_source_changed');
      else throw error;
    }
  }
  return {
    assessment: row,
    ...evidence,
    validation_current: reasons.length === 0,
    currentness_reasons: reasons,
    resource_handoff: { state: 'pending' as const, verified: false as const },
  };
}
export async function history(req: FastifyRequest, tx: RepositoryFactory, row: DamageRow, action: string, source: string) {
  const ctx = await requireStaff(req);
  const now = req.server.deps.clock.now().toISOString();
  await tx.repo(C.damageHistory).insert({
    assessment_id: row.id,
    action,
    source,
    actor_user_id: ctx.user.id,
    acting_person_id: ctx.person.id,
    occurred_at: now,
    recorded_at: now,
    snapshot: row,
  });
}
