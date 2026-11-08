import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalDiskStorage } from '../../src/adapters/storage/local-disk.ts';
import { MemoryStorage } from '../../src/adapters/storage/memory.ts';
import { S3Storage } from '../../src/adapters/storage/s3.ts';
import { storageContract } from './storage.contract.ts';

storageContract('memory', async () => ({ storage: new MemoryStorage() }));
storageContract('local disk', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'milagros-storage-'));
  return { storage: new LocalDiskStorage(dir), close: async () => rmSync(dir, { recursive: true, force: true }) };
});

/**
 * Against a real S3 API when MILAGROS_S3_TEST_ENDPOINT is set (with MILAGROS_S3_TEST_BUCKET, _ACCESS_KEY_ID,
 * _SECRET_ACCESS_KEY; a local S3-compatible test server is enough). Each run uses its own prefix, so the bucket's
 * other objects are never listed or touched. Skipped otherwise.
 */
const s3 = process.env['MILAGROS_S3_TEST_ENDPOINT'];
if (s3) {
  storageContract('s3', async () => {
    const storage = new S3Storage({
      bucket: process.env['MILAGROS_S3_TEST_BUCKET'] ?? 'milagros-test',
      region: 'us-east-1',
      endpoint: s3,
      forcePathStyle: true,
      prefix: `contract-${Date.now()}-${Math.random().toString(36).slice(2, 8)}/`,
      accessKeyId: process.env['MILAGROS_S3_TEST_ACCESS_KEY_ID'] ?? 'S3RVER',
      secretAccessKey: process.env['MILAGROS_S3_TEST_SECRET_ACCESS_KEY'] ?? 'S3RVER',
    });
    return { storage, close: async () => storage.close() };
  });
}
