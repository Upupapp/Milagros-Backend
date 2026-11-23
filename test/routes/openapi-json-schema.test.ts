import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { FastifyInstance } from 'fastify';
import { buildTestApp } from '../helpers.ts';

type Schema = Record<string, unknown>;
type Operation = {
  requestBody?: { content?: Record<string, { schema?: Schema }> };
  responses?: Record<string, { content?: Record<string, { schema?: Schema }> }>;
};
type Document = { paths: Record<string, Record<string, Operation>>; components: { schemas: Record<string, Schema> } };

/** Bind component refs to JSON Schema's standard $defs without changing validation constraints. */
function refs(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(refs);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      key === '$ref' && typeof child === 'string' ? child.replace('#/components/schemas/', 'urn:milagros:schemas#/$defs/') : refs(child),
    ]),
  );
}

describe('OpenAPI JSON Schema interoperability', () => {
  let app: FastifyInstance;
  let doc: Document;
  before(async () => {
    app = await buildTestApp();
    doc = app.swagger() as unknown as Document;
  });
  after(async () => app.close());

  const compiler = (document: Document) => {
    const ajv = new Ajv2020({ strict: true, validateFormats: false, allErrors: true });
    ajv.addKeyword({ keyword: 'example', valid: true }); // OpenAPI annotation, not a validation bypass.
    ajv.addSchema({ $id: 'urn:milagros:schemas', $defs: refs(document.components.schemas) });
    return ajv;
  };

  it('every emitted component and JSON request/response is valid against the 2020-12 meta-schema', () => {
    const ajv = new Ajv2020({ strict: true, validateFormats: false });
    const schemas: Array<[string, Schema]> = Object.entries(doc.components.schemas);
    for (const [path, operations] of Object.entries(doc.paths))
      for (const [method, op] of Object.entries(operations)) {
        for (const [contentType, media] of Object.entries(op.requestBody?.content ?? {}))
          if (media.schema) schemas.push([`${method} ${path} ${contentType} request`, media.schema]);
        for (const [status, response] of Object.entries(op.responses ?? {}))
          for (const [contentType, media] of Object.entries(response.content ?? {}))
            if (media.schema) schemas.push([`${method} ${path} ${status} ${contentType}`, media.schema]);
      }
    assert(schemas.length > 100);
    for (const [label, schema] of schemas) assert.equal(ajv.validateSchema(schema), true, `${label}: ${ajv.errorsText()}`);
  });

  it('current counter reasons compile strictly, accept [] and reject every nonempty value', () => {
    const schema = doc.paths['/api/v1/staff/normal-checkout/families/{id}']!.get!.responses!['200']!.content!['application/json']!.schema!;
    const properties = schema.properties as Record<string, Schema>;
    const branches = (properties.counter_reads!.items as Schema).oneOf as Schema[];
    const branch = branches.find((b) => ((b.properties as Record<string, Schema>).status!.enum as string[]).includes('current'))!;
    const reasons = (branch.properties as Record<string, Schema>).reasons!;
    const validate = compiler(doc).compile(refs(reasons) as Schema);
    assert.equal(validate([]), true);
    assert.equal(validate(['unexpected']), false);
    assert.equal(validate([{}]), false);
    assert.equal(validate({}), false);
  });

  it('strictly compiles the documented normal movement integration request and response closure', () => {
    const ajv = compiler(doc);
    const paths = [
      '/api/v1/dev/users',
      '/api/v1/auth/sign-in',
      '/api/v1/auth/sign-out',
      '/api/v1/auth/me',
      '/api/v1/devices',
      '/api/v1/staff/me',
      '/api/v1/staff/users',
      '/api/v1/staff/centre-readiness-centres',
      '/api/v1/staff/normal-checkout/context',
      '/api/v1/staff/normal-checkout/families/{id}',
      '/api/v1/staff/normal-checkout/families/{id}/source-options',
      '/api/v1/staff/normal-checkout/drafts',
      '/api/v1/staff/normal-checkout/confirmations',
      '/api/v1/staff/normal-checkout/checkouts',
      '/api/v1/staff/normal-checkout/commands/{uuid}',
      ...Object.keys(doc.paths).filter((p) => p.startsWith('/api/v1/staff/normal-transfer/')),
      '/api/v1/citizen/requests',
      '/api/v1/citizen/own-evacuation/stay-status',
      '/api/v1/citizen/own-evacuation/arrival-status',
      '/api/v1/citizen/own-evacuation/assistance',
      '/api/v1/citizen/own-evacuation/assistance-requests',
      '/api/v1/citizen/own-evacuation/assistance-commands/{id}',
      '/api/v1/citizen/own-evacuation',
      '/api/v1/citizen/own-evacuation/history',
    ];
    const seen = new Set<string>();
    const compile = (schema: Schema) => {
      const key = JSON.stringify(schema);
      if (!seen.has(key)) {
        ajv.compile(refs(schema) as Schema);
        seen.add(key);
      }
    };
    for (const path of paths) {
      assert(doc.paths[path], path);
      for (const op of Object.values(doc.paths[path]!)) {
        for (const media of Object.values(op.requestBody?.content ?? {})) if (media.schema) compile(media.schema);
        for (const response of Object.values(op.responses ?? {}))
          for (const media of Object.values(response.content ?? {})) if (media.schema) compile(media.schema);
      }
    }
    assert(seen.size > 20);
  });
});
