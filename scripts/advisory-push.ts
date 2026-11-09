// S04 advisory push switch (P1-MDR-03). OFF by default: a published advisory writes the resident's inbox row only,
// exactly as before. ON: the same row goes through the Notifier, which pushes it to the resident's devices and applies
// their preferences (general advisories channel, quiet hours). Danger-level advisories stay inbox-only either way until
// Q-06 decides the danger override (see dangerAdvisoryRoute in src/modules/alerts/push.ts).
// Reads the same settings as the server (environment or .env.local). Runs no listener and no background work.
//
//   npx tsx scripts/advisory-push.ts          show the switch
//   npx tsx scripts/advisory-push.ts --on     push S04 advisories (only with the owner's approval, Q-06)
//   npx tsx scripts/advisory-push.ts --off    back to inbox only
//
// The switch applies to advisories published after it changes; it never re-sends an advisory already published.
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config/env.ts';
import { advisoryPushEnabled, setAdvisoryPush } from '../src/modules/alerts/push.ts';

const args = process.argv.slice(2);
const next = args.includes('--on') ? true : args.includes('--off') ? false : null;
if (args.includes('--on') && args.includes('--off')) {
  console.error('Choose one of --on or --off');
  process.exit(2);
}
const app = await buildApp({ config: loadConfig({ BACKGROUND_WORKER: 'off', LOG_LEVEL: 'silent' }), logger: false });
try {
  await app.ready();
  const { store } = app.deps;
  if (next !== null) await store.run((tx) => setAdvisoryPush(tx, next));
  const on = await store.run((tx) => advisoryPushEnabled(tx));
  console.log(on
    ? 'advisory_push ON: S04 advisories write the inbox row and push it through the Notifier (general advisories channel and quiet hours apply). Danger level: inbox only, pending Q-06.'
    : 'advisory_push off: S04 advisories write the inbox row only. No push.');
} finally {
  await app.close();
}
