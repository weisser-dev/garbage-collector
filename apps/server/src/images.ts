import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { copyFile, link, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { Photo } from '@gc/shared';
import sharp from 'sharp';
import { AppError } from './errors.js';
import type { Box } from './objects.js';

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
/** Margin around the box of a found object, on each side: share of the box, and at least this many px. */
const CUT_MARGIN = 0.12;
const CUT_MARGIN_MIN = 20;
/** A cut-out that is almost the whole photo adds nothing. */
const CUT_MAX_AREA = 0.9;
const INPUT = { limitInputPixels: 100_000_000 };

const inside = (side: number) => ({ width: side, height: side, fit: 'inside' as const, withoutEnlargement: true });

const describe = (id: string, originalName: string): Photo => ({
  id, originalName, imageUrl: `/media/${id}.jpg`, thumbUrl: `/media/${id}_thumb.jpg`,
});

/** Box plus margin in whole pixels, inside the photo. Exported for tests. */
export function cutRegion(box: Box, width: number, height: number) {
  const span = (start: number, size: number, total: number) => {
    const margin = Math.max(CUT_MARGIN * size * total, CUT_MARGIN_MIN);
    const from = Math.max(0, Math.floor(start * total - margin));
    const to = Math.min(total, Math.ceil((start + size) * total + margin));
    return { from, length: to - from };
  };
  const x = span(box.x, box.w, width);
  const y = span(box.y, box.h, height);
  return { left: x.from, top: y.from, width: x.length, height: y.length };
}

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
    return describe(id, originalName);
  }

  /** A new photo that shows one region of another one, or undefined when the region is practically everything. */
  async cutOut(photo: Photo, box: Box): Promise<Photo | undefined> {
    const source = await this.read(photo);
    const { width, height } = await sharp(source).metadata();
    const region = cutRegion(box, width!, height!);
    if (region.width * region.height > CUT_MAX_AREA * width! * height!) return undefined;
    const full = await sharp(source).extract(region).jpeg({ quality: 90 }).toBuffer();
    const thumb = await sharp(full).resize(inside(400)).jpeg({ quality: 78 }).toBuffer();
    const id = randomUUID();
    await writeFile(this.path(id), full);
    await writeFile(this.thumbPath(id), thumb);
    return describe(id, photo.originalName);
  }

  /**
   * The same picture under a new id. The files are hard links: no extra space, and the data stays until the last
   * item that uses it is deleted. That is safe because stored photos are never changed in place. File systems
   * without hard links get a copy.
   */
  async duplicate(photo: Photo): Promise<Photo> {
    const id = randomUUID();
    const pairs = [[this.path(photo.id), this.path(id)], [this.thumbPath(photo.id), this.thumbPath(id)]] as const;
    for (const [from, to] of pairs) await link(from, to).catch(() => copyFile(from, to));
    return describe(id, photo.originalName);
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
