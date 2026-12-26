import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Config } from '../config/env.ts';
import type { Clock } from '../ports/clock.ts';
import { AppError } from '../lib/errors.ts';
import { normalizeEmail, normalizeMobile } from '../ports/auth.ts';
import { TEST_CHECKOUT_PATH, TEST_CHECKOUT_POLICY } from '../modules/payments/test-checkout-page.ts';

/**
 * Hardening (Sprint 28): security headers and per-client rate limits by route class.
 * Limits are in-process fixed windows (one minute, by the injected clock); behind several instances a shared
 * store (Redis / Cloud Armor) replaces them at deploy (plug-in checklist).
 */
type RouteClass = 'auth' | 'upload' | 'write' | 'read' | 'exempt';

const AUTH_PATHS = [
  /\/dev\/auth\//,
  /\/auth\/otp/,
  /\/citizen\/register$/,
  /\/citizen\/register\/(email-code|phone-proof)/,
  /\/auth\/sign-in/,
  /\/auth\/refresh$/,
  // W11: it checks the current password, so guesses are limited like sign-in (per signed-in person, and per IP).
  /\/staff\/me\/password$/,
  /\/auth\/password-reset/,
];
export function routeClass(method: string, url: string): RouteClass {
  const path = url.split('?')[0]!;
  if (/\/health(\/|$)/.test(path) || path.startsWith('/docs') || path === '/openapi.json' || /\/payments\/webhooks\//.test(path))
    return 'exempt';
  if (AUTH_PATHS.some((r) => r.test(path))) return 'auth';
  // Unregistering by push token needs no session, so it is limited like sign-in (v1.1).
  if (method === 'DELETE' && /\/devices$/.test(path)) return 'auth';
  if (method === 'POST' && /\/files$/.test(path)) return 'upload';
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return 'read';
  return 'write';
}

type Bucket = Exclude<RouteClass, 'exempt'> | 'auth-ip';

class RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();
  constructor(
    private readonly clock: Clock,
    private readonly limits: Record<Bucket, number>,
  ) {}
  /** Counts a hit; returns the limit, remaining, and seconds until the window resets. */
  hit(bucket: Bucket, client: string) {
    const now = this.clock.now().getTime();
    const start = Math.floor(now / 60_000) * 60_000;
    const key = `${bucket}|${client}`;
    let w = this.windows.get(key);
    if (!w || w.start !== start) {
      w = { start, count: 0 };
      this.windows.set(key, w);
    }
    w.count++;
    if (this.windows.size > 50_000) for (const [k, v] of this.windows) if (v.start !== start) this.windows.delete(k);
    const limit = this.limits[bucket];
    return { limit, remaining: Math.max(0, limit - w.count), reset: Math.ceil((start + 60_000 - now) / 1000), ok: w.count <= limit };
  }
}

const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest('base64url').slice(0, 22);

/**
 * Who an auth call is about (v1.1), so one shared IP (barangay Wi-Fi, a municipal hall) is not one budget:
 * normalised email or mobile, else the OTP challenge, refresh token or push token (hashed, never kept raw).
 */
export function authIdentifierOf(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  const str = (k: string) => (typeof b[k] === 'string' && (b[k] as string).trim() !== '' ? (b[k] as string).trim() : null);
  const person = str('identifier') ?? str('mobile') ?? str('phone') ?? str('email');
  if (person) return person.includes('@') ? `e:${normalizeEmail(person)}` : `m:${normalizeMobile(person) ?? person.toLowerCase()}`;
  const ch = str('challenge_id');
  if (ch) return `c:${ch}`;
  const rt = str('refresh_token');
  if (rt) return `r:${digest(rt)}`;
  const pt = str('push_token');
  if (pt) return `p:${digest(pt)}`;
  return null;
}

/** The signed-in user when the token parsed, else the client IP (behind a proxy, set TRUST_PROXY so this is the real client). */
const clientOf = (req: FastifyRequest) => (req.auth?.user ? `u:${req.auth.user.id}` : `ip:${req.ip}`);
/** Auth class: the identifier in the body; without one, the user or IP. */
const authClientOf = (req: FastifyRequest) => {
  const id = authIdentifierOf(req.body);
  return id ? `id:${id}` : clientOf(req);
};

/** The signed file bytes route (GET /files/:id/raw?exp&sig), which carries its own access control. */
const SIGNED_FILE_PATH = /\/files\/[^/]+\/raw$/;

