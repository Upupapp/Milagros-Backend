import { FileScanUnavailableError, type FileScanner, type ScanVerdict } from '../../ports/file-scan.ts';

/** The part of `fetch` this adapter uses, so tests pass a fake and never reach the real API. */
export type ScanFetch = (
  url: string,
  init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: FormData; redirect: 'error'; signal: AbortSignal },
) => Promise<{ status: number; json(): Promise<unknown> }>;

interface MetaDefenderOptions {
  apiKey: string;
  /** The API root, e.g. https://api.metadefender.com/v4 or a regional host. */
  url: string;
  timeoutMs: number;
  /** Test servers with made-up files only (METADEFENDER_ALLOW_SHARING): a free key, whose files MetaDefender keeps and shares. */
  allowSharing?: boolean;
  fetch?: ScanFetch;
  pollMs?: number;
}

interface ScanReply {
  data_id?: unknown;
  share_file?: unknown;
  scan_results?: { progress_percentage?: unknown; scan_all_result_i?: unknown };
  process_info?: { result?: unknown };
}

/** `scan_all_result_i`: nothing found, or on the allow list. Every other finished code is refused. */
const CLEAN = new Set([0, 7]);
/** Infected, suspicious, cleaned, quarantined, on the block list. */
const INFECTED = new Set([1, 2, 4, 6, 8]);

/**
 * FILE_SCAN=metadefender: OPSWAT MetaDefender Cloud v4. POST /file hands the bytes over, GET /file/{data_id} is asked
 * until the scan is finished.
 *
 * Residents' IDs and papers go through here, so every file is sent with `privateprocessing: 1` and `samplesharing: 0`:
 * without them MetaDefender keeps files for an indefinite time and may share them. Only a paid licence can turn sharing
 * off. If a reply says a file was shared all the same (a free key), this server sends no further file until it is
 * restarted. The file's own name is not sent. Only `allowSharing` lifts this, for a test server with made-up files.
 */
export class MetaDefenderScanner implements FileScanner {
  readonly kind = 'metadefender' as const;
  private readonly fetch: ScanFetch;
  private readonly root: string;
  private shares = false;

  constructor(private readonly options: MetaDefenderOptions) {
    this.fetch = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
    this.root = options.url.replace(/\/+$/, '');
  }

  async scan(bytes: Buffer, ext: string): Promise<ScanVerdict> {
    if (this.shares) throw new FileScanUnavailableError('METADEFENDER_NOT_PRIVATE');
    const signal = AbortSignal.timeout(this.options.timeoutMs);
    const body = new FormData();
    body.append('file', new Blob([new Uint8Array(bytes)]), `upload.${ext}`);
    const sent = await this.call('POST', '/file', signal, body);
    if (typeof sent.data_id !== 'string' || !sent.data_id) throw new FileScanUnavailableError('METADEFENDER_NO_DATA_ID');
    const path = `/file/${encodeURIComponent(sent.data_id)}`;
    for (;;) {
      await this.pause(signal);
      const r = await this.call('GET', path, signal);
      if (!this.options.allowSharing && (r.share_file === 1 || r.share_file === true)) {
        this.shares = true;
        throw new FileScanUnavailableError('METADEFENDER_NOT_PRIVATE');
      }
      if (r.scan_results?.progress_percentage !== 100) continue;
      const code = r.scan_results.scan_all_result_i;
      if (typeof code !== 'number') throw new FileScanUnavailableError('METADEFENDER_NO_RESULT');
      if (INFECTED.has(code)) return 'infected';
      return CLEAN.has(code) && r.process_info?.result !== 'Blocked' ? 'clean' : 'unchecked';
    }
  }

  private pause(signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const stop = () => {
        clearTimeout(timer);
        reject(new FileScanUnavailableError('METADEFENDER_TIMEOUT'));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', stop);
        resolve();
      }, this.options.pollMs ?? 1000);
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
    });
  }

  private async call(method: 'GET' | 'POST', path: string, signal: AbortSignal, body?: FormData): Promise<ScanReply> {
    const headers: Record<string, string> = { apikey: this.options.apiKey, accept: 'application/json' };
    if (body) headers['rule'] = 'multiscan';
    // A free key may not ask for either, so a server that allows sharing leaves them out.
    if (body && !this.options.allowSharing) Object.assign(headers, { privateprocessing: '1', samplesharing: '0' });
    let status: number;
    let reply: unknown;
    try {
      const res = await this.fetch(this.root + path, { method, headers, ...(body ? { body } : {}), redirect: 'error', signal });
      status = res.status;
      reply = status === 200 ? await res.json() : null;
    } catch (err) {
      throw new FileScanUnavailableError(signal.aborted ? 'METADEFENDER_TIMEOUT' : 'METADEFENDER_UNREACHABLE', { cause: err });
    }
    if (status === 401 || status === 403) throw new FileScanUnavailableError('METADEFENDER_AUTH_REJECTED');
    if (status === 429) throw new FileScanUnavailableError('METADEFENDER_LIMIT_REACHED');
    if (status !== 200 || !reply || typeof reply !== 'object') throw new FileScanUnavailableError(`METADEFENDER_REJECTED:${status}`);
    return reply;
  }
}
