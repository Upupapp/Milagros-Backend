import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { ADMIN_REPO, MOBILE_REPO } from '../clients.ts';
import { parseMobileCatalog } from '../../src/modules/catalog/dart-catalog.ts';
import { PORTAL_SCHEMA } from '../../src/modules/catalog/schema.ts';
import { MOBILE_CATALOG } from '../../src/modules/catalog/seed.ts';

const SCHEMA = `${ADMIN_REPO}/docs/service-builder/service-definition.schema.json`;
const DART = `${MOBILE_REPO}/Milagros-Mobile-App/lib/services/mock_catalog.dart`;

describe('catalogue sources (Sprint 12)', () => {
  it('the vendored service-definition schema matches the portal docs', { skip: !existsSync(SCHEMA) && 'admin clone not present' }, () => {
    assert.deepEqual(PORTAL_SCHEMA, JSON.parse(readFileSync(SCHEMA, 'utf8')));
  });
  it('src/seed/mobile-catalog.json matches mock_catalog.dart', { skip: !existsSync(DART) && 'mobile clone not present' }, () => {
    const parsed = parseMobileCatalog(readFileSync(DART, 'utf8'));
    assert.deepEqual({ documentTypes: MOBILE_CATALOG.documentTypes, assistanceTypes: MOBILE_CATALOG.assistanceTypes }, parsed);
  });
});
