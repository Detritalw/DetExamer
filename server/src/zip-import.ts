import path from "node:path";
import JSZip from "jszip";
import { ignoredFileReason, sanitizeRelPath } from "./import-utils.js";

export const MAX_ZIP_UPLOAD_BYTES = Number(process.env.DETEXAM_MAX_ZIP_BYTES || 100 * 1024 * 1024);
export const MAX_ZIP_UNCOMPRESSED_BYTES = Number(process.env.DETEXAM_MAX_ZIP_UNCOMPRESSED_BYTES || 500 * 1024 * 1024);

export function isZipFilename(name: string): boolean {
  return /\.zip$/i.test(name);
}

export function isZipMime(mime: string): boolean {
  const m = mime.toLowerCase();
  return m === "application/zip" || m === "application/x-zip-compressed";
}

/** Decode legacy non-UTF-8 flag filenames: prefer UTF-8, fall back to GB18030 (Windows Chinese ZIPs). */
function decodeZipName(bytes: Buffer | Uint8Array | string[]): string {
  const u8 = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes as unknown as number[]);
  const buf = Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder("gb18030").decode(buf);
  }
}

/** OS / tooling artifacts that should be skipped silently inside archives. */
export function isArchiveNoise(relPath: string): boolean {
  const clean = relPath.replace(/\\/g, "/");
  const segs = clean.split("/").filter(Boolean);
  const name = segs[segs.length - 1] || "";
  const lower = name.toLowerCase();
  if (segs.includes("__MACOSX") || segs.includes(".git") || segs.includes("node_modules")) return true;
  if (name.startsWith("._")) return true;
  return lower === ".ds_store" || lower === "thumbs.db" || lower === "desktop.ini";
}

function guessZipEntryMime(name: string): string {
  const ext = path.extname(name).toLowerCase();
  const map: Record<string, string> = {
    ".pdf": "application/pdf",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".md": "text/markdown",
    ".markdown": "text/markdown",
    ".txt": "text/plain",
    ".csv": "text/csv",
    ".json": "application/json",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".bmp": "image/bmp",
  };
  return map[ext] || "application/octet-stream";
}

export interface ZipExtractionResult {
  /** Decompressed entries with safe relative paths (prefix includes zip folder context). */
  entries: Array<{ relPath: string; name: string; mime: string; buffer: Buffer }>;
  /** Human-readable non-fatal warnings for entries skipped inside the archive. */
  warnings: string[];
}

interface RawZipEntry {
  fileName: string;
  dir: boolean;
  _data?: { uncompressedSize?: number };
  async(type: "nodebuffer"): Promise<Buffer>;
}

/**
 * Safely expand a ZIP buffer:
 * - directory traversal stripped (`..` segments removed)
 * - `__MACOSX` / `.DS_Store` / `._*` skipped silently
 * - zip-bomb size pre-check on declared uncompressed sizes before decompressing
 * - per-entry and whole-archive uncompressed size caps
 * - relative paths keep the archive's folder context for smart grouping
 */
