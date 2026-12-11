import { networkInterfaces } from 'node:os';
import { buildApp } from './app.ts';
import { ConfigError, loadConfig, type Config } from './config/env.ts';

// `npm run dev:lan` passes --lan so a phone or simulator on the same Wi-Fi can reach the API (binds 0.0.0.0).
const lan = process.argv.includes('--lan');
let config: Config;
try {
  config = loadConfig(lan ? { HOST: '0.0.0.0' } : {});
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  // One line per setting, by name; the messages never contain a value (secrets stay out of the logs).
  process.stderr.write(
    `Refusing to start: invalid configuration\n${err.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')}\n`,
  );
  process.exit(1);
}
if (config.RECOVERY_EXISTING_STORE) throw new Error('Recovery requires separately reviewed dedicated launcher');
const app = await buildApp({ config });

/**
 * Graceful shutdown (SIGTERM from the orchestrator, SIGINT from Ctrl+C): stop accepting connections, let in-flight
 * requests finish (keep-alive requests that arrive meanwhile get 503), stop the background loop after its current job,
 * close the database pool and the storage client (app.ts onClose). Exit 0 when done, 1 if it takes longer than
 * SHUTDOWN_TIMEOUT_MS or fails; a second signal exits at once.
 */
let closing = false;
const shutdown = async (signal: string) => {
  if (closing) {
    app.log.warn({ signal }, 'second signal during shutdown; exiting now');
    process.exit(1);
  }
  closing = true;
  app.log.info(
    { signal, timeout_ms: config.SHUTDOWN_TIMEOUT_MS },
    'shutting down: no new connections; finishing in-flight requests and background work',
  );
  const timer = setTimeout(() => {
    app.log.error({ timeout_ms: config.SHUTDOWN_TIMEOUT_MS }, 'shutdown timed out; exiting with work unfinished');
    // Give a job still running back to the queue (not counted as an attempt), allowing it at most one more second.
    const released = app.deps.background.release().then(
      () => undefined,
      (err: unknown) => app.log.error({ err }, 'running job not released; it is reclaimed after its lease'),
    );
    void Promise.race([released, new Promise((r) => setTimeout(r, 1_000))]).finally(() => process.exit(1));
  }, config.SHUTDOWN_TIMEOUT_MS);
  timer.unref();
  try {
    await app.close();
    app.log.info('shut down cleanly');
    process.exit(0);
  } catch (err) {
    app.log.error({ err }, 'shutdown failed');
    process.exit(1);
  }
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

try {
  await app.listen({ host: config.HOST, port: config.PORT });
  // Outbox dispatch + background jobs (in-process). With several instances, only the one with BACKGROUND_WORKER=on.
  if (config.BACKGROUND_WORKER === 'on') app.deps.background.start(1000);
  else app.log.info('background worker off on this instance (BACKGROUND_WORKER=off)');
  const local = `http://localhost:${config.PORT}`;
  app.log.info(`API ${local}/api/v1 · docs ${local}/docs · spec ${local}/openapi.json`);
  if (config.HOST === '0.0.0.0') {
    for (const addr of lanAddresses()) app.log.info(`LAN: http://${addr}:${config.PORT}/api/v1 (use as API_BASE_URL on the phone)`);
  }
} catch (err) {
  app.log.error(err);
  process.exit(1);
}

function lanAddresses(): string[] {
  return Object.values(networkInterfaces())
    .flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => i!.address);
}
