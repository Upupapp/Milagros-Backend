import type { FastifySchemaCompiler } from 'fastify';
import { validatorCompiler } from 'fastify-type-provider-zod';
import type { ZodType } from 'zod';
import { snakeKey } from '../lib/casing.ts';

/**
 * Decision 4: snake_case is canonical on the server. For now a camelCase input key is accepted and renamed to its
 * snake_case form *only* when the route's body/query schema declares the snake key and not the camel one, so routes whose
 * schema is camelCase on purpose keep working. Bodies are normalised at nested object levels too (v1.1.1). Listed in docs/mobile-contract-gaps.md.
 */
export function objectKeys(schema: unknown): Set<string> | null {
  let s = schema as { shape?: Record<string, unknown>; def?: { innerType?: unknown; in?: unknown; schema?: unknown } } | undefined;
  for (let i = 0; i < 5 && s && !s.shape; i++) s = (s.def?.innerType ?? s.def?.in ?? s.def?.schema) as typeof s;
  return s?.shape ? new Set(Object.keys(s.shape)) : null;
}

function shapeOf(schema: unknown): Record<string, unknown> | null {
  let s = schema as { shape?: Record<string, unknown>; def?: { innerType?: unknown; in?: unknown; schema?: unknown } } | undefined;
  for (let i = 0; i < 5 && s && !s.shape; i++) s = (s.def?.innerType ?? s.def?.in ?? s.def?.schema) as typeof s;
  return s?.shape ?? null;
}

/**
 * v1.1.1: the same rename, applied to nested objects whose schema is an object too (the profile PATCH's `personal`,
 * `household`). A key whose snake form is also present is left alone, so zod strips it: **snake_case wins**.
 */
export function normalizeInputKeysDeep(data: unknown, schema: unknown, depth = 0): unknown {
  const shape = shapeOf(schema);
  if (!shape) return data;
  const top = normalizeInputKeys(data, new Set(Object.keys(shape)));
  if (depth >= 3 || !top || typeof top !== 'object' || Array.isArray(top)) return top;
  let out: Record<string, unknown> | null = null;
  for (const [k, v] of Object.entries(top)) {
    if (!v || typeof v !== 'object' || Array.isArray(v) || !shape[k]) continue;
    const next = normalizeInputKeysDeep(v, shape[k], depth + 1);
    if (next !== v) (out ??= { ...(top as Record<string, unknown>) })[k] = next;
  }
  return out ?? top;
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
  if (route.httpPart === 'querystring') {
    const keys = objectKeys(route.schema);
    return keys ? (data) => validate(normalizeInputKeys(data, keys)) : validate;
  }
  if (route.httpPart !== 'body' || !objectKeys(route.schema)) return validate;
  return (data) => validate(normalizeInputKeysDeep(data, route.schema));
};
