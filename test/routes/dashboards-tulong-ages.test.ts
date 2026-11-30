// Tulong overview, people served by age (owner, 30 Nov 2026): each approved applicant once, by age today (Manila) from
// the profile birthdate, under the same filters as `classes`; under 5 people hides the bands, a band of 1 to 4 is "<5".
// Synthetic people only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C, type BarangayRow, type RequestRow, type ServiceRow } from '../../src/data/collections.ts';
import { requireStaff } from '../../src/modules/access/service.ts';
import { exportParts } from '../../src/modules/overview/exports.ts';
import type { OverviewPage } from '../../src/modules/overview/policy.ts';
import { tulongAgeBand } from '../../src/modules/overview/service-analytics.ts';
import { TOO_FEW } from '../../src/modules/overview/suppress.ts';
import { readZip } from '../../src/lib/zip.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

type Clock = { set(iso: string): void };
type Band = { band: string; count: number | null; display: string; suppressed: string | null };
type Ages = { approved_applicants: number; by_age: Band[]; by_age_hidden_table: boolean; by_age_sentence: string | null };
const TODAY = '2026-11-30';
const Z = (d: string, h = 1) => `${d}T${String(h).padStart(2, '0')}:00:00.000Z`;

describe('Tulong overview: people served by age', () => {
  it('bands by whole years on the Manila day: 17/18, 59/60, a birthday today, leap days, nothing recorded', () => {
    assert.equal(tulongAgeBand('2008-12-01', TODAY), '0-17', '17, eighteen tomorrow');
    assert.equal(tulongAgeBand('2008-11-30', TODAY), '18-59', 'eighteen today');
    assert.equal(tulongAgeBand('1966-12-01', TODAY), '18-59', '59, sixty tomorrow');
    assert.equal(tulongAgeBand('1966-11-30', TODAY), '60+', 'sixty today');
    assert.equal(tulongAgeBand('2026-11-30', TODAY), '0-17', 'born today');
    assert.equal(tulongAgeBand('2008-02-29', '2026-02-28'), '0-17', 'a leap-day birthday: still 17 on 28 Feb');
    assert.equal(tulongAgeBand('2008-02-29', '2026-03-01'), '18-59', '18 on 1 Mar of a common year');
    assert.equal(tulongAgeBand('1968-02-29', '2028-02-28'), '18-59', '59 the day before');
    assert.equal(tulongAgeBand('1968-02-29', '2028-02-29'), '60+', '60 on the leap day itself');
    for (const none of [null, undefined, '', 'not a date', '2026-12-01'])
      assert.equal(tulongAgeBand(none, TODAY), 'not_recorded', `no usable birthdate: ${String(none)}`);
  });

  describe('over HTTP', () => {
    let app: FastifyInstance;
    let call: ReturnType<typeof caller>;
    let sa: H;
    let b1: BarangayRow, b2: BarangayRow;
    let p1: ServiceRow, p2: ServiceRow;
    let template: RequestRow;
    beforeEach(async () => {
      app = await buildDemoApp({ SEED_DEMO_REQUESTS: 'true' }, {}, (a) => {
        a.get('/api/v1/staff/test-export-parts/:page', { schema: { hide: true } }, async (req) => {
          await requireStaff(req);
          return exportParts(req, (req.params as { page: OverviewPage }).page, req.query as Record<string, string>);
        });
      });
      call = caller(app);
      (app.deps.clock as unknown as Clock).set(`${TODAY}T02:00:00.000Z`);
      sa = bearer(await signIn(app, staff('sa')));
      const barangays = await app.deps.store.repo(C.barangays).find({});
      [b1, b2] = [barangays[0]!, barangays[1]!];
      const programmes = await app.deps.store.repo(C.services).find({ where: { kind: 'tulong' } });
      assert.ok(programmes.length >= 2, 'two Tulong programmes to filter between');
      [p1, p2] = [programmes[0]!, programmes[1]!];
      const requests = app.deps.store.repo(C.requests);
      const seeded = await requests.find({ where: { kind: 'tulong' } });
      assert.ok(seeded.length, 'a seeded Tulong request to copy');
      template = seeded[0]!;
      for (const r of seeded) await requests.delete(r.id);
    });
    afterEach(() => app.close());
    const get = async (path: string) => {
      const r = await call('GET', path, sa);
      assert.equal(r.statusCode, 200, r.body);
      return r.json();
    };

    /** A synthetic applicant: a cloned profile with this birthdate (undefined: no profile at all). Returns the account id. */
    async function person(birthdate: string | null | undefined, barangay: BarangayRow = b1) {
      const account = `syn-age-${randomUUID()}`;
      if (birthdate === undefined) return account;
      const people = app.deps.store.repo(C.individuals);
      const tpl = (await people.find({ limit: 1 }))[0]!;
      const { id: _i, version: _v, created_at: _c, updated_at: _u, ...base } = tpl;
      await people.insert({ ...base, account_id: account, user_id: null, birthdate, barangay: barangay.name, barangay_id: barangay.id });
      return account;
    }
    /** A Tulong application by `account`, approved on `approved` (null: still waiting). */
    async function apply(account: string, approved: string | null, opts: { barangay?: BarangayRow; programme?: ServiceRow } = {}) {
      const { id: _i, version: _v, created_at: _c, updated_at: _u, ...base } = template;
      const b = opts.barangay ?? b1,
        p = opts.programme ?? p1;
      const submitted = Z('2026-10-01');
      const history = [
        { status: 'Submitted', at: submitted, remarks: null, actor: 'Synthetic', by_user_id: null },
        ...(approved ? [{ status: 'Approved', at: Z(approved), remarks: null, actor: 'Synthetic', by_user_id: null }] : []),
      ];
      await app.deps.store.repo(C.requests).insert({
        ...base,
        service_key: p.key,
        item: p.item,
        type_name: p.item,
        barangay: b.name,
        barangay_id: b.id,
        applicant_account_id: account,
        client_uuid: randomUUID(),
        reference_no: `SYN-AGE-${randomUUID().slice(0, 8)}`,
        status: history.at(-1)!.status,
        status_history: history,
        submitted_at: submitted,
        flagged_requirements: [],
        release: null,
        appeal: null,
      });
    }
    /** `n` people born on `birthdate`, each approved on `approved`. */
    async function many(n: number, birthdate: string | null | undefined, approved: string, opts: Parameters<typeof apply>[2] = {}) {
      for (let i = 0; i < n; i++) await apply(await person(birthdate, opts.barangay), approved, opts);
    }
    const ages = async (query = '') =>
      (await get(`/staff/service-analytics?kind=tulong&from=2026-11-01&to=${TODAY}${query}`)).classes.data as Ages;
    const counts = (a: Ages) => Object.fromEntries(a.by_age.map((b) => [b.band, b.count]));

    it('counts each approved person once, by age today, with not_recorded for no birthdate or no profile', async () => {
      // 0-17: four plainly under 18 and one who turns 18 tomorrow.
      await many(4, '2015-06-15', '2026-11-05');
      await many(1, '2008-12-01', '2026-11-05');
      // 18-59: eighteen today, three adults, and one who turns 60 tomorrow.
      await many(1, '2008-11-30', '2026-11-05');
      await many(3, '1990-01-01', '2026-11-05');
      await many(1, '1966-12-01', '2026-11-05');
      // 60+: sixty today and four older.
      await many(1, '1966-11-30', '2026-11-05');
      await many(4, '1950-03-03', '2026-11-05');
      // not_recorded: four profiles without a birthdate, one applicant with no profile.
      await many(4, null, '2026-11-05');
      await many(1, undefined, '2026-11-05');
      // Approved twice in range (two programmes, two barangays): still one person, one band.
      const twice = await person('2010-01-01');
      await apply(twice, '2026-11-06');
      await apply(twice, '2026-11-20', { programme: p2, barangay: b2 });
      // Not counted: still waiting, or approved before the range.
      await apply(await person('2012-01-01'), null);
      await apply(await person('1940-01-01'), '2026-10-20');

      const a = await ages();
      assert.equal(a.approved_applicants, 21);
      assert.deepEqual(counts(a), { '0-17': 6, '18-59': 5, '60+': 5, not_recorded: 5 });
      assert.deepEqual(
        a.by_age.map((b) => b.band),
        ['0-17', '18-59', '60+', 'not_recorded'],
        'every band, in order',
      );
      assert.equal(
        a.by_age.reduce((s, b) => s + b.count!, 0),
        a.approved_applicants,
        'the bands add up to the approved applicants',
      );
      assert.ok(a.by_age.every((b) => b.suppressed === null && b.display === String(b.count)));
      assert.equal(a.by_age_hidden_table, false);
      assert.equal(a.by_age_sentence, null);
      // The compared period carries the class figures only; the bands are not compared.
      const compared = (await get(`/staff/service-analytics?kind=tulong&from=2026-11-01&to=${TODAY}&compare=previous`)).compare;
      assert.ok(Object.keys(compared.blocks.classes.data).every((k: string) => !k.startsWith('by_age')));
    });

    it('applies the range, barangay and programme filters as the class figures do', async () => {
      await many(5, '2015-01-01', '2026-11-20'); // B1, P1, late in the range
      await many(5, '1980-01-01', '2026-11-20', { programme: p2 }); // B1, P2
      await many(5, '1950-01-01', '2026-11-03', { barangay: b2 }); // B2, P1, early in the range
      assert.deepEqual(counts(await ages()), { '0-17': 5, '18-59': 5, '60+': 5, not_recorded: 0 });
      const late = (await get(`/staff/service-analytics?kind=tulong&from=2026-11-10&to=${TODAY}`)).classes.data as Ages;
      assert.deepEqual(counts(late), { '0-17': 5, '18-59': 5, '60+': 0, not_recorded: 0 }, 'range');
      assert.equal(late.approved_applicants, 10);
      const inB2 = await ages(`&barangay_id=${b2.id}`);
      assert.deepEqual(counts(inB2), { '0-17': 0, '18-59': 0, '60+': 5, not_recorded: 0 }, 'barangay');
      assert.equal(inB2.approved_applicants, 5);
      const inP2 = await ages(`&service_key=${p2.key}`);
      assert.deepEqual(counts(inP2), { '0-17': 0, '18-59': 5, '60+': 0, not_recorded: 0 }, 'programme');
      assert.equal(inP2.approved_applicants, 5);
    });

    it('small numbers on the whole selection: under 5 people hides every band; a band of 1 to 4 is "<5"; 0 stays 0', async () => {
      // None approved: true zeros, shown.
      const none = await ages();
      assert.deepEqual(counts(none), { '0-17': 0, '18-59': 0, '60+': 0, not_recorded: 0 });
      assert.equal(none.by_age_hidden_table, false);
      assert.equal(none.by_age_sentence, null);
      const hidden = (a: Ages, total: number) => {
        assert.equal(a.approved_applicants, total, 'the total stays');
        assert.equal(a.by_age_hidden_table, true);
        assert.equal(a.by_age_sentence, TOO_FEW);
        assert.ok(
          a.by_age.every((b) => b.count === null && b.suppressed === 'hidden' && b.display === 'hidden'),
          'no band shown',
        );
      };
      // B1: three adults, then one older person: 3 and 4 people in all, hidden whole.
      await many(3, '1980-01-01', '2026-11-05');
      hidden(await ages(), 3);
      await many(1, '1950-01-01', '2026-11-05');
      hidden(await ages(), 4);
      // B2: five children. Nine people in all: every band shown, the small ones as "<5".
      await many(5, '2015-01-01', '2026-11-05', { barangay: b2 });
      const all = await ages();
      assert.equal(all.approved_applicants, 9);
      assert.equal(all.by_age_hidden_table, false);
      assert.equal(all.by_age_sentence, null);
      const band = (a: Ages, k: string) => a.by_age.find((b) => b.band === k)!;
      assert.deepEqual(
        { ...band(all, '0-17') },
        { band: '0-17', count: 5, display: '5', suppressed: null, range: null },
        '5 shows exactly',
      );
      for (const k of ['18-59', '60+'])
        assert.deepEqual(
          { ...band(all, k) },
          { band: k, count: null, display: '<5', suppressed: 'under_5', range: { min: 1, max: 4 } },
          `${k}: 1 to 4 is "<5"`,
        );
      assert.deepEqual(
        { ...band(all, 'not_recorded') },
        { band: 'not_recorded', count: 0, display: '0', suppressed: null, range: null },
        'a true 0 stays 0',
      );
      // The rule is on the selection, never per barangay: B1 alone has 4 (hidden), B2 alone 5 (shown).
      hidden(await ages(`&barangay_id=${b1.id}`), 4);
      assert.deepEqual(counts(await ages(`&barangay_id=${b2.id}`)), { '0-17': 5, '18-59': 0, '60+': 0, not_recorded: 0 });
    });

    it('the export writes the bands as shown, and the sentence when they are hidden', async () => {
      await many(5, '2015-01-01', '2026-11-05');
      await many(6, '1980-01-01', '2026-11-05');
      await many(5, null, '2026-11-05');
      const query = `from=2026-11-01&to=${TODAY}`;
      const rows = async (q: string) => {
        const file = await get(`/staff/test-export-parts/tulong?${q}`);
        const part = file.parts.find((p: { name: string }) => p.name === 'Approved applicants by class');
        assert.ok(part, 'the classes block is in the file');
        return part.rows as Array<[string, unknown]>;
      };
      const shown = await rows(query);
      for (const [figure, value] of [
        ['By age · 0-17', 5],
        ['By age · 18-59', 6],
        ['By age · 60+', 0],
        ['By age · Not recorded', 5],
      ] as const)
        assert.ok(
          shown.some(([f, v]) => f === figure && v === value),
          `${figure} = ${value} in ${JSON.stringify(shown)}`,
        );
      assert.ok(!shown.some(([f]) => /hidden table|sentence/i.test(f)), 'no machine fields in the file');
      const xlsx = await call('GET', `/staff/overview-exports/tulong?format=xlsx&${query}`, sa);
      assert.equal(xlsx.statusCode, 200, xlsx.body);
      const sheets = [...readZip(xlsx.rawPayload)]
        .filter(([k]) => k.startsWith('xl/worksheets/'))
        .map(([, v]) => v.toString('utf8'))
        .join('\n');
      assert.ok(sheets.includes('By age · 18-59'), 'the bands are in the spreadsheet');

      // Two more on 6 Nov: 60+ is now "<5" while the other bands still show.
      await many(2, '1950-01-01', '2026-11-06');
      const small = await rows(query);
      assert.ok(
        small.some(([f, v]) => f === 'By age · 60+' && v === '<5'),
        `"<5" as the page shows it: ${JSON.stringify(small)}`,
      );
      assert.ok(small.some(([f, v]) => f === 'By age · 18-59' && v === 6));
      // Only 6 Nov: 2 people in all, hidden whole.
      const oneDay = 'from=2026-11-06&to=2026-11-06';
      const hidden = await rows(oneDay);
      assert.ok(
        hidden.some(([f, v]) => f === 'By age' && v === TOO_FEW),
        `the sentence in place of the bands: ${JSON.stringify(hidden)}`,
      );
      assert.ok(!hidden.some(([f]) => f.startsWith('By age ·')), 'no band written when they are hidden');
      const docx = await call('GET', `/staff/overview-exports/tulong?format=docx&${oneDay}`, sa);
      assert.equal(docx.statusCode, 200, docx.body);
      assert.ok(readZip(docx.rawPayload).get('word/document.xml')!.toString('utf8').includes(TOO_FEW));
    });
  });
});
