import sharp from 'sharp';
import { AppError } from '../../lib/errors.ts';
import { IMAGE_MAX_EDGE, MIME } from './purposes.ts';

/**
 * Normalises an uploaded image: applies the EXIF orientation, fits it within 1200 px (never enlarges), and
 * re-encodes it in the same format. sharp drops EXIF/GPS/ICC metadata unless asked to keep it, so the stored
 * file carries no location or device data.
 */
export async function processImage(
  input: Buffer,
  mime: string,
  preserveOriginal = false,
): Promise<{ data: Buffer; width: number; height: number }> {
  try {
    let img = sharp(input, { limitInputPixels: 50_000_000, failOn: 'error' })
      .rotate()
      .resize({ width: IMAGE_MAX_EDGE, height: IMAGE_MAX_EDGE, fit: 'inside', withoutEnlargement: true });
    if (mime === MIME.jpeg) img = img.jpeg({ quality: 85, mozjpeg: true });
    else if (mime === MIME.png) img = img.png({ compressionLevel: 9 });
    else img = img.webp({ quality: 85 });
    const { data, info } = await img.toBuffer({ resolveWithObject: true });
    if (preserveOriginal) {
      const original = await sharp(input, { limitInputPixels: 50_000_000, failOn: 'error' }).metadata();
      return { data: input, width: original.width, height: original.height };
    }
    return { data, width: info.width, height: info.height };
  } catch {
    throw new AppError(422, 'INVALID_IMAGE', 'The image could not be read');
  }
}
