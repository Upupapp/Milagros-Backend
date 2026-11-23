import { buildApp } from '../app.ts';
import type { Config } from '../config/env.ts';
import { validateRecoveryConfig } from './existing-store.ts';

/** Library-only candidate. No env loading, listener, auth, command or automatic execution. */
export async function buildRecoveryCandidate(config: Config) {
  validateRecoveryConfig(config);
  return buildApp({ config, logger: false });
}
