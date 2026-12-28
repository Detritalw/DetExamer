#!/usr/bin/env node
/**
 * Packages a standalone, platform-native DetExam server bundle for host self-update and Docker images.
 *
 * Reuses scripts/build-desktop-server.mjs staging (esbuild bundle + native better-sqlite3 + pdfjs-dist)
 * so the archive works without npm install on the target host.
 *
 * Usage:
 *   node scripts/build-server-package.mjs [--platform windows|linux|darwin] [--arch x64|arm64] [--version 0.2.0] [--out dist-packages]
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const opts = {
    platform: process.platform === "win32" ? "windows" : process.platform,
    arch: process.arch,
    version: JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version,
    out: path.join(ROOT, "dist-packages"),
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--platform") opts.platform = argv[++i];
    else if (a === "--arch") opts.arch = argv[++i];
    else if (a === "--version") opts.version = argv[++i];
    else if (a === "--out") opts.out = path.resolve(argv[++i]);
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

export function buildServerPackage(opts) {
  const stagedServer = path.join(ROOT, "src-tauri", "resources", "server");
  if (!fs.existsSync(path.join(stagedServer, "index.mjs"))) {
    throw new Error("未找到 src-tauri/resources/server/index.mjs，请先运行 node scripts/build-desktop-server.mjs");
  }
  const webDist = path.join(ROOT, "web", "dist");
  if (!fs.existsSync(path.join(webDist, "index.html"))) {
    throw new Error("未找到 web/dist，请先运行 npm run build -w web");
  }

  const staging = path.join(ROOT, ".desktop-cache", `server-pkg-${opts.platform}-${opts.arch}`);
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });

  fs.copyFileSync(path.join(stagedServer, "index.mjs"), path.join(staging, "index.mjs"));
  copyDir(path.join(stagedServer, "node_modules"), path.join(staging, "node_modules"));
  copyDir(webDist, path.join(staging, "web", "dist"));

  fs.writeFileSync(
    path.join(staging, "package.json"),
    JSON.stringify({ name: "detexam-server-runtime", version: opts.version, private: true, type: "module" }, null, 2) + "\n",
  );

  const startScript = [
    'import { pathToFileURL } from "node:url";',
    'import path from "node:path";',
    'import { fileURLToPath } from "node:url";',
    'const root = path.dirname(fileURLToPath(import.meta.url));',
    'process.env.DETEXAM_ROOT = root;',
    'process.env.DETEXAM_WEB_DIST = process.env.DETEXAM_WEB_DIST || path.join(root, "web", "dist");',
    'await import(pathToFileURL(path.join(root, "index.mjs")).href);',
    "",
  ].join("\n");
  fs.writeFileSync(path.join(staging, "start.mjs"), startScript);

  const manifest = {
    version: opts.version,
    platform: opts.platform,
    arch: opts.arch,
    builtAt: new Date().toISOString(),
    entry: "start.mjs",
  };
  fs.writeFileSync(path.join(staging, "server-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

  const assetName = `detexam-server-${opts.platform}-${opts.arch}.tar.gz`;
  fs.mkdirSync(opts.out, { recursive: true });
  const archivePath = path.join(opts.out, assetName);
  // Use relative member names from staging root for clean extraction into release dir.
  // Use forward-slash paths so Windows bsdtar does not misparse backslashes.
  const posixArchive = archivePath.replace(/\\/g, "/");
  const posixStaging = staging.replace(/\\/g, "/");
  execFileSync("tar", ["-czf", posixArchive, "-C", posixStaging, "."], { stdio: "inherit" });
  const digest = sha256(fs.readFileSync(archivePath));
  fs.rmSync(staging, { recursive: true, force: true });
  console.log(`[server-pkg] Created ${archivePath} (${digest})`);
  return { archivePath, assetName, sha256: digest };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    buildServerPackage(parseArgs(process.argv));
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
}
