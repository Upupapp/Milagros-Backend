import { definedOnly } from '../lib/objects.ts';
import { createPrivateKey } from 'node:crypto';
import { existsSync } from 'node:fs';
import { isIPv4, isIPv6 } from 'node:net';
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
 * repeat or run that random 128-bit output (32 hex characters) sometimes contains by chance.
 */
const MIN_SECRET_BITS = 120;

/**
 * Why a symmetric secret is unfit for production, or null. Never includes the value.
 *
 * What this catches: short values, few distinct characters, a stretch of 8 or more characters that appears twice (a
 * value made of two copies, `MilagrosMasbate2026!MilagrosMasbate2026!`), and values made mostly of repeats, runs
 * (`abcd`, `4321`, `0000`) or keyboard walks (`qwerty`, `asdf`, `7890`). What it cannot catch: a word, name or phrase
 * that does none of these (it has no dictionary). Keys must come from a generator (docs/production.md); the check only
 * stops the most common hand-made values.
 */
function weakSecretReason(value: string): string | null {
  if (/\s/.test(value)) return 'must not contain spaces or line breaks';
  if (/[<>]/.test(value)) return 'still holds the .env.example placeholder; generate a random value';
  if (new Set(value).size < 10) return 'is not random enough (fewer than 10 different characters); generate a random value';
  if (hasRepeatedStretch(value))
    return 'is not random enough (a stretch of 8 or more characters appears twice); generate a random value (docs/production.md)';
  if (estimatedBits(value) < MIN_SECRET_BITS)
    return `is not random enough (repeated, sequential or keyboard parts, or too short for about 128 bits); generate a random value (docs/production.md)`;
  return null;
}

/**
 * Whether some stretch of 8 or more characters appears twice. In the output of the documented generators (64 base64url
 * or hex characters) the chance is below one in a million (hex, the worst case: about 1,600 pairs of positions, each
 * matching with probability 16^-8).
 */
function hasRepeatedStretch(value: string): boolean {
  for (let i = 0; i + 8 <= value.length; i++) if (value.indexOf(value.slice(i, i + 8), i + 1) !== -1) return true;
  return false;
}

