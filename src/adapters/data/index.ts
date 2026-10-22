import type { Config } from '../../config/env.ts';
import type { Clock } from '../../ports/clock.ts';
import type { IdGen } from '../../ports/idgen.ts';
import type { DataStore } from '../../ports/repository.ts';
import { FileStore } from './file/file-store.ts';
import { MemoryEngine } from './memory/engine.ts';

export function createDataStore(config: Pick<Config, 'DATA_ADAPTER' | 'DATA_DIR'> & Partial<Pick<Config,'SYNTHETIC_ARRIVAL'>>, clock: Clock, ids: IdGen): DataStore {
  switch (config.DATA_ADAPTER) {
    case 'memory':
      return new MemoryEngine(clock, ids);
    case 'file':
      return FileStore.open(config.DATA_DIR, clock, ids,config.SYNTHETIC_ARRIVAL??false);
  }
}

