import { describe } from 'node:test';
import { parityTests } from '../parity-tests.ts';

// The vendored Admin Portal access model (src/modules/access/portal/{nav,roles,people}.ts) must stay identical to the
// portal source apart from documented edits. See test/parity.ts.
describe('vendored Admin Portal model', () => parityTests('access'));
