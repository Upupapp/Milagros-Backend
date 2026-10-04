import { createHmac, timingSafeEqual } from 'node:crypto';

/** HMAC-SHA256 over "<file id>.<exp unix seconds>", base64url. */
export function signFileUrl(secret: string, id: string, exp: number): string {
  return createHmac('sha256', secret).update(`${id}.${exp}`).digest('base64url');
}

export type SignatureCheck = 'ok' | 'expired' | 'bad_signature';

export function checkFileSignature(secret: string, id: string, exp: number, sig: string, nowS: number): SignatureCheck {
  const want = Buffer.from(signFileUrl(secret, id, exp));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return 'bad_signature';
  if (exp < nowS) return 'expired';
  return 'ok';
}
