/**
 * Malware scan of an uploaded file, before anything is stored (Kim, 28 Dec 2026). `clean`: the scanner checked it and
 * found nothing. `infected`: it found malware or something suspicious. `unchecked`: it finished but could not look inside
 * (a password, a damaged file, nested archives). `skipped`: no scanner is set up on this server.
 */
export type ScanVerdict = 'clean' | 'infected' | 'unchecked' | 'skipped';

export interface FileScanner {
  readonly kind: 'none' | 'metadefender';
  /** `ext` is the type sniffed from the bytes. The file's own name is never passed: it can name a resident. */
  scan(bytes: Buffer, ext: string): Promise<ScanVerdict>;
}

/**
 * The scanner gave no answer (network, timeout, quota, a refused key). The API answers 503 FILE_SCAN_UNAVAILABLE and
 * nothing is stored; `reason` is a short code for the log, never sent, and never carries the key.
 */
export class FileScanUnavailableError extends Error {
  constructor(reason: string, options?: { cause?: unknown }) {
    super(`file scan failed: ${reason}`, options);
    this.name = 'FileScanUnavailableError';
  }
}

/** FILE_SCAN=none: files are stored unscanned and say so (`scan_status: skipped`). */
export class NoFileScanner implements FileScanner {
  readonly kind = 'none' as const;
  scan(): Promise<ScanVerdict> {
    return Promise.resolve('skipped');
  }
}
