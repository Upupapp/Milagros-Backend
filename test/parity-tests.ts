import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { it } from 'node:test';
import { ADMIN_REPO, MOBILE_REPO, adminPresent, mobilePresent } from './clients.ts';
import { CHECKS, readSnapshot, sha256, type Group } from './parity.ts';

const REFRESH = 're-vendor it from the client, then run `npm run parity:refresh` with the clones configured (see test/parity.ts)';

/** The always-on snapshot check and the live-client check for every vendored file in one group (see test/parity.ts). */
export function parityTests(group: Group): void {
  const snapshot = readSnapshot();
  for (const c of CHECKS.filter((x) => x.group === group)) {
    const recorded = snapshot.checks[c.id];
    const at = `${snapshot.clients[c.client].repo} ${c.source} @ ${snapshot.clients[c.client].commit.slice(0, 7)}`;

    it(`${c.id}: the vendored copy is the recorded ${at}`, () => {
      assert.ok(recorded, `no snapshot for "${c.id}"; ${REFRESH}`);
      assert.equal(recorded.source, c.source, `snapshot source for "${c.id}"; ${REFRESH}`);
      assert.equal(sha256(c.ours()), recorded.sha256, `the vendored copy of ${c.source} changed since the snapshot; ${REFRESH}`);
    });

    const repo = c.client === 'admin' ? ADMIN_REPO : MOBILE_REPO;
    const present = c.client === 'admin' ? adminPresent() : mobilePresent();
    it(`${c.id}: matches the live client`, { skip: !present && `PARITY SKIPPED: ${c.client} clone not present at ${repo}` }, () => {
      assert.equal(
        c.ours(),
        c.theirs(readFileSync(resolve(repo, c.source), 'utf8')),
        `${c.source} drifted from the vendored copy; ${REFRESH}`,
      );
    });
  }
}
