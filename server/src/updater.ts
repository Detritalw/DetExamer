import fs from "node:fs";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DB } from "./db.js";
import { getSetting, setSetting } from "./db.js";
import { requireUser } from "./auth.js";
import type { AppConfig } from "./config.js";
import {
  detectRuntimeEnvironment,
  isNewerVersion,
  normalizeVersion,
  parseSha256Sums,
  resolveManagedDeployRoot,
  serverAssetName,
  sha256Hex,
  atomicSwitchSymlink,
} from "./update-core.js";

const REPO = "Detritalw/DetExamer";
const GITHUB_LATEST_URL = `https://api.github.com/repos/${REPO}/releases/latest`;
const CACHE_TTL_MS = 15 * 60 * 1000;
const AUTO_CHECK_INTERVAL_MS = 30 * 60 * 1000;

interface ReleaseInfo {
  version: string;
  tagName: string;
  name: string;
  body: string;
  htmlUrl: string;
  publishedAt: string | null;
  assets: Array<{ name: string; browser_download_url: string; size: number }>;
}

interface ReleaseCache {
  etag: string | null;
  release: ReleaseInfo | null;
  checkedAt: number;
}

let releaseCache: ReleaseCache | null = null;
let inflightFetch: Promise<ReleaseInfo | null> | null = null;

export interface ServerUpdateProgress {
  state: "idle" | "checking" | "downloading" | "verifying" | "installing" | "restarting" | "ready" | "error";
  targetVersion?: string | null;
  downloadedBytes?: number;
  totalBytes?: number;
  percent?: number;
  message?: string | null;
  updatedAt?: string;
}

let progress: ServerUpdateProgress = { state: "idle" };
let autoApplyInFlight = false;

function readCurrentVersion(): string {
  const candidates = [
    process.env.DETEXAM_ROOT ? path.join(process.env.DETEXAM_ROOT, "package.json") : "",
    path.resolve(import.meta.dirname, "..", "..", "package.json"),
    path.resolve(import.meta.dirname, "..", "package.json"),
    path.resolve(process.cwd(), "package.json"),
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      if (fs.existsSync(file)) {
        const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
        if (pkg.name === "detexam" || pkg.version) return normalizeVersion(pkg.version);
      }
    } catch { /* try next */ }
  }
  return "0.1.0";
}

function buildInfo(): { version: string; buildId: string } {
  const version = readCurrentVersion();
  const candidates = [
    process.env.DETEXAM_ROOT ? path.join(process.env.DETEXAM_ROOT, "web", "dist", "version.json") : "",
    path.resolve(import.meta.dirname, "..", "..", "web", "dist", "version.json"),
    path.resolve(import.meta.dirname, "..", "dist", "version.json"),
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      if (fs.existsSync(file)) {
        const data = JSON.parse(fs.readFileSync(file, "utf8"));
        if (data?.buildId) return { version, buildId: String(data.buildId) };
      }
    } catch { /* ignore */ }
  }
  return { version, buildId: version };
}

