import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { loadConfig } from "./config.js";

export interface InkStrokeData {
  color: string;
  width: number;
  points: Array<[number, number]>;
}

export interface InkAnswer {
  format: "ink";
  version: 1;
  baseWidth: number;
  height: number;
  strokes: InkStrokeData[];
  text?: string;
}

const DEFAULT_INK_COLOR = "#1f2328";
const MAX_STROKES = 10000;
const MAX_POINTS_PER_STROKE = 20000;

export function isInkAnswer(value: unknown): value is InkAnswer {
  if (!value || typeof value !== "object") return false;
  const o = value as Record<string, unknown>;
  return o.format === "ink" && Array.isArray(o.strokes);
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export function normalizeInkAnswer(raw: InkAnswer): InkAnswer {
  const baseWidth = clamp(Number(raw.baseWidth) || 1000, 200, 4000);
  const height = clamp(Number(raw.height) || 200, 80, 3000);
  const strokes: InkStrokeData[] = [];
  for (const s of (raw.strokes || []).slice(0, MAX_STROKES)) {
    if (!s || !Array.isArray(s.points)) continue;
    const points: Array<[number, number]> = [];
    for (const p of s.points.slice(0, MAX_POINTS_PER_STROKE)) {
      if (!Array.isArray(p) || p.length < 2) continue;
      const x = Number(p[0]);
      const y = Number(p[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      points.push([round1(clamp(x, -20, baseWidth + 20)), round1(clamp(y, -20, height + 20))]);
    }
    if (!points.length) continue;
    const color = typeof s.color === "string" && /^#[0-9a-f]{6}$/i.test(s.color) ? s.color.toLowerCase() : DEFAULT_INK_COLOR;
    const width = clamp(Number(s.width) || 2.6, 0.8, 20);
    strokes.push({ color, width: round1(width), points });
  }
  const text = typeof raw.text === "string" && raw.text.trim() ? raw.text.slice(0, 10000) : undefined;
  return {
    format: "ink",
    version: 1,
    baseWidth,
    height,
    strokes,
    ...(text !== undefined ? { text } : {}),
  };
}

export function isInkAnswerEmpty(raw: unknown): boolean {
  if (!isInkAnswer(raw)) return true;
  if (Array.isArray(raw.strokes) && raw.strokes.some((s) => s?.points?.length)) return false;
  return !(typeof raw.text === "string" && raw.text.trim().length > 0);
}

/** Compact human-readable summary so LLM prompts never receive thousands of stroke coordinates. */
export function summarizeAnswerForPrompt(value: unknown): string {
  if (!isInkAnswer(value)) return String(value ?? "");
  const count = Array.isArray(value.strokes) ? value.strokes.length : 0;
  const base = `手写笔迹作答（共 ${count} 笔，批改见对应图片/评语）`;
  return typeof value.text === "string" && value.text.trim() ? `${base}；补充文字：${value.text.trim()}` : base;
}

export function summarizeAnswerForTool(value: unknown): unknown {
  if (!isInkAnswer(value)) return value;
  return {
    type: "handwriting",
    strokeCount: Array.isArray(value.strokes) ? value.strokes.length : 0,
    ...(typeof value.text === "string" && value.text.trim() ? { text: value.text } : {}),
    note: "学生手写作答（矢量笔迹，不展开坐标），具体判断见 aiFeedback",
  };
}

// ---------- pure Node PNG rasterizer (no native canvas dependency) ----------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 0);
  crcBuf.copy(out, 8 + data.length);
  return out;
}

function encodePngRgb(scanlines: Buffer, width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = zlib.deflateSync(scanlines, { level: 6 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function parseHexColor(hex: string): [number, number, number] {
  const m = /^#([0-9a-f]{6})$/i.exec(hex || "");
  if (!m) return [31, 35, 40];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = 0;
  if (len2 > 0) t = clamp(((px - ax) * dx + (py - ay) * dy) / len2, 0, 1);
  const qx = ax + t * dx - px;
  const qy = ay + t * dy - py;
  return Math.sqrt(qx * qx + qy * qy);
}

export interface RenderedInkImage {
  png: Buffer;
  width: number;
  height: number;
  sha256: string;
  filePath: string;
  relativePath: string;
}

/**
 * Rasterizes vector handwriting strokes onto a clean white sheet and caches the PNG on disk.
 * Returns everything needed to build a Blora image attachment + workspace file.
 */
export function renderInkAnswerPng(input: InkAnswer): RenderedInkImage {
  const ink = normalizeInkAnswer(input);
  const canonical = JSON.stringify({ h: ink.height, s: ink.strokes });
  const sha256 = crypto.createHash("sha256").update(canonical).digest("hex");
  const dir = path.join(loadConfig().filesDir, "answers");
  const filePath = path.join(dir, `${sha256}.png`);
  const relativePath = `answers/${sha256}.png`;
  // Choose a uniform scale that keeps long sheets sharp without exceeding vision size limits.
  const scale = Math.min(1600 / ink.baseWidth, 4200 / ink.height);
  const W = Math.max(200, Math.round(ink.baseWidth * scale));
  const H = Math.max(160, Math.round(ink.height * scale));
  if (fs.existsSync(filePath)) {
    return { png: fs.readFileSync(filePath), width: W, height: H, sha256, filePath, relativePath };
  }
  const stride = W * 3 + 1; // 1 filter byte (0) per scanline
  const buf = Buffer.alloc(stride * H, 255);
  for (let y = 0; y < H; y++) buf[y * stride] = 0;

  for (const s of ink.strokes) {
    const [r, g, b] = parseHexColor(s.color);
    const radius = Math.max(1.1, (s.width * scale) / 2);
    const pts = s.points;
    if (!pts.length) continue;

    const paintCapsule = (ax: number, ay: number, bx: number, by: number) => {
      const x0 = Math.max(0, Math.floor(Math.min(ax, bx) - radius - 1));
      const x1 = Math.min(W - 1, Math.ceil(Math.max(ax, bx) + radius + 1));
      const y0 = Math.max(0, Math.floor(Math.min(ay, by) - radius - 1));
      const y1 = Math.min(H - 1, Math.ceil(Math.max(ay, by) + radius + 1));
      for (let py = y0; py <= y1; py++) {
        const cy = py + 0.5;
        const rowBase = py * stride + 1;
        for (let px = x0; px <= x1; px++) {
          const d = distToSegment(px + 0.5, cy, ax, ay, bx, by);
          const alpha = Math.min(1, Math.max(0, radius + 0.5 - d));
          if (alpha <= 0) continue;
          const i = rowBase + px * 3;
          buf[i] = Math.round(buf[i] * (1 - alpha) + r * alpha);
          buf[i + 1] = Math.round(buf[i + 1] * (1 - alpha) + g * alpha);
          buf[i + 2] = Math.round(buf[i + 2] * (1 - alpha) + b * alpha);
        }
      }
    };

    for (let i = 0; i < pts.length; i++) {
      const ax = pts[i][0] * scale;
      const ay = pts[i][1] * scale;
      if (i === 0) {
        paintCapsule(ax, ay, ax, ay);
      } else {
        paintCapsule(pts[i - 1][0] * scale, pts[i - 1][1] * scale, ax, ay);
      }
    }
  }

  const png = encodePngRgb(buf, W, H);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, png);
  return { png, width: W, height: H, sha256, filePath, relativePath };
}
