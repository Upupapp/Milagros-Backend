import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Config } from '../config/env.ts';

/** The setting that replaces each generated key file (named in errors; never the value). */
const SETTING_OF: Record<string, string> = {
  '.auth-secret': 'AUTH_MOCK_SECRET',
  '.files-secret': 'FILES_URL_SECRET',
  '.payments-secret': 'PAYMENTS_WEBHOOK_SECRET',
  '.wallet-key': 'WALLET_ENC_KEY',
  '.id-signing-key.pem': 'ID_SIGNING_KEY',
};

/**
 * Refuses a generated key with NODE_ENV=production. The config already refuses a production start without the keys;
 * this is the second line for code paths that build a config by hand.
 */
export function refuseGeneratedKeyInProduction(config: Config, fileName: string): void {
  if (config.NODE_ENV === 'production') {
    throw new Error(`NODE_ENV=production needs ${SETTING_OF[fileName] ?? fileName} set; generated keys are for development only`);
  }
}

/**
 * A local signing key: the env value if set; else, on the file adapter, a key generated once into DATA_DIR/<file>
 * (gitignored, so tokens and signed URLs survive a dev restart); else a per-process random key. Never generated with
 * NODE_ENV=production.
 */
export function localSecret(config: Config, envValue: string | undefined, fileName: string): string {
  if (config.RECOVERY_EXISTING_STORE) {
    if (envValue || config.DATA_ADAPTER !== 'file') throw new Error('Recovery secret override forbidden');
    const saved = readFileSync(join(resolve(config.DATA_DIR), fileName), 'utf8').trim();
    if (saved.length < 32) throw new Error('Recovery key invalid');
    return saved;
  }
  if (envValue) return envValue;
  refuseGeneratedKeyInProduction(config, fileName);
  if (config.DATA_ADAPTER !== 'file') return randomBytes(32).toString('base64url');
  const dir = resolve(config.DATA_DIR);
  const file = join(dir, fileName);
  if (existsSync(file)) {
    const saved = readFileSync(file, 'utf8').trim();
    if (saved.length >= 32) return saved;
  }
  mkdirSync(dir, { recursive: true });
  const secret = randomBytes(32).toString('base64url');
  writeFileSync(file, secret + '\n', { mode: 0o600 });
  return secret;
}
