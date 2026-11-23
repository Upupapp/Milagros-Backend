// S04 advisory push switch (P1-MDR-03). OFF by default: a published advisory writes the resident's inbox row only,
// exactly as before. ON: the same row goes through the Notifier, which pushes it to the resident's devices and applies
// their preferences (general advisories channel, quiet hours). Danger-level advisories push as Emergency (always on,
// rings through quiet hours): Q-06 owner ruling, 12 Nov 2026 (see dangerAdvisoryRoute in src/modules/alerts/push.ts).
// Reads the same settings as the server (environment or .env.local). Runs no listener and no background work.
//
//   npx tsx scripts/advisory-push.ts          show the switch
//   npx tsx scripts/advisory-push.ts --on     push S04 advisories (only with the owner's approval, Q-06)
//   npx tsx scripts/advisory-push.ts --off    back to inbox only
//
// Each real change writes one audit row (settings.advisory_push.update, actor "system (scripts/advisory-push.ts)").
// The switch applies to advisories published after it changes; it never re-sends an advisory already published.
// The app is imported only after the arguments are checked, so a wrong argument answers at once instead of after
// loading the whole server (the argument test timed out on a busy machine, 23 Nov 2026).

const USAGE =
  'Usage: npx tsx scripts/advisory-push.ts [--on | --off]\n  (no argument) show the switch\n  --on           push S04 advisories (owner approval, Q-06)\n  --off          inbox only (the default)';
const ACTOR = 'system (scripts/advisory-push.ts)';

const args = process.argv.slice(2);
const unknown = args.filter((a) => a !== '--on' && a !== '--off');
if (unknown.length || args.length > 1) {
  console.error(`${unknown.length ? `Unknown argument: ${unknown.join(' ')}` : 'Choose one of --on or --off'}\n${USAGE}`);
  process.exit(1);
}
const next = args[0] === '--on' ? true : args[0] === '--off' ? false : null;
const { buildApp } = await import('../src/app.ts');
const { loadConfig } = await import('../src/config/env.ts');
const { advisoryPushEnabled, setAdvisoryPush } = await import('../src/modules/alerts/push.ts');
const app = await buildApp({ config: loadConfig({ BACKGROUND_WORKER: 'off', LOG_LEVEL: 'silent' }), logger: false });
try {
  await app.ready();
  const { store } = app.deps;
  if (next !== null) {
    const result = await store.run((tx) => setAdvisoryPush(tx, next, ACTOR));
    if (!result.changed) console.log('No change (already set); nothing audited.');
  }
  const on = await store.run((tx) => advisoryPushEnabled(tx));
  console.log(
    on
      ? 'advisory_push ON: S04 advisories write the inbox row and push it through the Notifier (general advisories channel and quiet hours apply). Danger level: Emergency (always on, rings through quiet hours).'
      : 'advisory_push off: S04 advisories write the inbox row only. No push.',
  );
} finally {
  await app.close();
}
