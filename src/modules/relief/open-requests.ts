import { C } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import type { IntakeData } from '../relief-intake/schemas.ts';

/** Requests whose operation is looked up at once. */
const AT_ONCE = 1000;
/**
 * Every relief request in these stages, with the operation and program staff chose for it (null until they did), for the
 * previews that count who closing an operation or stopping a program affects. Only what a count needs is read, in
 * batches: after a typhoon thousands of requests are open at once.
 */
export async function requestsIn(tx: RepositoryFactory, stages: ReadonlyArray<IntakeData['stage']>) {
  const rows = await tx.repo(C.reliefIntakes).project({ in: { stage: stages } }, ['id', 'stage', 'program_key']);
  const chosen = new Map<string, { cycle_id: string; program_key: string }>();
  for (let from = 0; from < rows.length; from += AT_ONCE) {
    const ids = rows.slice(from, from + AT_ONCE).map((r) => r.id);
    for (const op of await tx.repo(C.reliefOperations).project({ in: { intake_id: ids } }, ['intake_id', 'mapping']))
      chosen.set(op.intake_id, { cycle_id: op.mapping.cycle.id, program_key: op.mapping.program.key });
  }
  return rows.map((r) => ({ stage: r.stage, program_key: r.program_key, chosen: chosen.get(r.id) ?? null }));
}
