import type { FilePurpose } from '../../data/collections.ts';

export const MIME = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
} as const;

const IMAGES = [MIME.jpeg, MIME.png, MIME.webp];
const MB = 1024 * 1024;

export interface PurposeRule {
  mimes: string[];
  maxBytes: number;
  /** Who may upload it. */
  uploaders: Array<'citizen' | 'staff'>;
  /** Portal tabs whose staff may read a resident's file of this purpose (within their barangay scope). */
  staffTabs: string[];
  /** Public app content: any signed-in user may read it. */
  public: boolean;
}

/** Per-purpose allowlist (plan S6). Images are downscaled to 1200 px and stripped of EXIF/metadata on upload. */
export const PURPOSES: Record<FilePurpose, PurposeRule> = {
  id_scan: { mimes: IMAGES, maxBytes: 8 * MB, uploaders: ['citizen'], staffTabs: ['residents'], public: false },
  selfie: { mimes: IMAGES, maxBytes: 8 * MB, uploaders: ['citizen'], staffTabs: ['residents'], public: false },
  profile_photo: { mimes: IMAGES, maxBytes: 5 * MB, uploaders: ['citizen', 'staff'], staffTabs: ['residents'], public: false },
  requirement: { mimes: [...IMAGES, MIME.pdf], maxBytes: 10 * MB, uploaders: ['citizen', 'staff'], staffTabs: ['dokyu', 'tulong'], public: false },
  wallet_front: { mimes: IMAGES, maxBytes: 8 * MB, uploaders: ['citizen'], staffTabs: ['digital-id'], public: false },
  wallet_back: { mimes: IMAGES, maxBytes: 8 * MB, uploaders: ['citizen'], staffTabs: ['digital-id'], public: false },
  signature: { mimes: [MIME.png, MIME.jpeg], maxBytes: 1 * MB, uploaders: ['citizen'], staffTabs: ['digital-id', 'residents'], public: false },
  incident_photo: { mimes: IMAGES, maxBytes: 10 * MB, uploaders: ['citizen'], staffTabs: ['sakuna'], public: false },
  post_media: { mimes: [...IMAGES, MIME.mp4], maxBytes: 50 * MB, uploaders: ['staff'], staffTabs: ['balita'], public: true },
  banner: { mimes: IMAGES, maxBytes: 10 * MB, uploaders: ['staff'], staffTabs: ['app-content'], public: true },
  poster: { mimes: IMAGES, maxBytes: 10 * MB, uploaders: ['staff'], staffTabs: ['app-content'], public: true },
  portrait: { mimes: IMAGES, maxBytes: 10 * MB, uploaders: ['staff'], staffTabs: ['directory'], public: true },
  service_source: { mimes: [MIME.pdf, MIME.docx], maxBytes: 10 * MB, uploaders: ['staff'], staffTabs: ['dokyu', 'tulong'], public: false },
  output_document: { mimes: [MIME.pdf], maxBytes: 10 * MB, uploaders: ['staff'], staffTabs: ['dokyu', 'tulong'], public: false },
};

export const FILE_PURPOSES = Object.keys(PURPOSES) as FilePurpose[];
export const MAX_UPLOAD_BYTES = Math.max(...Object.values(PURPOSES).map((p) => p.maxBytes));
export const IMAGE_MAX_EDGE = 1200;

export const EXT: Record<string, string> = {
  [MIME.jpeg]: 'jpg', [MIME.png]: 'png', [MIME.webp]: 'webp', [MIME.pdf]: 'pdf', [MIME.mp4]: 'mp4', [MIME.docx]: 'docx',
};

/** Sniffs the real type from magic bytes. Returns null for anything not on any allowlist. */
export function sniffMime(b: Buffer): string | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return MIME.jpeg;
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return MIME.png;
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return MIME.webp;
  if (b.length >= 5 && b.toString('latin1', 0, 5) === '%PDF-') return MIME.pdf;
  if (b.length >= 12 && b.toString('latin1', 4, 8) === 'ftyp') return MIME.mp4;
  if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) {
    const head = b.toString('latin1', 0, Math.min(b.length, 64 * 1024));
    if (head.includes('word/') || head.includes('[Content_Types].xml')) return MIME.docx;
  }
  return null;
}
