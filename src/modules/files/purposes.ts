import type { FilePurpose } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';

export const MIME = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  zip: 'application/zip',
  csv: 'text/csv',
} as const;

const IMAGES = [MIME.jpeg, MIME.png, MIME.webp];
const MB = 1024 * 1024;
/** Every video: about 30 seconds from a phone (Kim, 28 Dec 2026). */
export const VIDEO_MAX_BYTES = 25 * MB;
const VIDEO = { [MIME.mp4]: VIDEO_MAX_BYTES };

interface PurposeRule {
  mimes: string[];
  maxBytes: number;
  /** A type with its own limit instead of `maxBytes` (Kim, 28 Dec 2026). */
  maxBytesOf?: Partial<Record<string, number>>;
  /** Who may upload it. */
  uploaders: Array<'citizen' | 'staff'>;
  /** Portal tabs whose staff may read a resident's file of this purpose (within their barangay scope). */
  staffTabs: string[];
  /** Public app content: any signed-in user may read it. */
  public: boolean;
  /** v1.1.4: required aspect ratio (width:height), checked after normalisation within IMAGE_ASPECT_TOLERANCE. */
  aspect?: { w: number; h: number; label: string };
}

/** Per-purpose allowlist (plan S6). Images are downscaled to 1200 px and stripped of EXIF/metadata on upload. */
export const PURPOSES: Record<FilePurpose, PurposeRule> = {
  centre_configuration_evidence: { mimes: [...IMAGES, MIME.pdf], maxBytes: 10 * MB, uploaders: ['staff'], staffTabs: [], public: false },
  command_citizen_evidence: {
    mimes: [...IMAGES, MIME.mp4],
    maxBytes: 10 * MB,
    maxBytesOf: VIDEO,
    uploaders: ['citizen'],
    staffTabs: [],
    public: false,
  },
  command_staff_evidence: {
    mimes: [...IMAGES, MIME.mp4, MIME.pdf],
    maxBytes: 10 * MB,
    maxBytesOf: VIDEO,
    uploaders: ['staff'],
    staffTabs: [],
    public: false,
  },
  damage_evidence: { mimes: [...IMAGES, MIME.pdf], maxBytes: 10 * MB, uploaders: ['staff'], staffTabs: [], public: false },
  /** Sakuna step 7: proof sent with a barangay update. Opened only through the update (GET /staff/barangay-updates/{id}/proof/{fileId}), never by a signed link. */
  barangay_update_proof: { mimes: [...IMAGES, MIME.pdf], maxBytes: 10 * MB, uploaders: ['staff'], staffTabs: ['residents'], public: false },
  id_scan: { mimes: IMAGES, maxBytes: 10 * MB, uploaders: ['citizen'], staffTabs: ['residents'], public: false },
  selfie: { mimes: IMAGES, maxBytes: 10 * MB, uploaders: ['citizen'], staffTabs: ['residents'], public: false },
  profile_photo: { mimes: IMAGES, maxBytes: 10 * MB, uploaders: ['citizen', 'staff'], staffTabs: ['residents'], public: false },
  requirement: {
    mimes: [...IMAGES, MIME.pdf],
    maxBytes: 10 * MB,
    uploaders: ['citizen', 'staff'],
    staffTabs: ['dokyu', 'tulong'],
    public: false,
  },
  wallet_front: { mimes: IMAGES, maxBytes: 10 * MB, uploaders: ['citizen'], staffTabs: ['digital-id'], public: false },
  wallet_back: { mimes: IMAGES, maxBytes: 10 * MB, uploaders: ['citizen'], staffTabs: ['digital-id'], public: false },
  signature: {
    mimes: [MIME.png, MIME.jpeg],
    maxBytes: 1 * MB,
    uploaders: ['citizen'],
    staffTabs: ['digital-id', 'residents'],
    public: false,
  },
  incident_photo: { mimes: IMAGES, maxBytes: 10 * MB, uploaders: ['citizen'], staffTabs: ['sakuna'], public: false },
  /** Photos, videos and documents (PDF, Word) of a Balita post. */
  post_media: {
    mimes: [...IMAGES, MIME.mp4, MIME.pdf, MIME.docx],
    maxBytes: 50 * MB,
    maxBytesOf: { ...VIDEO, ...Object.fromEntries(IMAGES.map((m) => [m, 10 * MB])) },
    uploaders: ['staff'],
    staffTabs: ['balita'],
    public: true,
  },
  banner: {
    mimes: IMAGES,
    maxBytes: 10 * MB,
    uploaders: ['staff'],
    staffTabs: ['app-content'],
    public: true,
    aspect: { w: 16, h: 9, label: '16:9' },
  },
  poster: {
    mimes: IMAGES,
    maxBytes: 10 * MB,
    uploaders: ['staff'],
    staffTabs: ['app-content'],
    public: true,
    aspect: { w: 3, h: 4, label: '3:4' },
  },
  /** v1.1.3: welcome screen pictures (they used the banner purpose, which is still accepted). v1.1.4: `welcome` is an upload alias. */
  welcome_screen: {
    mimes: IMAGES,
    maxBytes: 10 * MB,
    uploaders: ['staff'],
    staffTabs: ['app-content'],
    public: true,
    aspect: { w: 9, h: 19.5, label: '9:19.5' },
  },
  portrait: { mimes: IMAGES, maxBytes: 10 * MB, uploaders: ['staff'], staffTabs: ['directory'], public: true },
  service_source: { mimes: [MIME.pdf, MIME.docx], maxBytes: 10 * MB, uploaders: ['staff'], staffTabs: ['dokyu', 'tulong'], public: false },
  output_document: { mimes: [MIME.pdf], maxBytes: 10 * MB, uploaders: ['staff'], staffTabs: ['dokyu', 'tulong'], public: false },
  /** BE-10: a photo in a request chat. It is not a submitted requirement (those are replaced through the request's own Replace step). */
  // Staff read a chat photo through its chat only (files/service.ts assertCanRead), never through a tab.
  chat_photo: { mimes: IMAGES, maxBytes: 10 * MB, uploaders: ['citizen', 'staff'], staffTabs: [], public: false },
  /** RA 10173 copy-of-my-data export (Sprint 26): generated by the server, readable only by the resident. */
  privacy_export: { mimes: [MIME.zip], maxBytes: 50 * MB, uploaders: [], staffTabs: [], public: false },
  /** Dashboard CSV export (Sprint 27): generated by a job, readable only by the staff member who asked. */
  staff_export: { mimes: [MIME.csv], maxBytes: 50 * MB, uploaders: [], staffTabs: [], public: false },
};

