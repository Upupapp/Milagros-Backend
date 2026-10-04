import type { FastifyRequest } from 'fastify';

/**
 * v1.1.5: the origin clients should use for absolute links. PUBLIC_BASE_URL when set; otherwise the request's protocol
 * and Host (so a phone on the LAN gets the LAN address under `npm run dev:lan`).
 */
export function publicOrigin(req: FastifyRequest): string {
  return req.server.config.PUBLIC_BASE_URL ?? `${req.protocol}://${req.host}`;
}

/** Makes a server-relative path (`/api/v1/...`) absolute; absolute URLs and null pass through. */
export function absoluteUrl(req: FastifyRequest, url: string | null): string | null {
  return url && url.startsWith('/') ? `${publicOrigin(req)}${url}` : url;
}
