#!/usr/bin/env node
/**
 * Aggregates Tauri Updater .sig files into latest.json for GitHub Releases.
 *
 * Usage:
 *   node scripts/generate-latest-json.mjs --tag desktop-v0.2.0 --dir ./updater-artifacts --out latest.json
 *
 * Supported matrix layouts (files searched recursively in --dir):
 *   Windows NSIS:   *_x64-setup.exe.sig or *.nsis.zip.sig  -> windows-x86_64
 *   macOS arm64:    *.app.tar.gz.sig (aarch64)              -> darwin-aarch64 (also darwin-aarch64-app)
 *   macOS x64:      *.app.tar.gz.sig (x64/x86_64)           -> darwin-x86_64
 *   Linux AppImage: *.AppImage.sig                         -> linux-x86_64
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

export function generateLatestJson({ tag, repo = "Detritalw/DetExamer", files }) {
  const version = tag.replace(/^desktop-v/i, "").replace(/^v/, "");
  const platforms = {};
  const baseDownload = `https://github.com/${repo}/releases/download/${tag}`;

  const pick = (pred) => files.find((f) => pred(path.basename(f))) || null;

  const winNsis = pick((n) => n.endsWith(".exe.sig")) || pick((n) => n.endsWith(".nsis.zip.sig"));
  if (winNsis) {
    const assetName = path.basename(winNsis).replace(/\.sig$/, "");
    const sig = fs.readFileSync(winNsis, "utf8").trim();
    platforms["windows-x86_64"] = { signature: sig, url: `${baseDownload}/${encodeURIComponent(assetName)}` };
    platforms["windows-x86_64-nsis"] = platforms["windows-x86_64"];
  }

  // For macOS .app.tar.gz signatures, separate aarch64 vs x86_64 via parent directory name first, then filename.
  const appSigFiles = files.filter((f) => path.basename(f).endsWith(".app.tar.gz.sig"));
  for (const sigFile of appSigFiles) {
    const hint = sigFile.toLowerCase();
    const arch = hint.includes("aarch64") || hint.includes("arm64") ? "aarch64" : hint.includes("x86_64") || hint.includes("x64") || hint.includes("intel") ? "x86_64" : null;
    if (!arch) continue;
    const assetName = path.basename(sigFile).replace(/\.sig$/, "");
    const sig = fs.readFileSync(sigFile, "utf8").trim();
    platforms[`darwin-${arch}`] = { signature: sig, url: `${baseDownload}/${encodeURIComponent(assetName)}` };
    platforms[`darwin-${arch}-app`] = platforms[`darwin-${arch}`];
  }

  const appImageSig = pick((n) => n.endsWith(".AppImage.tar.gz.sig")) || pick((n) => n.endsWith(".AppImage.sig"));
  if (appImageSig) {
    const assetName = path.basename(appImageSig).replace(/\.sig$/, "");
    const sig = fs.readFileSync(appImageSig, "utf8").trim();
    platforms["linux-x86_64"] = { signature: sig, url: `${baseDownload}/${encodeURIComponent(assetName)}` };
    platforms["linux-x86_64-appimage"] = platforms["linux-x86_64"];
  }

  if (Object.keys(platforms).length === 0) {
    throw new Error("No updater signature files found; cannot generate latest.json");
  }

  return {
    version,
    notes: `DetExam ${version}`,
    pub_date: new Date().toISOString(),
    platforms,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let tag = process.env.RELEASE_TAG || "";
  let dir = "updater-artifacts";
  let out = "latest.json";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--tag") tag = args[++i];
    else if (args[i] === "--dir") dir = args[++i];
    else if (args[i] === "--out") out = args[++i];
  }
  if (!tag || !fs.existsSync(dir)) {
    console.error("Usage: node scripts/generate-latest-json.mjs --tag desktop-vX.Y.Z --dir <artifacts-dir> [--out latest.json]");
    process.exit(1);
  }
  const manifest = generateLatestJson({ tag, files: walk(path.resolve(dir)) });
  fs.writeFileSync(out, JSON.stringify(manifest, null, 2) + "\n");
  console.log(`Wrote ${out} with platforms: ${Object.keys(manifest.platforms).join(", ")}`);
}