async function fetchLatestRelease(force = false): Promise<ReleaseInfo | null> {
  const now = Date.now();
  if (!force && releaseCache && now - releaseCache.checkedAt < CACHE_TTL_MS) return releaseCache.release;
  if (inflightFetch) return inflightFetch;

  inflightFetch = (async () => {
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "DetExam-Updater",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (process.env.GITHUB_TOKEN || process.env.GH_TOKEN) {
      headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN || process.env.GH_TOKEN}`;
    }
    if (!force && releaseCache?.etag) headers["If-None-Match"] = releaseCache.etag;

    try {
      const res = await fetch(GITHUB_LATEST_URL, { headers, signal: AbortSignal.timeout(20_000) });
      if (res.status === 304 && releaseCache) {
        releaseCache.checkedAt = Date.now();
        return releaseCache.release;
      }
      if (res.status === 404) {
        // GitHub returns 404 on /releases/latest when a repo has only drafts/prereleases or zero releases.
        const listRes = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=15`, { headers, signal: AbortSignal.timeout(20_000) });
        if (!listRes.ok) {
          const text = await listRes.text().catch(() => "");
          throw new Error(`GitHub API 返回 ${listRes.status}${text ? `：${text.slice(0, 160)}` : ""}`);
        }
        const list = (await listRes.json()) as Array<Record<string, unknown>>;
        const stable = list.find((r) => !r.draft && !r.prerelease);
        if (!stable) {
          releaseCache = { etag: null, release: null, checkedAt: Date.now() };
          return null;
        }
        const tagName = String(stable.tag_name ?? "");
        const release: ReleaseInfo = {
          version: normalizeVersion(tagName),
          tagName,
          name: String(stable.name || tagName),
          body: String(stable.body || ""),
          htmlUrl: String(stable.html_url || `https://github.com/${REPO}/releases/latest`),
          publishedAt: (stable.published_at as string) ?? null,
          assets: Array.isArray(stable.assets)
            ? (stable.assets as Array<Record<string, unknown>>).map((a) => ({
                name: String(a.name ?? ""),
                browser_download_url: String(a.browser_download_url ?? ""),
                size: Number(a.size ?? 0),
              }))
            : [],
        };
        releaseCache = { etag: listRes.headers.get("etag"), release, checkedAt: Date.now() };
        return release;
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`GitHub API 返回 ${res.status}${text ? `：${text.slice(0, 160)}` : ""}`);
      }
      const data = (await res.json()) as Record<string, unknown>;
      const tagName = String(data.tag_name ?? "");
      const version = normalizeVersion(tagName);
      const release: ReleaseInfo = {
        version,
        tagName,
        name: String(data.name || tagName),
        body: String(data.body || ""),
        htmlUrl: String(data.html_url || `https://github.com/${REPO}/releases/latest`),
        publishedAt: (data.published_at as string) ?? null,
        assets: Array.isArray(data.assets)
          ? (data.assets as Array<Record<string, unknown>>).map((a) => ({
              name: String(a.name ?? ""),
              browser_download_url: String(a.browser_download_url ?? ""),
              size: Number(a.size ?? 0),
            }))
          : [],
      };
      releaseCache = { etag: res.headers.get("etag"), release, checkedAt: Date.now() };
      return release;
    } finally {
      inflightFetch = null;
    }
  })();

  return inflightFetch;
}

function setProgress(patch: Partial<ServerUpdateProgress>) {
  progress = { ...progress, ...patch, updatedAt: new Date().toISOString() };
}

function countActiveTasks(db: DB): { activeJobs: number; activeReviews: number; activeImports: number; total: number } {
  const safeCount = (sql: string) => {
    try { return (db.prepare(sql).get() as { n: number }).n; } catch { return 0; }
  };
  const activeJobs = safeCount("SELECT COUNT(*) AS n FROM import_jobs WHERE status IN ('queued', 'running')");
  const activeReviews = safeCount("SELECT COUNT(*) AS n FROM essay_reviews WHERE status IN ('reviewing', 'transcribing')");
  const activeImports = safeCount("SELECT COUNT(*) AS n FROM import_batches WHERE status IN ('uploading', 'assessing')");
  return { activeJobs, activeReviews, activeImports, total: activeJobs + activeReviews + activeImports };
}

function isAdmin(user: { role: string } | null): boolean {
  return Boolean(user && (user.role === "owner" || user.role === "admin"));
}

