import { createDataStore } from './adapters/data/index.ts';
import type { Config } from './config/env.ts';
import { ReferenceSequences } from './modules/reference/sequences.ts';
import { systemClock, type Clock } from './ports/clock.ts';
import { randomIdGen, type IdGen } from './ports/idgen.ts';
import type { DataStore } from './ports/repository.ts';

/** Everything routes depend on, as ports. Real adapters (Postgres, Firebase, …) are swapped in here later. */
export interface Deps {
  clock: Clock;
  ids: IdGen;
  store: DataStore;
  refs: ReferenceSequences;
}

export type DepOverrides = Partial<Pick<Deps, 'clock' | 'ids' | 'store'>>;

export function createDeps(config: Config, overrides: DepOverrides = {}): { deps: Deps; owned: { store: boolean } } {
  const clock = overrides.clock ?? systemClock;
  const ids = overrides.ids ?? randomIdGen;
  const store = overrides.store ?? createDataStore(config, clock, ids);
  return { deps: { clock, ids, store, refs: new ReferenceSequences(store, clock) }, owned: { store: !overrides.store } };
}
