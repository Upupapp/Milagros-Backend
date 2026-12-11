// Centre teams (Postgres QA): "the same team again changes nothing" compares members field by field. Postgres keeps them
// as jsonb, which reorders each member's keys, so a JSON-text comparison never matched there.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CentreTeamMember } from '../../src/data/collections.ts';
import { sameTeam } from '../../src/modules/disasters/teams.ts';

const m = (person_id: string, role: 'leader' | 'member'): CentreTeamMember => ({ kind: 'staff', person_id, role });
/** A member as jsonb gives it back: keys shortest first, then by name ({"kind","role","person_id"}). */
const asJsonb = (x: CentreTeamMember) =>
  JSON.parse(
    `{"kind":${JSON.stringify(x.kind)},"role":${JSON.stringify(x.role)},"person_id":${JSON.stringify(x.person_id)}}`,
  ) as CentreTeamMember;

describe('centre teams: the same team', () => {
  const sent = [m('mswdo2', 'member'), m('mdrrmo1', 'leader')];
  const stored = [m('mdrrmo1', 'leader'), m('mswdo2', 'member')].map(asJsonb);

  it('matches when only the member keys are in another order (jsonb) or the leader is sent last', () => {
    assert.notEqual(JSON.stringify(stored[0]), JSON.stringify(m('mdrrmo1', 'leader')), 'the stored keys really are in another order');
    assert.ok(sameTeam(stored, sent));
    assert.ok(sameTeam(sent, sent));
    assert.ok(sameTeam([], []));
  });

  it('differs on another person, another role, another member order, or a member added or removed', () => {
    assert.ok(!sameTeam(stored, [m('mdrrmo1', 'leader'), m('mswdo1', 'member')]));
    assert.ok(!sameTeam(stored, [m('mswdo2', 'leader'), m('mdrrmo1', 'member')]));
    assert.ok(!sameTeam([m('a', 'leader'), m('b', 'member'), m('c', 'member')], [m('a', 'leader'), m('c', 'member'), m('b', 'member')]));
    assert.ok(!sameTeam(stored, [m('mdrrmo1', 'leader')]));
    assert.ok(!sameTeam(stored, [...sent, m('mswdo1', 'member')]));
  });
});
