#!/usr/bin/env node
/**
 * Stages the DetExam server as a Tauri desktop sidecar payload.
 *
 * Outputs:
 *  - src-tauri/binaries/detexam-node-<target>[.exe]   (externalBin Node runtime)
 *  - src-tauri/resources/server/index.mjs             (bundled server)
 *  - src-tauri/resources/server/node_modules/...      (external native + pdfjs deps)
 *  - src-tauri/resources/blora/blora[.exe]            (bundled Blora CLI, optional via --skip-blora)
 *  - src-tauri/resources/manifest.json                (staging metadata)
 *
 * Usage:
 *  node scripts/build-desktop-server.mjs [--target <rust-triple>]
 *      [--node-version 22.23.4] [--blora-version 27.0.0-beta.5]
 *      [--node <node-binary-path>] [--blora <blora-binary-path>] [--skip-blora]
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC_TAURI = path.join(ROOT, "src-tauri");
const CACHE_DIR = path.join(ROOT, ".desktop-cache");

const TARGETS = {
  "x86_64-pc-windows-msvc": {
    nodePlatform: "win-x64",
    nodeArchive: "zip",
    nodeEntry: (ver) => `node-v${ver}-win-x64/node.exe`,
    bloraAsset: (ver) => `blora-${ver}-windows-x86_64.zip`,
    bloraBin: "blora.exe",
    ext: ".exe",
  },
  "x86_64-apple-darwin": {
    nodePlatform: "darwin-x64",
    nodeArchive: "tar.gz",
    nodeEntry: (ver) => `node-v${ver}-darwin-x64/bin/node`,
    bloraAsset: (ver) => `blora-${ver}-macos-x86_64.tar.gz`,
    bloraBin: "blora",
    ext: "",
  },
  "aarch64-apple-darwin": {
    nodePlatform: "darwin-arm64",
    nodeArchive: "tar.gz",
    nodeEntry: (ver) => `node-v${ver}-darwin-arm64/bin/node`,
    bloraAsset: (ver) => `blora-${ver}-macos-aarch64.tar.gz`,
    bloraBin: "blora",
    ext: "",
  },
  "x86_64-unknown-linux-gnu": {
    nodePlatform: "linux-x64",
    nodeArchive: "tar.xz",
    nodeEntry: (ver) => `node-v${ver}-linux-x64/bin/node`,
    bloraAsset: (ver) => `blora-${ver}-linux-x86_64.tar.gz`,
    bloraBin: "blora",
    ext: "",
  },
  "aarch64-unknown-linux-gnu": {
    nodePlatform: "linux-arm64",
    nodeArchive: "tar.xz",
    nodeEntry: (ver) => `node-v${ver}-linux-arm64/bin/node`,
    bloraAsset: null,
    bloraBin: "blora",
    ext: "",
  },
};

function parseArgs(argv) {
  const opts = {
    target: process.env.TAURI_ENV_TARGET_TRIPLE || "",
    nodeVersion: process.env.DETEXAM_NODE_VERSION || "22.23.4",
    bloraVersion: process.env.DETEXAM_BLORA_VERSION || "27.0.0-beta.5",
    nodeBin: process.env.DETEXAM_NODE_BIN || "",
    bloraBin: process.env.DETEXAM_BLORA_BIN || "",
    skipBlora: process.env.DETEXAM_SKIP_BLORA === "1",
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--target") opts.target = argv[++i];
    else if (a === "--node-version") opts.nodeVersion = argv[++i];
    else if (a === "--blora-version") opts.bloraVersion = argv[++i];
    else if (a === "--node") opts.nodeBin = path.resolve(argv[++i]);
    else if (a === "--blora") opts.bloraBin = path.resolve(argv[++i]);
    else if (a === "--skip-blora") opts.skipBlora = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!opts.target) {
    const archMap = { x64: "x86_64", arm64: "aarch64" };
    const arch = archMap[process.arch];
    if (!arch) throw new Error(`Unsupported host arch: ${process.arch}`);
    if (process.platform === "win32") opts.target = `${arch}-pc-windows-msvc`;
    else if (process.platform === "darwin") opts.target = `${arch}-apple-darwin`;
    else if (process.platform === "linux") opts.target = `${arch}-unknown-linux-gnu`;
    else throw new Error(`Unsupported host platform: ${process.platform}`);
  }
  return opts;
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

async function fetchBuffer(url, headers = {}) {
  const res = await fetch(url, {
    redirect: "follow",
    headers: { "User-Agent": "detexam-desktop-build", ...headers },
    signal: AbortSignal.timeout(300_000),
  });
  if (!res.ok) throw new Error(`GET ${url} failed: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

function extractArchive(archivePath, outDir, memberPath) {
  fs.mkdirSync(outDir, { recursive: true });
  // bsdtar (Windows 10+/GitHub runners, macOS) and GNU tar (Linux) handle these via -xf.
  const args = ["-xf", archivePath, "-C", outDir];
  if (memberPath) args.push(memberPath);
  try {
    execFileSync("tar", args, { stdio: "inherit" });
  } catch (err) {
    if (!memberPath) throw err;
    // Fallback: extract full archive if explicit member path isn't present.
    execFileSync("tar", ["-xf", archivePath, "-C", outDir], { stdio: "inherit" });
  }
}

function findFileRecursive(dir, fileName) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isFile() && e.name.toLowerCase() === fileName.toLowerCase()) return p;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      const found = findFileRecursive(path.join(dir, e.name), fileName);
      if (found) return found;
    }
  }
  return null;
}

function copyDirFiltered(src, dest, filter) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    const rel = path.relative(src, srcPath);
    if (filter && !filter(rel, entry)) continue;
    if (entry.isDirectory()) copyDirFiltered(srcPath, destPath, null);
    else if (entry.isFile()) fs.copyFileSync(srcPath, destPath);
  }
}

function findPackageRoot(pkgName) {
  let dir = path.dirname(ESBUILD_RESOLVE(pkgName));
  while (true) {
    const pkgJson = path.join(dir, "package.json");
    if (fs.existsSync(pkgJson)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(pkgJson, "utf8"));
        if (parsed.name === pkgName) return dir;
      } catch { /* keep walking */ }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`Could not locate package root for ${pkgName}`);
}

