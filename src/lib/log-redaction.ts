import type { FastifyRequest } from 'fastify';

/**
 * Query parameters whose values may appear in request logs: filters, paging and ids that carry no personal data and
 * grant nothing. Every other value is replaced, so a new parameter is redacted until someone lists it here. Examples
 * that must never be logged: `sig` (a signed file link is a bearer credential until it expires), `q` (staff search by
 * a resident's name), `identifier`, `number`, `user_id`.
 */
const LOGGED_QUERY_KEYS = new Set([
  'status',
  'limit',
  'cursor',
  'barangay',
  'barangays',
  'kind',
  'category',
  'when',
  'type',
  'purpose',
  'unread',
  'unresolved',
  'saved',
  'interested',
  'level',
  'group',
  'channel',
  'domain',
  'date',
  'risk',
  'result',
  'validation',
  'exp',
  'post_id',
  'office_id',
  'expected_version',
]);

const REDACTED = '[redacted]';

/** The URL as it may be logged: the path unchanged, unlisted query values replaced by `[redacted]`. */
export function redactUrl(url: string): string {
  const q = url.indexOf('?');
  if (q < 0) return url;
  const parts = url
    .slice(q + 1)
    .split('&')
    .filter(Boolean)
    .map((pair) => {
      const eq = pair.indexOf('=');
      const rawKey = eq < 0 ? pair : pair.slice(0, eq);
      let key: string;
      try {
        key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
      } catch {
        return REDACTED; // a malformed key could itself carry the data; log neither
      }
      return LOGGED_QUERY_KEYS.has(key) ? pair : `${rawKey}=${REDACTED}`;
    });
  return `${url.slice(0, q)}?${parts.join('&')}`;
}

/**
 * Fastify's request serializer with the query redacted. Headers are not logged at all (so neither Authorization,
 * cookies nor X-View-As); the logger's `redact` paths cover them again in case a caller logs `req.headers`.
 */
export function serializeRequest(req: FastifyRequest) {
  return {
    method: req.method,
    url: redactUrl(req.url),
    host: req.host,
    remoteAddress: req.ip,
    remotePort: req.socket?.remotePort,
  };
}

/** Paths pino removes from any logged object (defence in depth: request headers and common token fields). */
export const LOG_REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-view-as"]',
  'headers.authorization',
  'headers.cookie',
  'password',
  '*.password',
  'current_password',
  '*.current_password',
  'new_password',
  '*.new_password',
  'reset_token',
  '*.reset_token',
  'token',
  '*.token',
  'refresh_token',
  '*.refresh_token',
  'push_token',
  '*.push_token',
];
