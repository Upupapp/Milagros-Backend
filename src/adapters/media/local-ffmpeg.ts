import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { AppError } from '../../lib/errors.ts';
import type { MediaInspector } from '../../ports/media.ts';

const run = promisify(execFile);
/** Installed local tools only; no shell, remote protocols or transcoding. */
export class LocalFfmpegInspector implements MediaInspector {
  private active = 0;
  constructor(
    private ffmpeg = 'ffmpeg',
    private ffprobe = 'ffprobe',
  ) {}
  async inspectMp4(bytes: Buffer) {
    if (this.active >= 2) throw new AppError(503, 'MEDIA_DECODER_BUSY', 'Local video decoder busy; retain input and retry later');
    const brand = bytes.toString('ascii', 8, 12);
    if (
      bytes.toString('ascii', 4, 8) !== 'ftyp' ||
      !['isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'dash', 'MSNV', 'M4V '].includes(brand)
    )
      throw new AppError(422, 'VIDEO_CONTAINER_POLICY', 'Use a supported MP4 container, not MOV/HEVC or another video format');
    this.active++;
    try {
      return await this.inspect(bytes);
    } finally {
      this.active--;
    }
  }
  private drawing = 0;
  async posterOfMp4(bytes: Buffer) {
    if (this.drawing >= 2) throw new AppError(503, 'MEDIA_DECODER_BUSY', 'Local video decoder busy; retry later');
    this.drawing++;
    try {
      return await this.draw(bytes);
    } finally {
      this.drawing--;
    }
  }
  private async draw(bytes: Buffer) {
    const temp = await mkdtemp(join(tmpdir(), 'mil-command-video-'));
    const input = join(temp, 'original.mp4');
    const output = join(temp, 'poster.jpg');
    try {
      await writeFile(input, bytes, { flag: 'wx' });
      // Made small first, so few big frames are in memory; `thumbnail` then skips a black opening frame.
      await run(
        this.ffmpeg,
        [
          ...['-v', 'error', '-nostdin', '-protocol_whitelist', 'file,pipe', '-f', 'mov', '-enable_drefs', '0', '-use_absolute_path', '0'],
          ...['-threads', '1', '-i', input, '-map', '0:v:0', '-vf', "scale='min(960,iw)':-2,thumbnail=24", '-frames:v', '1'],
          ...['-q:v', '4', '-pix_fmt', 'yuvj420p', '-f', 'image2', '-update', '1', output],
        ],
        { cwd: temp, timeout: 15000, maxBuffer: 1024 * 1024, windowsHide: true },
      );
      return await readFile(output);
    } catch (error) {
      const e = error as NodeJS.ErrnoException;
      if (e.code === 'ENOENT' && e.syscall?.startsWith('spawn'))
        throw new AppError(503, 'MEDIA_DECODER_UNAVAILABLE', 'Local MP4 decoder unavailable; retry later');
      return null;
    } finally {
      await cleanup(temp);
    }
  }
  private async inspect(bytes: Buffer) {
    const temp = await mkdtemp(join(tmpdir(), 'mil-command-video-'));
    const input = join(temp, 'original.mp4');
    try {
      await writeFile(input, bytes, { flag: 'wx' });
      const options = { cwd: temp, timeout: 15000, maxBuffer: 1024 * 1024, windowsHide: true };
      const probe = await run(
        this.ffprobe,
        [
          '-v',
          'error',
          '-protocol_whitelist',
          'file,pipe',
          '-f',
          'mov',
          '-enable_drefs',
          '0',
          '-use_absolute_path',
          '0',
          '-show_entries',
          'format=duration:stream=codec_type,codec_name,width,height',
          '-of',
          'json',
          input,
        ],
        options,
      );
      const data = JSON.parse(probe.stdout) as {
        format?: { duration?: string };
        streams?: Array<{ codec_type?: string; codec_name?: string; width?: number; height?: number }>;
      };
      const videos = data.streams?.filter((s) => s.codec_type === 'video') ?? [];
      const video = videos[0];
      const duration = Number(data.format?.duration);
      if (
        videos.length !== 1 ||
        video?.codec_name !== 'h264' ||
        !video.width ||
        !video.height ||
        video.width * video.height > 1920 * 1080 ||
        video.width > 1920 ||
        video.height > 1920 ||
        !Number.isFinite(duration) ||
        duration <= 0 ||
        duration > 30 ||
        (data.streams ?? []).length > 2 ||
        (data.streams ?? []).some(
          (s) => !['video', 'audio'].includes(s.codec_type ?? '') || (s.codec_type === 'audio' && s.codec_name !== 'aac'),
        )
      )
        throw new AppError(
          422,
          'VIDEO_POLICY',
          'MP4 evidence needs H264/AAC, one video/optional audio stream, at most30 seconds and1080p pixel budget',
        );
      const decoded = await run(
        this.ffmpeg,
        [
          '-v',
          'error',
          '-xerror',
          '-nostdin',
          '-protocol_whitelist',
          'file,pipe',
          '-f',
          'mov',
          '-enable_drefs',
          '0',
          '-use_absolute_path',
          '0',
          '-threads',
          '1',
          '-i',
          input,
          '-map',
          '0:v:0',
          '-map',
          '0:a?',
          '-progress',
          'pipe:1',
          '-nostats',
          '-f',
          'null',
          '-',
        ],
        options,
      );
      if (!decoded.stdout.includes('progress=end') || ![...decoded.stdout.matchAll(/frame=(\d+)/g)].some((m) => Number(m[1]) > 0))
        throw new AppError(422, 'INVALID_VIDEO', 'MP4 contains no fully decoded video frames');
      return { width: video.width, height: video.height, duration_ms: Math.round(duration * 1000) };
    } catch (error) {
      if (error instanceof AppError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT')
        throw new AppError(503, 'MEDIA_DECODER_UNAVAILABLE', 'Local MP4 decoder unavailable; preserve other input and retry later');
      if (
        error instanceof SyntaxError ||
        typeof code === 'number' ||
        code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ||
        (error as { killed?: boolean }).killed
      )
        throw new AppError(422, 'INVALID_VIDEO', 'MP4 failed bounded content/decode validation');
      throw error;
    } finally {
      await cleanup(temp);
    }
  }
}
async function cleanup(temp: string) {
  const target = resolve(temp),
    parent = resolve(tmpdir());
  if (dirname(target) !== parent || !basename(target).startsWith('mil-command-video-'))
    throw new Error('Refusing unexpected media temporary cleanup path');
  await rm(target, { recursive: true, force: true });
}
