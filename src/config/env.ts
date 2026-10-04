import { existsSync } from 'node:fs';
import { z } from 'zod';

/**
 * Validated configuration. Every adapter is local in the core sprints: there is no real database,
 * auth provider, object storage, push channel or payment provider. Unknown adapter names fail fast.
 */
export const ConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  CORS_ORIGINS: z
    .string()
    .default('http://localhost:4200')
    .transform((s) => s.split(',').map((o) => o.trim()).filter(Boolean)),
  DATA_ADAPTER: z.enum(['memory', 'file']).default('file'),
  DATA_DIR: z.string().min(1).default('./data'),
  AUTH_PROVIDER: z.enum(['mock', 'none']).default('mock'),
  STORAGE: z.enum(['local']).default('local'),
  NOTIFY: z.enum(['mock']).default('mock'),
  PAYMENTS: z.enum(['mock']).default('mock'),
});

export type Config = z.output<typeof ConfigSchema>;
export type ConfigInput = Partial<Record<keyof z.input<typeof ConfigSchema>, string | number | undefined>>;

export class ConfigError extends Error {
  constructor(public readonly issues: z.core.$ZodIssue[]) {
    super('Invalid configuration: ' + issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    this.name = 'ConfigError';
  }
}

/** Parses a raw env-like object. Pure: used by tests with explicit overrides. */
export function parseConfig(raw: ConfigInput | NodeJS.ProcessEnv): Config {
  const result = ConfigSchema.safeParse(raw);
  if (!result.success) throw new ConfigError(result.error.issues);
  return result.data;
}

/** Loads `.env.local` (if present, never committed) into process.env, then validates. */
export function loadConfig(overrides: ConfigInput = {}): Config {
  const file = process.env.ENV_FILE ?? '.env.local';
  if (existsSync(file)) process.loadEnvFile(file);
  return parseConfig({ ...process.env, ...stripUndefined(overrides) });
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
