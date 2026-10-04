import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalDiskStorage } from '../../src/adapters/storage/local-disk.ts';
import { MemoryStorage } from '../../src/adapters/storage/memory.ts';
import { storageContract } from './storage.contract.ts';

storageContract('memory', async () => ({ storage: new MemoryStorage() }));
storageContract('local disk', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'milagros-storage-'));
  return { storage: new LocalDiskStorage(dir), close: async () => rmSync(dir, { recursive: true, force: true }) };
});
