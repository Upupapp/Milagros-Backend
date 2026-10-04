import type { Config } from '../../config/env.ts';
import { localSecret } from '../../lib/local-secret.ts';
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
  return new MockAuthProvider(store, clock, ids, mockSecret(config), config.AUTH_TOKEN_TTL_S, { refreshTtlSeconds: config.AUTH_REFRESH_TTL_S, otpCode: config.AUTH_MOCK_OTP_CODE, onOtp });
}

/** The HS256 key: AUTH_MOCK_SECRET, else DATA_DIR/.auth-secret (file adapter), else per process. */
function mockSecret(config: Config): string {
  return localSecret(config, config.AUTH_MOCK_SECRET, '.auth-secret');
}

