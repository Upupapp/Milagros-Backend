import { C } from '../../data/collections.ts';
import { manilaDate } from '../../lib/time.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';

/** What a disaster already holds from before a day (Philippine time). `earliest` is the first of those days, or null. */
export interface RecordsBefore {
  damage_reports: number;
  sitreps: number;
  reports: number;
  improvements: number;
  earliest: string | null;
}

/**
 * The records whose own date must be on or after the disaster's start: a damage report's observation, a SitRep's cut-off,
 * the end of a filed report's period and an improvement's observation. A start date is corrected only when none of them
 * falls before it. Linked incidents are left out: an incident may be linked whatever day it was received.
 */
export async function recordsBefore(tx: RepositoryFactory, eventId: string, day: string): Promise<RecordsBefore> {
  const where = { event_id: eventId };
  const early = (at: (string | null)[]) => at.flatMap((v) => (v ? [manilaDate(new Date(v))] : [])).filter((d) => d < day);
  const damage = early((await tx.repo(C.damageAssessments).project({ where }, ['data'])).map((r) => r.data.observed_at));
  const sitreps = early((await tx.repo(C.disasterSitreps).project({ where }, ['cutoff_at'])).map((r) => r.cutoff_at));
  const reports = early((await tx.repo(C.disasterReports).project({ where }, ['manifest'])).map((r) => r.manifest.params.through));
  const improvements = early((await tx.repo(C.improvements).project({ where }, ['plan'])).map((r) => r.plan.observed_at));
  return {
    damage_reports: damage.length,
    sitreps: sitreps.length,
    reports: reports.length,
    improvements: improvements.length,
    earliest: [...damage, ...sitreps, ...reports, ...improvements].sort()[0] ?? null,
  };
}
