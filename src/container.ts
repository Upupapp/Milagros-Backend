import { createAuthProvider } from './adapters/auth/index.ts';
import { createDataStore } from './adapters/data/index.ts';
import { createStorage } from './adapters/storage/index.ts';
import { localSecret } from './lib/local-secret.ts';
import type { StorageProvider } from './ports/storage.ts';
import type { Config } from './config/env.ts';
import { ReferenceSequences } from './modules/reference/sequences.ts';
import type { AuthProvider } from './ports/auth.ts';
import { systemClock, type Clock } from './ports/clock.ts';
import { randomIdGen, type IdGen } from './ports/idgen.ts';
import type { DataStore } from './ports/repository.ts';

/** Everything routes depend on, as ports. Real adapters (Postgres, Firebase, …) are swapped in here later. */
export interface Deps {
  clock: Clock;
  ids: IdGen;
  store: DataStore;
  refs: ReferenceSequences;
  auth: AuthProvider;
  storage: StorageProvider;
  /** Signing keys held by the server (never sent to clients). */
  secrets: { filesUrl: string };
}

export type DepOverrides = Partial<Pick<Deps, 'clock' | 'ids' | 'store' | 'auth' | 'storage'>>;

export interface DepHooks {
  onOtp?: (phone: string, code: string) => void;
}

export function createDeps(config: Config, overrides: DepOverrides = {}, hooks: DepHooks = {}): { deps: Deps; owned: { store: boolean } } {
  const clock = overrides.clock ?? systemClock;
  const ids = overrides.ids ?? randomIdGen;
  const store = overrides.store ?? createDataStore(config, clock, ids);
  const auth = overrides.auth ?? createAuthProvider(config, store, clock, ids, hooks.onOtp);
  const storage = overrides.storage ?? createStorage(config, () => clock.now());
  const secrets = { filesUrl: localSecret(config, config.FILES_URL_SECRET, '.files-secret') };
  return {
    deps: { clock, ids, store, refs: new ReferenceSequences(store, clock, referenceFormats(config)), auth, storage, secrets },
    owned: { store: !overrides.store },
  };
}

export function referenceFormats(config: Config) {
  return { DR: config.REF_FORMAT_DR, AR: config.REF_FORMAT_AR, IR: config.REF_FORMAT_IR, PAY: config.REF_FORMAT_PAY, 'MM-RES': config.REF_FORMAT_RESIDENT };
}
