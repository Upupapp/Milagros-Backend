import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  forgetSameAccounts,
  recipientAliases,
  rememberMemberAlias,
  rememberSameAccounts,
  rememberSamePerson,
} from '../../src/modules/residents/identity-aliases.ts';
import { buildDemoApp } from '../helpers.ts';

it('two rows of one person without an account count as one person; only two real accounts stay unclear (2 Jan 2027)', async () => {
  const app = await buildDemoApp();
  try {
    const tx = app.deps.store;
    await rememberSamePerson(tx, 'row-kept', 'row-gone');
    const known = await recipientAliases(tx, ['member:row-gone']);
    assert.deepEqual(known.keys, ['account:same:row-kept', 'member:row-gone', 'member:row-kept'], 'what either row was given is found');
    assert.equal(known.ambiguous, false);
    await rememberMemberAlias(tx, { id: 'row-kept', linked_account_id: 'account-one' });
    assert.equal((await recipientAliases(tx, ['member:row-gone'])).ambiguous, false, 'one real account beside the mark is clear');
    await rememberMemberAlias(tx, { id: 'row-kept', linked_account_id: 'account-two' });
    assert.equal((await recipientAliases(tx, ['member:row-gone'])).ambiguous, true);
  } finally {
    await app.close();
  }
});

it('two accounts of one person count as one person until they are said to be two (2 Jan 2027)', async () => {
  const app = await buildDemoApp();
  try {
    const tx = app.deps.store;
    const kept = { id: 'person-kept', account_id: 'account-kept' };
    const gone = { id: 'person-gone', account_id: 'account-gone' };
    // The line in the household first stood for the second account, and was given to the one that is kept.
    for (const { account_id } of [gone, kept]) await rememberMemberAlias(tx, { id: 'line', linked_account_id: account_id });
    assert.equal((await recipientAliases(tx, ['member:line'])).ambiguous, true, 'one line beside two accounts');
    await rememberSameAccounts(tx, kept, gone, 'line');
    for (const from of ['member:line', 'account:account-kept', 'account:account-gone']) {
      const known = await recipientAliases(tx, [from]);
      assert.equal(known.ambiguous, false, from);
      for (const key of ['account:account-kept', 'account:account-gone', 'member:line'])
        assert.ok(known.keys.includes(key), `${from}: ${key}`);
    }
    await forgetSameAccounts(tx, gone.id);
    assert.deepEqual((await recipientAliases(tx, ['account:account-gone'])).keys, ['account:account-gone', 'member:person-gone']);
    assert.ok(!(await recipientAliases(tx, ['member:line'])).keys.includes('account:account-gone'));
  } finally {
    await app.close();
  }
});
