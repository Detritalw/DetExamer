import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import mammoth from "mammoth";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

export interface ExtractedPage {
  page: number;
  text: string;
}

export interface ExtractResult {
  kind: "pdf" | "docx" | "text" | "image";
  text: string;
  pages: ExtractedPage[];
  pageCount: number;
}

function clean(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

export async function extractPdfText(filePath: string): Promise<ExtractResult> {
  const data = new Uint8Array(fs.readFileSync(filePath));
  const doc = await getDocument({ data, useSystemFonts: true, disableFontFace: true }).promise;
  const pages: ExtractedPage[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    const items = content.items as Array<{ str?: string; hasEOL?: boolean }>;
    let text = "";
    for (const item of items) {
      text += item.str ?? "";
      if (item.hasEOL) text += "\n";
    }
    pages.push({ page: i, text: clean(text) });
  }
  const pageCount = doc.numPages;
  await (doc as unknown as { destroy?: () => Promise<void> }).destroy?.();
  return { kind: "pdf", text: pages.map((p) => `--- 第 ${p.page} 页 ---\n${p.text}`).join("\n\n"), pages, pageCount };
}

export async function extractDocx(filePath: string): Promise<ExtractResult> {
  const result = await mammoth.extractRawText({ path: filePath });
  const text = clean(result.value);
  return { kind: "docx", text, pages: [{ page: 1, text }], pageCount: 1 };
}

export function extractPlain(filePath: string): ExtractResult {
  const text = clean(fs.readFileSync(filePath, "utf8"));
  return { kind: "text", text, pages: [{ page: 1, text }], pageCount: 1 };
}

export async function extractFile(filePath: string, mime: string, name: string): Promise<ExtractResult> {
  const ext = path.extname(name).toLowerCase();
  if (ext === ".pdf" || mime === "application/pdf") return extractPdfText(filePath);
  if (ext === ".docx" || mime.includes("wordprocessingml")) return extractDocx(filePath);
  if ([".md", ".markdown", ".txt", ".csv", ".json"].includes(ext) || mime.startsWith("text/")) {
    return extractPlain(filePath);
  }
  if (mime.startsWith("image/") || [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"].includes(ext)) {
    return { kind: "image", text: "", pages: [], pageCount: 0 };
  }
  throw new Error(`不支持的文件类型：${ext || mime}`);
}

export function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

export async function imageSize(buf: Buffer): Promise<{ width: number; height: number } | null> {
  try {
    const sharpLike = await import("node:fs");
    void sharpLike;
    // Minimal PNG dimensions
    if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    // JPEG SOF scan
    if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) break;
        const marker = buf[i + 1];
        const len = buf.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xc3) {
          return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
        }
        i += 2 + len;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export type FileKind = "pdf" | "docx" | "text" | "image";
