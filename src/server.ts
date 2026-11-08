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
  process.stderr.write(`Refusing to start: invalid configuration\n${err.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')}\n`);
  process.exit(1);
}
if(config.RECOVERY_EXISTING_STORE)throw new Error('Recovery requires separately reviewed dedicated launcher');
const app = await buildApp({ config });

const shutdown = async (signal: string) => {
  app.log.info({ signal }, 'shutting down');
  await app.close();
  process.exit(0);
};
process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));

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
