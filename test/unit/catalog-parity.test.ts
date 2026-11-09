import { describe } from 'node:test';
import { parityTests } from '../parity-tests.ts';

// The vendored service-definition schema must match the portal docs, and src/seed/mobile-catalog.json must stay what
// scripts/import-mobile-catalog.ts makes of the app's mock_catalog.dart. See test/parity.ts.
describe('catalogue sources (Sprint 12)', () => parityTests('catalog'));