/** The unshifted keyboard rows (US layout), for keyboard walks such as `qwer` or `0987`. */
const KEYBOARD_ROWS = ['1234567890', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm'];
const KEY_POSITION = new Map(KEYBOARD_ROWS.flatMap((row, r) => [...row].map((ch, col) => [ch, { r, col }] as const)));

/** How many characters from `i` walk along one keyboard row in one direction, ignoring case (1 when none do). */
function keyboardWalk(chars: string[], i: number): number {
  const at = (k: number) => (k < chars.length ? KEY_POSITION.get(chars[k]!.toLowerCase()) : undefined);
  const first = at(i);
  const second = at(i + 1);
  if (!first || !second || first.r !== second.r || Math.abs(second.col - first.col) !== 1) return 1;
  const step = second.col - first.col;
  let run = 2;
  for (let prev = second, next = at(i + run); next && next.r === prev.r && next.col - prev.col === step; prev = next, next = at(i + run))
    run++;
  return run;
}

/**
 * A rough estimate of a secret's entropy in bits: the number of tokens times log2 of its alphabet. The value is read
 * left to right; a stretch of 4 or more characters that repeats one character or steps by one (`aaaa`, `abcd`,
 * `4321`) or walks along a keyboard row (`qwer`, `LKJH`, `7890`) is one token, a stretch of 4 or more that already
 * appeared earlier (`key-...key-`) is one token, and any other character is one token. The alphabet is 16 for hex,
 * otherwise the size of the character classes the value uses (26 lower-case, 26 upper-case, 10 digits, 33 other
 * printable). Random output of the documented generators (32+ random bytes as base64, base64url or hex) is far above
 * the floor. A word typed by hand is not detected as such: each of its letters counts in full, so a long enough phrase
 * passes. This is a guard against common mistakes, not proof that a value is random.
 */
function estimatedBits(value: string): number {
  const codes = [...value].map((ch) => ch.codePointAt(0)!);
  const chars = [...value];
  let tokens = 0;
  for (let i = 0; i < codes.length;) {
    const step = (codes[i + 1] ?? NaN) - codes[i]!;
    let run = 1;
    if (Math.abs(step) <= 1) while (i + run < codes.length && codes[i + run]! - codes[i + run - 1]! === step) run++;
    run = Math.max(run, keyboardWalk(chars, i));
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
  const alphabet =
    /^[0-9a-f]+$/.test(value) || /^[0-9A-F]+$/.test(value)
      ? 16
      : (/[a-z]/.test(value) ? 26 : 0) +
        (/[A-Z]/.test(value) ? 26 : 0) +
        (/[0-9]/.test(value) ? 10 : 0) +
        (/[^a-zA-Z0-9]/.test(value) ? 33 : 0);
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

/** The most proxies a production TRUST_PROXY hop count may trust; a larger count trusts addresses clients choose. */
const MAX_TRUST_PROXY_HOPS = 5;

/**
 * The widest TRUST_PROXY range production accepts, as a prefix length: /8 for IPv4 (like `10.0.0.0/8`), /8 for IPv6
 * (like the private `fd00::/8`) and /104 for IPv4-mapped IPv6 (`::ffff:10.0.0.0/104`, the same addresses as an IPv4
 * /8). Proxies sit in a small, known range; anything wider trusts addresses that clients can use.
 */
const MIN_PROXY_PREFIX = { ipv4: 8, ipv6: 8, mapped: 104 } as const;

const IPV4_SPACE = 1n << 32n;
const IPV6_SPACE = 1n << 128n;

function ipv4Value(addr: string): bigint {
  return addr.split('.').reduce((acc, part) => (acc << 8n) | BigInt(Number(part)), 0n);
}

/** An IPv6 address (any spelling `net.isIPv6` accepts, with or without a dotted IPv4 tail) as a 128-bit number. */
function ipv6Value(addr: string): bigint {
  let text = addr;
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const v4 = ipv4Value(dotted[2]!);
    text = `${dotted[1]}${(v4 >> 16n).toString(16)}:${(v4 & 0xffffn).toString(16)}`;
  }
  const [head, tail] = text.includes('::') ? (text.split('::') as [string, string]) : [text, undefined];
  const front = head ? head.split(':') : [];
  const back = tail ? tail.split(':') : [];
  const groups = tail === undefined ? front : [...front, ...Array<string>(8 - front.length - back.length).fill('0'), ...back];
  return groups.reduce((acc, group) => (acc << 16n) | BigInt(parseInt(group, 16)), 0n);
}

interface ProxyRange {
  family: 'ipv4' | 'ipv6' | 'mapped';
  prefix: number;
  start: bigint;
  size: bigint;
}

/**
 * One TRUST_PROXY address or CIDR, parsed (null when it is not one). proxy-addr reads an IPv4-mapped IPv6 client as
 * IPv4 and lets an IPv4-mapped range of /96 or longer match IPv4 clients, so such a range is returned in IPv4 terms.
 */
function proxyRange(entry: string): ProxyRange | null {
  const m = /^([^/]+)(?:\/(\d{1,3}))?$/.exec(entry);
  if (!m) return null;
  const addr = m[1]!;
  if (isIPv4(addr)) {
    const prefix = m[2] === undefined ? 32 : Number(m[2]);
    if (prefix > 32) return null;
    const size = 1n << BigInt(32 - prefix);
    return { family: 'ipv4', prefix, start: ipv4Value(addr) - (ipv4Value(addr) % size), size };
  }
  if (!isIPv6(addr) || addr.includes('%')) return null; // no zone ids (fe80::1%eth0), which the old check refused too
  const prefix = m[2] === undefined ? 128 : Number(m[2]);
  if (prefix > 128) return null;
  const value = ipv6Value(addr);
  const size = 1n << BigInt(128 - prefix);
  if (value >> 32n === 0xffffn) {
    // IPv4-mapped (::ffff:a.b.c.d, however it is written). Below /96 it matches no client, and is refused as too broad.
    if (prefix < 96) return { family: 'mapped', prefix, start: 0n, size: 0n };
    const v4 = value & 0xffffffffn;
    return { family: 'mapped', prefix, start: v4 - (v4 % size), size };
  }
  return { family: 'ipv6', prefix, start: value - (value % size), size };
}

/** Whether the ranges together cover the whole space [0, space). */
function coversAll(ranges: ProxyRange[], space: bigint): boolean {
  let covered = 0n;
  for (const r of [...ranges].sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0))) {
    if (r.start > covered) return false;
    if (r.start + r.size > covered) covered = r.start + r.size;
  }
  return covered >= space;
}

/**
 * Why a production TRUST_PROXY list trusts too much, one message per problem. Addresses are parsed (any IPv6
 * spelling, IPv4-mapped included), never matched as text. A range wider than `MIN_PROXY_PREFIX` is refused (catch-alls
 * such as `0.0.0.0/0`, `::/0` and `::ffff:0:0/96` included), and so are ranges that together cover every IPv4 or every
 * IPv6 address (`0.0.0.0/1,128.0.0.0/1`, or 256 /8s).
 */
