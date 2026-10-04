import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ErrorObject } from 'ajv';
import type { ServiceDefinition } from './portal/service-def.ts';

/**
 * The portal's service-definition JSON Schema (docs/service-builder/service-definition.schema.json, vendored
 * unchanged next to this file). Applied as is: keys are snake_case (decision 4); the app's camelCase field keys and
 * `mcro_live_birth` are normalized before validation (keys.ts).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a JSON Schema document, walked by known paths below
type Json = any;
const raw = JSON.parse(readFileSync(new URL('./portal/service-definition.schema.json', import.meta.url), 'utf8')) as Json;
export const PORTAL_SCHEMA: Record<string, unknown> = structuredClone(raw);

const ajv = new Ajv2020({ allErrors: true, strict: false });
const validatePortal = ajv.compile<ServiceDefinition>(PORTAL_SCHEMA);
const validate = validatePortal;

export interface SchemaIssue { path: string; message: string }
const issues = (errors: ErrorObject[] | null | undefined): SchemaIssue[] =>
  (errors ?? []).map((e) => ({ path: e.instancePath || '/', message: e.message ?? 'invalid' }));

/** Validates against the portal schema. Empty when valid. */
export function schemaIssues(def: unknown): SchemaIssue[] {
  return validate(def) ? [] : issues(validate.errors);
}

/** Validates against the portal schema exactly as vendored (used by tests: portal downloads import unchanged). */
export function portalSchemaIssues(def: unknown): SchemaIssue[] {
  return validatePortal(def) ? [] : issues(validatePortal.errors);
}
