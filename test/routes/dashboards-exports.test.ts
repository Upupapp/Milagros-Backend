// Dashboards Q-50 / Q-56: overview exports as pdf, xlsx and docx, from the same reads, gates and scope as the page,
// with a "Prepared for" line that is escaped, printed and audited. Synthetic data only.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { PDFDocument } from 'pdf-lib';
import { C } from '../../src/data/collections.ts';
import { docx } from '../../src/lib/docx.ts';
import { readZip } from '../../src/lib/zip.ts';
import { preparedFor } from '../../src/modules/overview/exports.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

describe('Dashboards: overview exports (Q-50, Q-56)', () => {
  it('docx is a valid package with escaped text; prepared_for is trimmed and capped', () => {
    const b = docx({ title: 'T <x> & "y"', meta: ['Prepared for: A & B'], columns: [{ header: 'H', width: 1 }], rows: [['=1+1'], ['line\u0001']], footer: 'f' }, new Date('2026-11-11T00:00:00Z'));
    const parts = readZip(b);
    assert.deepEqual([...parts.keys()].sort(), ['[Content_Types].xml', '_rels/.rels', 'docProps/core.xml', 'word/document.xml']);
    const doc = parts.get('word/document.xml')!.toString('utf8');
    assert.ok(doc.includes('T &lt;x&gt; &amp; &quot;y&quot;'));
    assert.ok(doc.includes('Prepared for: A &amp; B'));
    assert.ok(doc.includes('<w:t xml:space="preserve">=1+1</w:t>'), 'plain text, never a field');
    assert.ok(!doc.includes('\u0001'), 'control characters are dropped');
    assert.equal(preparedFor('  Provincial   DRRMO \n'), 'Provincial DRRMO');
    assert.equal(preparedFor(''), null);
    assert.equal(preparedFor('x'.repeat(120)), 'x'.repeat(120));
    assert.throws(() => preparedFor('x'.repeat(121)), /at most 120/);
  });

  describe('over HTTP', () => {
    let app: FastifyInstance; let call: ReturnType<typeof caller>; let sa: H;
    beforeEach(async () => { app = await buildDemoApp(); call = caller(app); sa = bearer(await signIn(app, staff('sa'))); });
    afterEach(() => app.close());
    const audits = (action: string) => app.deps.store.repo(C.auditLog).find({ where: { action } });

    it('sakuna in all three formats, prepared_for printed and audited', async () => {
      const who = 'Provincial DRRMO & <MDRRMO>';
      for (const format of ['pdf', 'xlsx', 'docx'] as const) {
        const r = await call('GET', `/staff/overview-exports/sakuna?format=${format}&prepared_for=${encodeURIComponent(who)}&from=2026-10-01&to=2026-10-31`, sa);
        assert.equal(r.statusCode, 200, r.body);
        assert.match(r.headers['content-disposition'] as string, new RegExp(`milagros-overview-sakuna-\\d{4}-\\d{2}-\\d{2}\\.${format}`));
        const bytes = r.rawPayload;
        if (format === 'pdf') assert.ok((await PDFDocument.load(bytes)).getPageCount() >= 1);
        if (format === 'xlsx') { const sheet = readZip(bytes).get('xl/worksheets/sheet1.xml')!.toString('utf8'); assert.ok(sheet.includes('Prepared for: Provincial DRRMO &amp; &lt;MDRRMO&gt;')); assert.ok(sheet.includes('Damage assessments')); }
        if (format === 'docx') { assert.equal(r.headers['content-type'], DOCX); assert.ok(readZip(bytes).get('word/document.xml')!.toString('utf8').includes('Prepared for: Provincial DRRMO &amp; &lt;MDRRMO&gt;')); }
      }
      const rows = await audits('overview.export');
      assert.equal(rows.length, 3);
      assert.deepEqual((rows[0]!.after as { prepared_for: string; page: string; filters: { from: string } }).prepared_for, who);
      assert.equal((rows[0]!.after as { filters: { from: string } }).filters.from, '2026-10-01');
      assert.equal((await call('GET', `/staff/overview-exports/sakuna?format=pdf&prepared_for=${'x'.repeat(121)}`, sa)).statusCode, 400);
      assert.equal((await call('GET', '/staff/overview-exports/sakuna?format=csv', sa)).statusCode, 400);
      assert.equal((await call('GET', '/staff/overview-exports/sakuna?format=pdf&from=2026-02-31', sa)).statusCode, 400);
    });

    it('Q-56: Dokyu, Tulong and Payments wait for the decision (refusal audited); Sakuna and Residents need their Export', async () => {
      for (const page of ['dokyu', 'tulong', 'payments']) {
        const r = await call('GET', `/staff/overview-exports/${page}?format=xlsx`, sa);
        assert.equal(r.statusCode, 403, page);
        assert.equal(r.json().error.code, 'EXPORT_POLICY_PENDING');
      }
      assert.equal((await audits('overview.export_refused')).length, 3);
      // The Auditor views everything but holds no Export: refused, then granted on one Sakuna sub.
      const viewer = async () => bearer(await signIn(app, staff('viewer')));
      const refused = await call('GET', '/staff/overview-exports/sakuna?format=xlsx', await viewer());
      assert.equal(refused.statusCode, 403);
      assert.equal(refused.json().error.code, 'EXPORT_NOT_GRANTED');
      await call('PUT', '/staff/users/viewer/grants', sa, { scope: 'lgu', tabs: { sakuna: { subs: ['incident-reports'], items: { 'Incident reports': ['View', 'Export reports'] } } } });
      const ok = await call('GET', '/staff/overview-exports/sakuna?format=xlsx', await viewer());
      assert.equal(ok.statusCode, 200, ok.body);
      const sheet = readZip(ok.rawPayload).get('xl/worksheets/sheet1.xml')!.toString('utf8');
      assert.ok(sheet.includes('Not available to you'), 'blocks outside the grant are written as not available, never 0');
      assert.equal((await call('GET', '/staff/overview-exports/residents?format=pdf', await viewer())).statusCode, 403, 'no Residents tab');
    });

    it('residents: the export keeps the age × sex suppression and writes no population figure', async () => {
      const page = (await call('GET', '/staff/resident-analytics', sa)).json();
      const r = await call('GET', '/staff/overview-exports/residents?format=xlsx', sa);
      assert.equal(r.statusCode, 200, r.body);
      const sheet = readZip(r.rawPayload).get('xl/worksheets/sheet1.xml')!.toString('utf8');
      assert.ok(!sheet.toLowerCase().includes('population_2020'));
      const t = page.demographics.data.age_by_sex;
      for (const [i, row] of t.rows.entries()) for (const [j, col] of t.columns.entries()) {
        const c = t.cells[i][j];
        assert.ok(sheet.includes(`${row} · ${col}`), `${row} · ${col}`);
        if (c.suppressed) assert.equal(c.value, null);
      }
      if (t.cells.flat().some((c: { display: string }) => c.display === '<5')) assert.ok(sheet.includes('&lt;5'));
    });
  });
});
