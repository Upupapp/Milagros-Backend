import { createHmac, timingSafeEqual } from 'node:crypto';

/** Minimal HS256 JWT (mock auth only). No dependency, no algorithm negotiation: only HS256 is accepted. */
export type JwtClaims = Record<string, unknown> & { sub: string; iat: number; exp: number };

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const HEADER = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));

export function signJwt(claims: JwtClaims, secret: string): string {
  const body = `${HEADER}.${b64(JSON.stringify(claims))}`;
  return `${body}.${b64(createHmac('sha256', secret).update(body).digest())}`;
}

export class JwtError extends Error {
  constructor(public readonly reason: 'malformed' | 'signature' | 'expired' | 'not_yet_valid') {
    super(`invalid token: ${reason}`);
  }
}

export function verifyJwt(token: string, secret: string, nowS: number): JwtClaims {
  const parts = token.split('.');
  if (parts.length !== 3) throw new JwtError('malformed');
  const [h, p, s] = parts as [string, string, string];
  let header: { alg?: unknown };
  let claims: JwtClaims;
  try {
    header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
    claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  } catch {
    throw new JwtError('malformed');
  }
  if (header.alg !== 'HS256') throw new JwtError('malformed');
  const expected = createHmac('sha256', secret).update(`${h}.${p}`).digest();
  const given = Buffer.from(s, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new JwtError('signature');
  if (typeof claims.sub !== 'string' || typeof claims.exp !== 'number' || typeof claims.iat !== 'number') throw new JwtError('malformed');
  if (claims.iat > nowS + 60) throw new JwtError('not_yet_valid');
  if (claims.exp <= nowS) throw new JwtError('expired');
  return claims;
}
