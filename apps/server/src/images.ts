import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { copyFile, link, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { Item, Photo, SalesImage } from '@gc/shared';
import sharp from 'sharp';
import { AppError } from './errors.js';
import type { Box } from './objects.js';

const ACCEPTED = new Set(['jpeg', 'png', 'webp', 'heif']);
const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
/**
 * The only file names /media serves. Enhanced copies carry a random part, because media is cached for good. Generated
 * sales pictures have an id of their own.
 */
export const MEDIA_NAME = new RegExp(`^(${UUID})(?:_thumb|_enhanced-[0-9a-f]{8}|_sales|_sales-thumb)?\\.jpg$`);

/** Photos of one item that are sent to the identification model, in the order the user gave them. */
export const MAX_MODEL_PHOTOS = 8;
/**
 * Long side of a stored photo. Phone photos have 4000 px, and a book spine cut out of a shelf needs all of them. Models
 * get smaller copies. Photos stored by older versions have at most 2000 px.
 */
const STORED_SIDE = 4000;
/** Long side of the largest picture a model gets. */
const MODEL_SIDE = 2000;
/** Long side in px when there is more than one photo (a single one: MODEL_SIDE). */
const MULTI_PHOTO_SIDE = 1400;
/** Long side of an enhanced copy. */
const ENHANCED_SIDE = 1600;
/** A generated sales picture smaller than this, or longer and narrower than 2:1, is not what was asked for. */
const SALES_MIN_SIDE = 400;
const SALES_MAX_RATIO = 2;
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
        .resize(inside(STORED_SIDE))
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

  /** A photo in the size a model gets it. */
  async readForModel(photo: Photo, side = MODEL_SIDE): Promise<Buffer> {
    const full = await this.read(photo);
    const { width, height } = await sharp(full).metadata();
    if (Math.max(width!, height!) <= side) return full;
    return sharp(full).resize(inside(side)).jpeg({ quality: 85 }).toBuffer();
  }

  readThumb(photo: Photo): Promise<Buffer> {
    return readFile(this.thumbPath(photo.id));
  }

  /** The first MAX_MODEL_PHOTOS photos, scaled down when there are several. */
  forModel(photos: Photo[]): Promise<Buffer[]> {
    const sent = photos.slice(0, MAX_MODEL_PHOTOS);
    return Promise.all(
      sent.map(async (p) => {
        if (sent.length === 1) return this.readForModel(p);
        return sharp(await this.read(p)).resize(inside(MULTI_PHOTO_SIDE)).jpeg({ quality: 82 }).toBuffer();
      }),
    );
  }

  /** Stores an enhanced copy next to the original, which is never changed. */
  async saveEnhanced(photo: Photo, data: Buffer): Promise<string> {
    const name = `${photo.id}_enhanced-${randomBytes(4).toString('hex')}.jpg`;
    await writeFile(join(this.dir, name), data);
    return `/media/${name}`;
  }

  /** Checks and stores the output of an image model. Its format may differ from that of the photos. */
  async saveSalesImage(data: Buffer): Promise<Pick<SalesImage, 'id' | 'imageUrl' | 'thumbUrl'>> {
    let full: Buffer;
    let thumb: Buffer;
    try {
      const { width, height } = await sharp(data, INPUT).metadata();
      const [short, long] = [Math.min(width!, height!), Math.max(width!, height!)];
      if (short < SALES_MIN_SIDE || long / short > SALES_MAX_RATIO) throw new Error(`unusable size ${width}x${height}`);
      full = await sharp(data, INPUT)
        .resize(inside(ENHANCED_SIDE))
        .flatten({ background: '#ffffff' })
        .jpeg({ quality: 90 })
        .toBuffer();
      thumb = await sharp(full).resize(inside(400)).jpeg({ quality: 78 }).toBuffer();
    } catch {
      throw new AppError('sales_image_failed', 'The image model did not return a usable picture', 502);
    }
    const id = randomUUID();
    const names = { image: `${id}_sales.jpg`, thumb: `${id}_sales-thumb.jpg` };
    await writeFile(join(this.dir, names.image), full);
    await writeFile(join(this.dir, names.thumb), thumb);
    return { id, imageUrl: `/media/${names.image}`, thumbUrl: `/media/${names.thumb}` };
  }

  async removeSalesImages(images: Pick<SalesImage, 'imageUrl' | 'thumbUrl'>[] = []): Promise<void> {
    await Promise.all(images.flatMap((s) => [s.imageUrl, s.thumbUrl]).map((u) => this.removeUrl(u)));
  }

  /** All files of an item. */
  async removeAll(item: Item): Promise<void> {
    await Promise.all([this.remove(item.photos), this.removeSalesImages(item.salesImages)]);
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

/** An improved cut-out is enlarged until its short side has this many px, at most by LOOK_MAX_SCALE. */
const LOOK_SHORT_SIDE = 480;
const LOOK_MAX_SCALE = 3;
/** Share of the box shown around it: little next to the enlarged object, much for the surroundings. */
const LOOK_MARGIN = 0.2;
const LOOK_SURROUNDINGS = 1.5;

export interface LookImages {
  images: Buffer[];
  /** The enlarged one is turned by 90 degrees clockwise. */
  turned: boolean;
}

/**
 * Three views of one object for the second look: enlarged with more contrast, plain, and the surroundings with a frame.
 * Everything comes from the stored overview. Enlarging and contrast add no detail, they only make faint or small
 * lettering easier to see for a model that scales its input.
 */
export async function lookImages(overview: Buffer, box: Box): Promise<LookImages> {
  const { width: W, height: H } = await sharp(overview).metadata();
  const region = (marginShare: number, min: number) => {
    const span = (start: number, size: number, total: number, margin: number) => {
      const from = Math.max(0, Math.floor(start * total - margin));
      return { from, length: Math.min(total, Math.ceil((start + size) * total + margin)) - from };
    };
    // The same margin on all sides, measured on the short side: a spine needs its neighbours, not more shelf above it.
    const margin = Math.max(min, marginShare * Math.min(box.w * W!, box.h * H!));
    const x = span(box.x, box.w, W!, margin);
    const y = span(box.y, box.h, H!, margin);
    return { left: x.from, top: y.from, width: x.length, height: y.length };
  };

  const near = region(LOOK_MARGIN, CUT_MARGIN_MIN);
  const plain = await sharp(overview).extract(near).png().toBuffer();
  const [short, long] = [Math.min(near.width, near.height), Math.max(near.width, near.height)];
  const scale = Math.min(MODEL_SIDE / long, Math.max(1, Math.min(LOOK_MAX_SCALE, LOOK_SHORT_SIDE / short)));
  const turned = near.height > 1.8 * near.width;
  const large = await sharp(plain)
    .resize({ width: Math.round(near.width * scale), height: Math.round(near.height * scale), kernel: 'lanczos3' })
    .toBuffer();
  const improved = await improveContrast(large);
  const enlarged = await (turned ? sharp(improved).rotate(90) : sharp(improved)).jpeg({ quality: 90 }).toBuffer();

  const wide = region(LOOK_SURROUNDINGS, 80);
  const stroke = Math.max(3, Math.round(Math.max(wide.width, wide.height) / 300));
  const frame = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${wide.width}" height="${wide.height}"><rect x="${box.x * W! - wide.left}" y="${
      box.y * H! - wide.top}" width="${box.w * W!}" height="${box.h * H!}" fill="none" stroke="#ff0000" stroke-width="${stroke}"/></svg>`,
  );
  const framed = await sharp(overview).extract(wide).composite([{ input: frame }]).png().toBuffer();
  const surroundings = await sharp(framed).resize(inside(MULTI_PHOTO_SIDE)).jpeg({ quality: 82 }).toBuffer();
  return {
    images: [enlarged, await sharp(plain).resize(inside(MULTI_PHOTO_SIDE)).jpeg({ quality: 90 }).toBuffer(), surroundings],
    turned,
  };
}

/** Local contrast only for dark or flat pictures, where lettering drowns; then a little sharpening for all. */
async function improveContrast(input: Buffer): Promise<Buffer> {
  const { channels } = await sharp(input).greyscale().stats();
  const { mean, stdev } = channels[0]!;
  let image = sharp(input).normalise({ lower: 1, upper: 99 });
  if (mean < 90 || stdev < 40) {
    const { width, height } = await sharp(input).metadata();
    // About the size of a letter. The time grows with the tile, a quarter of a large picture would take ten seconds.
    const tile = (side: number) => Math.max(8, Math.min(96, Math.round(side / 4)));
    image = sharp(await image.png().toBuffer()).clahe({ width: tile(width!), height: tile(height!), maxSlope: 3 });
  }
  return image.sharpen({ sigma: 1 }).png().toBuffer();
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
