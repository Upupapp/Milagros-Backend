// Resident case-update notices (P1-PRE-04): which ones this deployment sends. A notice is sent only while it is listed.
// The command (incident report) notices are listed at boot by owner ruling of 18 Nov 2026 (case-notice-rulings.ts);
// relief, family evacuation and Tulong fee notices are not decided and stay off until the owner rules (Q-06).
// Reads the same settings as the server (environment or .env.local). Runs no listener and no background work.
//
//   npx tsx scripts/case-notices.ts                                  list every notice, its draft wording and on/off
//   npx tsx scripts/case-notices.ts --enable command.validated,relief.approve   replace the enabled list
//   npx tsx scripts/case-notices.ts --off                            turn every notice off again
//
// Enable notices only where the owner has approved them (or in a throwaway test backend).
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config/env.ts';
import { CASE_NOTICES, enabledCaseNotices, setEnabledCaseNotices } from '../src/modules/notifications/case-notices.ts';

const args = process.argv.slice(2);
const at = args.indexOf('--enable');
const next = args.includes('--off')
  ? []
  : at >= 0
    ? (args[at + 1] ?? '')
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean)
    : null;
const app = await buildApp({ config: loadConfig({ BACKGROUND_WORKER: 'off', LOG_LEVEL: 'silent' }), logger: false });
try {
  await app.ready();
  const { store } = app.deps;
  // Audited: one `settings.resident_case_notices.update` row (system actor, before and after) per real change.
  if (next) await store.run((tx) => setEnabledCaseNotices(tx, next, 'system (scripts/case-notices.ts)'));
  const on = await store.run((tx) => enabledCaseNotices(tx));
  for (const [key, def] of Object.entries(CASE_NOTICES)) {
    console.log(
      `${on.has(key) ? 'ON ' : 'off'}  ${key}\n     when: ${def.when}\n     draft: ${def.title({ ref: '<ref>' })} / ${def.body({ ref: '<ref>', reference: '<reference>', type_name: '<service>' })}\n     opens: ${def.deepLink({ intake_id: '<intake id>' }, '<id>')}`,
    );
  }
  console.log(
    `\n${on.size} of ${Object.keys(CASE_NOTICES).length} on. Command notices: owner ruling 18 Nov 2026; the rest are drafts pending Q-06.`,
  );
} finally {
  await app.close();
}
