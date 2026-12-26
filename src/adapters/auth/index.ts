import type { Config } from '../../config/env.ts';
import { localSecret } from '../../lib/local-secret.ts';
import type { AuthProvider } from '../../ports/auth.ts';
import type { Clock } from '../../ports/clock.ts';
import type { IdGen } from '../../ports/idgen.ts';
import type { DataStore } from '../../ports/repository.ts';
import { MockAuthProvider, NoAuthProvider } from './mock/mock-auth.ts';
import { FirebaseAuthProvider } from './firebase/provider.ts';
import { firebaseGateway } from './firebase/gateway.ts';

/** scrypt cost (N = 2^10) for mock passwords under NODE_ENV=test: about 16 times cheaper than the default. */
const TEST_PASSWORD_COST = 1024;

export function createAuthProvider(
  config: Config,
  store: DataStore,
  clock: Clock,
  ids: IdGen,
  onOtp?: (phone: string, code: string) => void,
  hydrate?: (uid: string) => Promise<void>,
): AuthProvider {
  if (config.AUTH_PROVIDER === 'none') return new NoAuthProvider();
  if (config.AUTH_PROVIDER === 'firebase')
    return new FirebaseAuthProvider(
      firebaseGateway(
        config.FIREBASE_PROJECT_ID!,
        config.FIREBASE_WEB_API_KEY!,
        config.FIREBASE_USER_MAPPING_COLLECTION,
        hydrate,
        config.FIREBASE_PASSWORD_RESET === 'on',
      ),
      store,
      clock,
      ids,
      config.AUTH_TOKEN_TTL_S,
      config.AUTH_REFRESH_TTL_S,
    );
  return new MockAuthProvider(store, clock, ids, mockSecret(config), config.AUTH_TOKEN_TTL_S, {
    refreshTtlSeconds: config.AUTH_REFRESH_TTL_S,
    otpCode: config.AUTH_MOCK_OTP_CODE,
    onOtp,
    // The test runner boots hundreds of demo apps, each hashing every demo password: a cheaper scrypt there.
    passwordCost: config.NODE_ENV === 'test' ? TEST_PASSWORD_COST : undefined,
  });
}

/** The HS256 key: AUTH_MOCK_SECRET, else DATA_DIR/.auth-secret (file adapter), else per process. */
function mockSecret(config: Config): string {
  return localSecret(config, config.AUTH_MOCK_SECRET, '.auth-secret');
}
