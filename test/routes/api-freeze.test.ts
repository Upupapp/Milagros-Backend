import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildTestApp } from '../helpers.ts';

/**
 * API v1 freeze (Sprint 28): docs/openapi-v1.json is the frozen contract. The live API may add operations,
 * optional fields and responses, but must not remove or rename an operation, drop a documented status code,
 * or make a request field required that was optional. Breaking changes need /api/v2 (see docs/api-changelog.md).
 * After an additive change: `npm run openapi:freeze` and add a changelog line.
 */
type Schema = { $ref?: string; properties?: Record<string, Schema>; required?: string[]; anyOf?: Schema[] };
type Op = { operationId?: string; responses?: Record<string, unknown>; parameters?: Array<{ name: string; in: string; required?: boolean }>; requestBody?: { content?: Record<string, { schema?: Schema }> } };
type Doc = { info: { version: string }; paths: Record<string, Record<string, Op>>; components?: { schemas?: Record<string, Schema> } };
const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

function ops(doc: Doc) {
  const out = new Map<string, Op>();
  for (const [path, item] of Object.entries(doc.paths)) for (const [m, op] of Object.entries(item)) if (METHODS.includes(m)) out.set(`${m.toUpperCase()} ${path}`, op);
  return out;
}
const bodyRequired = (doc: Doc, op: Op): string[] => {
  let s = op.requestBody?.content?.['application/json']?.schema;
  if (s?.$ref) s = doc.components?.schemas?.[s.$ref.split('/').pop()!];
  if (s?.anyOf) s = s.anyOf.find((x) => x.properties) ?? s;
  return s?.required ?? [];
};

describe('API v1 freeze', () => {
  let app: FastifyInstance;
  let live: Doc;
  const frozen = JSON.parse(readFileSync(new URL('../../docs/openapi-v1.json', import.meta.url), 'utf8')) as Doc;
  before(async () => {
    app = await buildTestApp();
    live = app.swagger() as unknown as Doc;
  });
  after(async () => app.close());

  it('is version 1.x', () => {
    assert.match(frozen.info.version, /^1\./);
    assert.equal(live.info.version.split('.')[0], frozen.info.version.split('.')[0]);
  });

  it('keeps every frozen operation, its operationId and its documented status codes', () => {
    const now = ops(live);
    const problems: string[] = [];
    for (const [key, op] of ops(frozen)) {
      const cur = now.get(key);
      if (!cur) { problems.push(`${key} was removed`); continue; }
      if (cur.operationId !== op.operationId) problems.push(`${key} operationId ${op.operationId} → ${cur.operationId}`);
      for (const code of Object.keys(op.responses ?? {})) if (!(code in (cur.responses ?? {}))) problems.push(`${key} no longer documents ${code}`);
    }
    assert.deepEqual(problems, []);
  });

  it('does not make optional inputs required', () => {
    const now = ops(live);
    const problems: string[] = [];
    for (const [key, op] of ops(frozen)) {
      const cur = now.get(key);
      if (!cur) continue;
      const was = new Set(bodyRequired(frozen, op));
      for (const f of bodyRequired(live, cur)) if (!was.has(f)) problems.push(`${key} body field "${f}" became required`);
      const wasQ = new Set((op.parameters ?? []).filter((p) => p.required).map((p) => `${p.in}:${p.name}`));
      for (const p of (cur.parameters ?? []).filter((x) => x.required && x.in !== 'path')) if (!wasQ.has(`${p.in}:${p.name}`)) problems.push(`${key} ${p.in} "${p.name}" became required`);
    }
    assert.deepEqual(problems, []);
  });

  it('has no live operation missing from the snapshot (run `npm run openapi:freeze` after additive changes)', () => {
    const frozenKeys = new Set(ops(frozen).keys());
    assert.deepEqual([...ops(live).keys()].filter((k) => !frozenKeys.has(k)), []);
  });
});
