import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

// The vendored portal model must stay identical to the Admin Portal source apart from documented edits.
import { ADMIN_REPO } from '../clients.ts';
const ADMIN = `${ADMIN_REPO}/src/app/core`;
const strip = (s: string) =>
  s
    .split('\n')
    .filter((l) => !l.startsWith('// VENDORED'))
    .join('\n')
    .replace(/\.ts';/g, "';")
    .replace(/import type \{ TabGrant \} from '\.\/types';/, "import { TabGrant } from './access';")
    .replace(/^export (interface OfficeSpec|type Line =|const OFFICES)/gm, '$1')
    .replace(/!(\.|\[)/g, '$1');

describe('vendored Admin Portal model', { skip: !existsSync(ADMIN) && 'admin clone not present' }, () => {
  it('people.ts matches itemsOf + PEOPLE in access.ts', () => {
    const src = readFileSync(`${ADMIN}/access.ts`, 'utf8');
    const block = src.slice(src.indexOf('export function itemsOf'), src.indexOf('\n];', src.indexOf('export const PEOPLE')) + 3);
    const ours = readFileSync(new URL('../../src/modules/access/portal/people.ts', import.meta.url), 'utf8');
    const body = ours.slice(ours.indexOf('export function itemsOf')).replace(/!(\.|\[)/g, '$1');
    assert.equal(body.trim(), block.trim());
  });

  for (const f of ['nav.ts', 'roles.ts']) {
    it(`${f} matches the portal source`, () => {
      const ours = strip(readFileSync(new URL(`../../src/modules/access/portal/${f}`, import.meta.url), 'utf8'));
      assert.equal(ours.trim(), readFileSync(`${ADMIN}/${f}`, 'utf8').trim());
    });
  }
});
