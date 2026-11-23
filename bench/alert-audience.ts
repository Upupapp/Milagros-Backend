/** Synthetic local read-path observation; no provider, real recipients or operational reach claim. */
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import { C } from '../src/data/collections.ts';
import { accountFingerprint } from '../src/modules/alerts/audience.ts';
import { ManualClock } from '../src/ports/clock.ts';
import { bearer, buildDemoApp, signIn } from '../test/helpers.ts';
import { alertFixture } from '../test/alert-fixtures.ts';
const count = Number(process.argv[2] ?? 1000);
if (!Number.isInteger(count) || count < 1 || count > 4000) throw new Error('Synthetic cohort must be1..4000');
const clock = new ManualClock('2026-10-15T00:00:00.000Z');
const app = await buildDemoApp({}, { clock });
try {
  const sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
  const f = await alertFixture(app, sa);
  const { id: discardId, version: discardVersion, created_at: discardCreated, updated_at: discardUpdated, ...template } = f.account;
  void discardId;
  void discardVersion;
  void discardCreated;
  void discardUpdated;
  const begin = performance.now();
  await app.deps.store.run(async (tx) => {
    for (let n = 0; n < count; n++) {
      const key = randomUUID();
      const user = await tx.repo(C.users).insert({
        auth_uid: 'synthetic-alert-' + key,
        kind: 'citizen',
        email: null,
        mobile: null,
        display_name: 'Synthetic recipient',
        person_id: null,
        disabled_at: null,
        token_version: 0,
        demo: true,
      });
      const account = await tx.repo(C.residentAccounts).insert({
        ...template,
        user_id: user.id,
        resident_no: 'SYN-ALERT-' + key,
        first_name: 'Synthetic',
        last_name: 'Recipient',
        email: null,
        mobile: null,
      });
      await tx.repo(C.alertMemberships).insert({
        user_id: user.id,
        community_id: f.community.id,
        provenance: f.community.provenance,
        active: true,
        account_fingerprint: accountFingerprint(user, account),
      });
    }
  });
  const seeded = performance.now() - begin;
  const started = performance.now();
  const result = await f.request('GET', f.path + '/audience');
  const elapsed = performance.now() - started;
  if (result.known_registered_eligible !== count + 1 || result.complete_population !== 'unknown' || result.provider !== 'unavailable')
    throw new Error('Synthetic preview reconciliation failed');
  process.stdout.write(
    JSON.stringify(
      {
        synthetic: true,
        extra_registered_accounts: count,
        known_registered_eligible: result.known_registered_eligible,
        unresolved_registered: result.unresolved_registered,
        complete_population: result.complete_population,
        provider: result.provider,
        seed_ms: Math.round(seeded),
        audience_read_ms: Math.round(elapsed * 10) / 10,
        limits: 'Single-process local benchmark only; not a population or provider capacity/delivery claim',
      },
      null,
      2,
    ) + '\n',
  );
} finally {
  await app.close();
}
