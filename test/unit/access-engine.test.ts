// Ported from Upupapp/Milagros-Admin-Portal src/app/core/access.spec.ts @ b1d66a5 (every case), plus server rules.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PEOPLE } from '../../src/modules/access/portal/people.ts';
import { ROLES, roleByKey } from '../../src/modules/access/portal/roles.ts';
import { TABS, tabByKey } from '../../src/modules/access/portal/nav.ts';
import {
  can,
  canAny,
  canOpenSub,
  canOpenTab,
  inScope,
  itemsOf,
  normaliseActions,
  sidebar,
  toggleAction,
  visibleBarangays,
  visibleItems,
} from '../../src/modules/access/engine.ts';

const by = (id: string) => PEOPLE.find((p) => p.id === id)!;

describe('access model (ported access.spec.ts)', () => {
  // P1-PRE-02 (portal 1ac6e0f): Residents + Household vulnerability, Sakuna 4 -> 10 sub functions (54 -> 61).
  it('has 14 tabs in 5 clusters and 61 sub functions (Sakuna step 7: Residents › Barangay updates)', () => {
    assert.equal(TABS.length, 14);
    assert.equal(new Set(TABS.map((t) => t.cluster)).size, 5);
    assert.equal(
      TABS.reduce((n, t) => n + t.subs.length, 0),
      61,
    );
  });

  it('lets the Super Admin open and do everything', () => {
    const sa = by('sa');
    for (const tab of TABS) {
      assert.equal(canOpenTab(sa, tab.key), true);
      for (const sub of tab.subs) assert.equal(canOpenSub(sa, tab.key, sub.slug), true);
    }
    assert.equal(can(sa, 'dokyu', 'Cedula', 'Release'), true);
    assert.equal(visibleBarangays(sa), null);
  });

  it('grants per tab, then per sub function, then per item and action', () => {
    const p = by('mswdo2');
    assert.deepEqual(
      TABS.filter((t) => canOpenTab(p, t.key))
        .map((t) => t.key)
        .sort(),
      ['dashboard', 'dokyu', 'residents', 'tulong'],
    );
    assert.equal(canOpenSub(p, 'tulong', 'applications'), true);
    assert.equal(canOpenSub(p, 'tulong', 'payouts'), false);
    assert.equal(can(p, 'tulong', 'Medical AICS', 'Approve'), true);
    assert.equal(can(p, 'tulong', 'Medical AICS', 'Release'), false);
    assert.equal(can(p, 'tulong', 'Food AICS', 'View'), false);
    // Portal 7799c6d (owner, 17 Nov 2026): the two certified copies, worked up to the decision; no longer Indigency.
    assert.equal(can(p, 'dokyu', 'Live Birth copy', 'Process'), true);
    assert.equal(can(p, 'dokyu', 'Death Certificate copy', 'Release'), true);
    // Portal 25198b3 (owner, 18 Nov 2026): anyone in the MSWDO approves, for now.
    assert.equal(can(p, 'dokyu', 'Live Birth copy', 'Approve'), true);
    assert.equal(can(p, 'dokyu', 'Indigency', 'View'), false);
  });

  it('limits a barangay-scoped person to their barangays, except on LGU-only tabs', () => {
    const p = by('mswdo2');
    assert.deepEqual(visibleBarangays(p, tabByKey('tulong')), ['Tawad', 'Bacolod']);
    assert.equal(visibleBarangays(p, tabByKey('app-content')), null);
    assert.equal(visibleBarangays(by('editor1'), tabByKey('balita')), null);
  });

  it('keeps the view-only role out of Access control and without write actions', () => {
    const p = by('viewer');
    assert.equal(canOpenTab(p, 'access'), false);
    assert.equal(can(p, 'dokyu', 'Cedula', 'View'), true);
    assert.equal(can(p, 'dokyu', 'Cedula', 'Approve'), false);
  });

  it('makes any action imply View, and removing View remove the rest', () => {
    assert.deepEqual(toggleAction([], 'Approve').sort(), ['Approve', 'View']);
    assert.deepEqual(toggleAction(['View', 'Approve'], 'Approve'), ['View']);
    assert.deepEqual(toggleAction(['View', 'Process', 'Approve'], 'View'), []);
  });

  it('names the 21 Dokyu services (Death Certificate copy since portal 7cb5dd9), 11 Tulong programs (ERPAT since portal 1ac6e0f) and 15 IDs as grantable items', () => {
    assert.equal(itemsOf(tabByKey('dokyu')!).length, 21);
    assert.equal(itemsOf(tabByKey('tulong')!).length, 11);
    assert.equal(itemsOf(tabByKey('digital-id')!).length, 15);
    assert.deepEqual(itemsOf(tabByKey('payments')!), ['Transactions', 'Payment methods', 'Reconciliation']);
  });
});

describe('server-side access helpers', () => {
  it('normaliseActions adds View to any action', () => {
    assert.deepEqual(normaliseActions(['Approve']).sort(), ['Approve', 'View']);
    assert.deepEqual(normaliseActions([]), []);
  });

  it('inScope: scoped staff see only their barangays; LGU-only tabs ignore scope', () => {
    const p = by('tawad1');
    assert.equal(inScope(p, 'residents', 'Tawad'), true);
    assert.equal(inScope(p, 'residents', 'Bara'), false);
    assert.equal(inScope(p, 'residents', null), false);
    assert.equal(inScope(p, 'directory', 'Bara'), true);
    assert.equal(inScope(by('viewer'), 'residents', 'Bara'), true);
  });

  it('visibleItems narrows Dokyu/Tulong/Digital ID lists; other tabs are not item-scoped', () => {
    assert.deepEqual(visibleItems(by('mswdo2'), 'tulong')?.sort(), ['Burial AICS', 'Medical AICS']);
    assert.deepEqual(visibleItems(by('mswdo2'), 'payments'), null);
    assert.deepEqual(visibleItems(by('sa'), 'dokyu'), null);
    assert.equal(canAny(by('tawad1'), 'dokyu', 'Release'), true);
    assert.equal(canAny(by('tawad1'), 'dokyu', 'Approve'), false);
  });

  it('sidebar lists only granted tabs and sub functions', () => {
    const s = sidebar(by('mswdo2'));
    assert.deepEqual(
      s.map((t) => t.key),
      ['dashboard', 'residents', 'dokyu', 'tulong'],
    );
    assert.deepEqual(
      s.find((t) => t.key === 'tulong')!.subs.map((x) => x.label),
      ['Applications', 'Windows & eligibility'],
    );
    assert.equal(sidebar(by('sa')).length, 14);
  });

  it('staff roles are the head role minus deciding actions, except what an owner ruling lets them keep', () => {
    const head = roleByKey('pdao')!;
    const staff = roleByKey('pdao-staff')!;
    assert.ok(head.grant['tulong']!.items['PWD Registration']!.includes('Approve'));
    assert.ok(!staff.grant['tulong']!.items['PWD Registration']!.includes('Approve'));
    // Owner, 18 Nov 2026 (portal 25198b3): MSWDO staff keep Approve for now; MIO staff keep Close on problem reports.
    assert.ok(roleByKey('mswdo-staff')!.grant['tulong']!.items['Medical AICS']!.includes('Approve'));
    assert.ok(roleByKey('information-staff')!.grant['support']!.items['Problem reports']!.includes('Close'));
    assert.ok(!roleByKey('information-staff')!.grant['balita']!.items['Balita posts']!.includes('Publish'));
    assert.ok(ROLES.length > 30);
  });
});
