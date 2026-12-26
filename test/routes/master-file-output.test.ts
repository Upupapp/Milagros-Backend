import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { PDFDocument } from 'pdf-lib';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { documentTypeFor } from '../../src/modules/masterfile/doc-types.ts';
import { winAnsi } from '../../src/modules/requests/output.ts';
import { bearer, buildDemoApp, signIn, reopenDokyu } from '../helpers.ts';
import { caller, staff, uploadAs, verifiedCitizen, type H, withRequiredFiles } from '../request-helpers.ts';

const ID = 'One (1) valid government-issued ID';
const INDIGENCY = [
  ID,
  'Barangay Certification of Indigency',
  'Brief interview / case assessment with the Municipal Social Welfare and Development Office',
];
const SAMPLE_HEX = Buffer.from('SAMPLE').toString('hex').toUpperCase();
/** The page text, with content streams inflated (pdf-lib flate-compresses them). */
function pageText(pdf: Buffer | Uint8Array): string {
  const raw = Buffer.from(pdf).toString('latin1');
  let out = raw;
  for (const m of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    try {
      out += inflateSync(Buffer.from(m[1]!, 'latin1')).toString('latin1');
    } catch {
      /* not flate */
    }
  }
  return out;
}

describe('master file and output documents (Sprint 16)', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00.000Z');
  let call: ReturnType<typeof caller>;
  let rita: Awaited<ReturnType<typeof verifiedCitizen>>;
  let other: Awaited<ReturnType<typeof verifiedCitizen>>;
  let sa: H;
  let tawad1: H;
  const tick = () => clock.advance(60_000);
  const move = (h: H, id: string, body: Record<string, unknown>) => {
    tick();
    return call('POST', `/staff/requests/${id}/transition`, h, body);
  };
  async function released(h: H, attachments: unknown[] = []) {
    tick();
    const r = await call(
      'POST',
      '/citizen/requests',
      h,
      await withRequiredFiles(app, h, {
        client_uuid: randomUUID(),
        service_key: 'dokyu_indigency',
        form_fields: { purpose: 'Medical Assistance' },
        attachments,
      }),
    );
    assert.equal(r.statusCode, 201, r.body);
    const id = r.json().id as string;
    for (const requirement of INDIGENCY) await call('POST', `/staff/requests/${id}/requirements`, tawad1, { requirement, received: true });
    await move(tawad1, id, { to: 'Under Verification' });
    await move(sa, id, { to: 'Approved' });
    await move(tawad1, id, { to: 'Mark to Release' });
    return id;
  }

  before(async () => {
    app = await buildDemoApp({}, { clock });
    await reopenDokyu(app);
    call = caller(app);
    rita = await verifiedCitizen(app, { first: 'Rita', last: 'Gomez', mobile: '09171234001', barangay: 'Tawad' });
    other = await verifiedCitizen(app, { first: 'Olga', last: 'Perez', mobile: '09171234002', barangay: 'Tawad' });
    sa = bearer(await signIn(app, staff('sa')));
    tawad1 = bearer(await signIn(app, staff('tawad1')));
  });
  after(() => app.close());

  it('document types follow the app', () => {
    assert.equal(documentTypeFor(ID), 'valid_government_id');
    assert.equal(documentTypeFor('Barangay Business Clearance'), 'barangay_business_clearance');
    assert.equal(documentTypeFor('PSA Birth Certificate'), 'psa_birth_certificate');
    assert.equal(documentTypeFor('Photo of the pet!'), 'photo_of_the_pet');
    assert.equal(winAnsi('₱50.00 – “ok”'), 'PHP 50.00 - "ok"');
  });

  it("a filed request's uploads become the resident's master file; one copy per type; reuse on the next request", async () => {
    const fileId = await uploadAs(app, rita.h);
    const id = await released(rita.h, [{ requirement: ID, file_id: fileId }]);
    await app.deps.background.drain();
    let mf = (await call('GET', '/citizen/master-file', rita.h)).json();
    // BE-11: the request also carries its other mandatory file (the barangay certification), as the app sends it.
    assert.deepEqual(mf.items.map((d: { documentType: string }) => d.documentType).sort(), [
      'barangay_certification',
      'valid_government_id',
    ]);
    const idDoc = mf.items.find((d: { documentType: string }) => d.documentType === 'valid_government_id');
    assert.deepEqual(
      [idDoc.documentType, idDoc.origin, idDoc.serviceName, idDoc.attachment.id],
      ['valid_government_id', 'Dokyu', 'Certificate of Indigency', fileId],
    );
    assert.equal(idDoc.attachment.remoteUrl, null);

    // A manual upload of the same type replaces it; a new type is added.
    const newer = await uploadAs(app, rita.h);
    const put = await call('POST', '/citizen/master-file', rita.h, { file_id: newer, label: 'Valid government-issued ID (PhilSys)' });
    assert.equal(put.statusCode, 200, put.body);
    assert.equal(put.json().documentType, 'valid_government_id');
    const clearance = await uploadAs(app, rita.h);
    await call('POST', '/citizen/master-file', rita.h, { file_id: clearance, label: 'Barangay Clearance', origin: 'Personal Information' });
    mf = (await call('GET', '/citizen/master-file', rita.h)).json();
    assert.deepEqual(mf.items.map((d: { documentType: string }) => d.documentType).sort(), [
      'barangay_certification',
      'barangay_clearance',
      'valid_government_id',
    ]);
    assert.equal(mf.items.find((d: { documentType: string }) => d.documentType === 'valid_government_id').attachment.id, newer);

    // Reuse the master-file copy on a new request.
    tick();
    const reuse = await call(
      'POST',
      '/citizen/requests',
      rita.h,
      await withRequiredFiles(app, rita.h, {
        client_uuid: randomUUID(),
        service_key: 'dokyu_barangay_certification',
        form_fields: { purpose: 'Others' },
        payment_method: 'Onsite',
        attachments: [{ requirement: ID, file_id: newer, reuse: true }],
      }),
    );
    assert.equal(reuse.statusCode, 201, reuse.body);
    // Removing it from the master file does not orphan a file a request still uses.
    const doc = mf.items.find((d: { documentType: string }) => d.documentType === 'valid_government_id');
    assert.equal((await call('DELETE', `/citizen/master-file/${doc.id}`, rita.h)).statusCode, 200);
    const f = await app.deps.store.repo(C.files).require(newer);
    assert.deepEqual(f.attached_to, { entity: 'request', entity_id: reuse.json().id });
    assert.equal((await call('DELETE', `/citizen/master-file/${doc.id}`, rita.h)).statusCode, 404);

    // Not someone else's file, not a selfie.
    assert.equal(
      (await call('POST', '/citizen/master-file', other.h, { file_id: clearance, label: 'Barangay Clearance' })).json().error.code,
      'FILE_INVALID',
    );
    const selfie = await uploadAs(app, rita.h, 'selfie');
    assert.equal(
      (await call('POST', '/citizen/master-file', rita.h, { file_id: selfie, label: 'Selfie' })).json().error.code,
      'FILE_INVALID',
    );
    assert.ok(id);
  });

  it('a released Dokyu request has a SAMPLE-watermarked PDF; not before release, not for Tulong, not for others', async () => {
    const id = await released(rita.h);
    assert.equal((await call('GET', `/citizen/requests/${id}/output`, rita.h)).json().error.code, 'OUTPUT_NOT_READY');
    const claim = (await call('GET', `/citizen/requests/${id}`, rita.h)).json().claim_code;
    assert.equal((await move(tawad1, id, { to: 'Released', released_to: 'Rita Gomez', claim_code: claim })).statusCode, 200);

    const res = await call('GET', `/citizen/requests/${id}/output`, rita.h);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['content-type'], 'application/pdf');
    assert.match(String(res.headers['content-disposition']), /filename="milagros-dok-2026-\d{4}-2026-\d{2}-\d{2}\.pdf"/);
    const bytes = res.rawPayload;
    assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
    assert.ok(pageText(bytes).includes(SAMPLE_HEX), 'watermarked SAMPLE');
    assert.ok(pageText(bytes).includes(Buffer.from('RITA GOMEZ').toString('hex').toUpperCase()), 'the resident is named');
    const pdf = await PDFDocument.load(bytes);
    assert.equal(pdf.getPageCount(), 1);
    assert.match(pdf.getTitle() ?? '', /Certificate of Indigency DOK-2026-/);
    clock.advance(3600_000);
    const again = await call('GET', `/citizen/requests/${id}/output`, rita.h);
    assert.ok(again.rawPayload.equals(bytes), 'deterministic');

    assert.equal((await call('GET', `/citizen/requests/${id}/output`, other.h)).statusCode, 404);
    tick();
    const aid = await call(
      'POST',
      '/citizen/requests',
      other.h,
      await withRequiredFiles(app, other.h, { client_uuid: randomUUID(), service_key: 'tulong_medical' }),
    );
    assert.equal((await call('GET', `/citizen/requests/${aid.json().id}/output`, other.h)).json().error.code, 'NO_OUTPUT');
  });

  it('once the LGU approves the seal (OUTPUT_SEAL_APPROVED), the watermark goes', async () => {
    const sealed = await buildDemoApp({ OUTPUT_SEAL_APPROVED: 'true' }, { clock });
    await reopenDokyu(sealed);
    try {
      const r = await sealed.deps.store.repo(C.requests).findOne({ status: 'Released' });
      assert.equal(r, null);
      // Render directly through the port with the same inputs.
      const row = await app.deps.store.repo(C.requests).findOne({ status: 'Released' });
      const def = (await import('../../src/modules/catalog/service.ts')).definitionAt;
      const bytes = await sealed.deps.outputs.render({
        request: row!,
        definition: await def(app.deps.store, row!.service_key, row!.service_version),
        resident: { name: row!.applicant_name, purok: null, barangay: row!.barangay },
        sealApproved: true,
      });
      assert.ok(!pageText(bytes).includes(SAMPLE_HEX));
      // The issuing office is printed once under the municipality, and a purpose's own full stop is not doubled.
      const hex = (t: string) => Buffer.from(t, 'latin1').toString('hex').toUpperCase();
      const lgu = await sealed.deps.outputs.render({
        request: { ...row!, handled_by: 'lgu', office: 'Sample Office', purpose: 'For school.' },
        definition: { ...(await def(app.deps.store, row!.service_key, row!.service_version)), office: 'Sample Office' },
        resident: { name: row!.applicant_name, purok: null, barangay: row!.barangay },
        sealApproved: true,
      });
      const text = pageText(lgu).toUpperCase();
      assert.equal(text.split(`<${hex('Sample Office')}>`).length - 1, 1);
      assert.ok(text.includes(hex('school.')));
      assert.ok(!text.includes(hex('school..')));
    } finally {
      await sealed.close();
    }
  });
});
