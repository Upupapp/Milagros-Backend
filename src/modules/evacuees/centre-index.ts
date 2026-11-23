/** Derived lookup only; never capacity, opening or physical authority. Maintained with each state write. */
import { C, type EvacuationRow } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { hash } from '../damage/service.ts';
export async function indexEvacuationCentres(tx: RepositoryFactory, row: EvacuationRow) {
  const ids = [
    ...new Set([
      ...row.state.stays.flatMap((s) => (s.placement ? [s.placement.centre_id] : [])),
      ...row.state.transfers
        .filter((t) => ['reserved', 'in_transit'].includes(t.state))
        .flatMap((t) => [t.source.centre_id, t.destination.centre_id]),
    ]),
  ].sort();
  const old = await tx.repo(C.evacuationStateIndex).findOne({ aggregate_id: row.id });
  const data = { aggregate_id: row.id, state_hash: hash(row.state) };
  if (old) {
    if (old.state_hash !== data.state_hash) await tx.repo(C.evacuationStateIndex).update(old.id, data, old.version);
  } else await tx.repo(C.evacuationStateIndex).insert(data);
  const refs = await tx.repo(C.evacuationCentreRefs).find({ where: { aggregate_id: row.id } });
  for (const r of refs) if (!ids.includes(r.centre_id)) await tx.repo(C.evacuationCentreRefs).delete(r.id);
  for (const centre_id of ids)
    if (!refs.some((r) => r.centre_id === centre_id)) await tx.repo(C.evacuationCentreRefs).insert({ aggregate_id: row.id, centre_id });
}
