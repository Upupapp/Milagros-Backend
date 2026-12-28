/**
 * Who can take the step a record waits for (28 Dec 2026). A tester sent a barangay update as the second Super Admin; its page only
 * said that it waits for review, and nobody knew that another person had to approve it. Every page that waits for somebody else
 * asks here who that is (`GET /staff/who-can/...`, routes.ts), and the same people get a notice when it starts to wait.
 *
 * Each step describes itself where its rule lives (`updateWaits`, `advisoryWaits`, …): the right it needs, who holds it for this
 * record (barangay and office included), and who did the step before and so can't. What only the moment decides, such as evidence
 * that went out of date, stays with the step itself.
 */
import type { RepositoryFactory } from '../../ports/repository.ts';
import type { Person } from '../access/portal/types.ts';
import { activeStaff, notifyStaff, type StaffNotice } from '../staff-notices/service.ts';

/** One staff member: the signed-in account and the person it acts as. */
export interface Member {
  user_id: string;
  person: Person;
}
export interface Waits {
  /** False once it isn't waiting (any more): then there is nobody to name. */
  waiting: boolean;
  /** The right the step needs, as Access control names it. */
  needs: { item: string; action: string };
  /** Holds that right for this record, its barangay and office included. */
  may: (p: Person) => boolean;
  /** Did the step before this one, so somebody else takes this one. */
  did: (m: { user_id: string; person: { id: string } }) => boolean;
}

/** Everybody who can take the step now: those who aren't Super Admins first, each group by name. */
export async function nextPeople(tx: RepositoryFactory, w: Waits): Promise<Member[]> {
  if (!w.waiting) return [];
  return (await activeStaff(tx, w.may))
    .filter((m) => !w.did(m))
    .sort((a, b) => Number(a.person.superAdmin) - Number(b.person.superAdmin) || a.person.name.localeCompare(b.person.name));
}

/**
 * They hear that it waits for them. The Super Admins only when nobody else can take the step: they can take nearly every one, and
 * would hear about all of them.
 */
export async function tellNext(tx: RepositoryFactory, w: Waits, by: { user_id: string }, notice: StaffNotice): Promise<number> {
  const to = (await nextPeople(tx, w)).filter((m) => m.user_id !== by.user_id),
    others = to.filter((m) => !m.person.superAdmin);
  return notifyStaff(
    tx,
    (others.length ? others : to).map((m) => m.user_id),
    notice,
  );
}
