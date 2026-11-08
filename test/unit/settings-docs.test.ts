/**
 * Every setting in the config schema is documented: in .env.example (except the two the recovery launcher sets in
 * code) and in the settings reference table of docs/production.md. The example file itself must parse.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { describe, it } from 'node:test';
import { ConfigSchema, parseConfig } from '../../src/config/env.ts';

const KEYS = Object.keys(ConfigSchema.shape);
const LAUNCHER_ONLY = new Set(['RECOVERY_EXISTING_STORE', 'RECOVERY_ORIGINAL_DATA_DIR']);

describe('settings documentation', () => {
  it('.env.example lists every setting (set or commented out)', () => {
    const example = readFileSync('.env.example', 'utf8');
    const missing = KEYS.filter((k) => !LAUNCHER_ONLY.has(k) && !new RegExp(`^#? ?${k}=`, 'm').test(example));
    assert.deepEqual(missing, []);
  });

  it('docs/production.md has a row for every setting', () => {
    const doc = readFileSync('docs/production.md', 'utf8');
    const missing = KEYS.filter((k) => !doc.includes(`| \`${k}\` |`));
    assert.deepEqual(missing, []);
  });

  it('.env.example parses as a valid development config', () => {
    const values = parseEnv(readFileSync('.env.example', 'utf8'));
    const c = parseConfig(values);
    assert.equal(c.NODE_ENV, 'development');
    assert.equal(c.DATA_ADAPTER, 'file');
  });
});
