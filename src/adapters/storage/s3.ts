import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
  type ServerSideEncryption,
} from '@aws-sdk/client-s3';
import { STORAGE_KEY, StorageUnavailableError, assertKey, type StorageProvider, type StoredObject } from '../../ports/storage.ts';

/**
 * Connection and inactivity timeouts and the number of attempts, so a storage outage becomes a 503 within a bounded
 * time instead of a request that hangs. `requestTimeout` is socket inactivity, not a total: a large object that keeps
 * moving is never cut off. A service that accepts connections but never answers fails an operation after at most
 * S3_MAX_ATTEMPTS x (S3_CONNECT_TIMEOUT_MS + S3_REQUEST_TIMEOUT_MS), 20 s plus the SDK's short retry delay. Object
 * storage is never called inside a database unit of work (src/lib/unit-objects.ts), so this bound does not hold the
 * Postgres write lock; it is still kept well below the store's lock_timeout (30 s) and
 * idle_in_transaction_session_timeout (60 s).
 */
const S3_CONNECT_TIMEOUT_MS = 3_000;
const S3_REQUEST_TIMEOUT_MS = 7_000;
const S3_MAX_ATTEMPTS = 2;

/** Content-Type stored with each object, from the server-generated key's extension (the bytes were sniffed at upload). */
const CONTENT_TYPES: Record<string, string> = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  zip: 'application/zip',
  csv: 'text/csv; charset=utf-8',
};

/**
 * Object storage over the S3 API (STORAGE=s3). One adapter covers AWS S3, Google Cloud Storage (XML API with HMAC
 * keys, endpoint https://storage.googleapis.com), Cloudflare R2, DigitalOcean Spaces, Wasabi and self-hosted
 * S3-compatible servers, so it fits whatever the LGU hosts on.
 *
 * The bucket stays private: residents and staff never get bucket URLs. The files module streams objects through the
 * API and its own short-lived signed links, exactly as with local disk (docs/production.md weighs presigned bucket URLs).
 * Keys are the server-generated `YYYY/MM/<uuid>.<ext>` keys (assertKey), stored under an optional prefix, with no ACL
 * (the bucket's own policy keeps them private) and a Content-Type from the extension. Any failure other than a missing
 * object becomes StorageUnavailableError (503 STORAGE_UNAVAILABLE), with the SDK error as its cause.
 */
export interface S3StorageOptions {
  bucket: string;
  /** e.g. `ap-southeast-1`; S3-compatible services that ignore regions accept `auto` or `us-east-1`. */
  region: string;
  /** Non-AWS services: their S3 endpoint. Unset for AWS S3. */
  endpoint?: string;
  /** Path-style URLs (`endpoint/bucket/key`), needed by most self-hosted servers. */
  forcePathStyle?: boolean;
  /** Key prefix inside the bucket, e.g. `uploads/` (so one bucket can hold other things). */
  prefix?: string;
  /** Static credentials. Unset: the SDK's default chain (instance/workload identity, AWS_* env, shared config). */
  accessKeyId?: string;
  secretAccessKey?: string;
  /** Server-side encryption to request on every put (`AES256` or `aws:kms`), if the service supports it. */
  serverSideEncryption?: ServerSideEncryption;
  /** Overrides S3_CONNECT_TIMEOUT_MS / S3_REQUEST_TIMEOUT_MS / S3_MAX_ATTEMPTS (tests). */
  timeouts?: { connectMs: number; requestMs: number; maxAttempts?: number };
}

export class S3Storage implements StorageProvider {
  readonly kind = 's3' as const;
  private readonly client: S3Client;
  private readonly prefix: string;

