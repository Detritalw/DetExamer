#!/usr/bin/env node
/**
 * Smoke-tests the staged desktop sidecar payload using the staged Node runtime.
 * Verifies:
 *  - native better-sqlite3 module loads on the staged Node binary
 *  - server starts on an ephemeral loopback port and emits DETEXAM_READY
 *  - static web frontend is served and API /api/status responds
 *  - pdfjs-dist (external package + worker) can parse a real PDF buffer
 *  - authenticated local shutdown endpoint stops the process cleanly
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC_TAURI = path.join(ROOT, "src-tauri");
const resourcesDir = path.join(SRC_TAURI, "resources");
const serverDir = path.join(resourcesDir, "server");

function hostTriple() {
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  if (process.platform === "win32") return `${arch}-pc-windows-msvc`;
  if (process.platform === "darwin") return `${arch}-apple-darwin`;
  return `${arch}-unknown-linux-gnu`;
}

function findNodeBinary() {
  const target = process.argv[2] || process.env.TAURI_ENV_TARGET_TRIPLE || hostTriple();
  const ext = target.includes("windows") ? ".exe" : "";
  const p = path.join(SRC_TAURI, "binaries", `detexam-node-${target}${ext}`);
  if (!fs.existsSync(p)) throw new Error(`Staged Node binary not found: ${p}`);
  return p;
}

function makeMinimalPdf() {
  const stream = "BT /F1 24 Tf 72 720 Td (Hello Desktop PDF) Tj ET";
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets = [0];
  for (let i = 0; i < objs.length; i++) {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const xrefStart = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(out, "binary");
}

async function main() {
  const nodeBin = findNodeBinary();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "detexam-desktop-smoke-"));
  const shutdownToken = crypto.randomBytes(24).toString("hex");
  const webDist = path.join(ROOT, "web", "dist");

  // 1. PDF.js external package + worker resolution check via staged Node runtime.
  const pdfPath = path.join(dataDir, "sample.pdf");
  fs.writeFileSync(pdfPath, makeMinimalPdf());
  const pdfCheck = `
    import('pdfjs-dist/legacy/build/pdf.mjs').then(async ({ getDocument }) => {
      const fs = await import('node:fs');
      const data = new Uint8Array(fs.readFileSync(${JSON.stringify(pdfPath)}));
      const task = getDocument({ data, useSystemFonts: true, disableFontFace: true });
      const doc = await task.promise;
      const page = await doc.getPage(1);
      const tc = await page.getTextContent();
      const text = tc.items.map(i => i.str || '').join(' ');
      if (!text.includes('Hello Desktop PDF')) throw new Error('Unexpected PDF text: ' + text);
      console.log('PDFJS_OK', doc.numPages);
      await task.destroy();
    });
  `;
  execFileSync(nodeBin, ["--input-type=module", "-e", pdfCheck], { cwd: serverDir, stdio: "inherit", timeout: 60_000 });

  // 2. Launch the bundled sidecar server.
  const child = spawn(nodeBin, [path.join(serverDir, "index.mjs")], {
    cwd: serverDir,
    env: {
      ...process.env,
      NODE_ENV: "production",
      HOST: "127.0.0.1",
      PORT: "0",
      LOG_LEVEL: "warn",
      DETEXAM_DATA_DIR: dataDir,
      DETEXAM_WEB_DIST: webDist,
      DETEXAM_SHUTDOWN_TOKEN: shutdownToken,
      DETEXAM_BLORA_PROXY_HOST: "127.0.0.1",
      DETEXAM_BLORA_WEB_PORT: "0",
      DETEXAM_BLORA_WEB_PROXY_PORT: "0",
      // Point to a missing binary to ensure a missing Blora never crashes the server.
      BLORA_BIN: path.join(dataDir, "nonexistent-blora-binary"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdoutBuf = "";
  let stderrBuf = "";
  let readyInfo = null;
  child.stdout.on("data", (d) => { stdoutBuf += String(d); });
  child.stderr.on("data", (d) => { stderrBuf += String(d); });

  try {
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      const line = stdoutBuf.split(/\r?\n/).find((l) => l.startsWith("DETEXAM_READY "));
      if (line) { readyInfo = JSON.parse(line.slice("DETEXAM_READY ".length).trim()); break; }
      if (child.exitCode !== null) throw new Error(`Sidecar exited early (${child.exitCode})\n${stdoutBuf}\n${stderrBuf}`);
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!readyInfo) throw new Error(`Sidecar did not emit DETEXAM_READY\n${stdoutBuf}\n${stderrBuf}`);
    if (!Number.isInteger(readyInfo.port) || readyInfo.port <= 0) throw new Error(`Invalid ready port: ${readyInfo.port}`);

    const base = `http://127.0.0.1:${readyInfo.port}`;
    const statusRes = await fetch(`${base}/api/status`, { signal: AbortSignal.timeout(10_000) });
    if (!statusRes.ok) throw new Error(`/api/status returned ${statusRes.status}`);
    const statusJson = await statusRes.json();
    if (typeof statusJson.initialized !== "boolean") throw new Error(`Unexpected /api/status payload: ${JSON.stringify(statusJson)}`);

    const htmlRes = await fetch(`${base}/`, { signal: AbortSignal.timeout(10_000) });
    const html = await htmlRes.text();
    if (!htmlRes.ok || !html.includes('id="root"')) throw new Error("SPA index.html was not served correctly");

    const badShutdown = await fetch(`${base}/api/desktop/shutdown`, { method: "POST" });
    if (badShutdown.status !== 403) throw new Error("Shutdown endpoint must reject missing token");

    const shutdownRes = await fetch(`${base}/api/desktop/shutdown`, {
      method: "POST",
      headers: { "x-detexam-shutdown-token": shutdownToken },
    });
    if (!shutdownRes.ok) throw new Error(`Shutdown request failed: ${shutdownRes.status}`);

    const exitCode = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), 15_000);
      child.once("exit", (code) => { clearTimeout(timer); resolve(code); });
    });
    if (exitCode === null) throw new Error("Sidecar did not exit after shutdown request");

    console.log(`[desktop-smoke] PASS port=${readyInfo.port} exit=${exitCode} bloraProxyPort=${statusJson.bloraProxyPort ?? "n/a"}`);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

main().catch((err) => {
  console.error("[desktop-smoke] FAILED:", err);
  process.exit(1);
});
