// Generates the PNG icon set and favicon.ico from public/logo.svg.
// Usage: node apps/web/scripts/icons.mjs
import { readFile, writeFile } from 'node:fs/promises';
import sharp from 'sharp';

const dir = new URL('../public/', import.meta.url);
const logo = await readFile(new URL('logo.svg', dir), 'utf8');

// Full-bleed square for platforms that apply their own mask.
const square = logo.replace('rx="112" ', '');
// Maskable: artwork scaled into the central safe zone.
const maskable = square
  .replace(/(<rect width="512" height="512"[^>]*\/>)/, '$1<g transform="translate(256 256) scale(0.8) translate(-264 -272)">')
  .replace('</svg>', '</g></svg>');

const png = (svg, size) => sharp(Buffer.from(svg), { density: 288 }).resize(size, size).png().toBuffer();
const save = async (name, data) => writeFile(new URL(name, dir), data);

await save('icon-192.png', await png(logo, 192));
await save('icon-512.png', await png(logo, 512));
await save('icon-maskable-512.png', await png(maskable, 512));
await save('apple-touch-icon.png', await png(square, 180));
const fav = await png(logo, 32);
await save('favicon-32.png', fav);

// ICO container around the 32 px PNG.
const header = Buffer.alloc(22);
header.writeUInt16LE(1, 2); // type: icon
header.writeUInt16LE(1, 4); // one image
header.writeUInt8(32, 6);
header.writeUInt8(32, 7);
header.writeUInt16LE(1, 10); // planes
header.writeUInt16LE(32, 12); // bits per pixel
header.writeUInt32LE(fav.length, 14);
header.writeUInt32LE(22, 18);
await save('favicon.ico', Buffer.concat([header, fav]));
console.log('icons written to', dir.pathname);
