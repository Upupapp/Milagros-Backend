import type { Config } from '../../config/env.ts';
import type { StorageProvider } from '../../ports/storage.ts';
import { LocalDiskStorage } from './local-disk.ts';
import { MemoryStorage } from './memory.ts';
import { S3Storage } from './s3.ts';

export function createStorage(config: Config, now: () => Date = () => new Date()): StorageProvider {
  switch (config.STORAGE) {
    case 'memory':
      return new MemoryStorage(now);
    case 's3':
      return new S3Storage({
        bucket: config.S3_BUCKET!,
        region: config.S3_REGION,
        endpoint: config.S3_ENDPOINT,
        forcePathStyle: config.S3_FORCE_PATH_STYLE,
        prefix: config.S3_PREFIX,
        accessKeyId: config.S3_ACCESS_KEY_ID,
        secretAccessKey: config.S3_SECRET_ACCESS_KEY,
        serverSideEncryption: config.S3_SSE,
      });
    case 'local':
      return new LocalDiskStorage(config.UPLOADS_DIR);
  }
}
export { LocalDiskStorage, MemoryStorage, S3Storage };
