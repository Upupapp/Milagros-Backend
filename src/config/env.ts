import { definedOnly } from '../lib/objects.ts';
import { createPrivateKey } from 'node:crypto';
import { existsSync } from 'node:fs';
import { z } from 'zod';
import { DEFAULT_REFERENCE_FORMATS, validateReferenceFormat } from '../modules/reference/sequences.ts';

/**
 * Keys the server signs or encrypts with. Outside production an unset one is generated (file adapter: once, into
 * DATA_DIR; otherwise per process). With NODE_ENV=production each must be set: a generated key would be lost with the
 * container, and wallet numbers, signed links, webhooks and ID QR codes would stop verifying. AUTH_MOCK_SECRET is not
 * here because mock auth is refused in production.
 */
export const PRODUCTION_KEYS = ['FILES_URL_SECRET', 'WALLET_ENC_KEY', 'PAYMENTS_WEBHOOK_SECRET', 'ID_SIGNING_KEY'] as const;
const PRODUCTION_SYMMETRIC_KEYS = ['FILES_URL_SECRET', 'WALLET_ENC_KEY', 'PAYMENTS_WEBHOOK_SECRET'] as const;

/**
 * The floor for a symmetric production key's estimated entropy (`estimatedBits`): about 128 bits, with room for one
 * repeat that random 128-bit output (32 hex characters) sometimes contains by chance.
 */
const MIN_SECRET_BITS = 120;

/** Why a symmetric secret is unfit for production, or null. Never includes the value. */
function weakSecretReason(value: string): string | null {
  if (/\s/.test(value)) return 'must not contain spaces or line breaks';
  if (/[<>]/.test(value)) return 'still holds the .env.example placeholder; generate a random value';
  if (new Set(value).size < 10) return 'is not random enough (fewer than 10 different characters); generate a random value';
  if (estimatedBits(value) < MIN_SECRET_BITS) return `is not random enough (repeated or sequential parts, or too short for about 128 bits); generate a random value (docs/production.md)`;
  return null;
}

/**
 * A rough, conservative estimate of a secret's entropy in bits: the number of tokens times log2 of its alphabet. The
 * value is read left to right; a stretch of 4 or more characters that repeats one character or steps by one
 * (`aaaa`, `abcd`, `4321`) is one token, a stretch of 4 or more that already appeared earlier (`key-...key-`) is one
 * token, and any other character is one token. The alphabet is 16 for hex, otherwise the size of the character classes
 * the value uses (26 lower-case, 26 upper-case, 10 digits, 33 other printable). Random output of the documented
 * generators (32+ random bytes as base64, base64url or hex) is far above the floor; a word or a pattern typed by hand
 * is not.
 */
function estimatedBits(value: string): number {
  const codes = [...value].map((ch) => ch.codePointAt(0)!);
  const chars = [...value];
  let tokens = 0;
  for (let i = 0; i < codes.length; ) {
    const step = (codes[i + 1] ?? NaN) - codes[i]!;
    let run = 1;
    if (Math.abs(step) <= 1) while (i + run < codes.length && codes[i + run]! - codes[i + run - 1]! === step) run++;
    if (run >= 4) {
      tokens++;
      i += run;
      continue;
    }
    let repeat = 0;
    const seen = chars.slice(0, i).join('');
    while (i + repeat < chars.length && seen.includes(chars.slice(i, i + repeat + 1).join(''))) repeat++;
    if (repeat >= 4) {
      tokens++;
      i += repeat;
      continue;
    }
    tokens++;
    i++;
  }
  const alphabet = /^[0-9a-f]+$/.test(value) || /^[0-9A-F]+$/.test(value)
    ? 16
    : (/[a-z]/.test(value) ? 26 : 0) + (/[A-Z]/.test(value) ? 26 : 0) + (/[0-9]/.test(value) ? 10 : 0) + (/[^a-zA-Z0-9]/.test(value) ? 33 : 0);
  return tokens * Math.log2(Math.max(alphabet, 2));
}

