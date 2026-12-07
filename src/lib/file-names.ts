import { cellDate, type DateValue } from './format-date.ts';

/**
 * Export file names (standards batch 4, owner, 6 Dec 2026): `milagros-<what>[-<barangay>]-<YYYY-MM-DD>.<ext>`, lowercase
 * with hyphens. The barangay only when the file covers one barangay; the date is the Manila day of the batch-1 date
 * module (`cellDate`): the day the file is made, or a dated document's own day (a SitRep's cut-off, a released
 * document's release). Templates have no date: `milagros-<what>-template.<ext>`.
 */

/** A part of a file name: lowercase letters and digits with single hyphens ("Typhoon Kristine (2026)" → "typhoon-kristine-2026"). */
export function fileSlug(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** "milagros-residents-tawad-2026-12-07.csv". Empty parts are left out. */
export function exportFileName(what: string, ext: string, opts: { date: DateValue; barangay?: string | null | undefined }): string {
  const parts = ['milagros', fileSlug(what), opts.barangay ? fileSlug(opts.barangay) : '', cellDate(opts.date)];
  return `${parts.filter(Boolean).join('-')}.${ext}`;
}

/** "milagros-centers-template.csv". */
export function templateFileName(what: string, ext: string): string {
  return `milagros-${fileSlug(what)}-template.${ext}`;
}
