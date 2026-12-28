import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  compareVersions,
  isNewerVersion,
  normalizeVersion,
  parseSha256Sums,
  sha256Hex,
  atomicSwitchSymlink,
  resolveManagedDeployRoot,
  serverAssetName,
  detectRuntimeEnvironment,
} from "../server/src/update-core.ts";
import { generateLatestJson } from "./generate-latest-json.mjs";
import { buildServerPackage } from "./build-server-package.mjs";

function testSemver() {
  assert.equal(normalizeVersion("desktop-v0.2.1"), "0.2.1");
  assert.equal(normalizeVersion("v1.0.0"), "1.0.0");
  assert.ok(isNewerVersion("desktop-v0.2.0", "0.1.9"));
  assert.ok(isNewerVersion("0.10.0", "0.2.0"));
  assert.ok(!isNewerVersion("0.1.0", "0.1.0"));
  assert.equal(compareVersions("1.2.3", "1.2.3"), 0);
  assert.ok(compareVersions("1.2.3-beta.1", "1.2.4") < 0);
  console.log("✓ semver comparisons");
}

function testShaAndRuntime() {
  const sums = parseSha256Sums(`0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef  detexam-server-linux-x64.tar.gz\n`);
  assert.equal(sums["detexam-server-linux-x64.tar.gz"].length, 64);
  assert.equal(sha256Hex(Buffer.from("abc")), crypto.createHash("sha256").update("abc").digest("hex"));
  assert.equal(serverAssetName("win32", "x64"), "detexam-server-windows-x64.tar.gz");
  assert.equal(serverAssetName("darwin", "arm64"), "detexam-server-darwin-arm64.tar.gz");
  assert.equal(detectRuntimeEnvironment({ DETEXAM_DESKTOP: "1" } as NodeJS.ProcessEnv), "desktop");
  assert.equal(detectRuntimeEnvironment({} as NodeJS.ProcessEnv), fs.existsSync("/.dockerenv") ? "docker" : "host");
  console.log("✓ SHA256 parsing, asset naming, runtime detection");
}

function testLatestJson() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "detexam-sigs-"));
  const files: string[] = [];
  const make = (rel: string) => {
    const p = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, "SIGNATURE_PLACEHOLDER_CONTENT\n");
    files.push(p);
  };
  make("nsis/DetExam_0.2.0_x64-setup.exe.sig");
  make("macos-arm64/DetExam_0.2.0_aarch64.app.tar.gz.sig");
  make("macos-x64/DetExam_0.2.0_x86_64.app.tar.gz.sig");
  make("appimage/DetExam_0.2.0_amd64.AppImage.tar.gz.sig");
  const out = generateLatestJson({ tag: "desktop-v0.2.0", files });
  assert.equal(out.version, "0.2.0");
  assert.ok(out.platforms["windows-x86_64"].url.endsWith("DetExam_0.2.0_x64-setup.exe"));
  assert.ok(out.platforms["darwin-aarch64"].url.includes("aarch64"));
  assert.ok(out.platforms["darwin-x86_64"].url.includes("x86_64"));
  assert.ok(out.platforms["linux-x86_64"].url.includes("AppImage"));
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log("✓ latest.json aggregation for all desktop targets");
}

function testAtomicSymlinkSwitch() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "detexam-rel-"));
  const releases = path.join(root, "releases");
  for (const v of ["0.1.0", "0.2.0"]) {
    const dir = path.join(releases, v);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "start.mjs"), `// ${v}\n`);
  }
  const link = path.join(root, "current");
  fs.symlinkSync("releases/0.1.0", link);
  assert.equal(fs.realpathSync(link), fs.realpathSync(path.join(releases, "0.1.0")));

  const managed = resolveManagedDeployRoot(path.join(releases, "0.2.0"));
  assert.ok(managed && managed.deployRoot === root, "managed deploy root must be resolved from release directory");

  atomicSwitchSymlink(link, path.join(releases, "0.2.0"));
  assert.equal(fs.realpathSync(link), fs.realpathSync(path.join(releases, "0.2.0")));
  fs.rmSync(root, { recursive: true, force: true });
  console.log("✓ atomic symlink switch and managed deploy root resolution");
}

function testServerPackageAndExtract() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "detexam-pkg-"));
  const result = buildServerPackage({
    platform: "linux",
    arch: "x64",
    version: "0.1.0",
    out: path.join(tmp, "out"),
  });
  const sumsContent = `${result.sha256}  ${result.assetName}\n`;
  const sums = parseSha256Sums(sumsContent);
  assert.equal(sums[result.assetName], result.sha256);
  assert.equal(sha256Hex(fs.readFileSync(result.archivePath)), result.sha256);

  const extractDir = path.join(tmp, "extract");
  fs.mkdirSync(extractDir);
  execFileSync("tar", ["-xzf", result.archivePath, "-C", extractDir]);
  assert.ok(fs.existsSync(path.join(extractDir, "start.mjs")));
  assert.ok(fs.existsSync(path.join(extractDir, "index.mjs")));
  assert.ok(fs.existsSync(path.join(extractDir, "web", "dist", "index.html")));
  assert.ok(fs.existsSync(path.join(extractDir, "web", "dist", "version.json")));
  assert.ok(fs.existsSync(path.join(extractDir, "node_modules", "better-sqlite3", "build", "Release", "better_sqlite3.node")));
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log("✓ server package build, SHA256 verify, archive structure (incl. version.json + native sqlite)");
}

testSemver();
testShaAndRuntime();
testLatestJson();
testAtomicSymlinkSwitch();
testServerPackageAndExtract();
console.log("ALL UPDATER TESTS PASSED");
