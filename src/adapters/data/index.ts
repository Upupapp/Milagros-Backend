import type { Config } from '../../config/env.ts';
import type { Clock } from '../../ports/clock.ts';
import type { IdGen } from '../../ports/idgen.ts';
import type { DataStore } from '../../ports/repository.ts';
import { FileStore } from './file/file-store.ts';
import { MemoryEngine } from './memory/engine.ts';
import { PgStore } from './postgres/pg-store.ts';

type StoreConfig = Pick<Config, 'DATA_ADAPTER' | 'DATA_DIR'> &
  Partial<
    Pick<Config, 'NODE_ENV' | 'SYNTHETIC_ARRIVAL' | 'DATABASE_URL' | 'DATABASE_SCHEMA' | 'DATABASE_POOL_MAX' | 'DATABASE_MIGRATIONS'>
  >;

export function createDataStore(config: StoreConfig, clock: Clock, ids: IdGen): DataStore {
  switch (config.DATA_ADAPTER) {
    case 'memory':
      return new MemoryEngine(clock, ids);
    case 'file':
      return FileStore.open(config.DATA_DIR, clock, ids, config.SYNTHETIC_ARRIVAL ?? false);
    case 'postgres':
      return new PgStore(
        {
          connectionString: config.DATABASE_URL!,
          schema: config.DATABASE_SCHEMA,
          max: config.DATABASE_POOL_MAX,
          migrations: config.DATABASE_MIGRATIONS ?? (config.NODE_ENV === 'production' ? 'check' : 'off'),
        },
        clock,
        ids,
      );
  }
}