function copyPackage(pkgName, destRoot, filter) {
  const pkgDir = findPackageRoot(pkgName);
  const target = path.join(destRoot, pkgName);
  fs.mkdirSync(target, { recursive: true });
  copyDirFiltered(pkgDir, target, filter);
  return pkgDir;
}

// Resolve from root node_modules (npm workspaces hoists server deps to root).
import { createRequire } from "node:module";
const requireFromRoot = createRequire(path.join(ROOT, "package.json"));
function ESBUILD_RESOLVE(pkg) {
  return requireFromRoot.resolve(pkg);
}

async function stageNode(opts, spec, binariesDir) {
  const dest = path.join(binariesDir, `detexam-node-${opts.target}${spec.ext}`);
  if (opts.nodeBin) {
    fs.copyFileSync(opts.nodeBin, dest);
  } else {
    const cacheDir = path.join(CACHE_DIR, "node", `v${opts.nodeVersion}-${spec.nodePlatform}`);
    const archiveName = `node-v${opts.nodeVersion}-${spec.nodePlatform}.${spec.nodeArchive}`;
    const cachedArchive = path.join(cacheDir, archiveName);
    fs.mkdirSync(cacheDir, { recursive: true });
    const shasumsText = (await fetchBuffer(`https://nodejs.org/dist/v${opts.nodeVersion}/SHASUMS256.txt`)).toString("utf8");
    const line = shasumsText.split(/\r?\n/).find((l) => l.trim().endsWith(archiveName));
    if (!line) throw new Error(`SHASUMS256.txt does not list ${archiveName}`);
    const expectedHash = line.trim().split(/\s+/)[0].toLowerCase();
    if (!fs.existsSync(cachedArchive) || sha256(fs.readFileSync(cachedArchive)) !== expectedHash) {
      console.log(`[desktop] Downloading ${archiveName}…`);
      fs.writeFileSync(cachedArchive, await fetchBuffer(`https://nodejs.org/dist/v${opts.nodeVersion}/${archiveName}`));
    }
    if (sha256(fs.readFileSync(cachedArchive)) !== expectedHash) {
      throw new Error(`SHA-256 mismatch for ${archiveName}`);
    }
    const extractDir = path.join(cacheDir, "extracted");
    const extractedBin = path.join(extractDir, spec.nodeEntry(opts.nodeVersion));
    if (!fs.existsSync(extractedBin)) {
      extractArchive(cachedArchive, extractDir, spec.nodeEntry(opts.nodeVersion));
    }
    if (!fs.existsSync(extractedBin)) throw new Error(`Node binary not found after extracting ${archiveName}`);
    fs.copyFileSync(extractedBin, dest);
  }
  if (process.platform !== "win32" && !dest.endsWith(".exe")) fs.chmodSync(dest, 0o755);
  console.log(`[desktop] Staged Node runtime -> ${path.relative(ROOT, dest)}`);
  return dest;
}

