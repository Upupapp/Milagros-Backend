import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Config } from '../../config/env.ts';
import type { AuthProvider } from '../../ports/auth.ts';
import type { Clock } from '../../ports/clock.ts';
import type { IdGen } from '../../ports/idgen.ts';
import type { DataStore } from '../../ports/repository.ts';
import { MockAuthProvider, NoAuthProvider } from './mock/mock-auth.ts';

export function createAuthProvider(
  config: Config,
  store: DataStore,
  clock: Clock,
  ids: IdGen,
  onOtp?: (phone: string, code: string) => void,
): AuthProvider {
  if (config.AUTH_PROVIDER === 'none') return new NoAuthProvider();
  return new MockAuthProvider(store, clock, ids, mockSecret(config), config.AUTH_TOKEN_TTL_S, { otpCode: config.AUTH_MOCK_OTP_CODE, onOtp });
}

/**
 * The HS256 key: AUTH_MOCK_SECRET if set; else, on the file adapter, a key generated once
 * (DATA_DIR/.auth-secret, gitignored, so tokens survive a dev restart); else a per-process random key.
 */
function mockSecret(config: Config): string {
  if (config.AUTH_MOCK_SECRET) return config.AUTH_MOCK_SECRET;
  if (config.DATA_ADAPTER !== 'file') return randomBytes(32).toString('base64url');
  const file = join(resolve(config.DATA_DIR), '.auth-secret');
  if (existsSync(file)) {
    const saved = readFileSync(file, 'utf8').trim();
    if (saved.length >= 32) return saved;
  }
  const secret = randomBytes(32).toString('base64url');
  writeFileSync(file, secret + '\n', { mode: 0o600 });
  return secret;
}

export { MockAuthProvider, NoAuthProvider };
