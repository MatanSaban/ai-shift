// Draws installer/icon.ico, the icon of the exe and the installer: the tray icon (src/main/tray.ts, a green
// rounded square with a dark bar) in every size Windows asks for. A placeholder until there is a real one.
//   node scripts/make-icon.mjs
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { ROOT } from './build-env.mjs';

const SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256];
const GREEN = [0xae, 0xff, 0x00];
const INK = [0x15, 0x19, 0x0b];
const SUB = 8; // samples per pixel and axis

/** Colour at a point of the 32x32 drawing; null = outside the square. */
function at(x, y) {
  const r = 7;
  const dx = Math.max(r - x, x - (32 - r), 0);
  const dy = Math.max(r - y, y - (32 - r), 0);
  if (dx * dx + dy * dy > r * r) return null;
  return y >= 14 && y < 18 && x >= 7 && x < 25 ? INK : GREEN;
}

/** RGBA, top row first. */
function draw(size) {
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let n = 0;
      const sum = [0, 0, 0];
      for (let s = 0; s < SUB * SUB; s++) {
        const c = at(((x + ((s % SUB) + 0.5) / SUB) * 32) / size, ((y + (Math.floor(s / SUB) + 0.5) / SUB) * 32) / size);
        if (!c) continue;
        n++;
        c.forEach((v, i) => (sum[i] += v));
      }
      if (n) out.set([...sum.map((v) => Math.round(v / n)), Math.round((n / (SUB * SUB)) * 255)], (y * size + x) * 4);
    }
  }
  return out;
}

function png(size, rgba) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head.set([8, 6], 8); // 8 bits, RGBA
  const rows = Buffer.concat(Array.from({ length: size }, (_, y) => Buffer.concat([Buffer.from([0]), rgba.subarray(y * size * 4, (y + 1) * size * 4)])));
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', deflateSync(rows, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

/** The classic form inside an .ico: a bitmap of double height (picture + mask), bottom row first. */
function bmp(size, rgba) {
  const head = Buffer.alloc(40);
  head.writeUInt32LE(40, 0);
  head.writeInt32LE(size, 4);
  head.writeInt32LE(size * 2, 8);
  head.writeUInt16LE(1, 12);
  head.writeUInt16LE(32, 14);
  const picture = Buffer.alloc(size * size * 4);
  const maskRow = Math.ceil(size / 32) * 4;
  const mask = Buffer.alloc(maskRow * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = rgba.subarray(((size - 1 - y) * size + x) * 4);
      picture.set([b, g, r, a], (y * size + x) * 4);
      if (a === 0) mask[y * maskRow + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return Buffer.concat([head, picture, mask]);
}

const images = SIZES.map((s) => (s === 256 ? png(s, draw(s)) : bmp(s, draw(s))));
const dir = Buffer.alloc(6 + 16 * SIZES.length);
dir.writeUInt16LE(1, 2);
dir.writeUInt16LE(SIZES.length, 4);
let offset = dir.length;
SIZES.forEach((s, i) => {
  const e = 6 + 16 * i;
  dir.set([s % 256, s % 256], e);
  dir.writeUInt16LE(1, e + 4);
  dir.writeUInt16LE(32, e + 6);
  dir.writeUInt32LE(images[i].length, e + 8);
  dir.writeUInt32LE(offset, e + 12);
  offset += images[i].length;
});
const file = resolve(ROOT, 'installer', 'icon.ico');
writeFileSync(file, Buffer.concat([dir, ...images]));
console.log(`${file}  ${offset} bytes, sizes ${SIZES.join(' ')}`);
