import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { C } from '../../src/data/collections.ts';
import { AppError } from '../../src/lib/errors.ts';
import { canonicalFamily, evacuationFamily, qrFamily } from '../../src/modules/evacuees/identity.ts';
import { ensureHousehold } from '../../src/modules/residents/households.ts';
import { issueOnVerification } from '../../src/modules/residentid/service.ts';
import { buildDemoApp, PERLITA, NICANOR } from '../helpers.ts';

const error = (code: string) => (e: unknown) => e instanceof AppError && e.code === code;
describe('S06 current canonical identity foundation; no runtime admission API', () => {
  it('resolves head/member IDs only, never expands household other-family summaries, and invalidates edits/reverts', async () => {
    const app = await buildDemoApp();
    try {
      const tx = app.deps.store;
      const account = (await tx.repo(C.residentAccounts).findOne({ email: PERLITA }))!;
      const { family, household } = await tx.run((t) => ensureHousehold(t, account));
      const first = await canonicalFamily(tx, family.id);
      assert.equal(first.identity, 'verified_account');
      assert.equal(first.family_id, family.id);
      assert.equal(first.member_ids.includes(family.head_individual_id), true);
      assert.equal('medical' in first, false);
      assert.equal('name' in first, false);
      await tx.repo(C.households).update(household.id, {
        other_families: [
          {
            family_id: 'summary-not-canonical',
            family_name: 'Synthetic',
            head_name: 'Synthetic',
            members: [{ name: 'Synthetic member', relationship: 'Child' }],
          },
        ],
      });
      const changed = await canonicalFamily(tx, family.id);
      assert.deepEqual(changed.member_ids, first.member_ids);
      assert.notEqual(changed.fingerprint, first.fingerprint);
      await tx.repo(C.households).update(household.id, { other_families: household.other_families });
      assert.notEqual((await canonicalFamily(tx, family.id)).fingerprint, first.fingerprint);
      await tx.repo(C.families).update(family.id, { household_id: 'missing' });
      await assert.rejects(canonicalFamily(tx, family.id));
    } finally {
      await app.close();
    }
  });

  it('valid signature lookup never admits and rechecks demo approval, generation, expiry, suspension and current verification', async () => {
    const app = await buildDemoApp();
    try {
      const { store: tx, clock, idSigner } = app.deps;
      const account = (await tx.repo(C.residentAccounts).findOne({ email: PERLITA }))!;
      await tx.run((t) => ensureHousehold(t, account));
      const card = await tx.run((t) => issueOnVerification(t, account, clock.now().toISOString(), 1));
      const token = idSigner.sign({
        v: 1,
        n: card.number,
        g: card.generation,
        exp: card.valid_until,
        iat: Math.floor(clock.now().getTime() / 1000),
      });
      await assert.rejects(qrFamily(tx, idSigner, token, clock.now(), false), error('EVAC_QR_UNAVAILABLE'));
      const before = tx.revision(C.residentIds.name);
      const resolved = await qrFamily(tx, idSigner, token, clock.now(), true);
      assert.equal(resolved.arrival_confirmed, false);
      assert.equal(resolved.admission_authorized, false);
      assert.equal(tx.revision(C.residentIds.name), before);
      await assert.rejects(qrFamily(tx, idSigner, 'forged', clock.now(), true), error('EVAC_QR_INVALID'));
      await tx.repo(C.residentIds).update(card.id, { generation: card.generation + 1 });
      await assert.rejects(qrFamily(tx, idSigner, token, clock.now(), true), error('EVAC_QR_NOT_CURRENT'));
      await tx.repo(C.residentIds).update(card.id, { generation: card.generation, status: 'Suspended' });
      await assert.rejects(qrFamily(tx, idSigner, token, clock.now(), true), error('EVAC_QR_NOT_CURRENT'));
      await tx.repo(C.residentIds).update(card.id, { status: 'Active' });
      await assert.rejects(qrFamily(tx, idSigner, token, new Date(`${card.valid_until}T16:00:00Z`), true), error('EVAC_QR_NOT_CURRENT'));
      await tx.repo(C.residentAccounts).update(account.id, { status: 'Pending Review' });
      await assert.rejects(qrFamily(tx, idSigner, token, clock.now(), true), error('EVAC_QR_NOT_CURRENT'));
    } finally {
      await app.close();
    }
  });

  it('manual resolution keeps unverified identity explicit and fails closed on blocked/mismatched household', async () => {
    const app = await buildDemoApp();
    try {
      const tx = app.deps.store;
      const account = (await tx.repo(C.residentAccounts).findOne({ email: NICANOR }))!;
      const { family, household } = await tx.run((t) => ensureHousehold(t, account));
      assert.equal((await canonicalFamily(tx, family.id)).identity, 'manual_confirmation_required');
      // Owner decision 10 Dec 2026: no app sign-in is fine for evacuation, never for relief or QR paths.
      const userId = account.user_id;
      await tx.repo(C.residentAccounts).update(account.id, { user_id: null });
      const walkIn = await evacuationFamily(tx, family.id);
      assert.equal(walkIn.owner_user_id, null);
      assert.equal(walkIn.app_sign_in, false);
      assert.equal(walkIn.identity, 'manual_confirmation_required');
      await assert.rejects(canonicalFamily(tx, family.id), error('EVAC_ACCOUNT_BLOCKED'));
      await tx.repo(C.residentAccounts).update(account.id, { user_id: userId });
      await tx.repo(C.users).update(userId!, { disabled_at: app.deps.clock.now().toISOString() });
      await assert.rejects(evacuationFamily(tx, family.id), error('EVAC_ACCOUNT_BLOCKED'));
      // Only a count of who is at a center reads such a family: whoever is inside stays inside (25 Dec 2026).
      const counted = async () => (await evacuationFamily(tx, family.id, { closedAccount: true })).member_ids;
      assert.deepEqual(await counted(), walkIn.member_ids);
      await tx.repo(C.users).update(userId!, { disabled_at: null });
      await tx.repo(C.residentAccounts).update(account.id, { blocked: true });
      await assert.rejects(canonicalFamily(tx, family.id), error('EVAC_ACCOUNT_BLOCKED'));
      await assert.rejects(evacuationFamily(tx, family.id), error('EVAC_ACCOUNT_BLOCKED'));
      assert.deepEqual(await counted(), walkIn.member_ids);
      await tx.repo(C.residentAccounts).update(account.id, { blocked: false });
      await tx.repo(C.households).update(household.id, { owner_account_id: 'unrelated' });
      await assert.rejects(canonicalFamily(tx, family.id), error('EVAC_IDENTITY_INCONSISTENT'));
      await assert.rejects(counted(), error('EVAC_IDENTITY_INCONSISTENT'));
    } finally {
      await app.close();
    }
  });
});
