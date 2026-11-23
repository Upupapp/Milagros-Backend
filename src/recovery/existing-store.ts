import { createHash, createPrivateKey } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { Config } from '../config/env.ts';

export const recoveryKeyFiles = ['.auth-secret', '.files-secret', '.payments-secret', '.wallet-key', '.id-signing-key.pem'] as const;
/** In-memory comparison only: never serialize key bytes or their hashes. */
export function compareRecoveryKeys(original: string, copy: string): boolean {
  return recoveryKeyFiles.every((n) => readFileSync(join(original, n)).equals(readFileSync(join(copy, n))));
}
export function validateRecoveryConfig(c: Config): void {
  if (
    !c.RECOVERY_EXISTING_STORE ||
    c.NODE_ENV !== 'development' ||
    c.AUTH_PROVIDER !== 'mock' ||
    c.DATA_ADAPTER !== 'file' ||
    c.STORAGE !== 'local' ||
    !c.SYNTHETIC_ARRIVAL ||
    !c.SYNTHETIC_CHECKOUT ||
    c.HOST !== '127.0.0.1' ||
    c.PORT !== 3018 ||
    c.SEED_DEMO_ON_BOOT !== false ||
    c.SEED_DEMO_REQUESTS !== false
  )
    throw new Error('Invalid recovery configuration');
  if (c.AUTH_MOCK_SECRET || c.FILES_URL_SECRET || c.PAYMENTS_WEBHOOK_SECRET || c.WALLET_ENC_KEY || c.ID_SIGNING_KEY)
    throw new Error('Recovery secret overrides forbidden');
  if (!c.RECOVERY_ORIGINAL_DATA_DIR) throw new Error('Original preservation path required');
  selectRecoveryCopy(c.RECOVERY_ORIGINAL_DATA_DIR, c.DATA_DIR);
  for (const dir of [c.DATA_DIR, c.UPLOADS_DIR]) {
    if (!isAbsolute(dir) || lstatSync(dir).isSymbolicLink() || !lstatSync(dir).isDirectory())
      throw new Error('Recovery requires explicit existing directories');
  }
  for (const n of recoveryKeyFiles) {
    const path = join(c.DATA_DIR, n);
    if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()) throw new Error('Recovery key unavailable');
    const value = readFileSync(path, 'utf8').trim();
    if (n === '.id-signing-key.pem') {
      if (createPrivateKey(value).asymmetricKeyType !== 'ed25519') throw new Error('Recovery signing key invalid');
    } else if (value.length < 32) throw new Error('Recovery key invalid');
  }
  const names = readdirSync(c.DATA_DIR);
  if (names.some((n) => n === '.arrival-persist-incomplete' || n.includes('.tmp'))) throw new Error('Recovery store interrupted');
  const seal = JSON.parse(readFileSync(join(c.DATA_DIR, '.arrival-integrity'), 'utf8')) as Record<string, string>;
  const files = names.filter((n) => n.endsWith('.json')).sort();
  if (!files.length || JSON.stringify(Object.keys(seal).sort()) !== JSON.stringify(files)) throw new Error('Recovery seal unavailable');
  for (const n of files)
    if (
      createHash('sha256')
        .update(readFileSync(join(c.DATA_DIR, n)))
        .digest('hex') !== seal[n]
    )
      throw new Error('Recovery integrity mismatch');
}
/** Paths are resolved before any app/store construction; original can never be selected. */
export function selectRecoveryCopy(original: string, copy: string): string {
  if (!isAbsolute(original) || !isAbsolute(copy)) throw new Error('Absolute paths required');
  const a = realpathSync(original),
    b = realpathSync(copy);
  const nested = (x: string, y: string) => {
    const r = relative(x, y);
    return r === '' || (!r.startsWith('..' + sep) && r !== '..' && !isAbsolute(r));
  };
  if (nested(a, b) || nested(b, a)) throw new Error('Recovery copy must be disjoint');
  if (!compareRecoveryKeys(a, b)) throw new Error('Recovery keys differ');
  return b;
}
