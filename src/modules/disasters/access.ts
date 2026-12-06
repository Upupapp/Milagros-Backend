/**
 * Who reads disasters, and the staff notice a new disaster record sends them. In its own file so the damage module
 * (which can also record a disaster event) uses it without importing the disaster routes.
 */
import type { RepositoryFactory } from '../../ports/repository.ts';
import { can, canOpenSub } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import type { Person } from '../access/portal/types.ts';
import { activeStaff, notifyStaff, type NoticeActor } from '../staff-notices/service.ts';
import { formatDate } from '../../lib/format-date.ts';

const READ_SUBS = ['Reports & executive', 'Damage & needs', 'Command & response', 'Incident reports'];
/** The person can open this Sakuna sub function and View it (the Super Admin always). */
export const opensSakuna = (p: Person, sub: string) =>
  p.superAdmin || (canOpenSub(p, 'sakuna', subSlug(sub)) && can(p, 'sakuna', sub, 'View'));
/** Sakuna › Disasters: anyone who can open Reports & executive, Damage & needs, Command & response or Incident reports. */
export const canReadDisasters = (p: Person) => READ_SUBS.some((s) => opensSakuna(p, s));

/**
 * Staff notices (owner, 27 Nov 2026): a disaster record started tells every active staff person who can open Sakuna ›
 * Disasters (disasters are municipal, so that is their scope), except whoever started it. Once per disaster.
 */
export async function noticeDisasterStarted(
  tx: RepositoryFactory,
  d: { id: string; name: string; started_on: string },
  by: NoticeActor,
): Promise<number> {
  const to = (await activeStaff(tx, canReadDisasters)).map((m) => m.user_id).filter((id) => id !== by.user_id);
  return notifyStaff(tx, to, {
    category: 'sakuna',
    level: 'info',
    title: `Disaster started: ${d.name}`,
    detail: `Started ${formatDate(d.started_on)} · recorded by ${by.role.trim() || 'an administrator'}`,
    link: `/sakuna/disasters/${d.id}`,
    link_label: 'Open the disaster',
    key: `disaster:${d.id}:started`,
  });
}
