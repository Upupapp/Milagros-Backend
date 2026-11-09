import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { WITHHELD_FROM_DEFAULTS } from '../../src/modules/access/portal/defaults.ts';
import { TABS, TAB_ITEMS, tabByKey } from '../../src/modules/access/portal/nav.ts';
import { PEOPLE } from '../../src/modules/access/portal/people.ts';
import { ROLES, roleByKey } from '../../src/modules/access/portal/roles.ts';

// P1-PRE-02 re-vendored the portal model (1ac6e0f) without changing who holds what, apart from ERPAT joining the
// "every Tulong item" grants. See src/modules/access/portal/defaults.ts.
const withheld = Object.entries(WITHHELD_FROM_DEFAULTS).flatMap(([tab, labels]) =>
  labels.map((label) => ({ tab, label, slug: tabByKey(tab)!.subs.find((s) => s.label === label)?.slug })),
);
const grants = [
  ...ROLES.map((r) => ({ who: `role ${r.key}`, tabs: r.grant })),
  ...PEOPLE.filter((p) => !p.superAdmin).map((p) => ({ who: `sample ${p.id}`, tabs: p.tabs })),
];

describe('default grants after the P1-PRE-02 re-vendor', () => {
  it('the vendored nav lists Sakuna’s 10 sub functions and ERPAT, as the portal does', () => {
    assert.deepEqual(tabByKey('sakuna')!.subs.map((s) => s.label), [
      'Incident reports', 'Hotlines', 'Evacuation centres', 'Advisories & alerts', 'Barangay preparedness',
      'Command & response', 'Evacuee monitoring', 'Relief & logistics', 'Damage & needs', 'Reports & executive',
    ]);
    assert.ok(TAB_ITEMS['tulong']!.some((g) => g.group === 'Social welfare' && g.items.includes('ERPAT')));
    assert.equal(TABS.length, 14);
  });

  it('every withheld sub function exists in the vendored nav (a portal rename fails here, not silently)', () => {
    for (const w of withheld) assert.ok(w.slug, `${w.tab} › ${w.label} is not in nav.ts`);
  });

  it('no built-in role and no sample person holds a withheld sub function (P1-PRE-03; Q-01, Q-02, Q-03, Q-15)', () => {
    for (const g of grants) {
      for (const w of withheld) {
        const t = g.tabs[w.tab];
        if (!t) continue;
        assert.ok(!t.subs.includes(w.slug!), `${g.who} opens ${w.tab} › ${w.label}`);
        assert.ok(!(w.label in t.items), `${g.who} holds the item ${w.tab} › ${w.label}`);
      }
    }
  });

  it('the broad defaults keep the Sakuna access they had: the 4 original sub functions, View only', () => {
    for (const key of ['mayor', 'administrator', 'auditor']) {
      assert.deepEqual(roleByKey(key)!.grant['sakuna']!.subs, ['incident-reports', 'hotlines', 'evacuation-centres', 'advisories-and-alerts'], key);
      assert.deepEqual(new Set(Object.values(roleByKey(key)!.grant['sakuna']!.items).flat()), new Set(['View']), key);
    }
    const viewer = PEOPLE.find((p) => p.id === 'viewer')!;
    assert.deepEqual(viewer.tabs['sakuna']!.subs, ['incident-reports', 'hotlines', 'evacuation-centres', 'advisories-and-alerts']);
    assert.ok(!viewer.tabs['residents']!.subs.includes('household-vulnerability'));
  });

  it('ERPAT joins exactly the grants that hold every Tulong item', () => {
    const holders = grants.filter((g) => g.tabs['tulong']?.items['ERPAT']).map((g) => g.who).sort();
    assert.deepEqual(holders, ['role administrator', 'role auditor', 'role mayor', 'role mswdo', 'role mswdo-staff', 'sample viewer']);
    for (const g of grants) {
      const items = g.tabs['tulong']?.items;
      if (!items?.['ERPAT']) continue;
      // Same actions as the role's other Social welfare items, so ERPAT is worked like Social Pension.
      assert.deepEqual(items['ERPAT'], items['Social Pension'], g.who);
    }
  });
});
