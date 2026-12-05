/**
 * Writes icons/icon-{16,32,48,128}.png with no dependencies.
 *
 *   node extension/tools/make-icons.js
 *
 * The picture is the legacy favicon (one node above, two below, joined by a
 * line) drawn by hand into an RGBA buffer, then wrapped in a PNG with zlib.
 * It is a generator rather than four binary blobs so the icons can be
 * reproduced and reviewed.
 */
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'icons');

// Same colors as the legacy favicon.
const INDIGO = [0x5b, 0x5f, 0xc7];
const ORANGE = [0xc2, 0x60, 0x1a];
const LINE = [0x8f, 0x8d, 0xaa];

/** CRC-32 as the PNG spec asks for (table-free variant: icons are tiny). */
function crc32(buffer) {
  let crc = ~0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let k = 0; k < 8; k += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return ~crc >>> 0;
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, tail]);
}

export function encodePng(size, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  // Each scanline starts with filter type 0 (none).
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Draws the icon on a 32x32 design grid, scaled to `size` with 4x4 supersampling. */
export function drawIcon(size) {
  const scale = 32 / size;
  const pixels = Buffer.alloc(size * size * 4);
  const circle = (x, y, cx, cy, r) => (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
  const rect = (x, y, x0, y0, x1, y1) => x >= x0 && x <= x1 && y >= y0 && y <= y1;
  // Which color covers a point of the 32x32 grid, or undefined for transparent.
  const colorAt = (x, y) => {
    if (circle(x, y, 16, 7, 4.5)) return INDIGO;
    if (circle(x, y, 8, 25, 4.5)) return ORANGE;
    if (circle(x, y, 24, 25, 4.5)) return INDIGO;
    // The reporting lines: down from the top node, across, then down to each report.
    if (
      rect(x, y, 15, 11, 17, 16) ||
      rect(x, y, 7, 15, 25, 17) ||
      rect(x, y, 7, 16, 9, 21) ||
      rect(x, y, 23, 16, 25, 21)
    ) return LINE;
    return undefined;
  };

  const samples = 4;
  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      let r = 0, g = 0, b = 0, covered = 0;
      for (let sy = 0; sy < samples; sy += 1) {
        for (let sx = 0; sx < samples; sx += 1) {
          const color = colorAt((px + (sx + 0.5) / samples) * scale, (py + (sy + 0.5) / samples) * scale);
          if (color) {
            r += color[0]; g += color[1]; b += color[2]; covered += 1;
          }
        }
      }
      const i = (py * size + px) * 4;
      if (covered) {
        pixels[i] = Math.round(r / covered);
        pixels[i + 1] = Math.round(g / covered);
        pixels[i + 2] = Math.round(b / covered);
        pixels[i + 3] = Math.round((covered / (samples * samples)) * 255);
      }
    }
  }
  return pixels;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  mkdirSync(OUT, { recursive: true });
  for (const size of [16, 32, 48, 128]) {
    const file = resolve(OUT, `icon-${size}.png`);
    writeFileSync(file, encodePng(size, drawIcon(size)));
    console.log(`wrote ${file}`);
  }
}