async function stageServerResources(serverDir) {
  fs.rmSync(serverDir, { recursive: true, force: true });
  fs.mkdirSync(serverDir, { recursive: true });

  await esbuild({
    entryPoints: [path.join(ROOT, "server", "src", "index.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    outfile: path.join(serverDir, "index.mjs"),
    // Native module and PDF.js (worker/relative asset resolution) stay external.
    external: ["better-sqlite3", "pdfjs-dist", "pdfjs-dist/*"],
    logLevel: "info",
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
    },
  });

  const nmDir = path.join(serverDir, "node_modules");
  fs.mkdirSync(nmDir, { recursive: true });

  copyPackage("better-sqlite3", nmDir, (rel, entry) => {
    if (entry.isDirectory()) return rel === "lib" || rel === "build";
    if (rel === "package.json" || rel === "LICENSE") return true;
    if (/^lib\//.test(rel) && /\.js$/.test(rel)) return true;
    if (/^build\/Release\/.*\.node$/.test(rel)) return true;
    return false;
  });
  copyPackage("bindings", nmDir, (rel, entry) => {
    if (entry.isDirectory()) return false;
    return rel === "package.json" || rel === "bindings.js" || rel === "LICENSE.md";
  });
  copyPackage("file-uri-to-path", nmDir, (rel, entry) => {
    if (entry.isDirectory()) return false;
    return rel === "package.json" || rel === "index.js" || rel === "LICENSE.md";
  });
  copyPackage("pdfjs-dist", nmDir, (rel, entry) => {
    if (entry.isDirectory()) {
      return rel === "legacy" || rel === "legacy/build" || rel === "standard_fonts" || rel === "cmaps";
    }
    if (rel === "package.json" || rel === "LICENSE") return true;
    return (
      rel === "legacy/build/pdf.mjs" ||
      rel === "legacy/build/pdf.worker.mjs" ||
      rel.startsWith("standard_fonts/") ||
      rel.startsWith("cmaps/")
    );
  });

  const nativeNode = path.join(nmDir, "better-sqlite3", "build", "Release", "better_sqlite3.node");
  if (!fs.existsSync(nativeNode)) {
    throw new Error(`better_sqlite3.node missing at ${nativeNode}; run npm ci on the target platform before staging.`);
  }
  console.log(`[desktop] Staged bundled server + external deps -> ${path.relative(ROOT, serverDir)}`);
}

async function stageBlora(opts, spec, bloraDir) {
  fs.mkdirSync(bloraDir, { recursive: true });
  const dest = path.join(bloraDir, spec.bloraBin);
  if (opts.bloraBin) {
    fs.copyFileSync(opts.bloraBin, dest);
    if (!dest.endsWith(".exe")) fs.chmodSync(dest, 0o755);
    console.log(`[desktop] Staged local Blora binary -> ${path.relative(ROOT, dest)}`);
    return true;
  }
  if (opts.skipBlora) {
    console.log("[desktop] Skipping bundled Blora (--skip-blora); users can set BLORA_BIN or configure it in Settings.");
    return false;
  }
  if (!spec.bloraAsset) {
    console.warn(`[desktop] No prebuilt Blora asset for ${opts.target}; continuing without bundled Blora.`);
    return false;
  }
  const assetName = spec.bloraAsset(opts.bloraVersion);
  const tag = `v${opts.bloraVersion}`;
  const cacheDir = path.join(CACHE_DIR, "blora", tag);
  const cachedArchive = path.join(cacheDir, assetName);
  fs.mkdirSync(cacheDir, { recursive: true });

  const sumsUrl = `https://github.com/BloretCrew/Blora-Agent/releases/download/${tag}/SHA256SUMS.txt`;
  let expectedHash = "";
  try {
    const sums = (await fetchBuffer(sumsUrl)).toString("utf8");
    const line = sums.split(/\r?\n/).find((l) => l.trim().endsWith(assetName));
    if (line) expectedHash = line.trim().split(/\s+/)[0].toLowerCase();
  } catch (err) {
    console.warn(`[desktop] Could not fetch Blora SHA256SUMS.txt: ${err.message}`);
  }

  if (!fs.existsSync(cachedArchive) || (expectedHash && sha256(fs.readFileSync(cachedArchive)) !== expectedHash)) {
    console.log(`[desktop] Downloading Blora CLI ${assetName}…`);
    const downloadUrls = [
      { url: `https://github.com/BloretCrew/Blora-Agent/releases/download/${tag}/${assetName}`, headers: {} },
      {
        url: async () => bloraApiAssetUrl(tag, assetName),
        headers: {
          Accept: "application/octet-stream",
          ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}),
        },
      },
    ];
    let lastErr = null;
    for (const entry of downloadUrls) {
      let url = typeof entry.url === "string" ? entry.url : "github-api-asset-url";
      try {
        url = typeof entry.url === "string" ? entry.url : await entry.url();
        const buf = await fetchBuffer(url, entry.headers);
        if (expectedHash && sha256(buf) !== expectedHash) throw new Error("SHA-256 mismatch");
        fs.writeFileSync(cachedArchive, buf);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        console.warn(`[desktop] Download attempt failed (${url}): ${err.message}`);
      }
    }
    if (lastErr) throw new Error(`Failed to download ${assetName}: ${lastErr.message}`);
  }
  if (expectedHash && sha256(fs.readFileSync(cachedArchive)) !== expectedHash) {
    throw new Error(`Blora archive SHA-256 mismatch for ${assetName}`);
  }

  const extractDir = path.join(cacheDir, "extracted");
  fs.rmSync(extractDir, { recursive: true, force: true });
  extractArchive(cachedArchive, extractDir);
  const bin = findFileRecursive(extractDir, spec.bloraBin);
  if (!bin) throw new Error(`${spec.bloraBin} not found inside ${assetName}`);
  fs.copyFileSync(bin, dest);
  if (!dest.endsWith(".exe")) fs.chmodSync(dest, 0o755);
  console.log(`[desktop] Staged Blora CLI -> ${path.relative(ROOT, dest)}`);
  return true;
}

