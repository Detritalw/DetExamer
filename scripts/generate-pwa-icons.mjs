// Generates DetExam PWA / Apple touch icons (no external deps).
// Usage: node scripts/generate-pwa-icons.mjs
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}

function encodePng(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0; // filter none
    rgba.subarray(y * stride, (y + 1) * stride).forEach((v, i) => {
      raw[y * (stride + 1) + 1 + i] = v;
    });
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function hex(c) {
  return [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)];
}

function sdRoundBox(x, y, cx, cy, hw, hh, r) {
  const qx = Math.abs(x - cx) - (hw - r);
  const qy = Math.abs(y - cy) - (hh - r);
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdCapsule(x, y, ax, ay, bx, by, r) {
  const pax = x - ax, pay = y - ay;
  const bax = bx - ax, bay = by - ay;
  const h = Math.max(0, Math.min(1, (pax * bax + pay * bay) / (bax * bax + bay * bay)));
  return Math.hypot(pax - bax * h, pay - bay * h) - r;
}

const BG_A = hex("#C0717E");
const BG_B = hex("#8E4955");
const CORAL = hex("#9F5964");
const WHITE = hex("#FFFFFF");

function sample(nx, ny) {
  // Background gradient
  let col = [0, 1, 2].map((i) => BG_A[i] + (BG_B[i] - BG_A[i]) * ((nx + ny) / 2));
  const aa = (d) => Math.max(0, Math.min(1, 0.5 - d * 512));
  const blend = (c, a) => { if (a > 0) col = col.map((v, i) => v + (c[i] - v) * a); };

  // Soft drop shadow under paper
  blend([70, 30, 38], aa(sdRoundBox(nx, ny, 0.44, 0.505, 0.215, 0.315, 0.05)) * 0.22);
  // Paper sheet
  blend(WHITE, aa(sdRoundBox(nx, ny, 0.44, 0.49, 0.215, 0.315, 0.05)));
  // Question lines on paper
  blend(CORAL, aa(sdCapsule(nx, ny, 0.31, 0.33, 0.56, 0.33, 0.018)));
  blend(CORAL, aa(sdCapsule(nx, ny, 0.31, 0.43, 0.53, 0.43, 0.018)));
  blend(CORAL, aa(sdCapsule(nx, ny, 0.31, 0.53, 0.49, 0.53, 0.018)));
  blend(hex("#D8A6AE"), aa(sdCapsule(nx, ny, 0.31, 0.63, 0.45, 0.63, 0.016)));

  // Completion badge circle + checkmark (bottom-right overlap)
  blend(WHITE, aa(Math.hypot(nx - 0.68, ny - 0.68) - 0.185));
  blend(CORAL, aa(Math.hypot(nx - 0.68, ny - 0.68) - 0.162));
  blend(WHITE, aa(Math.min(
    sdCapsule(nx, ny, 0.605, 0.68, 0.66, 0.735, 0.02),
    sdCapsule(nx, ny, 0.66, 0.735, 0.76, 0.625, 0.02),
  )));
  return col;
}

function makeIcon(size) {
  const rgba = new Uint8Array(size * size * 4);
  const S = 4; // 4x4 supersampling
  const samples = S * S;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const acc = [0, 0, 0];
      for (let sy = 0; sy < S; sy++) {
        for (let sx = 0; sx < S; sx++) {
          const c = sample((x + (sx + 0.5) / S) / size, (y + (sy + 0.5) / S) / size);
          acc[0] += c[0]; acc[1] += c[1]; acc[2] += c[2];
        }
      }
      const idx = (y * size + x) * 4;
      rgba[idx] = Math.round(acc[0] / samples);
      rgba[idx + 1] = Math.round(acc[1] / samples);
      rgba[idx + 2] = Math.round(acc[2] / samples);
      rgba[idx + 3] = 255;
    }
  }
  return encodePng(size, rgba);
}

const outDir = path.resolve("web/public/brand");
for (const size of [180, 192, 512]) {
  const file = path.join(outDir, `icon-${size}.png`);
  fs.writeFileSync(file, makeIcon(size));
  console.log("wrote", file);
}
