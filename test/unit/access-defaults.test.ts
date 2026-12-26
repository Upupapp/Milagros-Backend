import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { WITHHELD_FROM_DEFAULTS } from '../../src/modules/access/portal/defaults.ts';
import { TABS, TAB_ITEMS, tabByKey } from '../../src/modules/access/portal/nav.ts';
import { PEOPLE } from '../../src/modules/access/portal/people.ts';
import { ROLES, roleByKey } from '../../src/modules/access/portal/roles.ts';
import type { Person, TabGrant } from '../../src/modules/access/portal/types.ts';

// P1-PRE-02 re-vendored the portal model (1ac6e0f) without changing who holds what, apart from ERPAT joining the
// "every Tulong item" grants. See src/modules/access/portal/defaults.ts.
type Grants = Record<string, Record<string, TabGrant>>;
const PORTAL_DIR = new URL('../../src/modules/access/portal/', import.meta.url);
const withheld = Object.entries(WITHHELD_FROM_DEFAULTS).flatMap(([tab, labels]) =>
  labels.map((label) => ({ tab, label, slug: tabByKey(tab)!.subs.find((s) => s.label === label)?.slug })),
);
const vendored: Grants = {
  ...Object.fromEntries(ROLES.map((r) => [`role ${r.key}`, r.grant])),
  ...Object.fromEntries(PEOPLE.filter((p) => !p.superAdmin).map((p) => [`sample ${p.id}`, p.tabs])),
};

/**
 * The grants exactly as the portal computes them: the vendored roles.ts and people.ts loaded again from a temporary
 * copy whose `./defaults.ts` import points at nav.ts (the parity test's normalisation), so nothing is withheld.
 */
let portal: Grants;
let dir: string;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'portal-defaults-'));
  const abs = (f: string) => new URL(f, PORTAL_DIR).href;
  const copy = (f: string) => {
    const src = readFileSync(new URL(f, PORTAL_DIR), 'utf8')
      .replace(/from '\.\/defaults\.ts'/g, `from '${abs('nav.ts')}'`)
      .replace(/from '\.\/(nav|types)\.ts'/g, (_m, name: string) => `from '${abs(name + '.ts')}'`);
    writeFileSync(join(dir, f), src);
    return pathToFileURL(join(dir, f)).href;
  };
  const roles = (await import(copy('roles.ts'))) as { ROLES: typeof ROLES };
  const people = (await import(copy('people.ts'))) as { PEOPLE: Person[] };
  portal = {
    ...Object.fromEntries(roles.ROLES.map((r) => [`role ${r.key}`, r.grant])),
    ...Object.fromEntries(people.PEOPLE.filter((p) => !p.superAdmin).map((p) => [`sample ${p.id}`, p.tabs])),
  };
});
after(() => rmSync(dir, { recursive: true, force: true }));

/** A grant tree with the withheld sub functions (slugs, and the items keyed by their labels) taken out. */
function withoutWithheld(tabs: Record<string, TabGrant>): Record<string, TabGrant> {
  return Object.fromEntries(
    Object.entries(tabs).map(([tab, g]) => {
      const w = withheld.filter((x) => x.tab === tab);
      return [
        tab,
        {
          subs: g.subs.filter((s) => !w.some((x) => x.slug === s)),
          items: Object.fromEntries(Object.entries(g.items).filter(([item]) => !w.some((x) => x.label === item))),
        },
      ];
    }),
  );
}

