// Dashboards final fix round (QA-3, UX re-check): "active" is now, sentences only from written blocks, the history keeps
// each change's note, the channels block keeps its account count, and two kinds of record are never added together.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { readZip } from '../../src/lib/zip.ts';
import { combineTables, suppressTable } from '../../src/modules/overview/suppress.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';
import { commandFixture } from '../command-fixtures.ts';

type Clock = { set(iso: string): void };

describe('Dashboards: QA-3 and UX re-check fixes', () => {
  it('UX-41(a): a combined table with no count narrower than 0 to the total is hidden whole', () => {
    const tiny = (r: number) => {
      const c = [
        [0, 0],
        [0, 0],
      ];
      c[r]![0] = 1;
      return suppressTable(['a', 'b'], ['x', 'y'], c);
    };
    const empty = suppressTable(
      ['a', 'b'],
      ['x', 'y'],
      [
        [0, 0],
        [0, 0],
      ],
    );
    assert.equal(empty.hidden_table, false);
    const t = combineTables([tiny(0), empty]);
    assert.equal(t.hidden_table, true);
    assert.equal(t.total, 1);
  });

  describe('over HTTP', () => {
    let app: FastifyInstance;
    let call: ReturnType<typeof caller>;
    let sa: H;
    beforeEach(async () => {
      app = await buildDemoApp();
      call = caller(app);
      sa = bearer(await signIn(app, staff('sa')));
    });
    afterEach(() => app.close());
    const get = async (path: string, h: H = sa) => {
      const r = await call('GET', path, h);
      assert.equal(r.statusCode, 200, r.body);
      return r.json();
    };

    it('QA3-B02: incidents active now are counted whatever the range; active events too', async () => {
      (app.deps.clock as unknown as Clock).set('2026-10-10T02:00:00.000Z');
      sa = bearer(await signIn(app, staff('sa')));
      const event = (
        await call('POST', '/staff/damage-events', sa, {
          client_uuid: randomUUID(),
          name: 'Synthetic typhoon week',
          started_on: '2026-10-09',
          source: 'Synthetic test',
        })
      ).json();
      const f = await commandFixture(app, sa);
      await app.deps.store.repo(C.commandCases).update(f.bundle.incident.id, { event_id: event.id } as never);
      // A range that starts after the case arrived: range figures are 0, the case is still active now.
      const later = await get('/staff/sakuna-analytics/incidents?from=2026-10-11&to=2026-10-20');
      assert.equal(later.command.data.total, 0);
      assert.equal(later.command.data.active_now, 1);
      assert.deepEqual(
        later.command.data.active_events.map((e: { name: string }) => e.name),
        ['Synthetic typhoon week'],
      );
      assert.equal(later.summary[0], '1 incident is active now, in command.');
      // The other filters apply: no flood case, so none active now under type=flood; and the sentence is left out.
      const flood = await get('/staff/sakuna-analytics/incidents?type=landslide');
      assert.equal(flood.command.data.active_now, 0);
      assert.deepEqual(flood.summary, []);
    });

    it('QA3-B03: the export prints no sentence from a block it leaves out', async () => {
      // Export reports on advisories only: the incident and centre sentences are not printed.
      await call('PUT', '/staff/users/viewer/grants', sa, {
        scope: 'lgu',
        tabs: {
          sakuna: {
            subs: ['incident-reports', 'evacuation-centres', 'advisories-and-alerts'],
            items: { 'Incident reports': ['View'], 'Evacuation centres': ['View'], 'Advisories & alerts': ['View', 'Export reports'] },
          },
        },
      });
      const viewer = bearer(await signIn(app, staff('viewer')));
      const r = await call('GET', '/staff/overview-exports/sakuna?format=xlsx', viewer);
      assert.equal(r.statusCode, 200, r.body);
      const about = readZip(r.rawPayload).get('xl/worksheets/sheet1.xml')!.toString('utf8');
      assert.ok(!/incidents? (is|are) active|No incidents are active/.test(about), 'no incident sentence');
      assert.ok(!/checked in at evacuation centres/.test(about), 'no centre sentence');
    });

    it('QA3-B07: the budget history shows the note sent with each change', async () => {
      const prog = (await app.deps.store.repo(C.services).find({ where: { kind: 'tulong' } }))[0]!;
      assert.equal(
        (
          await call('PUT', `/staff/tulong-programmes/${prog.key}/budget`, sa, {
            period_from: '2026-01-01',
            period_to: '2026-12-31',
            amount_centavos: 12_345,
            note: 'Synthetic first note',
          })
        ).statusCode,
        200,
      );
      assert.equal(
        (
          await call('PUT', `/staff/tulong-programmes/${prog.key}/budget`, sa, {
            period_from: '2026-01-01',
            period_to: '2026-12-31',
            amount_centavos: 22_345,
          })
        ).statusCode,
        200,
      );
      const list = await get(`/staff/tulong-programmes/${prog.key}/budgets`);
      assert.deepEqual(
        list.history.map((h: { to_centavos: number; note: string | null }) => [h.to_centavos, h.note]),
        [
          [22_345, null],
          [12_345, 'Synthetic first note'],
        ],
      );
      assert.equal(list.items[0].note, 'Synthetic first note', 'the budget keeps its current note');
    });

    it('QA3-B08, UX-42: over the household bound only the staff-entered split is unknown; two labelled groups, never summed', async () => {
      const before = await get('/staff/resident-analytics');
      const g = before.channels.data;
      assert.equal(g.not_summable, true);
      assert.deepEqual(
        g.groups.map((x: { key: string; label: string }) => [x.key, x.label]),
        [
          ['resident_accounts', 'Resident accounts · created in the app'],
          ['staff_entered_people', 'Household members added by staff'],
        ],
      );
      assert.equal(g.groups[0].rows[0].count, before.registrations.data.registered, 'the account group equals Registered residents');
      const acct = (await app.deps.store.repo(C.residentAccounts).find({}))[0]!;
      for (let i = 0; i < 5001; i++)
        await app.deps.store.repo(C.households).insert({
          owner_account_id: randomUUID(),
          barangay: acct.barangay,
          barangay_id: acct.barangay_id,
          info: {} as never,
          other_families: [],
          source: 'Synthetic',
        });
      const after = await get('/staff/resident-analytics');
      assert.equal(after.channels.status, 'partial');
      assert.deepEqual(after.channels.reasons, ['ANALYTICS_LOCAL_LIMIT']);
      assert.equal(after.channels.data.resident_accounts.app, g.resident_accounts.app);
      assert.equal(after.channels.data.staff_entered_people.walk_in, null);
    });
  });
});
