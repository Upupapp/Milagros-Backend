/**
 * Live test S2.51 and S2.84 (25 Dec 2026): a SitRep counted only the imported evacuee lists, and the DROMIC evacuation
 * report only who was inside at that moment, so the 12 people checked in that night read as 0 in the SitRep, and as
 * "0 in centers" again once everyone had gone home. These count the check-in records instead: who is inside an
 * evacuation center now, and who was checked in during a period (each person once).
 *
 * Counts only, never names. A check-in does not name a disaster, so the counts are for the whole municipality (or for
 * the centers given), the same basis as the Evacuation tab. Test centers (synthetic arrival sources) are left out, as
 * on the dashboards.
 */
import { C } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';

/** Check-ins one count reads before it says "too many to count here" (null), never a silent first part. */
export const CHECK_INS_MAX = 5000;

async function testCentres(tx: RepositoryFactory) {
  return new Set((await tx.repo(C.arrivalSources).find({ limit: 1001 })).map((s) => s.centre_id));
}

/** People and families inside an evacuation center now, and how many centers hold them: grouped counts of all of them. */
export async function insideNow(tx: RepositoryFactory): Promise<{ people: number; families: number; centres: number }> {
  const test = await testCentres(tx);
  const members = tx.repo(C.evacuationMembers);
  const byCentre = await members.countBy('centre_id', { where: { state: 'present' } });
  const real = Object.keys(byCentre).filter((c) => c !== 'null' && !test.has(c));
  const families = real.length ? await members.countBy('aggregate_id', { where: { state: 'present' }, in: { centre_id: real } }) : {};
  return { people: real.reduce((n, c) => n + byCentre[c]!, 0), families: Object.keys(families).length, centres: real.length };
}

/**
 * People and families checked in from `gte` up to (not including) `lt`, each person and family once however often they
 * came back. `centres`, when given, keeps only those centers, and a transfer received into one of them from a center
 * outside them counts as coming to them (town-wide, a transfer is a move, not a new check-in). Null when there are more
 * than CHECK_INS_MAX check-ins and transfers in the period.
 */
export async function checkedInBetween(
  tx: RepositoryFactory,
  range: { gte?: string; lt?: string },
  centres?: ReadonlySet<string>,
): Promise<{ people: number; families: number } | null> {
  const rows = await tx
    .repo(C.evacuationHistory)
    .project(
      { in: { action: centres ? ['arrive', 'receive'] : ['arrive'] }, range: { field: 'created_at', ...range }, limit: CHECK_INS_MAX + 1 },
      ['action', 'aggregate_id', 'detail', 'snapshot'],
    );
  if (rows.length > CHECK_INS_MAX) return null;
  const test = await testCentres(tx);
  const people = new Set<string>(),
    families = new Set<string>();
  for (const h of rows) {
    if (h.action === 'receive') {
      const t = h.snapshot.state.transfers.find((x) => x.id === h.detail?.transfer_id);
      if (!t || !centres || centres.has(t.source.centre_id)) continue;
    }
    for (const id of h.detail?.member_ids ?? []) {
      const centre = h.snapshot.state.stays.find((s) => s.member_id === id)?.placement?.centre_id;
      if (!centre || test.has(centre) || (centres && !centres.has(centre))) continue;
      people.add(id);
      families.add(h.aggregate_id);
    }
  }
  return { people: people.size, families: families.size };
}