async function bloraApiAssetUrl(tag, assetName) {
  const headers = {};
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const meta = JSON.parse((await fetchBuffer(`https://api.github.com/repos/BloretCrew/Blora-Agent/releases/tags/${tag}`, headers)).toString("utf8"));
  const asset = (meta.assets ?? []).find((a) => a.name === assetName);
  if (!asset) throw new Error(`Asset ${assetName} not found in release ${tag}`);
  return `https://api.github.com/repos/BloretCrew/Blora-Agent/releases/assets/${asset.id}`;
}

async function main() {
  const opts = parseArgs(process.argv);
  const spec = TARGETS[opts.target];
  if (!spec) throw new Error(`Unsupported target triple: ${opts.target}`);

  const binariesDir = path.join(SRC_TAURI, "binaries");
  fs.mkdirSync(binariesDir, { recursive: true });
  const serverDir = path.join(SRC_TAURI, "resources", "server");
  const bloraDir = path.join(SRC_TAURI, "resources", "blora");

  const nodeBin = await stageNode(opts, spec, binariesDir);
  await stageServerResources(serverDir);
  const hasBlora = await stageBlora(opts, spec, bloraDir);

  // Verify the staged native module loads with the staged Node binary (catches ABI/arch mismatches early).
  const nmPath = path.join(serverDir, "node_modules", "better-sqlite3").replace(/\\/g, "/");
  const checkScript = `const Database = require(${JSON.stringify(nmPath)}); const db = new Database(":memory:"); console.log("SQLITE_OK", db.prepare("SELECT 1 AS ok").get().ok); db.close();`;
  execFileSync(nodeBin, ["-e", checkScript], { stdio: "inherit", cwd: serverDir });

  fs.writeFileSync(
    path.join(SRC_TAURI, "resources", "manifest.json"),
    JSON.stringify(
      {
        target: opts.target,
        nodeVersion: opts.nodeVersion,
        bloraVersion: hasBlora ? opts.bloraVersion : null,
        builtAt: new Date().toISOString(),
      },
      null,
      2,
    ) + "\n",
  );
  console.log("[desktop] Server sidecar staging complete.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