/** Why a CORS_ORIGINS entry can never match a browser's Origin header, or null. */
function originProblem(o: string): string | null {
  let u: URL;
  try {
    u = new URL(o);
  } catch {
    return 'not a URL; expected an origin like https://portal.example.org';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'must start with http:// or https://';
  if (u.origin !== o) return `must be exactly an origin (${u.origin}), with no path, query or trailing slash`;
  return null;
}

/**
 * TRUST_PROXY entries that trust every client address, like `true`: a prefix length of 0 (`0.0.0.0/0`, `::/0`) or the
 * whole IPv4-mapped range (`::ffff:0:0/96`, which proxy-addr applies to every IPv4 client).
 */
function trustsEveryone(entry: string): boolean {
  const m = /^(.+)\/(\d{1,3})$/.exec(entry);
  if (!m) return false;
  const [, addr, bits] = m as unknown as [string, string, string];
  if (Number(bits) === 0) return true;
  return Number(bits) <= 96 && /^::ffff:(0+:0+|0+\.0+\.0+\.0+)$/i.test(addr);
}

/** Whether ID_SIGNING_KEY is base64 of a PKCS#8 PEM holding an Ed25519 private key. Never echoes the value. */
function isEd25519PrivateKeyBase64(value: string): boolean {
  try {
    return createPrivateKey(Buffer.from(value, 'base64').toString('utf8')).asymmetricKeyType === 'ed25519';
  } catch {
    return false; // not a private key at all (the caller reports the setting by name)
  }
}

const refFormat = (def: string) =>
  z
    .string()
    .default(def)
    .refine((f) => validateReferenceFormat(f) === null, { message: 'reference format needs {YYYY} and one {#…#}' });

/**
 * Validated configuration. Every adapter is local in the core sprints: there is no real database,
 * auth provider, object storage, push channel or payment provider. Unknown adapter names fail fast.
 */
export const ConfigSchema = z.object({
  RECOVERY_ORIGINAL_DATA_DIR: z.string().optional(),
  RECOVERY_EXISTING_STORE: z.boolean().default(false),
  SYNTHETIC_CHECKOUT: z.enum(['true','false']).default('false').transform(v=>v==='true'),
  SYNTHETIC_ARRIVAL: z.enum(['true','false']).default('false').transform(v=>v==='true'),
  EVAC_PLANNING_SYNTHETIC: z.enum(['true','false']).default('false').transform(v=>v==='true'),
  CENTRE_REVIEW_SYNTHETIC: z.enum(['true','false']).default('false').transform(v=>v==='true'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  /**
   * v1.1.5: public origin of this API for absolute links (mock checkout_url, signed file URLs), e.g.
   * `http://192.168.1.20:3000`. Unset: taken from the request (protocol + Host header), which is the LAN address when a
   * phone calls `npm run dev:lan`. No path, no trailing slash needed.
   */
  PUBLIC_BASE_URL: z.url({ protocol: /^https?$/ }).optional().transform((u) => (u ? u.replace(/\/+$/, '') : undefined)),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /**
   * Browser origins allowed by CORS (and to embed signed file links), comma-separated. Each must be an exact origin
   * (scheme, host, optional port; no path, no trailing slash): the browser's Origin header is compared as a string, so
   * anything else never matches. `*` is refused. With NODE_ENV=production each must be https. Empty = no browser origin.
   */
  CORS_ORIGINS: z
    .string()
    .default('http://localhost:4200')
    .transform((s) => s.split(',').map((o) => o.trim()).filter(Boolean))
    .superRefine((origins, ctx) => {
      for (const o of origins) {
        const why = o.includes('*') ? 'a wildcard (*) is not allowed, also not in a host name; list each portal origin' : originProblem(o);
        if (why) ctx.addIssue({ code: 'custom', message: `${JSON.stringify(o)}: ${why}` });
      }
    }),
  DATA_ADAPTER: z.enum(['memory', 'file', 'postgres']).default('file'),
  DATA_DIR: z.string().min(1).default('./data'),
  /** Postgres (DATA_ADAPTER=postgres): connection URL, e.g. postgres://user:pass@host:5432/db. Keep it in the host's secrets. */
  DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//).optional(),
  /** Schema that holds the collection tables (created if missing). */
  DATABASE_SCHEMA: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/).default('milagros'),
  /** Connections per API instance. */
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  /**
   * Who owns the Postgres schema. `check`: the numbered migrations (`npm run db:migrate`); the server refuses to start
   * on an unmigrated or drifted schema and never runs DDL. `apply`: the same, but applies pending migrations at start.
   * `off`: tables are created on first write (local development and tests). Default: `check` with
   * NODE_ENV=production (where `off` is refused), `off` otherwise.
   */
  DATABASE_MIGRATIONS: z.enum(['check', 'apply', 'off']).optional(),
  /** `mock` = local demo identities + HS256 tokens. `none` = every token is rejected (no dev routes). Firebase comes later (L2). */
  AUTH_PROVIDER: z.enum(['mock', 'none', 'firebase']).default('mock'),
  FIREBASE_CITIZEN_ONBOARDING: z.enum(['true', 'false']).default('false').transform(v => v === 'true'),
  FIREBASE_ONBOARDING_EMAIL_ALLOWLIST: z.string().default(''),
  FIREBASE_PROJECT_ID: z.string().regex(/^[a-z][a-z0-9-]+$/).optional(),
  FIREBASE_WEB_API_KEY: z.string().min(1).optional(),
  FIREBASE_USER_MAPPING_COLLECTION: z.string().regex(/^[A-Za-z0-9_-]+$/).default('milagros_user_mappings'),
  /** HS256 secret for mock tokens (≥32 chars). Unset: generated once into DATA_DIR/.secrets.json (file) or per process (memory). */
  AUTH_MOCK_SECRET: z.string().min(32).optional(),
  /** Load the demo citizens and staff on boot (mock auth only). Default: on in development, off otherwise. */
  SEED_DEMO_ON_BOOT: z.enum(['true', 'false']).optional().transform((v) => (v === undefined ? undefined : v === 'true')),
  /** With the demo users: also seed the mobile app's demo requests for Perlita (decision 8). */
  /** Output PDFs carry a SAMPLE watermark until the LGU approves its seal and signatory (Paul / LGU decision). */
  OUTPUT_SEAL_APPROVED: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  /** Payments (Sprint 17): true settles GCash/Maya at filing, as the app does today; false = checkout + webhook. Onsite always waits for staff to record it at the counter (v1.1.5 fix; it was settled at filing too). */
  PAYMENT_CONFIRM_ON_SUBMIT: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  /** Minutes a GCash/Maya checkout stays open. */
  PAYMENT_CHECKOUT_MINUTES: z.coerce.number().int().min(5).max(1440).default(30),
  /** Signing secret of the mock gateway's webhooks (generated and kept in DATA_DIR when unset). */
  PAYMENTS_WEBHOOK_SECRET: z.string().min(32).optional(),
  /** Resident ID (Sprint 19): years a first ID is valid (reissue picks 1, 3 or 5). */
  RESIDENT_ID_YEARS: z.coerce.number().int().refine((n) => [1, 3, 5].includes(n), 'RESIDENT_ID_YEARS must be 1, 3 or 5').default(3),
  /** Ed25519 private key for the ID QR (base64 of a PKCS#8 PEM). Unset: generated into DATA_DIR (file) or per process. */
  ID_SIGNING_KEY: z.string().min(40).optional(),
  /** The app keeps its "DEMO ONLY" QR notice until the LGU approves the signed QR (LGU / Paul decision). */
  ID_QR_APPROVED: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  /** Wallet ID numbers are sealed with AES-256-GCM under this secret (≥32 chars). Unset: generated into DATA_DIR (file) or per process. */
  WALLET_ENC_KEY: z.string().min(32).optional(),
  SEED_DEMO_REQUESTS: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  AUTH_TOKEN_TTL_S: z.coerce.number().int().min(60).max(30 * 86400).default(12 * 3600),
  /** v1.1: lifetime of a mock refresh token (sliding: each refresh issues a new one). */
  AUTH_REFRESH_TTL_S: z.coerce.number().int().min(300).max(365 * 86400).default(30 * 86400),
  /** `local` = files on disk under UPLOADS_DIR. `memory` = in-process (tests). `s3` = a private bucket over the S3 API. */
  STORAGE: z.enum(['local', 'memory', 's3']).default('local'),
  UPLOADS_DIR: z.string().min(1).default('./uploads'),
  /** STORAGE=s3: the private bucket. Works with AWS S3, Google Cloud Storage (HMAC keys), R2, Spaces and other S3-compatible stores. */
  S3_BUCKET: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/).optional(),
  S3_REGION: z.string().min(1).default('us-east-1'),
  /** Non-AWS stores: their S3 endpoint, e.g. https://storage.googleapis.com. Unset for AWS. */
  S3_ENDPOINT: z.url().optional(),
  S3_FORCE_PATH_STYLE: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  /** Key prefix inside the bucket (e.g. `uploads/`), so one bucket can also hold backups. */
  S3_PREFIX: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9/_-]*$/).optional(),
  /** Static keys. Leave both unset to use the host's own identity (AWS_* env, instance or workload identity). */
  S3_ACCESS_KEY_ID: z.string().min(1).optional(),
  S3_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  /** Server-side encryption to request on every upload, where the store supports it. */
  S3_SSE: z.enum(['AES256', 'aws:kms']).optional(),
  /** HMAC key for signed file URLs (≥32 chars). Unset: generated once into DATA_DIR/.files-secret (file) or per process. */
  FILES_URL_SECRET: z.string().min(32).optional(),
  /** Lifetime of a signed file URL. */
  FILES_URL_TTL_S: z.coerce.number().int().min(10).max(86400).default(300),
  /** v1.1.4: allowed deviation from a purpose's aspect ratio (banner 16:9, poster 3:4, welcome_screen 9:19.5), as a fraction: 0.03 = ±3%. */
  IMAGE_ASPECT_TOLERANCE: z.coerce.number().min(0).max(0.5).default(0.03),
  /** Uploads never attached to a record are removed after this many hours (orphan cleanup). */
  FILES_ORPHAN_HOURS: z.coerce.number().int().min(1).max(24 * 90).default(24),
  /** `mock` records each push; `fcm` sends it through Firebase Cloud Messaging (needs FIREBASE_PROJECT_ID and Google credentials). */
  NOTIFY: z.enum(['mock', 'fcm']).default('mock'),
  PAYMENTS: z.enum(['mock']).default('mock'),
  /** Reference number formats (Aryhan, 4 Oct 2026: config-driven; PAY-YYYY-#### for now). */
  REF_FORMAT_DR: refFormat(DEFAULT_REFERENCE_FORMATS.DR),
  REF_FORMAT_AR: refFormat(DEFAULT_REFERENCE_FORMATS.AR),
  REF_FORMAT_IR: refFormat(DEFAULT_REFERENCE_FORMATS.IR),
  REF_FORMAT_PAY: refFormat(DEFAULT_REFERENCE_FORMATS.PAY),
  REF_FORMAT_RESIDENT: refFormat(DEFAULT_REFERENCE_FORMATS['MM-RES']),
  /** Mock phone OTP: the code every challenge accepts (also logged). Mock auth only. */
  AUTH_MOCK_OTP_CODE: z.string().regex(/^\d{6}$/).default('123456'),
  /** Days a release claim code stays valid after Mark to Release (decision 1); staff can reissue it. */
  CLAIM_CODE_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  /**
   * Whether this instance runs the background loop (outbox events and jobs: pushes, reminders, sweeps). Each job is
   * claimed before it runs, so several instances with `on` never run the same job twice; `off` keeps background work
   * off an instance anyway (its work waits in the database for an instance that has it `on`).
   */
  BACKGROUND_WORKER: z.enum(['on', 'off']).default('on'),
  /**
   * On SIGTERM/SIGINT the server stops accepting connections, finishes in-flight requests and the running job, then
   * closes the database pool. If that takes longer than this, it exits with code 1 anyway. Keep it below the
   * orchestrator's grace period before SIGKILL (Docker's default stop timeout is 10 s).
   */
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1000).max(600_000).default(8000),
  /**
   * Behind a reverse proxy or load balancer, which hops to trust for the client IP (X-Forwarded-For): `false` (default,
   * direct exposure), a hop count such as `1`, or a comma-separated list of proxy IPs/CIDRs. Without it, every request
   * looks like it comes from the proxy, and per-IP limits (sign-in) would throttle all residents together.
   */
  TRUST_PROXY: z
    .string()
    .default('false')
    .refine((v) => /^(true|false|\d{1,2})$/.test(v) || v.split(',').every((p) => /^[0-9a-fA-F:.]+(\/\d{1,3})?$/.test(p.trim())), 'TRUST_PROXY must be true, false, a hop count, or proxy IPs/CIDRs')
    .transform((v): boolean | number | string[] => (v === 'true' ? true : v === 'false' ? false : /^\d+$/.test(v) ? Number(v) : v.split(',').map((p) => p.trim()))),
  /** Rate limits (Sprint 28): per client (user, else IP) per minute, by route class. Unset RATE_LIMIT: on, except NODE_ENV=test. */
  RATE_LIMIT: z.enum(['on', 'off']).optional(),
  /** Auth routes: per identifier (normalised email/mobile, OTP challenge, refresh token, push token) per minute. */
  RATE_LIMIT_AUTH_PER_MIN: z.coerce.number().int().min(1).max(10000).default(10),
  /** v1.1: auth routes, per IP per minute across all identifiers (shared barangay Wi-Fi), the ceiling against spraying. */
  RATE_LIMIT_AUTH_IP_PER_MIN: z.coerce.number().int().min(1).max(100000).default(120),
  RATE_LIMIT_UPLOAD_PER_MIN: z.coerce.number().int().min(1).max(10000).default(30),
  RATE_LIMIT_WRITE_PER_MIN: z.coerce.number().int().min(1).max(100000).default(120),
  RATE_LIMIT_READ_PER_MIN: z.coerce.number().int().min(1).max(100000).default(600),
}).superRefine((c, ctx) => {
  // Mock auth is not security: it must never run in production (plan §5 risk). Firebase is staging-only (below), so no
  // provider signs anyone in under NODE_ENV=production until the owner approves one.
  if (c.NODE_ENV === 'production' && c.AUTH_PROVIDER === 'mock') {
    ctx.addIssue({ code: 'custom', path: ['AUTH_PROVIDER'], message: 'mock auth is not allowed with NODE_ENV=production' });
  }
  if (c.FIREBASE_CITIZEN_ONBOARDING) {
    const emails = c.FIREBASE_ONBOARDING_EMAIL_ALLOWLIST.split(',').map(v => v.trim().toLowerCase()).filter(Boolean);
    if (!emails.length || emails.some(v => !z.email().safeParse(v).success || v.includes('*'))) ctx.addIssue({ code: 'custom', path: ['FIREBASE_ONBOARDING_EMAIL_ALLOWLIST'], message: 'Finite exact synthetic test email allowlist required for staging onboarding' });
  }
  if (c.AUTH_PROVIDER === 'firebase') {
    if (!c.FIREBASE_PROJECT_ID || !c.FIREBASE_WEB_API_KEY) ctx.addIssue({ code: 'custom', path: ['FIREBASE_PROJECT_ID'], message: 'Firebase project and public app API key are required' });
    if (c.SEED_DEMO_ON_BOOT || c.NODE_ENV === 'production') ctx.addIssue({ code: 'custom', path: ['AUTH_PROVIDER'], message: 'Firebase candidate is staging-only; demo seeding and production are not qualified' });
  }
  if (c.DATA_ADAPTER === 'postgres') {
    if (!c.DATABASE_URL) ctx.addIssue({ code: 'custom', path: ['DATABASE_URL'], message: 'DATA_ADAPTER=postgres needs DATABASE_URL' });
    // Without the file adapter there is no DATA_DIR to keep generated keys in, so they would change on every restart:
    // wallet ID numbers could no longer be decrypted, and signed links, sessions and ID QR codes would stop verifying.
    for (const key of ['WALLET_ENC_KEY', 'FILES_URL_SECRET', 'ID_SIGNING_KEY', 'PAYMENTS_WEBHOOK_SECRET'] as const) {
      if (!c[key]) ctx.addIssue({ code: 'custom', path: [key], message: `DATA_ADAPTER=postgres needs ${key} set (it cannot be generated per restart)` });
    }
    if (c.AUTH_PROVIDER === 'mock' && !c.AUTH_MOCK_SECRET) ctx.addIssue({ code: 'custom', path: ['AUTH_MOCK_SECRET'], message: 'DATA_ADAPTER=postgres with mock auth needs AUTH_MOCK_SECRET set' });
    if (c.NODE_ENV === 'production' && c.DATABASE_MIGRATIONS === 'off') ctx.addIssue({ code: 'custom', path: ['DATABASE_MIGRATIONS'], message: 'NODE_ENV=production needs migrated schemas: DATABASE_MIGRATIONS=check (default) or apply' });
  }
  if (c.STORAGE === 's3') {
    if (!c.S3_BUCKET) ctx.addIssue({ code: 'custom', path: ['S3_BUCKET'], message: 'STORAGE=s3 needs S3_BUCKET' });
    if (!c.S3_ACCESS_KEY_ID !== !c.S3_SECRET_ACCESS_KEY) ctx.addIssue({ code: 'custom', path: ['S3_ACCESS_KEY_ID'], message: 'Set both S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY, or neither' });
  }
  if (c.NOTIFY === 'fcm' && !c.FIREBASE_PROJECT_ID) ctx.addIssue({ code: 'custom', path: ['FIREBASE_PROJECT_ID'], message: 'NOTIFY=fcm needs the Firebase project id' });
  if (c.ID_SIGNING_KEY && !isEd25519PrivateKeyBase64(c.ID_SIGNING_KEY)) {
    ctx.addIssue({ code: 'custom', path: ['ID_SIGNING_KEY'], message: 'ID_SIGNING_KEY must be base64 of an Ed25519 private key in PKCS#8 PEM (docs/production.md shows how to generate one)' });
  }
  if (c.NODE_ENV === 'production') {
    // Trusting every hop lets any client choose its own IP (X-Forwarded-For), which defeats per-IP limits.
    if (c.TRUST_PROXY === true) ctx.addIssue({ code: 'custom', path: ['TRUST_PROXY'], message: 'TRUST_PROXY=true trusts every hop, so any client could set its own IP; with NODE_ENV=production set the hop count (e.g. 1) or the proxy IPs/CIDRs' });
    // A catch-all CIDR trusts every address just like `true`, also inside a list.
    for (const entry of Array.isArray(c.TRUST_PROXY) ? c.TRUST_PROXY : []) {
      if (trustsEveryone(entry)) ctx.addIssue({ code: 'custom', path: ['TRUST_PROXY'], message: `${entry} trusts every address, so any client could set its own IP; with NODE_ENV=production list only the proxies' IPs/CIDRs or set the hop count` });
    }
    for (const o of c.CORS_ORIGINS) {
      if (o.startsWith('http://')) ctx.addIssue({ code: 'custom', path: ['CORS_ORIGINS'], message: `${JSON.stringify(o)}: NODE_ENV=production needs https origins` });
    }
    // No silent dev fallback: every signing and encryption key comes from the environment (docs/production.md).
    for (const key of PRODUCTION_KEYS) {
      if (!c[key]) ctx.addIssue({ code: 'custom', path: [key], message: `NODE_ENV=production needs ${key} set; generated keys are for development only` });
    }
    const seen = new Map<string, string>();
    for (const key of PRODUCTION_SYMMETRIC_KEYS) {
      const value = c[key];
      if (!value) continue;
      const weak = weakSecretReason(value);
      if (weak) ctx.addIssue({ code: 'custom', path: [key], message: `${key} ${weak}` });
      const same = seen.get(value);
      if (same) ctx.addIssue({ code: 'custom', path: [key], message: `${key} must differ from ${same}; use a separate random value per key` });
      else seen.set(value, key);
    }
  }
});

export type Config = z.output<typeof ConfigSchema>;
export type ConfigInput = Partial<Record<keyof z.input<typeof ConfigSchema>, string | number | undefined>>;

export class ConfigError extends Error {
  constructor(public readonly issues: z.core.$ZodIssue[]) {
    super('Invalid configuration: ' + issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    this.name = 'ConfigError';
  }
}

/** Parses a raw env-like object. Pure: used by tests with explicit overrides. */
export function parseConfig(raw: ConfigInput | NodeJS.ProcessEnv): Config {
  const result = ConfigSchema.safeParse(raw);
  if (!result.success) throw new ConfigError(result.error.issues);
  return result.data;
}

/** Loads `.env.local` (if present, never committed) into process.env, then validates. */
export function loadConfig(overrides: ConfigInput = {}): Config {
  const file = process.env.ENV_FILE ?? '.env.local';
  if (existsSync(file)) process.loadEnvFile(file);
  return parseConfig({ ...process.env, ...definedOnly(overrides) });
}
