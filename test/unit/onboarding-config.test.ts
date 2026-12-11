import assert from 'node:assert/strict';
import { it } from 'node:test';
import { parseConfig } from '../../src/config/env.ts';

it('staging onboarding requires exact finite email configuration without changing normal existing auth mode', () => {
  const base = {
    NODE_ENV: 'test',
    AUTH_PROVIDER: 'firebase',
    FIREBASE_PROJECT_ID: 'demo-onboarding-config',
    FIREBASE_WEB_API_KEY: 'local',
    FIREBASE_CITIZEN_ONBOARDING: 'true',
    SEED_DEMO_ON_BOOT: 'false',
  };
  assert.throws(() => parseConfig(base), /FIREBASE_ONBOARDING_EMAIL_ALLOWLIST/);
  assert.throws(
    () => parseConfig({ ...base, FIREBASE_ONBOARDING_EMAIL_ALLOWLIST: '*@example.test' }),
    /FIREBASE_ONBOARDING_EMAIL_ALLOWLIST/,
  );
  assert.equal(
    parseConfig({ ...base, FIREBASE_ONBOARDING_EMAIL_ALLOWLIST: 'synthetic-one@example.test,synthetic-two@example.test' })
      .FIREBASE_CITIZEN_ONBOARDING,
    true,
  );
  assert.equal(parseConfig({ ...base, FIREBASE_CITIZEN_ONBOARDING: 'false' }).FIREBASE_CITIZEN_ONBOARDING, false);
});
