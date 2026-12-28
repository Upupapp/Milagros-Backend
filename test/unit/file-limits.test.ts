// Kim, 28 Dec 2026: photos 10 MB everywhere, videos 25 MB, PDF and Word as they were (10 MB; 50 MB in Balita).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  FILE_PURPOSES,
  limitText,
  MAX_UPLOAD_BYTES,
  maxBytesFor,
  maxBytesOfPurpose,
  MIME,
  PURPOSES,
} from '../../src/modules/files/purposes.ts';
import { EVIDENCE_TOTAL_BYTES } from '../../src/modules/command/media.ts';

const MB = 1024 * 1024;

describe('file size limits', () => {
  it('every photo can be 10 MB, except a signature, and every video 25 MB', () => {
    for (const p of FILE_PURPOSES)
      for (const mime of PURPOSES[p].mimes) {
        if (mime.startsWith('image/')) assert.equal(maxBytesFor(p, mime), p === 'signature' ? MB : 10 * MB, `${p} ${mime}`);
        if (mime === MIME.mp4) assert.equal(maxBytesFor(p, mime), 25 * MB, p);
      }
  });
  it('PDF and Word are unchanged: 50 MB in Balita, 10 MB elsewhere', () => {
    for (const p of FILE_PURPOSES)
      for (const mime of PURPOSES[p].mimes)
        if (mime === MIME.pdf || mime === MIME.docx)
          assert.equal(maxBytesFor(p, mime), (p === 'post_media' ? 50 : 10) * MB, `${p} ${mime}`);
  });
  it('reads as much as the largest type of a purpose, and room for every video of a report', () => {
    assert.deepEqual([maxBytesOfPurpose('command_citizen_evidence'), maxBytesOfPurpose('id_scan')], [25 * MB, 10 * MB]);
    assert.equal(MAX_UPLOAD_BYTES, 50 * MB);
    assert.deepEqual(EVIDENCE_TOTAL_BYTES, { citizen: 75 * MB, staff: 125 * MB });
    assert.equal(limitText('post_media'), '`post_media` ≤50 MB (jpg, png, webp ≤10 MB; mp4 ≤25 MB)');
    assert.equal(limitText('selfie'), '`selfie` ≤10 MB');
  });
});