  constructor(
    private readonly options: S3StorageOptions,
    client?: S3Client,
  ) {
    this.prefix = normalisePrefix(options.prefix);
    const config: S3ClientConfig = {
      region: options.region,
      ...(options.endpoint ? { endpoint: options.endpoint } : {}),
      ...(options.forcePathStyle ? { forcePathStyle: true } : {}),
      ...(options.accessKeyId && options.secretAccessKey
        ? { credentials: { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey } }
        : {}),
      maxAttempts: options.timeouts?.maxAttempts ?? S3_MAX_ATTEMPTS,
      // throwOnRequestTimeout: without it this SDK only logs a warning and the request keeps waiting.
      requestHandler: {
        connectionTimeout: options.timeouts?.connectMs ?? S3_CONNECT_TIMEOUT_MS,
        requestTimeout: options.timeouts?.requestMs ?? S3_REQUEST_TIMEOUT_MS,
        throwOnRequestTimeout: true,
      },
    };
    this.client = client ?? new S3Client(config);
  }

  private objectKey(key: string): string {
    assertKey(key);
    return this.prefix + key;
  }

  async put(key: string, data: Buffer): Promise<void> {
    const Key = this.objectKey(key);
    const type = CONTENT_TYPES[key.slice(key.lastIndexOf('.') + 1)];
    await this.call('put', () =>
      this.client.send(
        new PutObjectCommand({
          Bucket: this.options.bucket,
          Key,
          Body: data,
          ContentLength: data.length,
          ...(type ? { ContentType: type } : {}),
          ...(this.options.serverSideEncryption ? { ServerSideEncryption: this.options.serverSideEncryption } : {}),
        }),
      ),
    );
  }

  async get(key: string): Promise<Buffer | null> {
    const Key = this.objectKey(key);
    try {
      const res = await this.client.send(new GetObjectCommand({ Bucket: this.options.bucket, Key }));
      if (!res.Body) return Buffer.alloc(0);
      return Buffer.from(await res.Body.transformToByteArray());
    } catch (err) {
      if (isMissing(err)) return null;
      throw new StorageUnavailableError('get', { cause: err });
    }
  }

  /** Idempotent: S3 answers a delete of a missing key with success. */
  async delete(key: string): Promise<void> {
    const Key = this.objectKey(key);
    await this.call('delete', () => this.client.send(new DeleteObjectCommand({ Bucket: this.options.bucket, Key })));
  }

  /** Every object under the prefix that has a server-generated key (anything else in the bucket is ignored). */
  async list(): Promise<StoredObject[]> {
    const out: StoredObject[] = [];
    let token: string | undefined;
    do {
      const page = token;
      const res = await this.call('list', () =>
        this.client.send(
          new ListObjectsV2Command({
            Bucket: this.options.bucket,
            ...(this.prefix ? { Prefix: this.prefix } : {}),
            ...(page ? { ContinuationToken: page } : {}),
          }),
        ),
      );
      for (const o of res.Contents ?? []) {
        if (!o.Key || !o.Key.startsWith(this.prefix)) continue;
        const key = o.Key.slice(this.prefix.length);
        if (!STORAGE_KEY.test(key)) continue;
        out.push({ key, size: o.Size ?? 0, modifiedAt: o.LastModified ?? new Date(0) });
      }
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token);
    return out;
  }

  /** Releases the HTTP agent (tests, shutdown). */
  close(): void {
    this.client.destroy();
  }

  /** Runs one S3 call; any failure becomes StorageUnavailableError (keys are validated before this, so it is never the caller's input). */
  private async call<T>(operation: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      throw new StorageUnavailableError(operation, { cause: err });
    }
  }
}

function normalisePrefix(prefix: string | undefined): string {
  if (!prefix) return '';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9/_-]*$/.test(prefix) || prefix.includes('..')) throw new Error(`invalid storage prefix: ${prefix}`);
  return prefix.endsWith('/') ? prefix : `${prefix}/`;
}

function isMissing(err: unknown): boolean {
  const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === 'NoSuchKey' || e?.name === 'NotFound' || e?.Code === 'NoSuchKey' || e?.$metadata?.httpStatusCode === 404;
}