export const FILE_PURPOSES = Object.keys(PURPOSES) as FilePurpose[];
/** v1.1.4: upload-only purpose aliases. `welcome` is stored (and returned) as `welcome_screen`. */
const PURPOSE_ALIASES = { welcome: 'welcome_screen' } as const satisfies Record<string, FilePurpose>;
/** Every value POST /files accepts as `purpose` (canonical purposes plus aliases). */
export const UPLOAD_PURPOSES = [...FILE_PURPOSES, ...Object.keys(PURPOSE_ALIASES)] as [string, ...string[]];
export const canonicalPurpose = (p: string): FilePurpose => (PURPOSE_ALIASES as Record<string, FilePurpose>)[p] ?? (p as FilePurpose);
/** The most a file of this purpose and type can be. */
export const maxBytesFor = (p: FilePurpose, mime: string): number => PURPOSES[p].maxBytesOf?.[mime] ?? PURPOSES[p].maxBytes;
/** The most any file of this purpose can be: what is read before the type is known. */
export const maxBytesOfPurpose = (p: FilePurpose): number => Math.max(...PURPOSES[p].mimes.map((m) => maxBytesFor(p, m)));
/** "`post_media` ≤50 MB (jpg, png, webp ≤10 MB; mp4 ≤25 MB)", for the API's description. */
export function limitText(p: FilePurpose): string {
  const own = new Map<number, string[]>();
  for (const [mime, max] of Object.entries(PURPOSES[p].maxBytesOf ?? {})) own.set(max!, [...(own.get(max!) ?? []), EXT[mime]!]);
  const of = [...own].sort((a, b) => a[0] - b[0]).map(([max, ext]) => `${ext.join(', ')} ≤${max / MB} MB`);
  return `\`${p}\` ≤${PURPOSES[p].maxBytes / MB} MB` + (of.length ? ` (${of.join('; ')})` : '');
}
export const MAX_UPLOAD_BYTES = Math.max(...(Object.keys(PURPOSES) as FilePurpose[]).map(maxBytesOfPurpose));
export const IMAGE_MAX_EDGE = 1200;

export const EXT: Record<string, string> = {
  [MIME.jpeg]: 'jpg',
  [MIME.png]: 'png',
  [MIME.webp]: 'webp',
  [MIME.pdf]: 'pdf',
  [MIME.mp4]: 'mp4',
  [MIME.docx]: 'docx',
  [MIME.zip]: 'zip',
  [MIME.csv]: 'csv',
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

/**
 * v1.1.4: 422 IMAGE_ASPECT_RATIO when `width`×`height` is off `aspect` by more than `tolerance` (relative, e.g. 0.03 =
 * ±3%). Used at upload (against the purpose) and when app content attaches a file to another kind (against the target).
 */
export function checkAspect(
  aspect: { w: number; h: number; label: string },
  width: number | null,
  height: number | null,
  tolerance: number,
  details: Record<string, unknown> = {},
): void {
  if (!width || !height) return;
  const expected = aspect.w / aspect.h;
  const actual = width / height;
  if (Math.abs(actual / expected - 1) <= tolerance) return;
  const r = (x: number) => Math.round(x * 1000) / 1000;
  throw new AppError(
    422,
    'IMAGE_ASPECT_RATIO',
    `This picture must be ${aspect.label} (width:height, within ±${r(tolerance * 100)}%); it is ${width}×${height}`,
    {
      ...details,
      expected: aspect.label,
      expected_ratio: r(expected),
      actual_ratio: r(actual),
      width,
      height,
      tolerance,
    },
  );
}