function proxyListProblems(entries: string[]): string[] {
  const problems: string[] = [];
  const v4: ProxyRange[] = [];
  const v6: ProxyRange[] = [];
  const advice = "so a client could set its own IP; list only the proxies' IPs/CIDRs or set the hop count";
  for (const entry of entries) {
    const range = proxyRange(entry);
    if (!range) continue; // the schema already refuses it in every environment
    if (range.prefix < MIN_PROXY_PREFIX[range.family]) {
      problems.push(
        `${entry} trusts every address or too many of them (production accepts ranges up to /8 for IPv4 and IPv6, /104 for IPv4-mapped IPv6), ${advice}`,
      );
      continue;
    }
    (range.family === 'ipv6' ? v6 : v4).push(range);
  }
  if (coversAll(v4, IPV4_SPACE)) problems.push(`these ranges together trust every IPv4 address, ${advice}`);
  if (coversAll(v6, IPV6_SPACE)) problems.push(`these ranges together trust every IPv6 address, ${advice}`);
  return problems;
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
export const ConfigSchema = z
  .object({
    RECOVERY_ORIGINAL_DATA_DIR: z.string().optional(),
    RECOVERY_EXISTING_STORE: z.boolean().default(false),
    SYNTHETIC_CHECKOUT: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    SYNTHETIC_ARRIVAL: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    EVAC_PLANNING_SYNTHETIC: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    CENTRE_REVIEW_SYNTHETIC: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    HOST: z.string().min(1).default('127.0.0.1'),
    PORT: z.coerce.number().int().min(0).max(65535).default(3000),
    /**
     * v1.1.5: public origin of this API for absolute links (mock checkout_url, signed file URLs), e.g.
     * `http://192.168.1.20:3000`. Unset: taken from the request (protocol + Host header), which is the LAN address when a
     * phone calls `npm run dev:lan`. No path, no trailing slash needed.
     */
    PUBLIC_BASE_URL: z
      .url({ protocol: /^https?$/ })
      .optional()
      .transform((u) => (u ? u.replace(/\/+$/, '') : undefined)),
    /** Where staff open the admin portal: the address in the email that lets a new staff member choose a password (26 Dec 2026). */
    PORTAL_URL: z
      .url({ protocol: /^https?$/ })
      .optional()
      .transform((u) => (u ? u.replace(/\/+$/, '') : undefined)),
    /**
     * `on`: this server may set a new password at Firebase for somebody who forgot theirs, and for new staff. The server's
     * Google identity then needs `firebaseauth.users.update` (role Firebase Authentication Admin). `off` (default): the app
     * and the portal don't offer it. The mock provider always can.
     */
    FIREBASE_PASSWORD_RESET: z.enum(['off', 'on']).default('off'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    /**
     * Browser origins allowed by CORS (and to embed signed file links), comma-separated. Each must be an exact origin
     * (scheme, host, optional port; no path, no trailing slash): the browser's Origin header is compared as a string, so
     * anything else never matches. `*` is refused. With NODE_ENV=production each must be https. Empty = no browser origin.
     */
    CORS_ORIGINS: z
      .string()
      .default('http://localhost:4200')
      .transform((s) =>
        s
          .split(',')
          .map((o) => o.trim())
          .filter(Boolean),
      )
      .superRefine((origins, ctx) => {
        for (const o of origins) {
          const why = o.includes('*')
            ? 'a wildcard (*) is not allowed, also not in a host name; list each portal origin'
            : originProblem(o);
          if (why) ctx.addIssue({ code: 'custom', message: `${JSON.stringify(o)}: ${why}` });
        }
      }),
    DATA_ADAPTER: z.enum(['memory', 'file', 'postgres']).default('file'),
    DATA_DIR: z.string().min(1).default('./data'),
    /** Postgres (DATA_ADAPTER=postgres): connection URL, e.g. postgres://user:pass@host:5432/db. Keep it in the host's secrets. */
    DATABASE_URL: z
      .string()
      .regex(/^postgres(ql)?:\/\//)
      .optional(),
    /** Schema that holds the collection tables (created if missing). */
    DATABASE_SCHEMA: z
      .string()
      .regex(/^[a-z_][a-z0-9_]{0,62}$/)
      .default('milagros'),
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
    /**
     * `shown` (default): overview replies carry `test_data: true` outside production, so the portal shows a "Test data"
     * badge. `hidden`: a demo staging server sends `test_data: false` and no reasons (owner, 20 Nov 2026: no "test data"
     * labels on the deployed demo). Refused with NODE_ENV=production. `test_payments_only` is not affected.
     */
    TEST_DATA_LABELS: z.enum(['shown', 'hidden']).default('shown'),
    FIREBASE_CITIZEN_ONBOARDING: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    FIREBASE_ONBOARDING_EMAIL_ALLOWLIST: z.string().default(''),
    /**
     * Staging only (Kim, 15 Dec 2026): `true` lets any email sign up through Firebase onboarding, the way a published
     * app would, so testers can register with their own details. The allowlist is then not needed or read. Production
     * stays refused, because Firebase onboarding is staging-only.
     */
    FIREBASE_ONBOARDING_OPEN: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    /**
     * Sign-up contact check (Kim, 15 Dec 2026). `required`: POST /citizen/register needs a `contact_token` from
     * POST /citizen/register/email-code/verify or /citizen/register/phone-proof that matches the email or mobile being
     * registered. `off` (default): a token is checked only when one is sent.
     */
    SIGNUP_CONTACT_VERIFICATION: z.enum(['off', 'required']).default('off'),
    /**
     * How sign-up email codes are sent. `none` (default): POST /citizen/register/email-code answers 501.
     * `firebase-trigger-email`: one Firestore document per email in MAIL_FIRESTORE_COLLECTION, which the Firebase
     * "Trigger Email from Firestore" extension sends (needs FIREBASE_PROJECT_ID). `log`: nothing is sent and the code is
     * returned as `dev_code` (local and test only; refused with NODE_ENV=production). `smtp` (Kim, 2 Jan 2027): the
     * server sends through an SMTP server, on staging the Milagros Gmail account (needs SMTP_HOST, SMTP_USER,
     * SMTP_PASSWORD and MAIL_FROM_EMAIL).
     */
    MAIL_PROVIDER: z.enum(['none', 'log', 'firebase-trigger-email', 'smtp']).default('none'),
    /** `smtp`: the server's host name, e.g. smtp.gmail.com. */
    SMTP_HOST: z.preprocess((v) => (v === '' ? undefined : v), z.string().trim().min(1).optional()),
    /** `smtp`: 587 (STARTTLS, required) by default; 465 is TLS from the start. */
    SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
    /** `smtp`: the login (Gmail: the address). */
    SMTP_USER: z.preprocess((v) => (v === '' ? undefined : v), z.string().trim().min(1).optional()),
    /** `smtp`: the password (Gmail: an app password). A secret: set it on the host, never in the repo; it is never logged. */
    SMTP_PASSWORD: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(8, 'SMTP_PASSWORD looks too short').optional()),
    /** `smtp`: the sender address (Gmail: the same as the login). */
    MAIL_FROM_EMAIL: z.preprocess((v) => (v === '' ? undefined : v), z.email('MAIL_FROM_EMAIL must be an email address').optional()),
    /** `smtp`: the sender name residents see. */
    MAIL_FROM_NAME: z.string().trim().min(1).max(70).default('Milagros, Masbate'),
    /** `firebase-trigger-email`: the collection chosen when the extension was installed. */
    MAIL_FIRESTORE_COLLECTION: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_-]{1,100}$/, 'MAIL_FIRESTORE_COLLECTION must be a top-level Firestore collection, e.g. milagros_mail')
      .default('milagros_mail'),
    FIREBASE_PROJECT_ID: z
      .string()
      .regex(/^[a-z][a-z0-9-]+$/)
      .optional(),
    FIREBASE_WEB_API_KEY: z.string().min(1).optional(),
    FIREBASE_USER_MAPPING_COLLECTION: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/)
      .default('milagros_user_mappings'),
    /** HS256 secret for mock tokens (≥32 chars). Unset: generated once into DATA_DIR/.secrets.json (file) or per process (memory). */
    AUTH_MOCK_SECRET: z.string().min(32).optional(),
    /** Load the demo citizens and staff on boot (mock auth only). Default: on in development, off otherwise. */
    SEED_DEMO_ON_BOOT: z
      .enum(['true', 'false'])
      .optional()
      .transform((v) => (v === undefined ? undefined : v === 'true')),
    /** With the demo users: also seed the mobile app's demo requests for Perlita (decision 8). */
    /** Output PDFs carry a SAMPLE watermark until the LGU approves its seal and signatory (Paul / LGU decision). */
    OUTPUT_SEAL_APPROVED: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    /** Payments (Sprint 17): true settles GCash/Maya at filing, as the app does today; false = checkout + webhook. Onsite always waits for staff to record it at the counter (v1.1.5 fix; it was settled at filing too). */
    PAYMENT_CONFIRM_ON_SUBMIT: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
    /** Minutes a GCash/Maya checkout stays open. */
    PAYMENT_CHECKOUT_MINUTES: z.coerce.number().int().min(5).max(1440).default(30),
    /** Signing secret of the mock gateway's webhooks (generated and kept in DATA_DIR when unset). */
    PAYMENTS_WEBHOOK_SECRET: z.string().min(32).optional(),
    /** Resident ID (Sprint 19): years a first ID is valid (reissue picks 1, 3 or 5). */
    RESIDENT_ID_YEARS: z.coerce
      .number()
      .int()
      .refine((n) => [1, 3, 5].includes(n), 'RESIDENT_ID_YEARS must be 1, 3 or 5')
      .default(3),
    /** Ed25519 private key for the ID QR (base64 of a PKCS#8 PEM). Unset: generated into DATA_DIR (file) or per process. */
    ID_SIGNING_KEY: z.string().min(40).optional(),
    /** The app keeps its "DEMO ONLY" QR notice until the LGU approves the signed QR (LGU / Paul decision). */
    ID_QR_APPROVED: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    /** Sakuna v2 (Q-17): staff with Command & response Respond may read a resident reporter's contact (audited). Off until the DPO decides. */
    INCIDENT_REPORTER_CONTACT: z.enum(['on', 'off']).default('off'),
    /** Sakuna v2 (Q-17): the incident-register export also carries reporter names (descriptions are never exported). Off until the DPO decides. */
    SAKUNA_EXPORT_PERSONAL: z.enum(['on', 'off']).default('off'),
    /** Wallet ID numbers are sealed with AES-256-GCM under this secret (≥32 chars). Unset: generated into DATA_DIR (file) or per process. */
    WALLET_ENC_KEY: z.string().min(32).optional(),
    SEED_DEMO_REQUESTS: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
    /** BE-09b: with the demo users, also seed sample centre profiles shared on GET /centre-profiles (modules/centres/demo.ts). */
    SEED_DEMO_CENTRES: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
    AUTH_TOKEN_TTL_S: z.coerce
      .number()
      .int()
      .min(60)
      .max(30 * 86400)
      .default(12 * 3600),
    /** v1.1: lifetime of a mock refresh token (sliding: each refresh issues a new one). */
    AUTH_REFRESH_TTL_S: z.coerce
      .number()
      .int()
      .min(300)
      .max(365 * 86400)
      .default(30 * 86400),
    /** `local` = files on disk under UPLOADS_DIR. `memory` = in-process (tests). `s3` = a private bucket over the S3 API. */
    STORAGE: z.enum(['local', 'memory', 's3']).default('local'),
    UPLOADS_DIR: z.string().min(1).default('./uploads'),
    /** STORAGE=s3: the private bucket. Works with AWS S3, Google Cloud Storage (HMAC keys), R2, Spaces and other S3-compatible stores. */
    S3_BUCKET: z
      .string()
      .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/)
      .optional(),
    S3_REGION: z.string().min(1).default('us-east-1'),
    /** Non-AWS stores: their S3 endpoint, e.g. https://storage.googleapis.com. Unset for AWS. */
    S3_ENDPOINT: z.url().optional(),
    S3_FORCE_PATH_STYLE: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    /** Key prefix inside the bucket (e.g. `uploads/`), so one bucket can also hold backups. */
    S3_PREFIX: z
      .string()
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9/_-]*$/)
      .optional(),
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
    FILES_ORPHAN_HOURS: z.coerce
      .number()
      .int()
      .min(1)
      .max(24 * 90)
      .default(24),
    /**
     * Malware scan of every upload before it is stored (Kim, 28 Dec 2026; docs/file-scan.md). `none` (default): files are
     * stored unscanned and say so. `metadefender`: OPSWAT MetaDefender Cloud, needs METADEFENDER_API_KEY of a paid
     * licence (a free key shares the files it is sent). While the scanner gives no answer, uploads are refused.
     */
    FILE_SCAN: z.enum(['none', 'metadefender']).default('none'),
    /** MetaDefender API key. A secret: set it on the host, never in the repo; it is never logged. */
    METADEFENDER_API_KEY: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.string().trim().min(16, 'METADEFENDER_API_KEY looks too short').optional(),
    ),
    /**
     * `on`: a free key may be used, although MetaDefender keeps and shares every file it is sent (Kim, 28 Dec 2026: staging,
     * with made-up files only). Never where residents upload: refused with NODE_ENV=production.
     */
    METADEFENDER_ALLOW_SHARING: z.enum(['off', 'on']).default('off'),
    /** The API root; a regional host keeps the files in that region. */
    METADEFENDER_URL: z
      .string()
      .trim()
      .regex(/^https:\/\/[^\s?#@]+$/, 'METADEFENDER_URL must be an https address')
      .default('https://api.metadefender.com/v4'),
    /** How long one upload waits for its scan. The app gives an upload 90 s in all. */
    FILE_SCAN_TIMEOUT_S: z.coerce.number().int().min(5).max(75).default(45),
    /** `mock` records each push; `fcm` sends it through Firebase Cloud Messaging (needs FIREBASE_PROJECT_ID and Google credentials). */
    NOTIFY: z.enum(['mock', 'fcm']).default('mock'),
    PAYMENTS: z.enum(['mock']).default('mock'),
    /**
     * BE-17: SMS for advisories (docs/sms.md). `none` (default): advisory SMS is not sent. `semaphore`: the SMS channel of
     * an advisory send goes through Semaphore and needs SEMAPHORE_API_KEY. `firebase-twilio`: one Firestore document per
     * SMS for the Send Messages with Twilio extension; needs FIREBASE_PROJECT_ID and Google credentials. Push is
     * unaffected (NOTIFY, advisory_push).
     */
    SMS_PROVIDER: z.enum(['none', 'semaphore', 'firebase-twilio']).default('none'),
    /** `firebase-twilio`: the Firestore collection chosen when the extension was installed (its MESSAGE_COLLECTION). */
    SMS_FIRESTORE_COLLECTION: z
      .string()
      .trim()
      .regex(
        /^[A-Za-z0-9_-]{1,100}(\/[A-Za-z0-9_-]{1,100}\/[A-Za-z0-9_-]{1,100})*$/,
        'SMS_FIRESTORE_COLLECTION must be a Firestore collection path, e.g. messages',
      )
      .default('messages'),
    /** Semaphore API key. A secret: set it on the host, never in the repo; it is never logged. */
    SEMAPHORE_API_KEY: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.string().trim().min(8, 'SEMAPHORE_API_KEY looks too short').optional(),
    ),
    /** The registered Semaphore sender name (up to 11 letters, digits or spaces). Unset: the account's default ("SEMAPHORE"). */
    SEMAPHORE_SENDER_NAME: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z
        .string()
        .trim()
        .regex(/^[A-Za-z0-9 ]{1,11}$/, 'SEMAPHORE_SENDER_NAME must be 1-11 letters, digits or spaces')
        .optional(),
    ),
    /** Credit protection: SMS parts (one credit each) sent per Manila day across all advisories; past it nothing is sent that day. */
    SMS_DAILY_CAP: z.coerce.number().int().min(1).max(100000).default(500),
    /** Reference number formats (Aryhan, 4 Oct 2026: config-driven; PAY-YYYY-#### for now). */
    REF_FORMAT_DR: refFormat(DEFAULT_REFERENCE_FORMATS.DR),
    REF_FORMAT_AR: refFormat(DEFAULT_REFERENCE_FORMATS.AR),
    REF_FORMAT_IR: refFormat(DEFAULT_REFERENCE_FORMATS.IR),
    REF_FORMAT_PAY: refFormat(DEFAULT_REFERENCE_FORMATS.PAY),
    REF_FORMAT_RESIDENT: refFormat(DEFAULT_REFERENCE_FORMATS['MM-RES']),
    /** Mock phone OTP: the code every challenge accepts (also logged). Mock auth only. */
    AUTH_MOCK_OTP_CODE: z
      .string()
      .regex(/^\d{6}$/)
      .default('123456'),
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
     * BE-07: which build is running, echoed by GET /health/live so anyone can tell what a server runs. Set at build or
     * deploy time (Dockerfile.staging takes it as a build ARG). Optional: unset or empty means unknown, never an error;
     * a value that is set must look right (a 7-40 character hex git SHA; an ISO 8601 time with offset).
     */
    BUILD_COMMIT: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z
        .string()
        .trim()
        .regex(/^[0-9a-f]{7,40}$/, 'BUILD_COMMIT must be a git SHA (7-40 lowercase hex characters)')
        .optional(),
    ),
    BUILT_AT: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.iso.datetime({ offset: true, error: 'BUILT_AT must be an ISO 8601 time, e.g. 2026-11-12T05:00:00Z' }).optional(),
    ),
    /**
     * Behind a reverse proxy or load balancer, which hops to trust for the client IP (X-Forwarded-For): `false` (default,
     * direct exposure), a hop count such as `1`, or a comma-separated list of proxy IPs/CIDRs. Without it, every request
     * looks like it comes from the proxy, and per-IP limits (sign-in) would throttle all residents together. With
     * NODE_ENV=production a hop count may be at most `MAX_TRUST_PROXY_HOPS` and very broad ranges are refused
     * (`proxyListProblems`).
     */
    TRUST_PROXY: z
      .string()
      .default('false')
      .refine(
        (v) => /^(true|false|\d{1,2})$/.test(v) || v.split(',').every((p) => proxyRange(p.trim()) !== null),
        'TRUST_PROXY must be true, false, a hop count, or proxy IPs/CIDRs',
      )
      .transform((v): boolean | number | string[] =>
        v === 'true' ? true : v === 'false' ? false : /^\d+$/.test(v) ? Number(v) : v.split(',').map((p) => p.trim()),
      ),
    /** Rate limits (Sprint 28): per client (user, else IP) per minute, by route class. Unset RATE_LIMIT: on, except NODE_ENV=test. */
    RATE_LIMIT: z.enum(['on', 'off']).optional(),
    /** Auth routes: per identifier (normalised email/mobile, OTP challenge, refresh token, push token) per minute. */
    RATE_LIMIT_AUTH_PER_MIN: z.coerce.number().int().min(1).max(10000).default(10),
    /** v1.1: auth routes, per IP per minute across all identifiers (shared barangay Wi-Fi), the ceiling against spraying. */
    RATE_LIMIT_AUTH_IP_PER_MIN: z.coerce.number().int().min(1).max(100000).default(120),
    RATE_LIMIT_UPLOAD_PER_MIN: z.coerce.number().int().min(1).max(10000).default(30),
    RATE_LIMIT_WRITE_PER_MIN: z.coerce.number().int().min(1).max(100000).default(120),
    RATE_LIMIT_READ_PER_MIN: z.coerce.number().int().min(1).max(100000).default(600),
  })
  .superRefine((c, ctx) => {
    // Mock auth is not security: it must never run in production (plan §5 risk). Firebase is staging-only (below), so no
    // provider signs anyone in under NODE_ENV=production until the owner approves one.
    if (c.NODE_ENV === 'production' && c.AUTH_PROVIDER === 'mock') {
      ctx.addIssue({ code: 'custom', path: ['AUTH_PROVIDER'], message: 'mock auth is not allowed with NODE_ENV=production' });
    }
    if (c.NODE_ENV === 'production' && c.TEST_DATA_LABELS === 'hidden') {
      ctx.addIssue({ code: 'custom', path: ['TEST_DATA_LABELS'], message: 'test data labels cannot be hidden with NODE_ENV=production' });
    }
    if (c.FIREBASE_ONBOARDING_OPEN && !c.FIREBASE_CITIZEN_ONBOARDING)
      ctx.addIssue({
        code: 'custom',
        path: ['FIREBASE_ONBOARDING_OPEN'],
        message: 'FIREBASE_ONBOARDING_OPEN needs FIREBASE_CITIZEN_ONBOARDING=true',
      });
    if (c.FIREBASE_CITIZEN_ONBOARDING && !c.FIREBASE_ONBOARDING_OPEN) {
      const emails = c.FIREBASE_ONBOARDING_EMAIL_ALLOWLIST.split(',')
        .map((v) => v.trim().toLowerCase())
        .filter(Boolean);
      if (!emails.length || emails.some((v) => !z.email().safeParse(v).success || v.includes('*')))
        ctx.addIssue({
          code: 'custom',
          path: ['FIREBASE_ONBOARDING_EMAIL_ALLOWLIST'],
          message: 'Finite exact synthetic test email allowlist required for staging onboarding',
        });
    }
    if (c.AUTH_PROVIDER === 'firebase') {
      if (!c.FIREBASE_PROJECT_ID || !c.FIREBASE_WEB_API_KEY)
        ctx.addIssue({ code: 'custom', path: ['FIREBASE_PROJECT_ID'], message: 'Firebase project and public app API key are required' });
      if (c.SEED_DEMO_ON_BOOT || c.NODE_ENV === 'production')
        ctx.addIssue({
          code: 'custom',
          path: ['AUTH_PROVIDER'],
          message: 'Firebase candidate is staging-only; demo seeding and production are not qualified',
        });
    }
    if (c.DATA_ADAPTER === 'postgres') {
      if (!c.DATABASE_URL) ctx.addIssue({ code: 'custom', path: ['DATABASE_URL'], message: 'DATA_ADAPTER=postgres needs DATABASE_URL' });
      // Without the file adapter there is no DATA_DIR to keep generated keys in, so they would change on every restart:
      // wallet ID numbers could no longer be decrypted, and signed links, sessions and ID QR codes would stop verifying.
      for (const key of ['WALLET_ENC_KEY', 'FILES_URL_SECRET', 'ID_SIGNING_KEY', 'PAYMENTS_WEBHOOK_SECRET'] as const) {
        if (!c[key])
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: `DATA_ADAPTER=postgres needs ${key} set (it cannot be generated per restart)`,
          });
      }
      if (c.AUTH_PROVIDER === 'mock' && !c.AUTH_MOCK_SECRET)
        ctx.addIssue({
          code: 'custom',
          path: ['AUTH_MOCK_SECRET'],
          message: 'DATA_ADAPTER=postgres with mock auth needs AUTH_MOCK_SECRET set',
        });
      if (c.NODE_ENV === 'production' && c.DATABASE_MIGRATIONS === 'off')
        ctx.addIssue({
          code: 'custom',
          path: ['DATABASE_MIGRATIONS'],
          message: 'NODE_ENV=production needs migrated schemas: DATABASE_MIGRATIONS=check (default) or apply',
        });
    }
    if (c.STORAGE === 's3') {
      if (!c.S3_BUCKET) ctx.addIssue({ code: 'custom', path: ['S3_BUCKET'], message: 'STORAGE=s3 needs S3_BUCKET' });
      if (!c.S3_ACCESS_KEY_ID !== !c.S3_SECRET_ACCESS_KEY)
        ctx.addIssue({
          code: 'custom',
          path: ['S3_ACCESS_KEY_ID'],
          message: 'Set both S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY, or neither',
        });
    }
    if (c.SMS_PROVIDER === 'firebase-twilio' && !c.FIREBASE_PROJECT_ID)
      ctx.addIssue({
        code: 'custom',
        path: ['FIREBASE_PROJECT_ID'],
        message: 'SMS_PROVIDER=firebase-twilio needs FIREBASE_PROJECT_ID (the project where the Twilio extension is installed)',
      });
    if (c.SMS_PROVIDER === 'semaphore' && !c.SEMAPHORE_API_KEY)
      ctx.addIssue({
        code: 'custom',
        path: ['SEMAPHORE_API_KEY'],
        message: 'SMS_PROVIDER=semaphore needs SEMAPHORE_API_KEY (set it as a secret on the host)',
      });
    if (c.FILE_SCAN === 'metadefender' && !c.METADEFENDER_API_KEY)
      ctx.addIssue({
        code: 'custom',
        path: ['METADEFENDER_API_KEY'],
        message: 'FILE_SCAN=metadefender needs METADEFENDER_API_KEY (set it as a secret on the host)',
      });
    if (c.METADEFENDER_ALLOW_SHARING === 'on' && c.NODE_ENV === 'production')
      ctx.addIssue({
        code: 'custom',
        path: ['METADEFENDER_ALLOW_SHARING'],
        message: 'uploads cannot be shared with NODE_ENV=production; use the key of a paid licence',
      });
    if (c.NOTIFY === 'fcm' && !c.FIREBASE_PROJECT_ID)
      ctx.addIssue({ code: 'custom', path: ['FIREBASE_PROJECT_ID'], message: 'NOTIFY=fcm needs the Firebase project id' });
    if (c.MAIL_PROVIDER === 'firebase-trigger-email' && !c.FIREBASE_PROJECT_ID)
      ctx.addIssue({
        code: 'custom',
        path: ['FIREBASE_PROJECT_ID'],
        message: 'MAIL_PROVIDER=firebase-trigger-email needs FIREBASE_PROJECT_ID (the project where the extension is installed)',
      });
    if (c.MAIL_PROVIDER === 'smtp')
      for (const key of ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASSWORD', 'MAIL_FROM_EMAIL'] as const)
        if (!c[key])
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: `MAIL_PROVIDER=smtp needs ${key}${key === 'SMTP_PASSWORD' ? ' (set it as a secret on the host)' : ''}`,
          });
    if (c.MAIL_PROVIDER === 'log' && c.NODE_ENV === 'production')
      ctx.addIssue({
        code: 'custom',
        path: ['MAIL_PROVIDER'],
        message: 'MAIL_PROVIDER=log returns codes to the caller; not allowed in production',
      });
    if (c.ID_SIGNING_KEY && !isEd25519PrivateKeyBase64(c.ID_SIGNING_KEY)) {
      ctx.addIssue({
        code: 'custom',
        path: ['ID_SIGNING_KEY'],
        message: 'ID_SIGNING_KEY must be base64 of an Ed25519 private key in PKCS#8 PEM (docs/production.md shows how to generate one)',
      });
    }
    if (c.NODE_ENV === 'production') {
      // Trusting every hop lets any client choose its own IP (X-Forwarded-For), which defeats per-IP limits.
      if (c.TRUST_PROXY === true)
        ctx.addIssue({
          code: 'custom',
          path: ['TRUST_PROXY'],
          message:
            'TRUST_PROXY=true trusts every hop, so any client could set its own IP; with NODE_ENV=production set the hop count (e.g. 1) or the proxy IPs/CIDRs',
        });
      // A catch-all or very broad range trusts addresses clients use, just like `true`, also inside a list; so does a
      // hop count larger than any real proxy chain.
      for (const problem of Array.isArray(c.TRUST_PROXY) ? proxyListProblems(c.TRUST_PROXY) : []) {
        ctx.addIssue({ code: 'custom', path: ['TRUST_PROXY'], message: `${problem} (NODE_ENV=production)` });
      }
      if (typeof c.TRUST_PROXY === 'number' && c.TRUST_PROXY > MAX_TRUST_PROXY_HOPS) {
        ctx.addIssue({
          code: 'custom',
          path: ['TRUST_PROXY'],
          message: `TRUST_PROXY=${c.TRUST_PROXY} trusts more hops than a real proxy chain has, so a client could set its own IP; with NODE_ENV=production set the real number of proxies (at most ${MAX_TRUST_PROXY_HOPS})`,
        });
      }
      for (const o of c.CORS_ORIGINS) {
        if (o.startsWith('http://'))
          ctx.addIssue({
            code: 'custom',
            path: ['CORS_ORIGINS'],
            message: `${JSON.stringify(o)}: NODE_ENV=production needs https origins`,
          });
      }
      // No silent dev fallback: every signing and encryption key comes from the environment (docs/production.md).
      for (const key of PRODUCTION_KEYS) {
        if (!c[key])
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: `NODE_ENV=production needs ${key} set; generated keys are for development only`,
          });
      }
      const seen = new Map<string, string>();
      for (const key of PRODUCTION_SYMMETRIC_KEYS) {
        const value = c[key];
        if (!value) continue;
        const weak = weakSecretReason(value);
        if (weak) ctx.addIssue({ code: 'custom', path: [key], message: `${key} ${weak}` });
        const same = seen.get(value);
        if (same)
          ctx.addIssue({ code: 'custom', path: [key], message: `${key} must differ from ${same}; use a separate random value per key` });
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
