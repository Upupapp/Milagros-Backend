import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { KIND_KEYS, handlerOf } from '../../src/modules/imports/registry.ts';
import { buildDemoApp } from '../helpers.ts';

/**
 * 27 Dec 2026: the two example rows of the Tulong template had 13 cells under 14 columns, so the birth date stood under
 * "Suffix" and everything after it one column to the left.
 */
describe('Import templates: the example rows', () => {
  let app: FastifyInstance;
  before(async () => {
    app = await buildDemoApp();
  });
  after(() => app.close());

  for (const kind of KIND_KEYS)
    it(`${kind}: one cell under each column`, async () => {
      const h = handlerOf(kind)!;
      const fields = await h.fields(app.deps.store);
      for (const row of h.examples) assert.equal(row.length, fields.length, row.join(' | '));
    });
});
