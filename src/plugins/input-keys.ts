import type { FastifySchemaCompiler } from 'fastify';
import { validatorCompiler } from 'fastify-type-provider-zod';
import type { ZodType } from 'zod';
import { snakeKey } from '../modules/catalog/keys.ts';

/**
 * Decision 4: snake_case is canonical on the server. For now a camelCase input key is accepted and renamed to its
 * snake_case form *only* when the route's body/query schema declares the snake key and not the camel one, so routes whose
 * schema is camelCase on purpose (mobile profile shapes) keep working. Top level only. Listed in docs/mobile-contract-gaps.md.
 */
export function objectKeys(schema: unknown): Set<string> | null {
  let s = schema as { shape?: Record<string, unknown>; def?: { innerType?: unknown; in?: unknown; schema?: unknown } } | undefined;
  for (let i = 0; i < 5 && s && !s.shape; i++) s = (s.def?.innerType ?? s.def?.in ?? s.def?.schema) as typeof s;
  return s?.shape ? new Set(Object.keys(s.shape)) : null;
}

export function normalizeInputKeys(data: unknown, keys: Set<string>): unknown {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  let out: Record<string, unknown> | null = null;
  for (const k of Object.keys(data)) {
    if (keys.has(k)) continue;
    const snake = snakeKey(k);
    if (snake === k || !keys.has(snake) || snake in (data as object)) continue;
    out ??= { ...(data as Record<string, unknown>) };
    out[snake] = out[k];
    delete out[k];
  }
  return out ?? data;
}

export const snakeInputValidatorCompiler: FastifySchemaCompiler<ZodType> = (route) => {
  const validate = validatorCompiler(route);
  const keys = route.httpPart === 'body' || route.httpPart === 'querystring' ? objectKeys(route.schema) : null;
  if (!keys) return validate;
  return (data) => validate(normalizeInputKeys(data, keys));
};
