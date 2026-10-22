import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Config } from '../config/env.ts';

/**
 * A local signing key: the env value if set; else, on the file adapter, a key generated once into DATA_DIR/<file>
 * (gitignored, so tokens and signed URLs survive a dev restart); else a per-process random key.
 */
export function localSecret(config: Config, envValue: string | undefined, fileName: string): string {
  if(config.RECOVERY_EXISTING_STORE){
    if(envValue || config.DATA_ADAPTER!=='file')throw new Error('Recovery secret override forbidden');
    const saved=readFileSync(join(resolve(config.DATA_DIR),fileName),'utf8').trim();
    if(saved.length<32)throw new Error('Recovery key invalid');
    return saved;
  }
  if (envValue) return envValue;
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
