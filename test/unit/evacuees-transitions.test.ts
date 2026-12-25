import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { AppError } from '../../src/lib/errors.ts';
import { UnavailableEvacuationAuthority } from '../../src/ports/evacuation-authority.ts';
import {
  activeOutsideFamily,
  arrive,
  assertPhysicalConfirmation,
  checkout,
  counts,
  familyView,
  moveTransfer,
  reserveTransfer,
  validateState,
  type PhysicalConfirmation,
  type State,
} from '../../src/modules/evacuees/transitions.ts';

const a = { centre_id: randomUUID(), room_id: randomUUID() };
const b = { centre_id: randomUUID(), room_id: randomUUID() };
const family = randomUUID();
const members = [randomUUID(), randomUUID(), randomUUID()];
const empty = (): State => ({ stays: [], transfers: [] });
const registered = () => arrive(empty(), family, members, a).state;
const error = (code: string) => (e: unknown) => e instanceof AppError && e.code === code;
const body = (ids: string[]) => ({
  member_ids: ids,
  destination: 'Synthetic verified destination',
  follow_up: 'Synthetic follow-up required',
});

describe('S06 independent transition foundation (not an enabled admission API)', () => {
  it('distinguishes partial arrival from whole-family count and leaves input untouched', () => {
    const input = empty();
    const result = arrive(input, family, members.slice(0, 2), a);
    assert.deepEqual(input, empty());
    assert.deepEqual(counts(result.state, a.centre_id), { present_persons: 2, present_families: 1, reserved_persons: 0 });
    assert.deepEqual(result.deltas, [{ placement: a, present: 2, reserved: 0 }]);
    assert.equal(
      result.state.stays.some((s) => s.member_id === members[2]),
      false,
    );
  });

  it('rejects duplicate IDs, active duplicate admissions and competing transfers', () => {
    assert.throws(() => arrive(empty(), family, [members[0]!, members[0]!], a));
    const state = registered();
    assert.throws(() => arrive(state, family, members, b), error('EVAC_ALREADY_ACTIVE'));
    const reserved = reserveTransfer(state, randomUUID(), family, members.slice(0, 2), b).state;
    assert.throws(() => reserveTransfer(reserved, randomUUID(), family, [members[1]!], b), error('EVAC_MEMBER_LOCKED'));
    assert.throws(() => checkout(reserved, family, body([members[0]!])), error('EVAC_MEMBER_LOCKED'));
  });

  it('reserves without arrival, departs without double occupancy, receives only with actual actor', () => {
    const id = randomUUID();
    const reserved = reserveTransfer(registered(), id, family, members.slice(0, 2), b);
    assert.deepEqual(reserved.deltas, [{ placement: b, present: 0, reserved: 2 }]);
    assert.equal(counts(reserved.state, a.centre_id).present_persons, 3);
    assert.deepEqual(counts(reserved.state, b.centre_id), { present_persons: 0, present_families: 0, reserved_persons: 2 });
    assert.throws(() => moveTransfer(reserved.state, id, 'receive', randomUUID()), error('EVAC_TRANSFER_TRANSITION'));
    const transit = moveTransfer(reserved.state, id, 'depart');
    assert.deepEqual(transit.deltas, [{ placement: a, present: -2, reserved: 0 }]);
    assert.equal(counts(transit.state, a.centre_id).present_persons, 1);
    assert.equal(counts(transit.state, b.centre_id).present_persons, 0);
    assert.throws(() => arrive(transit.state, family, [members[0]!], b), error('EVAC_MEMBER_LOCKED'));
    assert.throws(() => moveTransfer(transit.state, id, 'receive'), error('EVAC_RECEIVER_REQUIRED'));
    const receiver = randomUUID();
    const received = moveTransfer(transit.state, id, 'receive', receiver);
    assert.deepEqual(received.deltas, [{ placement: b, present: 2, reserved: -2 }]);
    assert.deepEqual(counts(received.state, b.centre_id), { present_persons: 2, present_families: 1, reserved_persons: 0 });
    assert.equal(received.state.transfers[0]!.receiver_user_id, receiver);
    assert.throws(() => moveTransfer(received.state, id, 'receive', receiver), error('EVAC_TRANSFER_TRANSITION'));
  });

  it('cancels a reservation without moving anyone; cannot fabricate a return after departure', () => {
    const id = randomUUID();
    const reserved = reserveTransfer(registered(), id, family, members, b).state;
    const cancelled = moveTransfer(reserved, id, 'cancel');
    assert.deepEqual(cancelled.deltas, [{ placement: b, present: 0, reserved: -3 }]);
    assert.equal(counts(cancelled.state, a.centre_id).present_persons, 3);
    assert.equal(counts(cancelled.state, b.centre_id).reserved_persons, 0);
    assert.throws(() => moveTransfer(moveTransfer(reserved, id, 'depart').state, id, 'cancel'), error('EVAC_TRANSFER_TRANSITION'));
    assert.throws(() => reserveTransfer(cancelled.state, id, family, members, b), error('EVAC_TRANSFER_EXISTS'));
  });

  it('partial and full checkout reconcile each room and count a remaining family once', () => {
    const other = { ...a, room_id: randomUUID() };
    let state = arrive(empty(), family, members.slice(0, 2), a).state;
    state = arrive(state, family, [members[2]!], other).state;
    const first = checkout(state, family, body([members[0]!]));
    assert.equal(counts(first.state, a.centre_id).present_families, 1);
    assert.equal(counts(first.state, a.centre_id).present_persons, 2);
    const last = checkout(first.state, family, body(members.slice(1)));
    assert.deepEqual(last.deltas, [
      { placement: a, present: -1, reserved: 0 },
      { placement: other, present: -1, reserved: 0 },
    ]);
    assert.deepEqual(counts(last.state, a.centre_id), { present_persons: 0, present_families: 0, reserved_persons: 0 });
    assert.throws(() => checkout(last.state, family, body([members[0]!])), error('EVAC_MEMBER_NOT_PRESENT'));
    assert.equal(counts(arrive(last.state, family, [members[0]!], a).state, a.centre_id).present_persons, 1);
  });

  it('a stay that ended is history once its person is taken off the household; anyone inside or on the way still counts', () => {
    const [head, gone, other] = members as [string, string, string],
      left = [head, other],
      inside = registered();
    assert.equal(activeOutsideFamily(inside, family, members), false);
    assert.equal(activeOutsideFamily(inside, family, left), true);
    assert.equal(activeOutsideFamily(inside, randomUUID(), members), true);
    const id = randomUUID(),
      reserved = reserveTransfer(inside, id, family, [gone, other], b).state,
      moved = moveTransfer(moveTransfer(reserved, id, 'depart').state, id, 'receive', randomUUID()).state,
      out = checkout(moved, family, body([gone])).state;
    assert.equal(activeOutsideFamily(moved, family, left), true);
    assert.equal(activeOutsideFamily(out, family, left), false);
    const seen = familyView(out, left);
    assert.deepEqual(seen.stays.map((s) => s.member_id).sort(), [...left].sort());
    assert.deepEqual(
      seen.transfers.map((t) => t.member_ids),
      [[other]],
    );
    assert.deepEqual(familyView(out, [head]).transfers, []);
    assert.deepEqual([out.stays.length, out.transfers[0]!.member_ids.length], [3, 2], 'the record itself keeps everyone');
    assert.deepEqual(familyView(reserved, left), reserved, 'an open move and whoever is inside are never left out');
  });

  it('requires destination/follow-up and forbids unrelated families or same-centre transfer', () => {
    assert.throws(() => checkout(registered(), family, { ...body(members), destination: ' ' }));
    assert.throws(() => checkout(registered(), randomUUID(), body(members)), error('EVAC_MEMBER_NOT_PRESENT'));
    assert.throws(
      () => reserveTransfer(registered(), randomUUID(), family, members, { ...a, room_id: randomUUID() }),
      error('EVAC_SAME_CENTRE'),
    );
    assert.throws(() => reserveTransfer(registered(), randomUUID(), family, [randomUUID()], b), error('EVAC_MEMBER_NOT_PRESENT'));
  });

  it('rejects corrupt persisted member/transfer state before planning mutations', () => {
    const state = registered();
    assert.throws(() => validateState({ ...state, stays: [...state.stays, state.stays[0]!] }), error('EVAC_DUPLICATE_MEMBER'));
    assert.throws(
      () => validateState({ stays: [{ ...state.stays[0]!, state: 'in_transit', placement: null }], transfers: [] }),
      error('EVAC_TRANSFER_STATE'),
    );
    const reserved = reserveTransfer(state, randomUUID(), family, members, b).state;
    assert.throws(() => validateState({ ...reserved, stays: [] }), error('EVAC_TRANSFER_STATE'));
    assert.throws(() => validateState({ ...state, stays: [{ ...state.stays[0]!, state: 'departed' }] }));
  });

  it('fresh confirmation is actor, family, selected-member, revision and purpose scoped', () => {
    const now = new Date('2026-10-16T00:00:00.000Z');
    const confirmation: PhysicalConfirmation = {
      token_id: randomUUID(),
      actor_user_id: randomUUID(),
      family_id: family,
      member_ids: members.slice(0, 2),
      draft_revision: 4,
      expected_version: 2,
      purpose: 'departure',
      expires_at: '2026-10-16T00:02:00.000Z',
    };
    const command = { ...confirmation };
    assert.doesNotThrow(() => assertPhysicalConfirmation(confirmation, command, now));
    assert.doesNotThrow(() => assertPhysicalConfirmation(confirmation, { ...command, member_ids: [...command.member_ids].reverse() }, now));
    for (const patch of [
      { actor_user_id: randomUUID() },
      { family_id: randomUUID() },
      { member_ids: [members[0]!] },
      { draft_revision: 5 },
      { expected_version: 3 },
      { purpose: 'arrival' as const },
    ]) {
      assert.throws(() => assertPhysicalConfirmation(confirmation, { ...command, ...patch }, now), error('EVAC_CONFIRMATION_STALE'));
    }
    // A -> B -> A increments server draft revision twice; reverting selected members cannot revive revision4.
    assert.throws(() => assertPhysicalConfirmation(confirmation, { ...command, draft_revision: 6 }, now), error('EVAC_CONFIRMATION_STALE'));
    assert.throws(
      () => assertPhysicalConfirmation(confirmation, command, new Date(confirmation.expires_at)),
      error('EVAC_CONFIRMATION_STALE'),
    );
    assert.throws(() => assertPhysicalConfirmation(confirmation, command, new Date('invalid')), error('EVAC_CONFIRMATION_STALE'));
  });

  it('all subsets conserve physical and reserved counters across partial transfer and checkout', () => {
    for (let mask = 1; mask < 8; mask++) {
      const chosen = members.filter((_, i) => mask & (1 << i));
      const id = randomUUID();
      const start = registered();
      const reserved = reserveTransfer(start, id, family, chosen, b);
      const departed = moveTransfer(reserved.state, id, 'depart');
      const received = moveTransfer(departed.state, id, 'receive', randomUUID());
      const out = checkout(received.state, family, body(chosen));
      const stages = [reserved, departed, received, out];
      let expectedA = 3;
      let expectedB = 0;
      let reservedB = 0;
      for (const transition of stages) {
        for (const d of transition.deltas) {
          if (d.placement.centre_id === a.centre_id) expectedA += d.present;
          else {
            expectedB += d.present;
            reservedB += d.reserved;
          }
        }
        assert.equal(counts(transition.state, a.centre_id).present_persons, expectedA);
        assert.deepEqual(counts(transition.state, b.centre_id), {
          present_persons: expectedB,
          present_families: expectedB ? 1 : 0,
          reserved_persons: reservedB,
        });
        assert.ok(expectedA >= 0 && expectedB >= 0 && reservedB >= 0);
      }
      assert.equal(expectedA, 3 - chosen.length);
      assert.equal(expectedB, 0);
      assert.equal(reservedB, 0);
    }
  });

  it('unavailable authority returns503 without even accessing a repository', async () => {
    const tx = {
      repo: () => {
        throw new Error('No writes or reads should occur');
      },
    };
    await new UnavailableEvacuationAuthority().assertScope(tx, {
      actor_user_id: randomUUID(),
      acting_person_id: 'synthetic',
      placements: [],
    });
    await assert.rejects(
      new UnavailableEvacuationAuthority().assertScope(tx, { actor_user_id: randomUUID(), acting_person_id: 'synthetic', placements: [a] }),
      (e) => e instanceof AppError && e.statusCode === 503,
    );
    await assert.rejects(
      new UnavailableEvacuationAuthority().apply(tx, {
        actor_user_id: randomUUID(),
        acting_person_id: 'synthetic',
        centre_versions: {},
        family_id: family,
        needs_revision: 1,
        destinations: [a],
        deltas: [{ placement: a, present: 1, reserved: 0 }],
      }),
      (e) => e instanceof AppError && e.statusCode === 503 && e.code === 'EVAC_CENTRE_AUTHORITY_UNAVAILABLE',
    );
  });
});
