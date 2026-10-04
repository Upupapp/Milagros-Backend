import type { Config } from '../../config/env.ts';
import type { StorageProvider } from '../../ports/storage.ts';
import { LocalDiskStorage } from './local-disk.ts';
import { MemoryStorage } from './memory.ts';

export function createStorage(config: Config, now: () => Date = () => new Date()): StorageProvider {
  return config.STORAGE === 'memory' ? new MemoryStorage(now) : new LocalDiskStorage(config.UPLOADS_DIR);
}
export { LocalDiskStorage, MemoryStorage };
