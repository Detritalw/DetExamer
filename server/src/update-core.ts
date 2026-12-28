import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function normalizeVersion(v: string | null | undefined): string {
  return (v ?? "").trim().replace(/^desktop-v/i, "").replace(/^v/, "");
}

export function parseSemver(v: string): [number, number, number] {
  const parts = normalizeVersion(v).split(/[-+]/)[0].split(".").map((n) => Number.parseInt(n, 10) || 0);
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

export function compareVersions(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

export function isNewerVersion(candidate: string, current: string): boolean {
  if (!candidate) return false;
  return compareVersions(candidate, current) > 0;
}

export type RuntimeEnvironment = "desktop" | "docker" | "host";

export function detectRuntimeEnvironment(env: NodeJS.ProcessEnv = process.env): RuntimeEnvironment {
  if (env.DETEXAM_DESKTOP === "1" || Boolean(env.DETEXAM_SHUTDOWN_TOKEN)) return "desktop";
  if (fs.existsSync("/.dockerenv") || env.KUBERNETES_SERVICE_HOST) return "docker";
  return "host";
}

export function serverPlatformKey(platform = process.platform, arch = process.arch): string {
  const p = platform === "win32" ? "windows" : platform;
  const a = arch === "x64" ? "x64" : arch === "arm64" ? "arm64" : arch;
  return `${p}-${a}`;
}

export function serverAssetName(platform = process.platform, arch = process.arch): string {
  return `detexam-server-${serverPlatformKey(platform, arch)}.tar.gz`;
}

export function parseSha256Sums(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^([0-9a-f]{64})\s+\*?(.+)$/i);
    if (m) out[path.basename(m[2].trim())] = m[1].toLowerCase();
  }
  return out;
}

export function sha256Hex(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function atomicSwitchSymlink(linkPath: string, targetAbsPath: string): void {
  const parent = path.dirname(linkPath);
  fs.mkdirSync(parent, { recursive: true });
  const tmpLink = path.join(parent, `.current.tmp-${process.pid}-${Date.now()}`);
  try {
    const target = path.relative(parent, targetAbsPath);
    fs.symlinkSync(target, tmpLink, "dir");
    fs.renameSync(tmpLink, linkPath);
  } finally {
    try { if (fs.existsSync(tmpLink)) fs.rmSync(tmpLink, { force: true }); } catch { /* ignore */ }
  }
}

/**
 * Managed layout: <deployRoot>/releases/<version>/ + <deployRoot>/current -> releases/<version>
 * Returns deployRoot only when current symlink resolves to a real release directory.
 */
export function resolveManagedDeployRoot(entryDir: string): { deployRoot: string; currentDir: string; releasesDir: string } | null {
  let dir = path.resolve(entryDir);
  for (let depth = 0; depth < 6; depth++) {
    const releasesDir = path.join(dir, "releases");
    const currentLink = path.join(dir, "current");
    if (fs.existsSync(releasesDir) && fs.existsSync(currentLink)) {
      try {
        const currentReal = fs.realpathSync(currentLink);
        const rel = path.relative(fs.realpathSync(releasesDir), currentReal);
        if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
          return { deployRoot: dir, currentDir: currentReal, releasesDir: fs.realpathSync(releasesDir) };
        }
      } catch { /* ignore broken symlink */ }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function compareBuiltIds(a: string, b: string): boolean {
  return a !== b;
}
