import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Config } from '../../config/env.ts';
import { refuseGeneratedKeyInProduction } from '../../lib/local-secret.ts';
import { QrInvalidError, type IdQrPayload, type IdSigner } from '../../ports/id-signer.ts';

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const TYP = 'milagros-id+jws';

/** Compact JWS (EdDSA / Ed25519) over a minimal payload. */
class Ed25519IdSigner implements IdSigner {
  readonly kid: string;
  private readonly pub: KeyObject;

  constructor(private readonly key: KeyObject) {
    this.pub = createPublicKey(key);
    this.kid = `dev-${(this.pub.export({ format: 'jwk' }).x as string).slice(0, 12)}`;
  }

  sign(payload: IdQrPayload): string {
    const head = b64u(JSON.stringify({ alg: 'EdDSA', typ: TYP, kid: this.kid }));
    const body = b64u(JSON.stringify(payload));
    return `${head}.${body}.${b64u(sign(null, Buffer.from(`${head}.${body}`), this.key))}`;
  }

  verify(token: string): IdQrPayload {
    const parts = token.trim().split('.');
    if (parts.length !== 3) throw new QrInvalidError('Not a Milagros ID QR');
    const [head, body, sig] = parts as [string, string, string];
    let header: { alg?: string; typ?: string; kid?: string };
    try {
      header = JSON.parse(Buffer.from(head, 'base64url').toString('utf8'));
    } catch {
      throw new QrInvalidError('Not a Milagros ID QR');
    }
    if (header.alg !== 'EdDSA' || header.typ !== TYP) throw new QrInvalidError('Not a Milagros ID QR');
    if (header.kid !== this.kid) throw new QrInvalidError('Signed with an unknown key');
    if (!verify(null, Buffer.from(`${head}.${body}`), this.pub, Buffer.from(sig, 'base64url')))
      throw new QrInvalidError('The signature does not match (edited or forged)');
    let p: IdQrPayload;
    try {
      p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    } catch {
      throw new QrInvalidError('Unreadable payload');
    }
    if (p.v !== 1 || typeof p.n !== 'string' || typeof p.g !== 'number' || typeof p.exp !== 'string')
      throw new QrInvalidError('Unreadable payload');
    return p;
  }

  publicJwk() {
    const j = this.pub.export({ format: 'jwk' }) as Record<string, string>;
    return { kty: j.kty!, crv: j.crv!, x: j.x!, kid: this.kid, alg: 'EdDSA', use: 'sig' };
  }
}

/** The env key (base64 PKCS#8 PEM); else on the file adapter a key generated once into DATA_DIR; else a per-process key (never in production). */
export function createIdSigner(config: Config): IdSigner {
  if (config.RECOVERY_EXISTING_STORE) {
    if (config.ID_SIGNING_KEY || config.DATA_ADAPTER !== 'file') throw new Error('Recovery signing override forbidden');
    const key = createPrivateKey(readFileSync(join(resolve(config.DATA_DIR), '.id-signing-key.pem'), 'utf8'));
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('Recovery signing key invalid');
    return new Ed25519IdSigner(key);
  }
  if (config.ID_SIGNING_KEY) return new Ed25519IdSigner(createPrivateKey(Buffer.from(config.ID_SIGNING_KEY, 'base64').toString('utf8')));
  refuseGeneratedKeyInProduction(config, '.id-signing-key.pem');
  if (config.DATA_ADAPTER === 'file') {
    const dir = resolve(config.DATA_DIR);
    const file = join(dir, '.id-signing-key.pem');
    if (existsSync(file)) return new Ed25519IdSigner(createPrivateKey(readFileSync(file, 'utf8')));
    mkdirSync(dir, { recursive: true });
    const { privateKey } = generateKeyPairSync('ed25519');
    writeFileSync(file, privateKey.export({ format: 'pem', type: 'pkcs8' }) as string, { mode: 0o600 });
    return new Ed25519IdSigner(privateKey);
  }
  return new Ed25519IdSigner(generateKeyPairSync('ed25519').privateKey);
}