async function downloadToFile(url: string, dest: string, onBytes?: (downloaded: number, total: number) => void): Promise<void> {
  const headers: Record<string, string> = { "User-Agent": "DetExam-Updater" };
  if (process.env.GITHUB_TOKEN || process.env.GH_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN || process.env.GH_TOKEN}`;
  }
  const res = await fetch(url, { headers, redirect: "follow", signal: AbortSignal.timeout(15 * 60_000) });
  if (!res.ok || !res.body) throw new Error(`下载更新包失败：HTTP ${res.status}`);
  const total = Number(res.headers.get("content-length") ?? 0);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  let downloaded = 0;
  const stream = Readable.fromWeb(res.body as import("node:stream/web").ReadableStream);
  const counter = new (await import("node:stream")).Transform({
    transform(chunk: Buffer, _enc, cb) {
      downloaded += chunk.length;
      onBytes?.(downloaded, total);
      cb(null, chunk);
    },
  });
  await pipeline(stream, counter, fs.createWriteStream(dest));
}

function extractTarGz(archive: string, destDir: string): void {
  fs.mkdirSync(destDir, { recursive: true });
  // On Windows bsdtar (System32/tar.exe) handles tar.gz; fallback to bundled git tar if PATH resolves oddly.
  const tarCandidates = process.platform === "win32"
    ? [path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe"), "tar"]
    : ["tar"];
  let lastErr: unknown = null;
  for (const bin of tarCandidates) {
    try {
      execFileSync(bin, ["-xzf", archive, "-C", destDir], { stdio: "pipe", timeout: 180_000 });
      return;
    } catch (err) { lastErr = err; }
  }
  throw lastErr instanceof Error ? lastErr : new Error("解压更新包失败");
}

export function registerUpdaterRoutes(
  app: FastifyInstance,
  opts: { db: DB; config: AppConfig; closeServer: () => Promise<void> },
) {
  const { db, config, closeServer } = opts;
  const env = detectRuntimeEnvironment();

  const computeStatus = async (force = false) => {
    const current = buildInfo();
    const release = await fetchLatestRelease(force);
    const latestVersion = release?.version ?? null;
    const updateAvailable = Boolean(latestVersion && isNewerVersion(latestVersion, current.version));
    const assetName = serverAssetName();
    const asset = release?.assets.find((a) => a.name === assetName) ?? null;
    const sumsAsset = release?.assets.find((a) => a.name === "SHA256SUMS.txt") ?? null;
    const managed = resolveManagedDeployRoot(import.meta.dirname) ?? resolveManagedDeployRoot(process.cwd());
    const autoUpdate = getSetting<boolean>(db, "server_auto_update", false);
    return {
      runtime: env,
      currentVersion: current.version,
      currentBuildId: current.buildId,
      latestVersion,
      latestTag: release?.tagName ?? null,
      updateAvailable,
      releaseNotes: release?.body ?? "",
      releaseUrl: release?.htmlUrl ?? `https://github.com/${REPO}/releases/latest`,
      publishedAt: release?.publishedAt ?? null,
      checkedAt: releaseCache ? new Date(releaseCache.checkedAt).toISOString() : null,
      channel: "stable",
      serverAssetName: assetName,
      serverAssetAvailable: Boolean(asset),
      sha256SumsUrl: sumsAsset?.browser_download_url ?? null,
      downloadUrl: asset?.browser_download_url ?? null,
      installKind: env === "docker" ? "docker-image" : env === "desktop" ? "desktop-bundle" : managed ? "managed-symlink" : "source-tree",
      managedDeployRoot: managed?.deployRoot ?? null,
      canSelfUpdate: env === "host" && Boolean(managed) && Boolean(asset),
      autoUpdateEnabled: env === "host" && autoUpdate,
      manualCommand: env === "docker"
        ? "docker compose pull detexam && docker compose up -d detexam"
        : managed
          ? `curl -fsSL https://github.com/${REPO}/releases/latest/download/scripts/update-server.sh | bash`
          : `git pull --ff-only && npm ci && npm run build`,
      dockerImage: `ghcr.io/${REPO.toLowerCase()}`,
      progress,
      activity: countActiveTasks(db),
    };
  };

  app.get("/api/update/status", async (req, reply) => {
    const user = requireUser(db, req);
    if (!user) return reply.code(401).send({ error: "login required" });
    try {
      return await computeStatus(req.url.includes("force=1"));
    } catch (err) {
      const current = buildInfo();
      return {
        runtime: env,
        currentVersion: current.version,
        currentBuildId: current.buildId,
        latestVersion: null,
        updateAvailable: false,
        checkedAt: null,
        progress,
        activity: countActiveTasks(db),
        autoUpdateEnabled: getSetting<boolean>(db, "server_auto_update", false),
        installKind: env === "docker" ? "docker-image" : env === "desktop" ? "desktop-bundle" : "source-tree",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  app.get("/api/update/activity", async () => countActiveTasks(db));

  app.post("/api/update/server/settings", async (req, reply) => {
    const user = requireUser(db, req);
    if (!isAdmin(user)) return reply.code(403).send({ error: "仅主账号或管理员可修改自动更新设置" });
    const body = (req.body ?? {}) as { autoUpdate?: boolean };
    setSetting(db, "server_auto_update", Boolean(body.autoUpdate));
    return { autoUpdateEnabled: getSetting<boolean>(db, "server_auto_update", false) };
  });

  app.post("/api/update/server/apply", async (req, reply) => {
    const user = requireUser(db, req);
    if (!isAdmin(user)) return reply.code(403).send({ error: "仅主账号或管理员可执行服务端更新" });
    const body = (req.body ?? {}) as { restart?: boolean; force?: boolean };
    if (env !== "host") {
      return reply.code(409).send({
        error: env === "docker"
          ? "Docker 部署请拉取新镜像重建容器，容器内不支持文件级自更新"
          : "桌面端内置服务端请通过桌面客户端整体升级",
      });
    }
    const managed = resolveManagedDeployRoot(import.meta.dirname) ?? resolveManagedDeployRoot(process.cwd());
    if (!managed) {
      return reply.code(409).send({
        error: "当前为源码目录运行，不直接覆盖源文件。请执行手动更新命令，或迁移到 releases/current 托管目录结构。",
        code: "unmanaged_source",
      });
    }
    if (progress.state === "downloading" || progress.state === "installing" || progress.state === "restarting") {
      return reply.code(409).send({ error: "已有更新任务正在进行中" });
    }

    const restartAfter = body.restart !== false;
    void runHostUpdate(managed, restartAfter, closeServer, config, db);
    return reply.code(202).send({ ok: true, progress });
  });

  // Background periodic check: auto-check for updates and pre-download for managed installs.
  const timer = setInterval(() => {
    void (async () => {
      try {
        const release = await fetchLatestRelease(false);
        if (!release) return;
        const cur = buildInfo().version;
        if (isNewerVersion(release.version, cur) && env === "host" && getSetting<boolean>(db, "server_auto_update", false) && !autoApplyInFlight) {
          const managed = resolveManagedDeployRoot(import.meta.dirname) ?? resolveManagedDeployRoot(process.cwd());
          const idle = countActiveTasks(db).total === 0;
          if (managed && idle && !["downloading", "installing", "restarting"].includes(progress.state)) {
            autoApplyInFlight = true;
            await runHostUpdate(managed, true, closeServer, config, db);
            autoApplyInFlight = false;
          }
        }
      } catch (err) {
        app.log.warn({ err }, "background update check failed");
      }
    })();
  }, AUTO_CHECK_INTERVAL_MS);
  timer.unref?.();
  app.addHook("onClose", async () => { clearInterval(timer); });
}

async function runHostUpdate(
  managed: { deployRoot: string; currentDir: string; releasesDir: string },
  restartAfter: boolean,
  closeServer: () => Promise<void>,
  config: AppConfig,
  db: DB,
): Promise<void> {
  try {
    setProgress({ state: "checking", message: "正在获取最新 Release 信息…", percent: 0 });
    const release = await fetchLatestRelease(true);
    if (!release) throw new Error("未找到正式发布的 GitHub Release");
    if (!isNewerVersion(release.version, buildInfo().version)) {
      setProgress({ state: "idle", message: "当前已是最新版本", percent: 100 });
      return;
    }
    const assetName = serverAssetName();
    const asset = release.assets.find((a) => a.name === assetName);
    if (!asset) throw new Error(`最新 Release 尚未提供当前平台的服务端包：${assetName}`);

    const updatesDir = path.join(config.dataDir, "updates");
    fs.mkdirSync(updatesDir, { recursive: true });
    const archivePath = path.join(updatesDir, `${assetName}.${release.version}`);
    setProgress({ state: "downloading", targetVersion: release.version, message: `正在下载服务端包 ${assetName}…`, downloadedBytes: 0, totalBytes: asset.size, percent: 0 });
    await downloadToFile(asset.browser_download_url, archivePath, (downloaded, total) => {
      setProgress({ downloadedBytes: downloaded, totalBytes: total, percent: total > 0 ? Math.round((downloaded / total) * 100) : undefined });
    });

    setProgress({ state: "verifying", message: "正在校验 SHA-256 完整性…", percent: 100 });
    const sumsAsset = release.assets.find((a) => a.name === "SHA256SUMS.txt");
    if (!sumsAsset) throw new Error("Release 缺少 SHA256SUMS.txt 校验清单");
    const sumsBuf = await fetchAssetBuffer(sumsAsset.browser_download_url);
    const expected = parseSha256Sums(sumsBuf.toString("utf8"))[assetName];
    if (!expected) throw new Error(`SHA256SUMS.txt 中未找到 ${assetName}`);
    const actual = sha256Hex(fs.readFileSync(archivePath));
    if (actual !== expected) throw new Error(`SHA-256 校验失败（期望 ${expected.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…）`);

    setProgress({ state: "installing", message: "正在解压并原子切换版本目录…" });
    const releaseDir = path.join(managed.releasesDir, release.version);
    const stagingDir = path.join(managed.releasesDir, `.staging-${release.version}-${Date.now()}`);
    fs.rmSync(stagingDir, { recursive: true, force: true });
    extractTarGz(archivePath, stagingDir);
    if (!fs.existsSync(path.join(stagingDir, "start.mjs"))) {
      fs.rmSync(stagingDir, { recursive: true, force: true });
      throw new Error("更新包结构不完整（缺少 start.mjs）");
    }
    // Preserve or link shared .env if present in current release
    fs.rmSync(releaseDir, { recursive: true, force: true });
    fs.renameSync(stagingDir, releaseDir);
    atomicSwitchSymlink(path.join(managed.deployRoot, "current"), releaseDir);

    try { fs.rmSync(archivePath, { force: true }); } catch { /* ignore */ }

    if (restartAfter) {
      setProgress({ state: "restarting", message: "更新完成，正在重启服务…" });
      const supervised = Boolean(process.env.INVOCATION_ID || process.env.PM2_HOME);
      if (!supervised) {
        // Unsupervised bare `node start.mjs`: spawn the new release detached after port release.
        const entry = path.join(managed.deployRoot, "current", "start.mjs");
        setTimeout(() => {
          const child = spawn(process.execPath, [entry], {
            cwd: managed.deployRoot,
            env: { ...process.env, DETEXAM_ROOT: path.join(managed.deployRoot, "current") },
            detached: true,
            stdio: "ignore",
          });
          child.unref();
          process.exit(0);
        }, 2000).unref();
        await closeServer();
      } else {
        // systemd (Restart=always) / pm2 resolves ExecStart through current symlink on restart.
        await closeServer();
        process.exit(0);
      }
    } else {
      setProgress({ state: "ready", message: `版本 ${release.version} 已就绪，重启服务后生效` });
    }
  } catch (err) {
    setProgress({ state: "error", message: err instanceof Error ? err.message : String(err) });
  }
  void db;
}

async function fetchAssetBuffer(url: string): Promise<Buffer> {
  const headers: Record<string, string> = { "User-Agent": "DetExam-Updater" };
  if (process.env.GITHUB_TOKEN || process.env.GH_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN || process.env.GH_TOKEN}`;
  }
  const res = await fetch(url, { headers, redirect: "follow", signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`下载校验清单失败：HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}
