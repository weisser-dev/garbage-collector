import { mkdirSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { AppError } from './errors.js';

const ACCEPTED = new Set(['jpeg', 'png', 'webp', 'heif']);
const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
/** The only file names /media serves. */
export const MEDIA_NAME = new RegExp(`^${UUID}(?:_thumb)?\\.jpg$`);

export class ImageStore {
  readonly dir: string;

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'uploads');
    mkdirSync(this.dir, { recursive: true });
  }

  /** File names are built from the item id only, never from the client's file name. */
  path(id: string): string {
    return join(this.dir, `${id}.jpg`);
  }

  thumbPath(id: string): string {
    return join(this.dir, `${id}_thumb.jpg`);
  }

  /** Re-encodes the upload, which also drops EXIF data such as the GPS position. */
  async save(id: string, input: Buffer, displayName: string): Promise<void> {
    let full: Buffer;
    let thumb: Buffer;
    try {
      const options = { limitInputPixels: 100_000_000 };
      const { format } = await sharp(input, options).metadata();
      if (!format || !ACCEPTED.has(format)) throw new Error(`format ${format ?? 'unknown'} is not accepted`);
      full = await sharp(input, options)
        .rotate()
        .resize({ width: 2000, height: 2000, fit: 'inside', withoutEnlargement: true })
        .flatten({ background: '#ffffff' })
        .jpeg({ quality: 85 })
        .toBuffer();
      thumb = await sharp(full)
        .resize({ width: 400, height: 400, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 78 })
        .toBuffer();
    } catch {
      throw new AppError(
        'unsupported_image',
        `"${displayName}" is not a readable JPEG, PNG or WebP image (HEIC only works if the server's image library supports it)`,
        415,
      );
    }
    await writeFile(this.path(id), full);
    await writeFile(this.thumbPath(id), thumb);
  }

  async remove(id: string): Promise<void> {
    await Promise.all([rm(this.path(id), { force: true }), rm(this.thumbPath(id), { force: true })]);
  }
}
