import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { before, describe, it } from 'node:test';
import { buildTestApp } from '../helpers.ts';

/**
 * API v1 freeze (Sprint 28): docs/openapi-v1.json is the frozen contract. The live API may add operations,
 * optional fields and responses, but must not remove or rename an operation, drop a documented status code,
 * or make a request field required that was optional. Breaking changes need /api/v2 (see docs/api-changelog.md).
 * After an additive change: `npm run openapi:freeze` and add a changelog line.
 */
type Schema = { $ref?: string; properties?: Record<string, Schema>; required?: string[]; anyOf?: Schema[] };
type Op = {
  operationId?: string;
  responses?: Record<string, { content?: Record<string, { schema?: Schema }> }>;
  parameters?: Array<{ name: string; in: string; required?: boolean }>;
  requestBody?: { content?: Record<string, { schema?: Schema }> };
};
type Doc = { info: { version: string }; paths: Record<string, Record<string, Op>>; components?: { schemas?: Record<string, Schema> } };
const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

/** The live document, built once for the whole file: every snapshot below is checked against the same app's routes. */
let liveDoc: Promise<Doc> | undefined;
const liveDocument = () =>
  (liveDoc ??= (async () => {
    const app = await buildTestApp();
    try {
      return app.swagger() as unknown as Doc;
    } finally {
      await app.close();
    }
  })());

function ops(doc: Doc) {
  const out = new Map<string, Op>();
  for (const [path, item] of Object.entries(doc.paths))
    for (const [m, op] of Object.entries(item)) if (METHODS.includes(m)) out.set(`${m.toUpperCase()} ${path}`, op);
  return out;
}
const bodyRequired = (doc: Doc, op: Op): string[] => {
  let s = op.requestBody?.content?.['application/json']?.schema;
  if (s?.$ref) s = doc.components?.schemas?.[s.$ref.split('/').pop()!];
  if (s?.anyOf) s = s.anyOf.find((x) => x.properties) ?? s;
  return s?.required ?? [];
};

/** Top-level properties of each 2xx JSON response (refs and anyOf branches resolved one level). */
const responseProps = (doc: Doc, op: Op): Map<string, Set<string>> => {
  const out = new Map<string, Set<string>>();
  for (const [code, r] of Object.entries(op.responses ?? {})) {
    if (!code.startsWith('2')) continue;
    let s = r.content?.['application/json']?.schema;
    if (s?.$ref) s = doc.components?.schemas?.[s.$ref.split('/').pop()!];
    const branches = s?.anyOf ?? (s ? [s] : []);
    const props = new Set<string>();
    for (let b of branches) {
      if (b.$ref) b = doc.components?.schemas?.[b.$ref.split('/').pop()!] ?? b;
      for (const k of Object.keys(b.properties ?? {})) props.add(k);
    }
    out.set(code, props);
  }
  return out;
};

const load = (name: string) => JSON.parse(readFileSync(new URL(`../../docs/${name}`, import.meta.url), 'utf8')) as Doc;

/**
 * v1.1 (additive) keeps the original 1.0.0 snapshot (docs/openapi-v1.0.0.json) as a permanent baseline: the live API
 * must still satisfy it, whatever later minor versions add. Each released 1.x snapshot is kept the same way
 * (v1.1.1 added docs/openapi-v1.1.0.json; v1.1.2 added docs/openapi-v1.1.1.json; v1.1.3 added docs/openapi-v1.1.2.json; v1.1.4 added docs/openapi-v1.1.3.json; v1.1.5 added docs/openapi-v1.1.4.json; v1.1.6 added docs/openapi-v1.1.5.json). docs/openapi-v1.json is the latest frozen 1.x.
 * A fix that changes a status code keeps the old code documented (e.g. upload: 413 added, 422 kept for wrong types).
 */
for (const [version, file] of [
  ['1.0.0', 'openapi-v1.0.0.json'],
  ['1.1.0', 'openapi-v1.1.0.json'],
  ['1.1.1', 'openapi-v1.1.1.json'],
  ['1.1.2', 'openapi-v1.1.2.json'],
  ['1.1.3', 'openapi-v1.1.3.json'],
  ['1.1.4', 'openapi-v1.1.4.json'],
  ['1.1.5', 'openapi-v1.1.5.json'],
] as const)
  describe(`API v${version} baseline stays intact`, () => {
    let live: Doc;
    const base = load(file);
    before(async () => {
      live = await liveDocument();
    });

    it(`is the ${version} snapshot`, () => assert.equal(base.info.version, version));

    it(`keeps every ${version} operation, operationId, status code and response field; no input became required`, () => {
      const now = ops(live);
      const problems: string[] = [];
      for (const [key, op] of ops(base)) {
        const cur = now.get(key);
        if (!cur) {
          problems.push(`${key} was removed`);
          continue;
        }
        if (cur.operationId !== op.operationId) problems.push(`${key} operationId changed`);
        for (const code of Object.keys(op.responses ?? {}))
          if (!(code in (cur.responses ?? {}))) problems.push(`${key} no longer documents ${code}`);
        const was = new Set(bodyRequired(base, op));
        for (const f of bodyRequired(live, cur)) if (!was.has(f)) problems.push(`${key} body field "${f}" became required`);
        const liveProps = responseProps(live, cur);
        for (const [code, props] of responseProps(base, op))
          for (const p of props) if (!liveProps.get(code)?.has(p)) problems.push(`${key} ${code} lost response field "${p}"`);
      }
      assert.deepEqual(problems, []);
    });
  });

describe('API v1 freeze', () => {
  let live: Doc;
  const frozen = load('openapi-v1.json');
  before(async () => {
    live = await liveDocument();
  });

  it('is version 1.x', () => {
    assert.match(frozen.info.version, /^1\./);
    assert.equal(live.info.version.split('.')[0], frozen.info.version.split('.')[0]);
  });

  it('keeps every frozen operation, its operationId and its documented status codes', () => {
    const now = ops(live);
    const problems: string[] = [];
    for (const [key, op] of ops(frozen)) {
      const cur = now.get(key);
      if (!cur) {
        problems.push(`${key} was removed`);
        continue;
      }
      if (cur.operationId !== op.operationId) problems.push(`${key} operationId ${op.operationId} → ${cur.operationId}`);
      for (const code of Object.keys(op.responses ?? {}))
        if (!(code in (cur.responses ?? {}))) problems.push(`${key} no longer documents ${code}`);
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
      for (const p of (cur.parameters ?? []).filter((x) => x.required && x.in !== 'path'))
        if (!wasQ.has(`${p.in}:${p.name}`)) problems.push(`${key} ${p.in} "${p.name}" became required`);
    }
    assert.deepEqual(problems, []);
  });

  it('has no live operation missing from the snapshot (run `npm run openapi:freeze` after additive changes)', () => {
    const frozenKeys = new Set(ops(frozen).keys());
    assert.deepEqual(
      [...ops(live).keys()].filter((k) => !frozenKeys.has(k)),
      [],
    );
  });
});
