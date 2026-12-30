// Dashboards Q-50 / Q-56: overview exports as pdf, xlsx and docx, from the same reads, filters, gates and scope as the
// page (QA2-02), with "Prepared for" escaped, printed and audited, the data flag on every page and every refusal audited.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { PDFDocument } from 'pdf-lib';
import { C } from '../../src/data/collections.ts';
import { docx } from '../../src/lib/docx.ts';
import { readZip } from '../../src/lib/zip.ts';
import { requireStaff } from '../../src/modules/access/service.ts';
import { blockRows, exportParts, preparedFor } from '../../src/modules/overview/exports.ts';
import type { OverviewPage } from '../../src/modules/overview/policy.ts';
import { durationWords, peopleTables, sakunaTables } from '../../src/modules/overview/sakuna-people-tables.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';
import { machineWords, pdfTextOf, workbookText } from '../file-text.ts';

type Clock = { set(iso: string): void };
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const sheetText = (b: Buffer) =>
  [...readZip(b)]
    .filter(([k]) => k.startsWith('xl/worksheets/'))
    .map(([, v]) => v.toString('utf8'))
    .join('\n');

describe('Dashboards: overview exports (Q-50, Q-56)', () => {
  it('docx is a valid package with escaped text and a footer on every page; prepared_for is trimmed, capped in code points, without bidi controls', () => {
    const b = docx(
      {
        title: 'T <x> & "y"',
        meta: ['Prepared for: A & B'],
        sections: [{ heading: 'Block', columns: [{ header: 'H', width: 1 }], rows: [['=1+1'], ['line\u0001']] }],
        footer: 'Test data',
      },
      new Date('2026-11-11T00:00:00Z'),
    );
    const parts = readZip(b);
    assert.deepEqual([...parts.keys()].sort(), [
      '[Content_Types].xml',
      '_rels/.rels',
      'docProps/core.xml',
      'word/_rels/document.xml.rels',
      'word/document.xml',
      'word/footer1.xml',
    ]);
    const doc = parts.get('word/document.xml')!.toString('utf8');
    assert.ok(doc.includes('T &lt;x&gt; &amp; &quot;y&quot;'));
    assert.ok(doc.includes('<w:t xml:space="preserve">=1+1</w:t>'), 'plain text, never a field');
    assert.ok(!doc.includes('\u0001'));
    assert.ok(parts.get('word/footer1.xml')!.toString('utf8').includes('Test data'));
    assert.equal(preparedFor('  Provincial   DRRMO \n'), 'Provincial DRRMO');
    assert.equal(preparedFor(''), null);
    assert.equal(preparedFor('😀'.repeat(120)), '😀'.repeat(120), '120 characters counted as code points (QA1-12)');
    assert.throws(() => preparedFor('😀'.repeat(121)), /at most 120/);
    assert.equal(preparedFor('Mayor‮exe.fdp'), 'Mayor exe.fdp', 'bidi controls dropped');
  });

  describe('over HTTP', () => {
    let app: FastifyInstance;
    let call: ReturnType<typeof caller>;
    let sa: H;
    beforeEach(async () => {
      // A test-only route returns the figures the export would write, so they can be compared with the JSON endpoints.
      app = await buildDemoApp({ SEED_DEMO_REQUESTS: 'true' }, {}, (a) => {
        a.get('/api/v1/staff/test-export-parts/:page', { schema: { hide: true } }, async (req) => {
          await requireStaff(req);
          const p = req.params as { page: OverviewPage };
          return exportParts(req, p.page, req.query as Record<string, string>);
        });
      });
      (app.deps.clock as unknown as Clock).set('2026-11-11T02:00:00.000Z');
      call = caller(app);
      sa = bearer(await signIn(app, staff('sa')));
    });
    afterEach(() => app.close());

    it('a document ready for 3 h 45 min has waited 3 hours, on the overview, in its file and on the dashboard', async () => {
      const repo = app.deps.store.repo(C.requests);
      for (const r of await repo.find({ where: { kind: 'dokyu', status: 'Mark to Release' } })) await repo.delete(r.id);
      const r = (await repo.find({ where: { kind: 'dokyu' } }))[0]!;
      const since = '2026-11-10T22:15:00.000Z';
      await repo.update(r.id, {
        status: 'Mark to Release',
        status_history: [
          ...r.status_history,
          { status: 'Mark to Release', at: since, remarks: null, actor: 'Synthetic', by_user_id: null },
        ],
        release: null,
      });
      const get = async (path: string) => {
        const res = await call('GET', path, sa);
        assert.equal(res.statusCode, 200, res.body);
        return res.json();
      };
      const page = await get('/staff/service-analytics?kind=dokyu');
      const said = '1 document is ready for pickup; it has waited 3 hours.';
      assert.ok(page.summary.includes(said), page.summary.join('\n'));
      assert.deepEqual([page.pickup.data.oldest[0].hours_waiting, page.pickup.data.oldest[0].days_waiting], [3, 0.2]);
      assert.ok((await get('/staff/test-export-parts/dokyu')).summary.includes(said));
      const board = await get('/staff/dashboard');
      const card = board.cards.find((c: { tab: string; key: string }) => c.tab === 'dokyu' && c.key === 'mark_to_release');
      assert.deepEqual([card.oldest_waiting_hours, card.oldest_waiting_days], [3, 0.2]);
    });
    const audits = (action: string) => app.deps.store.repo(C.auditLog).find({ where: { action } });
    const get = async (path: string, h: H = sa) => {
      const r = await call('GET', path, h);
      assert.equal(r.statusCode, 200, r.body);
      return r.json();
    };

    it('QA2-02: on every page the file holds the same figures as the JSON endpoints, under the same filters', async () => {
      const citizen = bearer(await signIn(app, 'perlita.quiambao@example.com'));
      assert.equal(
        (
          await call('POST', '/citizen/incidents', citizen, {
            client_uuid: randomUUID(),
            type: 'flood',
            description: 'Synthetic flood report for the export check',
          })
        ).statusCode,
        201,
      );
      const b = (await app.deps.store.repo(C.barangays).findOne({ name: 'Matanglad' }))!;
      const svc = (await app.deps.store.repo(C.services).find({ where: { kind: 'dokyu' } }))[0]!;
      const prog = (await app.deps.store.repo(C.services).find({ where: { kind: 'tulong' } }))[0]!;
      const range = 'from=2026-10-13&to=2026-11-11';
      const cases: Array<[OverviewPage, string, Array<[string, string, Array<[string, string]>]>]> = [
        [
          'sakuna',
          `${range}&type=sos`,
          [
            [
              `/staff/sakuna-analytics/incidents?${range}&type=sos`,
              'incident-analytics',
              [
                ['command', 'App and staff reports (Command & response)'],
                ['legacy', 'Older app reports'],
              ],
            ],
            [
              `/staff/sakuna-analytics/advisories?${range}`,
              'advisory-analytics',
              [
                ['managed', 'Advisories'],
                ['legacy', 'Older advisories'],
              ],
            ],
          ],
        ],
        [
          'dokyu',
          `${range}&service_key=${svc.key}`,
          [
            [
              `/staff/service-analytics?kind=dokyu&${range}&service_key=${svc.key}`,
              'dokyu',
              [
                ['queue', 'Requests'],
                ['pickup', 'Ready for pickup'],
              ],
            ],
          ],
        ],
        [
          'tulong',
          `${range}&service_key=${prog.key}`,
          [
            [
              `/staff/service-analytics?kind=tulong&${range}&service_key=${prog.key}`,
              'tulong',
              [
                ['queue', 'Applications'],
                ['budgets', 'Program budgets'],
              ],
            ],
          ],
        ],
        [
          'residents',
          `${range}&barangay_id=${b.id}`,
          [
            [
              `/staff/resident-analytics?${range}&barangay_id=${b.id}`,
              'residents',
              [
                ['registrations', 'Registered residents'],
                ['verification', 'Verification'],
              ],
            ],
          ],
        ],
        [
          'payments',
          `${range}&method=GCash`,
          [
            [
              `/staff/payment-analytics?${range}&method=GCash`,
              'payments',
              [
                ['collections', 'Collected'],
                ['states', 'Payments by state'],
              ],
            ],
          ],
        ],
      ];
      for (const [page, query, sources] of cases) {
        const file = await get(`/staff/test-export-parts/${page}?${query}`);
        for (const [path, dataset, blocks] of sources) {
          const body = await get(path);
          for (const [key, label] of blocks) {
            const expected = blockRows(dataset, body, key, label);
            const written = file.parts.find((p: { name: string }) => p.name === label);
            assert.ok(written, `${page}: ${label} is in the file`);
            const sorted = (rows: unknown[]) => rows.map((x) => JSON.stringify(x)).sort();
            assert.deepEqual(sorted(written.rows), sorted(expected.rows), `${page}: ${label} equals ${path}`);
          }
        }
      }
      // The incident type changes the figures: the flood report is in the unfiltered file only.
      const all = await get(`/staff/test-export-parts/sakuna?${range}`);
      const total = (f: { parts: Array<{ name: string; rows: Array<[string, unknown]> }> }) =>
        f.parts.find((p) => p.name === 'Older app reports')!.rows.find(([k]) => k === 'Total')![1];
      assert.equal(total(all), 1);
      assert.equal(total(await get(`/staff/test-export-parts/sakuna?${range}&type=sos`)), 0);
    });

    it('dokyu, tulong and payments: names people read, no developer notes, one row per payment not yet paid', async () => {
      const seeded = (await app.deps.store.repo(C.payments).all({}))[0]!;
      const { id: _id, version: _v, created_at: _c, updated_at: _u, ...row } = seeded;
      for (const n of [1, 2])
        await app.deps.store.repo(C.payments).insert({
          ...row,
          ref: `PAY-2026-900${n}`,
          provider_ref: null,
          status: 'pending',
          paid_at: null,
          or_number: n === 1 ? 'OR 5501' : null,
        });
      for (const page of ['dokyu', 'tulong', 'payments'] as const) {
        const file = async (format: string) => {
          const r = await call('GET', `/staff/overview-exports/${page}?format=${format}&from=2026-10-13&to=2026-11-11`, sa);
          assert.equal(r.statusCode, 200, r.body);
          return r.rawPayload;
        };
        const xlsx = await file('xlsx');
        const word = readZip(await file('docx'))
          .get('word/document.xml')!
          .toString('utf8');
        for (const text of [workbookText(xlsx), pdfTextOf(await file('pdf')), word]) {
          assert.ok(!/Not stored:|marked to release|Mark to Release/i.test(text), page);
          assert.ok(!/P90|Bucket|Turnaround|Or number|Request ref|Type name|Reference no|E wallet|Discrepancies/.test(text), page);
        }
        if (page !== 'payments') continue;
        const sheets = [...readZip(xlsx)]
          .filter(([k]) => k.startsWith('xl/worksheets/'))
          .map(([, v]) => v.toString('utf8'))
          .filter((x) => x.includes('Started, not yet paid<'));
        assert.equal(sheets.length, 1, 'one sheet');
        const rows = [...sheets[0]!.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)].map((m) => m[1]!);
        assert.ok(rows.some((x) => x.includes('Official Receipt no.') && x.includes('Request')));
        const paying = rows.filter((x) => x.includes('PAY-2026-900'));
        assert.equal(paying.length, 2);
        assert.ok(paying.some((x) => x.includes('OR 5501') && x.includes(seeded.request_ref)));
      }
    });

    it('sakuna and residents: short tables in words, no id, code or computer time in any of the three formats', async () => {
      const citizen = bearer(await signIn(app, 'perlita.quiambao@example.com'));
      await call('POST', '/citizen/incidents', citizen, {
        client_uuid: randomUUID(),
        type: 'flood',
        description: 'Flooded road beside the chapel',
      });
      const range = 'from=2026-10-13&to=2026-11-11';
      for (const [page, headings] of [
        ['sakuna', ['Summary', 'Older app reports']],
        ['residents', ['Summary', 'Residents by barangay', 'Resident IDs by status', 'How residents registered']],
      ] as const) {
        const file = async (format: string) => {
          const r = await call('GET', `/staff/overview-exports/${page}?format=${format}&${range}`, sa);
          assert.equal(r.statusCode, 200, r.body);
          return r.rawPayload;
        };
        const word = readZip(await file('docx'))
          .get('word/document.xml')!
          .toString('utf8')
          .replace(/<[^>]+>/g, '\n');
        for (const [format, text] of [
          ['xlsx', workbookText(await file('xlsx'))],
          ['pdf', pdfTextOf(await file('pdf'))],
          ['docx', word],
        ] as const) {
          assert.deepEqual(machineWords(text), [], `${page} ${format}`);
          assert.ok(!/\d{4}-\d{2}-\d{2}T\d{2}|Test data only|Not stored:|\bP90\b|\bBucket\b|required$/im.test(text), `${page} ${format}`);
          for (const h of headings) assert.ok(text.includes(h), `${page} ${format}: ${h}`);
        }
        // The page's own numbers, in the first table of the file.
        const parts = (await get(`/staff/test-export-parts/${page}?${range}`)) as {
          tables: Array<{ name: string; rows: unknown[][] }>;
          parts: Array<{ name: string; rows: Array<[string, unknown]> }>;
        };
        const first = new Map(parts.tables.find((t) => t.name === 'Summary')!.rows.map(([k, v]) => [k, v]));
        if (page === 'residents') {
          const body = await get(`/staff/resident-analytics?${range}`);
          assert.equal(first.get('Registered residents'), body.registrations.data.registered);
          assert.equal(first.get('Resident IDs issued'), body.digital_id.data.issued);
          const by = parts.tables.find((t) => t.name === 'Residents by barangay')!.rows;
          assert.equal(
            by.reduce((n, r) => n + (r[1] as number), 0),
            body.registrations.data.registered,
          );
        } else {
          const body = await get(`/staff/sakuna-analytics/incidents?${range}`);
          assert.equal(first.get('Incidents active now'), body.command.data.active_now);
          assert.equal(first.get('Older app reports received in these dates'), 1);
        }
        // A day with nothing on it has no row in the last sheet.
        assert.ok(!parts.parts.some((p) => p.rows.some(([f, v]) => /: \d{1,2} [A-Z][a-z]{2} 2026$/.test(f) && v === 0)));
      }
    });

    it('sakuna: every filter of the page gives a file, also one that leaves a whole block out', async () => {
      const office = (await app.deps.store.repo(C.offices).findOne({ key: 'mdrrmo' }))!;
      let leftOut = 0;
      for (const filter of [
        'source=legacy',
        'source=staff',
        'source=resident',
        'type=sos',
        'level=danger',
        `office_id=${office.id}`,
        'event_id=none',
      ])
        for (const range of ['from=2026-11-11&to=2026-11-11', 'from=2026-05-01&to=2026-11-11', 'from=2024-01-01&to=2026-11-11']) {
          const path = `${filter}&${range}`;
          const r = await call('GET', `/staff/overview-exports/sakuna?format=docx&${path}`, sa);
          assert.equal(r.statusCode, 200, `${path}: ${r.body.slice(0, 200)}`);
          const file = (await get(`/staff/test-export-parts/sakuna?${path}`)) as { tables: Array<{ name: string; rows: unknown[][] }> };
          const lines = file.tables.find((t) => t.name === 'Summary')?.rows.map(([k]) => k) ?? [];
          const body = await get(`/staff/sakuna-analytics/incidents?${path}`);
          const off = 'excluded_by_filter' in body.command.data;
          leftOut += Number(off) + Number('excluded_by_filter' in body.legacy.data);
          assert.equal(lines.includes('Incidents active now'), !off, path);
        }
      assert.ok(leftOut > 0, 'some of these filters leave a block out');
    });

    it('the Sakuna and People tables: only what the person may export, reasons in words, places as "left of all"', () => {
      assert.deepEqual(sakunaTables({}), [], 'nothing readable, no table');
      const denied = { status: 'denied', reasons: ['EXPORT_NOT_GRANTED'], data: null };
      const open = (data: unknown) => ({ status: 'available', reasons: [], data });
      const centres = {
        roster: open({
          present_people: 9,
          by_centre: [
            { centre_id: 'a', name: 'Sample Hall', present_people: 7, present_families: 2 },
            { centre_id: 'b', name: 'Sample School', present_people: 2, present_families: 1 },
            { centre_id: 'd', name: 'Sample Gym', present_people: 4, present_families: 1 },
            { centre_id: 'e', name: 'Sample Chapel', present_people: 3, present_families: 1 },
          ],
        }),
        managed: open({
          assigned_centres: 3,
          current_approved_centres: 1,
          approved_capacity_people: 40,
          reserved_people: 3,
          capacity_residual_people: 30,
          by_centre: [
            {
              centre_id: 'a',
              name: 'Sample Hall',
              barangay: 'Tawad',
              reported_status: 'Open',
              present: 7,
              present_families: 2,
              reserved: 3,
              capacity: 40,
              residual: 30,
              rooms: [],
            },
          ],
          excluded: [
            {
              centre_id: 'b',
              label: 'Sample School',
              present: 2,
              present_families: 1,
              reasons: ['READINESS_CONFIGURATION_REQUIRED', 'SOURCE_ENDED'],
            },
            { centre_id: 'c', label: 'Sample Court', present: null, present_families: null, reasons: ['SYNTHETIC_SOURCE'] },
            { centre_id: 'e', label: 'Sample Chapel', present: null, present_families: null, reasons: ['A_CODE_NOBODY_KNOWS'] },
          ],
        }),
        flows: denied,
        open_centres: 2,
        families_sheltered: 3,
        support_needs: null,
      };
      const table = (list: ReturnType<typeof sakunaTables>, name: string) => list.find((t) => t.name === name);
      const all = sakunaTables({ centres });
      const summary = new Map(table(all, 'Summary')!.rows.map(([k, v]) => [k, v]));
      assert.equal(summary.get('Places left in the approved centers'), '30 of 40');
      assert.deepEqual(table(all, 'Evacuation centers')!.rows, [['Sample Hall', 'Tawad', 'Open', 7, 2, 40, 3, 30]], 'places add up');
      assert.equal(summary.get('Centers approved for use'), '1 of 3');
      assert.ok(![...summary.keys()].some((k) => /arrived|Incidents|Advisories/.test(String(k))), 'a block without data has no line');
      assert.deepEqual(
        table(all, 'People in other centers')!.rows,
        [['Sample Gym', 4, 1]],
        'people in a center that no other list names; nobody stands in two lists',
      );
      assert.deepEqual(table(all, 'Centers not counted, and why')!.rows, [
        ['Sample School', 2, 1, 'Its setup is not finished; the end date of its readiness has passed'],
        ['Sample Court', 'Not known', 'Not known', 'Its records cannot be counted'],
        ['Sample Chapel', 3, 1, 'A code nobody knows'],
      ]);
      // One barangay chosen: the centers in it with everyone inside, and where its own people stay, each under its own name.
      const one = sakunaTables({ centres }, true);
      assert.ok(table(one, 'Centers in this barangay') && !table(one, 'Evacuation centers') && !table(one, 'People in other centers'));
      assert.deepEqual(
        table(one, 'Where its people are staying')!.rows.map((r) => r[0]),
        ['Sample Hall', 'Sample School', 'Sample Gym', 'Sample Chapel'],
      );
      assert.deepEqual(table(one, 'Centers not counted, and why')!.rows[2]!.slice(1, 3), ['Not known', 'Not known'], 'its own people only');
      assert.ok(table(one, 'Summary')!.rows.some(([k, v]) => k === 'People of this barangay in evacuation centers now' && v === 9));
      // A list that stops at the newest 20 says so, and relief whose barangay is not named keeps a row of its own.
      const adv = { title: 'Sample advisory', level: 'warning', area_label: 'Tawad', published_at: '2026-11-10T02:00:00.000Z' };
      const cut = sakunaTables({
        advisories: { managed: open({ in_effect_now: 23, published_in_range: 1 }), in_effect_items: Array.from({ length: 20 }, () => adv) },
        summary: {
          relief: open({
            releases_in_range: 5,
            relief_by_barangay: [{ barangay: 'Tawad', releases: 3, families: 2 }],
            relief_by_item: [],
            by_warehouse: [],
          }),
        },
      });
      assert.equal(table(cut, 'Advisories in effect now (first 20 of 23)')!.rows.length, 20);
      const lots = (low_stock_lots: number, n: number) =>
        table(sakunaTables({ summary: { stock: open({ low_stock_lots, lots: n, items_low: [] }) } }), 'Summary')!.rows[0]![1];
      assert.deepEqual([lots(1, 4), lots(0, 0)], ['1 of 4', 'No stock recorded'], 'a barangay without a warehouse: never "0 of 0"');
      assert.deepEqual(table(cut, 'Relief handed out by barangay')!.rows, [
        ['Tawad', 3, 2],
        ['Not recorded, or not in your barangays', 2, 'Not known'],
      ]);
      assert.deepEqual(table(cut, 'Relief handed out by item')!.rows, [
        ['2 more hand-outs, not recorded or not in your barangays', 'Not listed', ''],
      ]);
      const wait = (oldest_waiting_days: number, oldest_waiting_hours: number) =>
        table(
          peopleTables(
            {
              verification: open({
                oldest_waiting_days,
                oldest_waiting_hours,
                waiting: 1,
                by_status: {},
                waiting_by_age: [],
                rejection_reasons: [],
                time_to_verify: { median_days: null },
              }),
            },
            null,
          ),
          'Summary',
        )!.rows.find(([k]) => k === 'Longest wait')![1];
      assert.deepEqual([wait(0, 0), wait(0.2, 5), wait(3.5, 84)], ['Under 1 hour', '5 hours', '3 days']);
      // Every column adds up to what was counted: staff intake is told by its channels, never beside its own total.
      const none = { by_type: {}, by_barangay: [], by_phase: {}, by_reported_urgency: {}, by_reviewed_severity: {}, resolution: {} };
      const command = (by_staff_channel: Record<string, number>, more: Record<string, unknown> = {}) => ({
        command: open({
          ...none,
          total: 10,
          active_now: 0,
          by_source: { resident_app: 2, staff_intake: 8 },
          by_staff_channel,
          step_timings: [],
          timings: {},
          ...more,
        }),
      });
      const from = (channels: Record<string, number>) =>
        table(sakunaTables({ incidents: command(channels) }), 'Where the reports came from')!.rows;
      // The steps add up to the reports too: the reviewed ones that need no team stand beside them.
      const steps = { by_phase: { received: 1, closed: 6, validated: 0 }, received_decided: { duplicate: 2, not_actionable: 1 } };
      assert.deepEqual(table(sakunaTables({ incidents: command({}, steps) }), 'Reports by step')!.rows, [
        ['Received', 1],
        ['Closed', 6],
        ['Reviewed, ready to close', 3],
      ]);
      assert.deepEqual(from({ hotline: 6, walk_in: 1 }), [
        ['Resident app', 2],
        ['Staff intake: Hotline', 6],
        ['Staff intake: Walk-in', 1],
        ['Staff intake: no channel recorded', 1],
      ]);
      assert.deepEqual(from({}), [
        ['Resident app', 2],
        ['Staff intake', 8],
      ]);
      // Without Export reports on the people in centers, neither they nor their needs are in the file.
      const without = sakunaTables({ centres: { ...centres, roster: denied } });
      assert.ok(!table(without, 'People in other centers') && !JSON.stringify(without).includes('Families in evacuation'));
      assert.deepEqual(peopleTables({ registrations: denied, verification: denied }, null), []);
      assert.deepEqual([0, 0.4, 1, 59, 60, 130, 1440, 4560].map(durationWords), [
        'Under 1 minute',
        'Under 1 minute',
        '1 minute',
        '59 minutes',
        '1 hour',
        '2 hours 10 minutes',
        '1 day',
        '3 days 4 hours',
      ]);
    });

    it('sakuna in all three formats: the spec file name, header, data flag on every page, "Prepared for" printed and audited', async () => {
      const who = 'Provincial DRRMO & <MDRRMO>';
      for (const format of ['pdf', 'xlsx', 'docx'] as const) {
        const r = await call(
          'GET',
          `/staff/overview-exports/sakuna?format=${format}&prepared_for=${encodeURIComponent(who)}&from=2026-10-01&to=2026-10-31&type=flood`,
          sa,
        );
        assert.equal(r.statusCode, 200, r.body);
        assert.equal(r.headers['content-disposition'], `attachment; filename="milagros-sakuna-overview-2026-11-11.${format}"`);
        const bytes = r.rawPayload;
        if (format === 'pdf') assert.ok((await PDFDocument.load(bytes)).getPageCount() >= 1);
        if (format === 'xlsx') {
          const zip = readZip(bytes);
          const workbook = zip.get('xl/workbook.xml')!.toString('utf8');
          assert.ok(workbook.includes('name="About"'), 'an About sheet');
          assert.ok(workbook.includes('name="Summary"') && workbook.includes('name="Every figure"'), 'the tables, then every figure');
          assert.ok(sheetText(bytes).includes('>Older app reports<'), 'each block is a part of the last sheet');
          const about = zip.get('xl/worksheets/sheet1.xml')!.toString('utf8');
          assert.ok(
            about.includes('Sakuna overview · 1 Oct 2026 to 31 Oct 2026 · All barangays · Incident type Flooding'),
            'the spec header, with the portal label (QA3-P10)',
          );
          assert.ok(!/>flood</.test(sheetText(bytes)), 'no raw enum key');
          assert.ok(about.includes('Prepared for: Provincial DRRMO &amp; &lt;MDRRMO&gt;'));
          assert.ok(about.includes('Exported by Super Admin on'));
          assert.ok(about.includes('Covers all barangays. Figures from stored records only.'));
          assert.ok(sheetText(bytes).includes('Test data'), 'the flag comes from the replies');
          assert.ok(zip.get('xl/worksheets/sheet2.xml')!.toString('utf8').includes('&amp;R'), 'the footer prints on every page');
        }
        if (format === 'docx') {
          assert.equal(r.headers['content-type'], DOCX);
          const z = readZip(bytes);
          assert.ok(z.get('word/document.xml')!.toString('utf8').includes('Prepared for: Provincial DRRMO &amp; &lt;MDRRMO&gt;'));
          assert.ok(z.get('word/footer1.xml')!.toString('utf8').includes('Test data'));
        }
      }
      const rows = await audits('overview.export');
      assert.equal(rows.length, 3);
      const after = rows[0]!.after as { prepared_for: string; filters: { from: string; type: string } };
      assert.equal(after.prepared_for, who);
      assert.deepEqual([after.filters.from, after.filters.type], ['2026-10-01', 'flood']);
      assert.equal((await call('GET', `/staff/overview-exports/sakuna?format=pdf&prepared_for=${'x'.repeat(121)}`, sa)).statusCode, 400);
      assert.equal((await call('GET', '/staff/overview-exports/sakuna?format=csv', sa)).statusCode, 400);
      assert.equal((await call('GET', '/staff/overview-exports/sakuna?format=pdf&from=2026-02-31', sa)).statusCode, 400);
    });

    it('prints the barangay, disaster and office by name, never an id; a disaster the person may not open is not named', async () => {
      const store = app.deps.store,
        tawad = (await store.repo(C.barangays).findOne({ name: 'Tawad' }))!,
        office = (await store.repo(C.offices).findOne({ key: 'mdrrmo' }))!;
      const made = await call('POST', '/staff/disasters', sa, {
        client_uuid: randomUUID(),
        name: 'Sample typhoon',
        hazard: 'typhoon',
        level: 'signal_1',
        state: 'active',
        started_on: '2026-10-20',
      });
      assert.equal(made.statusCode, 201, made.body);
      const filters = `barangay_id=${tawad.id}&event_id=${made.json().id}&office_id=${office.id}&type=road&source=staff&level=warning`;
      const file = async (who: H, format: string) => {
        const r = await call('GET', `/staff/overview-exports/sakuna?format=${format}&${filters}`, who);
        assert.equal(r.statusCode, 200, r.body);
        return r.rawPayload;
      };
      const about = workbookText(await file(sa, 'xlsx'));
      assert.ok(about.includes('Disaster: Sample typhoon (since 20 Oct 2026)'), about.slice(0, 1500));
      assert.ok(!about.includes('Covers all barangays'), 'not beside a chosen barangay');
      assert.ok(
        about.includes(`Filters: Barangay: Tawad; Office: ${office.name}; Source: Staff intake; Type: Road accident; Level: Warning`),
        about.slice(0, 1500),
      );
      const pdf = pdfTextOf(await file(sa, 'pdf'));
      assert.ok(pdf.includes('Disaster: Sample typhoon'), 'the PDF says which disaster it is about too');
      for (const [name, text] of [
        ['xlsx', about],
        ['pdf', pdf],
      ] as const)
        assert.deepEqual(
          machineWords(text).filter((w) => /[0-9a-f]{8}-/.test(w)),
          [],
          name,
        );
      const word = readZip(await file(sa, 'docx'))
        .get('word/document.xml')!
        .toString('utf8');
      assert.ok(word.includes('Disaster: Sample typhoon') && !word.includes(made.json().id));

      await call('PUT', '/staff/users/viewer/grants', sa, {
        scope: 'lgu',
        tabs: { sakuna: { subs: ['evacuation-centres'], items: { 'Evacuation centres': ['View', 'Export reports'] } } },
      });
      const hidden = workbookText(await file(bearer(await signIn(app, staff('viewer'))), 'xlsx'));
      assert.ok(hidden.includes('Disaster: not named here, because you cannot open it'), hidden.slice(0, 1500));
      assert.ok(!hidden.includes('Sample typhoon') && !hidden.includes(made.json().id));
      const kept = (await audits('overview.export'))[0]!.after as { filters: { event_id: string } };
      assert.equal(kept.filters.event_id, made.json().id, 'the audit log keeps the filter itself');
    });

    it('QA1-06: each Sakuna block needs Export reports on its own data; the rest is listed as not included', async () => {
      await call('PUT', '/staff/users/viewer/grants', sa, {
        scope: 'lgu',
        tabs: {
          sakuna: {
            subs: ['incident-reports', 'evacuation-centres', 'relief-and-logistics'],
            items: { 'Incident reports': ['View', 'Export reports'], 'Evacuation centres': ['View'], 'Relief & logistics': ['View'] },
          },
        },
      });
      const r = await call('GET', '/staff/overview-exports/sakuna?format=xlsx', bearer(await signIn(app, staff('viewer'))));
      assert.equal(r.statusCode, 200, r.body);
      const cells = sheetText(r.rawPayload);
      assert.ok(cells.includes('>Older app reports<'), 'Incident reports: exported');
      assert.ok(!cells.includes('>Older center list<'), 'Evacuation centres: viewable but not exportable');
      assert.ok(!cells.includes('>Relief stock<') && !cells.includes('Batches running low'));
      const about = readZip(r.rawPayload).get('xl/worksheets/sheet1.xml')!.toString('utf8');
      assert.ok(about.includes('Older center list (Export reports is not granted)'), about.slice(0, 2000));
      assert.ok(about.includes('Relief stock (Export reports is not granted)'));
      assert.ok(!about.includes('Please note'), 'a note stands only beside the figures it explains');
    });

    it('Q-56 (Kim): Dokyu, Tulong and Payments for the Super Admin and the heads; QA1-09: every refusal audited', async () => {
      for (const page of ['dokyu', 'tulong', 'payments'])
        assert.equal((await call('GET', `/staff/overview-exports/${page}?format=xlsx`, sa)).statusCode, 200, page);
      // treasurer1 holds the Municipal Treasurer head role: Payments yes; Tulong no; Dokyu no (the Treasurer's services are switched off).
      const treasurer = bearer(await signIn(app, staff('treasurer1')));
      assert.equal((await call('GET', '/staff/overview-exports/payments?format=pdf', treasurer)).statusCode, 200);
      const dk = await call('GET', '/staff/overview-exports/dokyu?format=xlsx&prepared_for=Synthetic', treasurer);
      assert.deepEqual([dk.statusCode, dk.json().error.code], [403, 'EXPORT_NOT_GRANTED']);
      assert.equal(
        (await call('GET', '/staff/overview-exports/tulong?format=xlsx', treasurer)).json().error.code,
        'NO_ACCESS',
        'no Tulong tab at all',
      );
      const staffRole = await call('GET', '/staff/overview-exports/tulong?format=xlsx', bearer(await signIn(app, staff('mswdo2'))));
      assert.deepEqual(
        [staffRole.statusCode, staffRole.json().error.message],
        [403, 'Exporting the Tulong overview is for the Super Admin and the Municipal Social Welfare and Development Officer'],
      );
      const viewer = async () => bearer(await signIn(app, staff('viewer')));
      assert.equal(
        (await call('GET', '/staff/overview-exports/sakuna?format=xlsx', await viewer())).json().error.code,
        'EXPORT_NOT_GRANTED',
      );
      // No tab, and viewing as someone: refused and audited too.
      assert.equal(
        (await call('GET', '/staff/overview-exports/sakuna?format=pdf', bearer(await signIn(app, staff('editor1'))))).json().error.code,
        'NO_ACCESS',
      );
      assert.equal(
        (await call('GET', '/staff/overview-exports/sakuna?format=pdf', { ...sa, 'x-view-as': 'tawad1' })).json().error.code,
        'ACTUAL_ACTOR_REQUIRED',
      );
      const reasons = (await audits('overview.export_refused')).map((a) => (a.after as { reason: string }).reason).sort();
      assert.deepEqual(reasons, [
        'ACTUAL_ACTOR_REQUIRED',
        'EXPORT_NOT_GRANTED',
        'EXPORT_NOT_GRANTED',
        'EXPORT_NOT_GRANTED',
        'NO_ACCESS',
        'NO_ACCESS',
      ]);
      assert.ok(
        (await audits('overview.export_refused')).some((a) => (a.after as { prepared_for: string | null }).prepared_for === 'Synthetic'),
        'Prepared for is in the refusal audit',
      );
    });

    it('residents: the export keeps the age × sex suppression, writes words not codes, and no population figure', async () => {
      const page = await get('/staff/resident-analytics');
      const r = await call('GET', '/staff/overview-exports/residents?format=xlsx', sa);
      assert.equal(r.statusCode, 200, r.body);
      const text = sheetText(r.rawPayload);
      assert.ok(!text.toLowerCase().includes('population_2020'));
      assert.ok(!text.includes('registered_residents_age_today') && !text.includes('under_1_day'), 'codes are written as words (QA1-21)');
      const t = page.demographics.data.age_by_sex;
      if (t.hidden_table) assert.ok(text.includes('Too few residents in this selection to show safely'));
      else
        for (const [i, row] of t.rows.entries())
          for (const [j, col] of t.columns.entries())
            assert.ok(text.includes(`${row} · ${col}`), `${row} · ${col} ${t.cells[i][j].display}`);
      assert.ok(page.summary.length >= 1 && text.includes(page.summary[0].replace(/&/g, '&amp;')), 'the same summary sentences');
      const tawad = (await app.deps.store.repo(C.barangays).findOne({ name: 'Tawad' }))!;
      const seniors = await call('GET', `/staff/overview-exports/residents?format=xlsx&barangay_id=${tawad.id}&sector=senior`, sa);
      assert.equal(seniors.statusCode, 200, seniors.body);
      const read = workbookText(seniors.rawPayload);
      assert.match(read, /Filters: Barangay: Tawad; Sector: Senior/);
      assert.ok(!read.includes(tawad.id));
    });
  });
});