/** The page origin behind a request: Origin, else the Referer's origin; null when the browser sent neither. */
function requesterOrigin(req: FastifyRequest): string | null {
  const o = req.headers.origin;
  if (typeof o === 'string' && o !== '') return o; // "null" (opaque origin) is never allowed
  const ref = req.headers.referer;
  if (typeof ref !== 'string' || ref === '') return null;
  try {
    return new URL(ref).origin;
  } catch {
    return null;
  }
}

export function registerSecurity(app: FastifyInstance, config: Config, clock: Clock): void {
  const enabled = (config.RATE_LIMIT ?? (config.NODE_ENV === 'test' ? 'off' : 'on')) === 'on';
  const limiter = new RateLimiter(clock, {
    auth: config.RATE_LIMIT_AUTH_PER_MIN,
    'auth-ip': config.RATE_LIMIT_AUTH_IP_PER_MIN,
    upload: config.RATE_LIMIT_UPLOAD_PER_MIN,
    write: config.RATE_LIMIT_WRITE_PER_MIN,
    read: config.RATE_LIMIT_READ_PER_MIN,
  });
  if (enabled) {
    // preHandler: after auth parsed the token, so a signed-in user is limited as themselves, not by a shared IP.
    app.addHook('preHandler', async (req, reply) => {
      // The matched route, not the address as typed: "/staff/me/passwor%64" opens the same route, so it has the same limit.
      const cls = routeClass(req.method, req.routeOptions.url ?? req.url);
      if (cls === 'exempt') return;
      let r = limiter.hit(cls, cls === 'auth' ? authClientOf(req) : clientOf(req));
      if (cls === 'auth') {
        // Auth calls: per identifier (above) AND a per-IP ceiling across identifiers; the tighter answer wins.
        const ip = limiter.hit('auth-ip', `ip:${req.ip}`);
        if (!ip.ok || (r.ok && ip.remaining < r.remaining)) r = ip;
      }
      void reply.header('ratelimit-limit', r.limit).header('ratelimit-remaining', r.remaining).header('ratelimit-reset', r.reset);
      if (!r.ok) {
        void reply.header('retry-after', r.reset);
        throw new AppError(429, 'RATE_LIMITED', `Too many requests; try again in ${r.reset} s`, {
          class: cls,
          limit_per_minute: r.limit,
          retry_after_s: r.reset,
        });
      }
    });
  }
  const allowedOrigins = new Set(config.CORS_ORIGINS);
  const frameAncestors = config.CORS_ORIGINS.length ? config.CORS_ORIGINS.join(' ') : "'none'";
  app.addHook('onSend', async (req, reply, payload) => {
    const path = req.url.split('?')[0]!;
    const signedBytes = SIGNED_FILE_PATH.test(path);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    if (!signedBytes) reply.header('x-frame-options', 'DENY');
    reply.header('permissions-policy', 'camera=(), microphone=(), geolocation=()');
    if (signedBytes) {
      // v1.1.5 (portal A5): signed file bytes are loaded by the portal from another site (<img>, fetch, download,
      // PDF preview). The HMAC + short expiry in the URL is the access control, so CORP must not be same-site here.
      // A request that names an origin outside CORS_ORIGINS (Origin, else Referer) keeps same-site, so the browser
      // refuses to hand the bytes to that page; CORS (fetch) is answered for CORS_ORIGINS only by @fastify/cors.
      const requester = requesterOrigin(req);
      const allowed = requester === null || allowedOrigins.has(requester);
      reply.header('cross-origin-resource-policy', allowed ? 'cross-origin' : 'same-site');
      reply.header('vary', 'Origin, Referer');
      reply.header('content-security-policy', `default-src 'none'; frame-ancestors ${frameAncestors}; base-uri 'none'`);
    } else {
      // Public pictures are shown by the portal and the app from another origin; everything else stays same-site.
      reply.header('cross-origin-resource-policy', /\/public-files\//.test(path) ? 'cross-origin' : 'same-site');
    }
    if (!path.startsWith('/docs') && !signedBytes)
      reply.header(
        'content-security-policy',
        TEST_CHECKOUT_PATH.test(path) ? TEST_CHECKOUT_POLICY : "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
      );
    if (config.NODE_ENV === 'production') reply.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
    // Personal data must not sit in shared caches: anything sent with a token, or without its own policy, is no-store.
    if (!reply.hasHeader('cache-control') || req.headers.authorization) reply.header('cache-control', 'no-store');
    return payload;
  });
}
