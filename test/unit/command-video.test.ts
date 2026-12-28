import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { LocalFfmpegInspector } from '../../src/adapters/media/local-ffmpeg.ts';
import { AppError } from '../../src/lib/errors.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';

describe('S03 actual local MP4 decode boundary', () => {
  it('fully decodes a synthetic H264 clip and rejects corrupt/non-MP4 content', async () => {
    const clip = execFileSync(
      'ffmpeg',
      [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=blue:s=32x24:d=0.2',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        'frag_keyframe+empty_moov',
        '-f',
        'mp4',
        'pipe:1',
      ],
      { windowsHide: true, timeout: CHILD_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
    );
    const inspector = new LocalFfmpegInspector();
    const result = await inspector.inspectMp4(clip);
    assert.equal(result.width, 32);
    assert.equal(result.height, 24);
    assert.ok(result.duration_ms > 0 && result.duration_ms <= 1000);
    await assert.rejects(inspector.inspectMp4(Buffer.from('not a video')), (e) => e instanceof AppError && e.statusCode === 422);
    const corrupt = Buffer.alloc(64);
    corrupt.writeUInt32BE(24, 0);
    corrupt.write('ftypisom', 4);
    await assert.rejects(inspector.inspectMp4(corrupt), (e) => e instanceof AppError && e.statusCode === 422);
    await assert.rejects(
      new LocalFfmpegInspector('nonexistent-command-ffmpeg', 'nonexistent-command-ffprobe').inspectMp4(clip),
      (e) => e instanceof AppError && e.statusCode === 503 && e.code === 'MEDIA_DECODER_UNAVAILABLE',
    );
    // The picture shown before a Balita video is played.
    const poster = await inspector.posterOfMp4(clip);
    assert.deepEqual([...poster!.subarray(0, 3)], [0xff, 0xd8, 0xff]);
    assert.equal(await inspector.posterOfMp4(corrupt), null);
    await assert.rejects(
      new LocalFfmpegInspector('nonexistent-command-ffmpeg').posterOfMp4(clip),
      (e) => e instanceof AppError && e.code === 'MEDIA_DECODER_UNAVAILABLE',
    );
  });
});
