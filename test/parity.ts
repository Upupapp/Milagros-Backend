/**
 * Client parity: the files the backend vendors from the Admin Portal and the mobile app, how each is compared with its
 * source, and the recorded snapshot (test/fixtures/client-parity.json) that lets the gate check them without the clones.
 *
 * Two layers, both run by `npm test` (test/unit/portal-parity.test.ts, test/unit/catalog-parity.test.ts):
 * - always: each vendored copy must still hash to what the snapshot recorded, so an edit to a vendored file (a grant, a
 *   tab, a catalogue fee) fails the gate on any machine until it is re-vendored from the client and the snapshot refreshed;
 * - with the clones (scripts/parity-clients.mjs): each vendored copy must equal the live client file, so drift in the
 *   client fails the gate too. Without them the gate prints PARITY SKIPPED (scripts/run-tests.mjs).
 *
 * Refresh after re-vendoring: `npm run parity:refresh` (scripts/parity-refresh.ts), with the clones configured.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseMobileCatalog } from '../src/modules/catalog/dart-catalog.ts';
import { PORTAL_SCHEMA } from '../src/modules/catalog/schema.ts';
import { MOBILE_CATALOG } from '../src/modules/catalog/seed.ts';

export type Client = 'admin' | 'mobile';
/** Which test file runs the check: the access model (portal-parity) or the catalogue sources (catalog-parity). */
export type Group = 'access' | 'catalog';

interface ParityCheck {
  /** Stable name, the key in the snapshot. */
  id: string;
  group: Group;
  client: Client;
  /** The source file, relative to the client repo root. */
  source: string;
  /** The backend's vendored copy, normalised to what the client file should read as. */
  ours(): string;
  /** The client file's text, normalised the same way. */
  theirs(text: string): string;
}

export const SNAPSHOT_URL = new URL('./fixtures/client-parity.json', import.meta.url);

export interface Snapshot {
  note: string;
  /** The clone's HEAD when the snapshot was recorded; `branch` is null for a detached HEAD. */
  clients: Record<Client, { repo: string; commit: string; branch?: string | null }>;
  checks: Record<string, { client: Client; source: string; sha256: string }>;
}

const lf = (s: string) => s.replace(/\r\n/g, '\n');
const read = (rel: string) => lf(readFileSync(new URL(rel, import.meta.url), 'utf8'));
/** Non-null assertions (`x!.y`, `x![0]`, `[...x['k']!]`) are a strict-TS edit, so neither side keeps them. */
const noBang = (s: string) => s.replace(/!(\.|\[|\])/g, '$1');
/** Key-sorted, indented JSON, so equal data gives equal text and a mismatch diffs line by line. */
function canonical(value: unknown): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sort)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, sort((v as Record<string, unknown>)[k])]),
          )
        : v;
  return JSON.stringify(sort(value), null, 2);
}
export const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

/**
 * Undoes the documented vendoring edits in nav.ts and roles.ts: the `// VENDORED` header lines, `.ts` import paths,
 * TabGrant from ./types.ts, the exports the offices seed needs, non-null assertions, and the tab list coming from
 * ./defaults.ts (the withheld sub functions, src/modules/access/portal/defaults.ts) instead of ./nav.ts.
 */
function unvendor(s: string): string {
  return noBang(
    lf(s)
      .split('\n')
      .filter((l) => !l.startsWith('// VENDORED'))
      .join('\n')
      .replace(/\.ts';/g, "';")
      .replace(/import type \{ TabGrant \} from '\.\/types';/, "import { TabGrant } from './access';")
      .replace(/ from '\.\/defaults';/g, " from './nav';")
      .replace(/^export (interface OfficeSpec|type Line =|const OFFICES)/gm, '$1'),
  ).trim();
}

/** The part of the portal's access.ts that people.ts vendors: itemsOf, then the sample people (helpers and PEOPLE). */
function peopleOfAccess(src: string): string {
  const s = lf(src);
  const a = s.indexOf('export function itemsOf');
  const b = s.indexOf('const all = ');
  const end = s.indexOf('\n];', s.indexOf('export const PEOPLE'));
  if (a < 0 || b < 0 || end < 0) throw new Error('access.ts no longer has itemsOf and the sample people where parity expects them');
  return noBang(s.slice(a, s.indexOf('\n}\n', a) + 3) + '\n' + s.slice(b, end + 3)).trim();
}

export const CHECKS: ParityCheck[] = [
  {
    id: 'portal nav.ts',
    group: 'access',
    client: 'admin',
    source: 'src/app/core/nav.ts',
    ours: () => unvendor(read('../src/modules/access/portal/nav.ts')),
    theirs: (t) => noBang(lf(t)).trim(),
  },
  {
    id: 'portal roles.ts',
    group: 'access',
    client: 'admin',
    source: 'src/app/core/roles.ts',
    ours: () => unvendor(read('../src/modules/access/portal/roles.ts')),
    theirs: (t) => noBang(lf(t)).trim(),
  },
  {
    id: 'portal people.ts (access.ts itemsOf + PEOPLE)',
    group: 'access',
    client: 'admin',
    source: 'src/app/core/access.ts',
    ours: () => {
      const s = read('../src/modules/access/portal/people.ts');
      return noBang(s.slice(s.indexOf('export function itemsOf'))).trim();
    },
    theirs: peopleOfAccess,
  },
  {
    id: 'portal service-definition schema',
    group: 'catalog',
    client: 'admin',
    source: 'docs/service-builder/service-definition.schema.json',
    ours: () => canonical(PORTAL_SCHEMA),
    theirs: (t) => canonical(JSON.parse(t)),
  },
  {
    id: 'mobile catalogue (mock_catalog.dart)',
    group: 'catalog',
    client: 'mobile',
    source: 'Milagros-Mobile-App/lib/services/mock_catalog.dart',
    ours: () => canonical({ documentTypes: MOBILE_CATALOG.documentTypes, assistanceTypes: MOBILE_CATALOG.assistanceTypes }),
    theirs: (t) => canonical(parseMobileCatalog(lf(t))),
  },
];

export function readSnapshot(): Snapshot {
  return JSON.parse(readFileSync(SNAPSHOT_URL, 'utf8')) as Snapshot;
}