export async function extractZipEntries(
  zipBuffer: Buffer,
  zipName: string,
  opts: {
    maxEntryBytes: number;
    maxTotalBytes?: number;
    maxEntries?: number;
  },
): Promise<ZipExtractionResult> {
  const maxEntryBytes = opts.maxEntryBytes;
  const maxTotalBytes = opts.maxTotalBytes ?? MAX_ZIP_UNCOMPRESSED_BYTES;
  const maxEntries = opts.maxEntries ?? 500;
  const warnings: string[] = [];

  if (zipBuffer.length < 4 || zipBuffer[0] !== 0x50 || zipBuffer[1] !== 0x4b) {
    throw new Error("文件不是有效的 ZIP 压缩包（文件头无效，请确认文件完整且未损坏）");
  }
  if (zipBuffer.length > MAX_ZIP_UPLOAD_BYTES) {
    throw new Error(`ZIP 压缩包超过 ${Math.round(MAX_ZIP_UPLOAD_BYTES / 1024 / 1024)}MB 大小限制`);
  }

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(zipBuffer, { checkCRC32: true, decodeFileName: decodeZipName });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/encrypt/i.test(msg)) throw new Error("暂不支持带密码加密的 ZIP 压缩包，请解除密码后重新上传");
    throw new Error(`ZIP 解压失败：${msg.slice(0, 120)}`);
  }

  const files = Object.values(zip.files as unknown as Record<string, RawZipEntry>).filter((f) => !f.dir);
  const zipBaseRaw = path.basename(zipName || "archive").replace(/\.zip$/i, "").trim();
  const zipBase = sanitizeRelPath(zipBaseRaw || "压缩包", "压缩包");

  // First pass: collect non-noise relative paths to decide a clean shared-root prefix.
  const rawItems: Array<{ entry: RawZipEntry; cleanRel: string }> = [];
  for (const f of files) {
    const unsafeName = (f as unknown as { unsafeOriginalName?: string }).unsafeOriginalName || f.fileName || "";
    const cleanRel = sanitizeRelPath(unsafeName, "file");
    if (isArchiveNoise(cleanRel)) continue;
    if (isZipFilename(cleanRel)) {
      warnings.push(`${cleanRel}：压缩包内不支持嵌套 ZIP，请解压后再上传`);
      continue;
    }
    rawItems.push({ entry: f, cleanRel });
  }

  if (rawItems.length === 0) {
    throw new Error(
      warnings.length > 0
        ? `ZIP 内没有可导入的文件（${warnings[0]}）`
        : "ZIP 压缩包内没有找到可导入的文件（已忽略系统文件与空目录）",
    );
  }

  const out: ZipExtractionResult["entries"] = [];
  let totalUncompressed = 0;
  for (let i = 0; i < rawItems.length; i += 1) {
    const { entry, cleanRel } = rawItems[i];
    // Prefix non-grouped root paths with the zip folder name, but never duplicate it.
    const alreadyPrefixed = cleanRel.split("/")[0]?.toLowerCase() === zipBase.toLowerCase();
    const combined = alreadyPrefixed ? cleanRel : `${zipBase}/${cleanRel}`;
    const targetRel = sanitizeRelPath(combined, combined);
    if (i >= maxEntries) {
      if (i === maxEntries) warnings.push(`压缩包内文件超过单批数量上限，超出 ${rawItems.length - maxEntries} 个文件已跳过`);
      continue;
    }
    const declared = Number(entry._data?.uncompressedSize || 0);
    if (declared > maxEntryBytes) {
      warnings.push(`${targetRel}：单文件超过 ${Math.round(maxEntryBytes / 1024 / 1024)}MB 限制，已跳过`);
      continue;
    }
    if (declared > 0 && totalUncompressed + declared > maxTotalBytes) {
      warnings.push(`压缩包解压后总大小超过 ${Math.round(maxTotalBytes / 1024 / 1024)}MB 限制，后续文件已跳过`);
      break;
    }
    let buf: Buffer;
    try {
      buf = await entry.async("nodebuffer");
    } catch (e) {
      warnings.push(`${targetRel}：解压失败（${(e instanceof Error ? e.message : String(e)).slice(0, 60)}），已跳过`);
      continue;
    }
    if (buf.length > maxEntryBytes) {
      warnings.push(`${targetRel}：解压后超过 ${Math.round(maxEntryBytes / 1024 / 1024)}MB 限制，已跳过`);
      continue;
    }
    if (totalUncompressed + buf.length > maxTotalBytes) {
      warnings.push(`压缩包解压后总大小超过 ${Math.round(maxTotalBytes / 1024 / 1024)}MB 限制，后续文件已跳过`);
      break;
    }
    totalUncompressed += buf.length;
    const name = path.basename(targetRel) || "file";
    out.push({ relPath: targetRel, name, mime: guessZipEntryMime(name), buffer: buf });
  }

  return { entries: out, warnings };
}

/** Expand a ZIP into flat question-source inputs for single-paper parsing (Agent tool / legacy upload). */
export async function expandZipToImportInputs(
  zipBuffer: Buffer,
  zipName: string,
  maxEntries = 50,
): Promise<{ inputs: Array<{ name: string; mime: string; buffer: Buffer }>; skipped: string[] }> {
  const extracted = await extractZipEntries(zipBuffer, zipName, {
    maxEntryBytes: 20 * 1024 * 1024,
    maxTotalBytes: 200 * 1024 * 1024,
    maxEntries: 200,
  });
  const inputs: Array<{ name: string; mime: string; buffer: Buffer }> = [];
  const skipped: string[] = [...extracted.warnings];
  for (const e of extracted.entries) {
    const reason = ignoredFileReason(e.name);
    if (reason) {
      skipped.push(`${e.relPath}：${reason}`);
      continue;
    }
    inputs.push({ name: e.name, mime: e.mime, buffer: e.buffer });
  }
  const capped = inputs.slice(0, Math.max(1, Math.min(200, maxEntries)));
  if (capped.length === 0) {
    throw new Error(
      skipped.length > 0
        ? `ZIP 内没有支持格式的题目文件（${skipped.slice(0, 3).join("；")}）`
        : "ZIP 内没有支持格式的题目文件",
    );
  }
  return { inputs: capped, skipped };
}
