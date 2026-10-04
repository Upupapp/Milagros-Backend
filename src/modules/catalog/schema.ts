import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ErrorObject } from 'ajv';
import type { ServiceDefinition } from './portal/service-def.ts';

/**
 * The portal's service-definition JSON Schema (docs/service-builder/service-definition.schema.json, vendored
 * unchanged next to this file), with two relaxations so the mobile app's own catalogue validates too:
 *  - the service key may also start with `mcro_` (mobile `mcro_live_birth`);
 *  - form field keys may be camelCase (the app's prefill and answers use keys such as `dateOfBirth`).
 * Every portal-built definition still validates (both patterns only widen). Open decision for Aryhan: widen the
 * portal schema the same way, or rename the app's keys.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a JSON Schema document, walked by known paths below
type Json = any;
const raw = JSON.parse(readFileSync(new URL('./portal/service-definition.schema.json', import.meta.url), 'utf8')) as Json;
export const PORTAL_SCHEMA: Record<string, unknown> = structuredClone(raw);
const schema = structuredClone(raw);
schema.properties.key.pattern = '^(dokyu|tulong|mcro)_[a-z0-9_]+$';
schema.properties.formSpec.properties.steps.items.properties.fields.items.properties.key.pattern = '^[A-Za-z][A-Za-z0-9_]*$';

const ajv = new Ajv2020({ allErrors: true, strict: false });
const validate = ajv.compile<ServiceDefinition>(schema);
const validatePortal = ajv.compile<ServiceDefinition>(PORTAL_SCHEMA);

export interface SchemaIssue { path: string; message: string }
const issues = (errors: ErrorObject[] | null | undefined): SchemaIssue[] =>
  (errors ?? []).map((e) => ({ path: e.instancePath || '/', message: e.message ?? 'invalid' }));

/** Validates against the (relaxed) definition schema. Empty when valid. */
export function schemaIssues(def: unknown): SchemaIssue[] {
  return validate(def) ? [] : issues(validate.errors);
}

/** Validates against the portal schema exactly as vendored (used by tests: portal downloads import unchanged). */
export function portalSchemaIssues(def: unknown): SchemaIssue[] {
  return validatePortal(def) ? [] : issues(validatePortal.errors);
}
