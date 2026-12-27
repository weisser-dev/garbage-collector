import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { Photo } from '@gc/shared';
import sharp from 'sharp';
import { AppError } from './errors.js';

const ACCEPTED = new Set(['jpeg', 'png', 'webp', 'heif']);
const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
/** The only file names /media serves. Enhanced copies carry a random part, because media is cached for good. */
export const MEDIA_NAME = new RegExp(`^(${UUID})(?:_thumb|_enhanced-[0-9a-f]{8})?\\.jpg$`);

/** Photos of one item that are sent to the identification model, in the order the user gave them. */
export const MAX_MODEL_PHOTOS = 8;
/** Long side in px when there is more than one photo (a single one is sent as stored, up to 2000 px). */
const MULTI_PHOTO_SIDE = 1400;
/** Long side of an enhanced copy. */
const ENHANCED_SIDE = 1600;
const INPUT = { limitInputPixels: 100_000_000 };

const inside = (side: number) => ({ width: side, height: side, fit: 'inside' as const, withoutEnlargement: true });

export class ImageStore {
  readonly dir: string;

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'uploads');
    mkdirSync(this.dir, { recursive: true });
  }

  /** File names are built from the photo id only, never from the client's file name. */
  private path(id: string): string {
    return join(this.dir, `${id}.jpg`);
  }

  private thumbPath(id: string): string {
    return join(this.dir, `${id}_thumb.jpg`);
  }

  /** Re-encodes the upload, which also drops EXIF data such as the GPS position. */
  async save(id: string, input: Buffer, originalName: string): Promise<Photo> {
    let full: Buffer;
    let thumb: Buffer;
    try {
      const { format } = await sharp(input, INPUT).metadata();
      if (!format || !ACCEPTED.has(format)) throw new Error(`format ${format ?? 'unknown'} is not accepted`);
      full = await sharp(input, INPUT)
        .rotate()
        .resize(inside(2000))
        .flatten({ background: '#ffffff' })
        .jpeg({ quality: 85 })
        .toBuffer();
      thumb = await sharp(full).resize(inside(400)).jpeg({ quality: 78 }).toBuffer();
    } catch {
      throw new AppError(
        'unsupported_image',
        `"${originalName}" is not a readable JPEG, PNG or WebP image (HEIC only works if the server's image library supports it)`,
        415,
      );
    }
    await writeFile(this.path(id), full);
    await writeFile(this.thumbPath(id), thumb);
    return { id, originalName, imageUrl: `/media/${id}.jpg`, thumbUrl: `/media/${id}_thumb.jpg` };
  }

  read(photo: Photo): Promise<Buffer> {
    return readFile(this.path(photo.id));
  }

  readThumb(photo: Photo): Promise<Buffer> {
    return readFile(this.thumbPath(photo.id));
  }

  /** The first MAX_MODEL_PHOTOS photos, scaled down when there are several. */
  forModel(photos: Photo[]): Promise<Buffer[]> {
    const sent = photos.slice(0, MAX_MODEL_PHOTOS);
    return Promise.all(
      sent.map(async (p) => {
        const full = await this.read(p);
        return sent.length === 1 ? full : sharp(full).resize(inside(MULTI_PHOTO_SIDE)).jpeg({ quality: 82 }).toBuffer();
      }),
    );
  }

  /** Stores an enhanced copy next to the original, which is never changed. */
  async saveEnhanced(photo: Photo, data: Buffer): Promise<string> {
    const name = `${photo.id}_enhanced-${randomBytes(4).toString('hex')}.jpg`;
    await writeFile(join(this.dir, name), data);
    return `/media/${name}`;
  }

  async removeUrl(url: string): Promise<void> {
    const name = basename(url);
    if (MEDIA_NAME.test(name)) await rm(join(this.dir, name), { force: true });
  }

  async remove(photos: Photo[]): Promise<void> {
    await Promise.all(
      photos.flatMap((p) => [p.imageUrl, p.thumbUrl, ...(p.enhancedUrl ? [p.enhancedUrl] : [])]).map((u) => this.removeUrl(u)),
    );
  }
}

/**
 * Moderate clean-up without changing the content: the picture is mixed half and half with a version whose
 * brightness range is stretched, and sharpened slightly. The upload was already rotated according to its EXIF data.
 */
export async function enhanceBasic(input: Buffer): Promise<Buffer> {
  const base = await sharp(input).rotate().resize(inside(ENHANCED_SIDE)).removeAlpha().toColourspace('srgb').png().toBuffer();
  const stretched = await sharp(base).normalise({ lower: 1, upper: 99 }).ensureAlpha(0.5).png().toBuffer();
  const mixed = await sharp(base).composite([{ input: stretched }]).png().toBuffer();
  return sharp(mixed).removeAlpha().sharpen({ sigma: 0.8 }).jpeg({ quality: 88 }).toBuffer();
}

/** Re-encodes the output of an image model and refuses it when the picture was clearly recomposed. */
export async function acceptEdited(original: Buffer, edited: Buffer): Promise<Buffer> {
  const [before, after] = await Promise.all([sharp(original).metadata(), sharp(edited, INPUT).metadata()]).catch(() => {
    throw new AppError('image_edit_failed', 'The image model did not return a readable picture', 502);
  });
  const change = after.width! / after.height! / (before.width! / before.height!);
  if (change < 0.9 || change > 1.1) {
    throw new AppError('image_edit_failed', 'The image model changed the format of the photo, so the result was discarded', 502);
  }
  return sharp(edited, INPUT)
    .resize(inside(ENHANCED_SIDE))
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 90 })
    .toBuffer();
}
