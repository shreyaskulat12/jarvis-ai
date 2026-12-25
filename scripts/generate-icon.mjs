/**
 * Generates crisp golden-orange holographic JARVIS AI application icons:
 *  - assets/icon.png (256x256 RGBA PNG)
 *  - assets/icon.ico (Windows multi-size ICO containing 16, 32, 48, 64, 128, 256 px PNG frames)
 * Zero external dependencies — uses pure Node zlib + CRC32 PNG encoding.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const CRC_TABLE = new Uint32Array(256).map((_, i) => {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    raw[y * (1 + width * 4)] = 0;
    rgba.copy(raw, y * (1 + width * 4) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function renderJarvisIcon(size) {
  const buf = Buffer.alloc(size * size * 4);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const R = size * 0.46;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.hypot(dx, dy);
      const angle = Math.atan2(dy, dx);
      const u = dist / R;

      // Rounded dark square badge background
      const nx = Math.abs(dx) / (size * 0.48);
      const ny = Math.abs(dy) / (size * 0.48);
      const corner = Math.hypot(Math.max(0, nx - 0.72), Math.max(0, ny - 0.72));
      const inBadge = corner <= 0.28 && nx <= 1 && ny <= 1;
      if (!inBadge) continue;

      let r = 10, g = 7, b = 4, a = 255;

      // Warm radial backdrop glow
      if (u < 1.15) {
        const bg = Math.max(0, 1 - u / 1.15);
        r += bg * bg * 78;
        g += bg * bg * 40;
        b += bg * bg * 8;
      }

      // Outer golden bezel ring
      const edgeRing = Math.exp(-Math.pow((u - 0.92) / 0.045, 2));
      r += edgeRing * 255 * 0.55;
      g += edgeRing * 157 * 0.55;
      b += edgeRing * 36 * 0.55;

      // Segmented holographic arc ring
      const seg = Math.cos(angle * 3) > -0.25 ? 1 : 0.15;
      const midRing = Math.exp(-Math.pow((u - 0.72) / 0.055, 2)) * seg;
      r += midRing * 255 * 0.95;
      g += midRing * 179 * 0.95;
      b += midRing * 71 * 0.95;

      // Fine calibration tick ring
      const tick = Math.cos(angle * 12) > 0.7 ? 1 : 0;
      const tickBand = Math.exp(-Math.pow((u - 0.55) / 0.04, 2)) * tick;
      r += tickBand * 255 * 0.75;
      g += tickBand * 210 * 0.75;
      b += tickBand * 122 * 0.75;

      // Inner luminous ring
      const innerRing = Math.exp(-Math.pow((u - 0.36) / 0.055, 2));
      r += innerRing * 255;
      g += innerRing * 210;
      b += innerRing * 122;

      // Bright glowing central energy core
      const core = Math.exp(-Math.pow(u / 0.24, 2));
      r += core * 255;
      g += core * 238;
      b += core * 195;

      const idx = (y * size + x) * 4;
      buf[idx] = Math.min(255, Math.round(r));
      buf[idx + 1] = Math.min(255, Math.round(g));
      buf[idx + 2] = Math.min(255, Math.round(b));
      buf[idx + 3] = a;
    }
  }
  return encodePng(size, size, buf);
}

function buildIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type 1 = icon
  header.writeUInt16LE(entries.length, 4);

  let offset = 6 + entries.length * 16;
  const dirEntries = [];
  for (const e of entries) {
    const d = Buffer.alloc(16);
    d[0] = e.size >= 256 ? 0 : e.size;
    d[1] = e.size >= 256 ? 0 : e.size;
    d[2] = 0;
    d[3] = 0;
    d.writeUInt16LE(1, 4); // planes
    d.writeUInt16LE(32, 6); // bpp
    d.writeUInt32LE(e.png.length, 8);
    d.writeUInt32LE(offset, 12);
    offset += e.png.length;
    dirEntries.push(d);
  }
  return Buffer.concat([header, ...dirEntries, ...entries.map((e) => e.png)]);
}

const assetsDir = path.resolve('assets');
fs.mkdirSync(assetsDir, { recursive: true });
const sizes = [16, 32, 48, 64, 128, 256];
const entries = sizes.map((size) => ({ size, png: renderJarvisIcon(size) }));
fs.writeFileSync(path.join(assetsDir, 'icon.png'), entries[entries.length - 1].png);
fs.writeFileSync(path.join(assetsDir, 'icon.ico'), buildIco(entries));
console.log('Generated assets/icon.png and assets/icon.ico successfully.');