describe('default grants after the P1-PRE-02 re-vendor', () => {
  it('the withheld list is exactly the six new Sakuna sub functions, Household vulnerability and Barangay updates (pinned)', () => {
    // Changing this is an owner decision (P1-PRE-03; Q-01, Q-02, Q-03, Q-15), never a side effect.
    assert.deepEqual(WITHHELD_FROM_DEFAULTS, {
      residents: ['Household vulnerability', 'Barangay updates'],
      sakuna: [
        'Barangay preparedness',
        'Command & response',
        'Evacuee monitoring',
        'Relief & logistics',
        'Damage & needs',
        'Reports & executive',
      ],
    });
  });

  it('the vendored nav lists Sakuna’s 10 sub functions and ERPAT, as the portal does', () => {
    assert.deepEqual(
      tabByKey('sakuna')!.subs.map((s) => s.label),
      [
        'Incident reports',
        'Hotlines',
        'Evacuation centres',
        'Advisories & alerts',
        'Barangay preparedness',
        'Command & response',
        'Evacuee monitoring',
        'Relief & logistics',
        'Damage & needs',
        'Reports & executive',
      ],
    );
    assert.ok(TAB_ITEMS['tulong']!.some((g) => g.group === 'Social welfare' && g.items.includes('ERPAT')));
    assert.equal(TABS.length, 14);
  });

  it('every withheld sub function exists in the vendored nav (a portal rename fails here, not silently)', () => {
    for (const w of withheld) assert.ok(w.slug, `${w.tab} › ${w.label} is not in nav.ts`);
  });

  it('grants differ from the portal’s only for the four broad defaults, and only by the withheld sub functions', () => {
    assert.deepEqual(Object.keys(vendored).sort(), Object.keys(portal).sort());
    const differing = Object.keys(portal)
      .filter((who) => JSON.stringify(portal[who]) !== JSON.stringify(vendored[who]))
      .sort();
    assert.deepEqual(differing, ['role administrator', 'role auditor', 'role mayor', 'sample viewer']);
    for (const who of differing) assert.deepEqual(vendored[who], withoutWithheld(portal[who]!), who);
  });

  it('no built-in role and no sample person holds a withheld sub function (bar the MDRRMO roles)', () => {
    // Portal a446300, BE-14 (approved by the owner, 19 Nov 2026): the MDRRMO roles and their two samples hold Command &
    // response by an explicit role line. The withheld list itself (the broad defaults) is unchanged.
    const proposed = ['role mdrrmo', 'role mdrrmo-staff', 'sample mdrrmo-head', 'sample mdrrmo1'];
    for (const who of proposed) assert.ok(vendored[who]!['sakuna']!.subs.includes('command-and-response'), who);
    // Sakuna step 7 (Kim, 20 Nov 2026): Barangay updates by explicit role lines: the barangay hall sends, the Civil
    // Registrar (head and staff) and the MPDC (head approves moves, staff read) review.
    const updates = [
      'role punong-barangay',
      'role barangay-secretary',
      'role civil-registrar',
      'role civil-registrar-staff',
      'role mpdc',
      'role mpdc-staff',
      'sample tawad1',
    ];
    assert.deepEqual(
      Object.entries(vendored)
        .filter(([, tabs]) => tabs['residents']?.subs.includes('barangay-updates'))
        .map(([w]) => w)
        .sort(),
      [...updates].sort(),
    );
    // Decided 26 Dec 2026, by explicit role lines too: the MSWDO head approves relief (S9) and certifies the missing (S15), the
    // Municipal Health Officer checks the dead and the injured (S15), and the barangay hall sends its first damage report (S14).
    const mswdo = {
        'Relief & logistics': ['View', 'Approve relief'],
        'Reports & executive': ['View', 'Certify missing people', 'View casualty names'],
      },
      damage = { 'Damage & needs': ['View', 'Edit assessment', 'Submit assessment'] };
    const decided: Record<string, Record<string, string[]>> = {
      'role mswdo': mswdo,
      'sample mswdo-head': mswdo,
      'role health': { 'Reports & executive': ['View', 'Check dead and injured', 'View casualty names'] },
      'role punong-barangay': damage,
      'role barangay-secretary': damage,
    };
    for (const [who, items] of Object.entries(decided))
      for (const [item, actions] of Object.entries(items))
        assert.deepEqual(vendored[who]!['sakuna']!.items[item], actions, `${who} › ${item}`);
    for (const [who, tabs] of Object.entries(vendored).filter(([w]) => !proposed.includes(w))) {
      for (const w of withheld) {
        if (w.label === 'Barangay updates' && updates.includes(who)) continue;
        if (w.tab === 'sakuna' && decided[who]?.[w.label]) continue;
        const t = tabs[w.tab];
        if (!t) continue;
        assert.ok(!t.subs.includes(w.slug!), `${who} opens ${w.tab} › ${w.label}`);
        assert.ok(!(w.label in t.items), `${who} holds the item ${w.tab} › ${w.label}`);
      }
    }
  });

  it('the broad defaults keep the Sakuna access they had: the 4 original sub functions, View only', () => {
    for (const key of ['mayor', 'administrator', 'auditor']) {
      assert.deepEqual(
        roleByKey(key)!.grant['sakuna']!.subs,
        ['incident-reports', 'hotlines', 'evacuation-centres', 'advisories-and-alerts'],
        key,
      );
      assert.deepEqual(new Set(Object.values(roleByKey(key)!.grant['sakuna']!.items).flat()), new Set(['View']), key);
    }
    const viewer = PEOPLE.find((p) => p.id === 'viewer')!;
    assert.deepEqual(viewer.tabs['sakuna']!.subs, ['incident-reports', 'hotlines', 'evacuation-centres', 'advisories-and-alerts']);
    assert.ok(!viewer.tabs['residents']!.subs.includes('household-vulnerability'));
  });

  it('ERPAT joins exactly the grants that hold every Tulong item', () => {
    const holders = Object.entries(vendored)
      .filter(([, tabs]) => tabs['tulong']?.items['ERPAT'])
      .map(([who]) => who)
      .sort();
    assert.deepEqual(holders, [
      'role administrator',
      'role auditor',
      'role mayor',
      'role mswdo',
      'role mswdo-staff',
      'sample mswdo-head',
      'sample viewer',
    ]);
    for (const [who, tabs] of Object.entries(vendored)) {
      const items = tabs['tulong']?.items;
      if (!items?.['ERPAT']) continue;
      // Same actions as the role's other Social welfare items, so ERPAT is worked like Social Pension.
      assert.deepEqual(items['ERPAT'], items['Social Pension'], who);
    }
  });
});
