import { api, safeLocalGet, safeLocalSet, withBasePath } from "../api";

export type UpdateState =
  | "idle"
  | "checking"
  | "available-manual"
  | "downloading"
  | "ready-restart"
  | "waiting-idle"
  | "web-new"
  | "server-updating"
  | "error";

export interface DesktopUpdateEnv {
  os: string;
  isAppImage: boolean;
  canAutoInstall: boolean;
  appVersion: string;
}

export interface UpdateSnapshot {
  isDesktop: boolean;
  desktopEnv: DesktopUpdateEnv | null;
  state: UpdateState;
  currentVersion: string | null;
  latestVersion: string | null;
  progress: number | null;
  releaseNotes: string;
  downloadUrl: string | null;
  message: string | null;
  error: string | null;
  lastCheckedAt: string | null;
  autoRestart: boolean;
  webBuildPending: string | null;
  restartCountdown: number | null;
  serverStatus: ServerUpdateStatus | null;
  serverProgress: { state: string; percent?: number; message?: string | null } | null;
}

export interface ServerUpdateStatus {
  runtime: "desktop" | "docker" | "host";
  currentVersion: string;
  currentBuildId: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseNotes?: string;
  releaseUrl?: string;
  checkedAt?: string | null;
  error?: string;
  canSelfUpdate?: boolean;
  installKind?: string;
  manualCommand?: string;
  autoUpdateEnabled?: boolean;
  progress?: { state: string; percent?: number; message?: string | null };
  activity?: { total: number };
}

type Listener = (s: UpdateSnapshot) => void;

const LS_AUTO_RESTART = "detexam_auto_restart_enabled";
const LS_DISMISSED_WEB = "detexam_dismissed_web_build";

let snapshot: UpdateSnapshot = {
  isDesktop: false,
  desktopEnv: null,
  state: "idle",
  currentVersion: null,
  latestVersion: null,
  progress: null,
  releaseNotes: "",
  downloadUrl: "https://github.com/Detritalw/DetExamer/releases/latest",
  message: null,
  error: null,
  lastCheckedAt: null,
  autoRestart: safeLocalGet(LS_AUTO_RESTART) !== "0",
  webBuildPending: null,
  restartCountdown: null,
  serverStatus: null,
  serverProgress: null,
};

const listeners = new Set<Listener>();
declare const __DETEXAM_BUILD_ID__: string | undefined;

const loadedBuildId: string | null = typeof __DETEXAM_BUILD_ID__ === "string" ? __DETEXAM_BUILD_ID__ : null;
let started = false;
// Baseline is the build ID compiled into the loaded bundle, not the first poll response.
let webBuildId: string | null = loadedBuildId;
let lastUserActivity = Date.now();
let pendingUpdate: { downloadAndInstall: (onEvent?: (e: { event: string; data: Record<string, number> }) => void) => Promise<void>; close?: () => Promise<void> } | null = null;
let pollingServerTimer: ReturnType<typeof setInterval> | null = null;
let checking = false;

function emit() {
  for (const l of listeners) l({ ...snapshot });
}

function patch(part: Partial<UpdateSnapshot>) {
  snapshot = { ...snapshot, ...part };
  emit();
}

export function getUpdateSnapshot(): UpdateSnapshot {
  return snapshot;
}

export function subscribeUpdates(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setAutoRestart(enabled: boolean) {
  safeLocalSet(LS_AUTO_RESTART, enabled ? "1" : "0");
  patch({ autoRestart: enabled });
  if (enabled && snapshot.state === "ready-restart") scheduleIdleRestart(0);
}

async function isTauriRuntime(): Promise<boolean> {
  if (typeof window === "undefined") return false;
  if ("__TAURI_INTERNALS__" in window) return true;
  try {
    // Desktop shell navigates to local server origin; User-Agent contains Tauri or WebKitGTK custom
    const ua = navigator.userAgent || "";
    return /Tauri|DetExamDesktop/i.test(ua);
  } catch {
    return false;
  }
}

export async function invokeDesktop<T>(cmd: string): Promise<T> {
  const internals = (window as unknown as { __TAURI_INTERNALS__?: { invoke: (cmd: string) => Promise<unknown> } }).__TAURI_INTERNALS__;
  if (internals?.invoke) return internals.invoke(cmd) as Promise<T>;
  throw new Error("not tauri");
}

export async function openExternalUrl(url: string) {
  if (snapshot.isDesktop) {
    try {
      await invokeDesktopCmd("open_external_url", { url });
      return;
    } catch { /* window.open fallback */ }
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

async function invokeDesktopCmd<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
  const internals = (window as unknown as { __TAURI_INTERNALS__?: { invoke: (cmd: string, args?: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__;
  if (internals?.invoke) return internals.invoke(cmd, args) as Promise<T>;
  throw new Error("not tauri");
}

export function dismissWebUpdate() {
  if (snapshot.webBuildPending) safeLocalSet(LS_DISMISSED_WEB, snapshot.webBuildPending);
  patch({ webBuildPending: null, state: snapshot.state === "web-new" && !snapshot.isDesktop ? "idle" : snapshot.state });
}

export async function applyWebRefresh() {
  window.location.reload();
}

async function checkWebBuild() {
  try {
    const res = await fetch(withBasePath("/version.json"), { cache: "no-store" });
    if (!res.ok) return;
    if (!(res.headers.get("content-type") ?? "").includes("json")) return;
    const data = (await res.json()) as { buildId?: string; version?: string };
    if (!data.buildId) return;
    if (!webBuildId) {
      webBuildId = data.buildId;
      return;
    }
    if (data.buildId === webBuildId) {
      if (snapshot.webBuildPending) {
        patch({ webBuildPending: null, state: snapshot.state === "web-new" && !snapshot.isDesktop ? "idle" : snapshot.state });
      }
      return;
    }
    if (data.buildId === safeLocalGet(LS_DISMISSED_WEB)) return;
    if (data.buildId !== snapshot.webBuildPending) {
      patch({
        webBuildPending: data.buildId,
        latestVersion: data.version ?? snapshot.latestVersion,
        state: "web-new",
      });
    }
  } catch { /* network transient */ }
}

export async function refreshServerStatus(force = false): Promise<ServerUpdateStatus | null> {
  try {
    const s = await api<ServerUpdateStatus>(`/api/update/status${force ? "?force=1" : ""}`);
    const serverBusy = ["downloading", "verifying", "installing", "restarting"].includes(s.progress?.state ?? "");
    patch({
      serverStatus: s,
      serverProgress: s.progress ? { state: s.progress.state, percent: s.progress.percent, message: s.progress.message } : null,
      state: serverBusy ? "server-updating" : snapshot.state === "server-updating" ? "idle" : snapshot.state,
      message: serverBusy ? s.progress?.message ?? snapshot.message : snapshot.message,
      error: s.error ?? (serverBusy && s.progress?.state === "error" ? s.progress.message ?? null : null),
    });
    return s;
  } catch (err) {
    patch({ error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

export async function checkAllUpdates(force = true) {
  if (checking) return;
  checking = true;
  patch({ state: snapshot.state === "downloading" || snapshot.state === "ready-restart" ? snapshot.state : "checking", error: null, message: "正在检查更新…" });
  try {
    await refreshServerStatus(force);
    if (snapshot.isDesktop) {
      await checkDesktopUpdate(true);
    } else {
      await checkWebBuild();
      if (snapshot.state === "checking") patch({ state: "idle", message: null });
    }
    patch({ lastCheckedAt: new Date().toISOString() });
  } finally {
    checking = false;
  }
}

async function checkDesktopUpdate(manual = false) {
  try {
    const mod = await import("@tauri-apps/plugin-updater");
    const update = await mod.check();
    if (!update) {
      if (manual && snapshot.state === "checking") {
        patch({ state: "idle", message: "当前桌面端已是最新版本", latestVersion: snapshot.desktopEnv?.appVersion ?? null });
        setTimeout(() => {
          if (snapshot.state === "idle" && snapshot.message === "当前桌面端已是最新版本") patch({ message: null });
        }, 4000);
      }
      return;
    }
    const canAuto = snapshot.desktopEnv?.canAutoInstall ?? false;
    if (!canAuto) {
      const releaseUrl = `https://github.com/Detritalw/DetExamer/releases/latest`;
      patch({
        state: "available-manual",
        latestVersion: update.version,
        releaseNotes: update.body || "",
        downloadUrl: releaseUrl,
        message: snapshot.desktopEnv?.os === "macos"
          ? `发现新版本 ${update.version}。macOS 版本需前往 Release 下载安装。`
          : `发现新版本 ${update.version}。当前安装格式不支持自动替换，请下载新版安装包。`,
      });
      return;
    }

    pendingUpdate = update as unknown as NonNullable<typeof pendingUpdate>;
    let totalBytes = 0;
    let downloaded = 0;
    patch({ state: "downloading", latestVersion: update.version, progress: 0, message: `正在后台下载 v${update.version}…`, error: null });
    await update.downloadAndInstall((event: { event: string; data?: { contentLength?: number; chunkLength?: number } }) => {
      if (event.event === "Started") {
        totalBytes = event.data?.contentLength ?? 0;
        downloaded = 0;
      } else if (event.event === "Progress") {
        downloaded += event.data?.chunkLength ?? 0;
        const pct = totalBytes > 0 ? Math.round((downloaded / totalBytes) * 100) : null;
        patch({ progress: pct });
      } else if (event.event === "Finished") {
        patch({ progress: 100 });
      }
    });
    try { await update.close?.(); } catch { /* ignore */ }
    pendingUpdate = null;

    if (snapshot.autoRestart) {
      scheduleIdleRestart(0);
    } else {
      patch({ state: "ready-restart", message: `v${update.version} 已下载安装完成，重启后生效`, progress: 100 });
    }
  } catch (err) {
    // Plugin not available (e.g. browser dev with tauri UA) -> fallback to GitHub API via server status.
    if (manual || snapshot.serverStatus?.updateAvailable) {
      patch({
        state: snapshot.serverStatus?.updateAvailable ? "available-manual" : "idle",
        latestVersion: snapshot.serverStatus?.latestVersion ?? null,
        downloadUrl: snapshot.serverStatus?.releaseUrl ?? "https://github.com/Detritalw/DetExamer/releases/latest",
        message: snapshot.serverStatus?.updateAvailable ? `发现新版本 ${snapshot.serverStatus.latestVersion}，可前往 GitHub Release 下载。` : null,
        error: manual ? null : (err instanceof Error ? err.message : String(err)),
      });
    }
  }
}

async function restartDesktopNow() {
  try {
    const proc = await import("@tauri-apps/plugin-process");
    patch({ state: "ready-restart", message: "正在重启 DetExam…", restartCountdown: null });
    await proc.relaunch();
  } catch {
    window.location.reload();
  }
}

function scheduleIdleRestart(attempt: number) {
  if (!snapshot.autoRestart || snapshot.state === "idle") return;
  const idleMs = Date.now() - lastUserActivity;
  // Require 5 minutes of user inactivity and 0 background tasks, max wait 30 min.
  const userBusy = idleMs < 5 * 60 * 1000 && attempt < 36;
  if (userBusy || (snapshot.serverStatus?.activity?.total ?? 0) > 0 && attempt < 36) {
    if (snapshot.state !== "waiting-idle") {
      patch({ state: "waiting-idle", message: `v${snapshot.latestVersion} 已就绪，将在你离开操作后自动重启（最长等待 30 分钟）` });
    }
    setTimeout(() => scheduleIdleRestart(attempt + 1), 50_000);
    return;
  }
  // Give a short 10s visible countdown before restart.
  let remaining = 10;
  patch({ state: "ready-restart", restartCountdown: remaining, message: `将在 ${remaining} 秒后重启安装 v${snapshot.latestVersion}` });
  const tick = setInterval(() => {
    remaining -= 1;
    if (remaining <= 0) {
      clearInterval(tick);
      void restartDesktopNow();
    } else {
      patch({ restartCountdown: remaining, message: `将在 ${remaining} 秒后重启安装 v${snapshot.latestVersion}` });
    }
  }, 1000);
}

export function restartNow() {
  void restartDesktopNow();
}

export async function applyServerUpdate(restart = true) {
  patch({ state: "server-updating", message: "正在启动服务端自更新…", error: null });
  try {
    await api("/api/update/server/apply", { method: "POST", body: JSON.stringify({ restart }) });
    startServerProgressPolling();
  } catch (err) {
    patch({ state: "error", error: err instanceof Error ? err.message : String(err), message: null });
  }
}

export async function setServerAutoUpdate(enabled: boolean) {
  await api("/api/update/server/settings", { method: "POST", body: JSON.stringify({ autoUpdate: enabled }) });
  await refreshServerStatus(false);
}

export function startServerProgressPolling() {
  if (pollingServerTimer) return;
  pollingServerTimer = setInterval(async () => {
    const s = await refreshServerStatus(false);
    const st = s?.progress?.state;
    if (!st || !["downloading", "verifying", "installing", "restarting"].includes(st)) {
      if (pollingServerTimer) clearInterval(pollingServerTimer);
      pollingServerTimer = null;
      if (st === "ready") {
        patch({ message: s?.progress?.message ?? "服务端更新包已就绪", state: "idle" });
      }
    }
  }, 3000);
}

export function startUpdateService() {
  if (started || typeof window === "undefined") return;
  started = true;

  for (const evt of ["mousedown", "keydown", "touchstart", "pointermove"]) {
    window.addEventListener(evt, () => { lastUserActivity = Date.now(); }, { passive: true });
  }

  void isTauriRuntime().then(async (tauri) => {
    if (tauri) {
      try {
        const env = await invokeDesktopCmd<DesktopUpdateEnv>("desktop_update_env", {});
        patch({ isDesktop: true, desktopEnv: env, currentVersion: env.appVersion });
      } catch {
        patch({ isDesktop: true });
      }
      setTimeout(() => { void checkDesktopUpdate(false); }, 12_000);
      setInterval(() => { void checkDesktopUpdate(false); }, 30 * 60 * 1000);
    }
  });

  setTimeout(() => { void checkWebBuild(); }, 8000);
  setInterval(() => { void checkWebBuild(); }, 2 * 60 * 1000);

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void checkWebBuild();
  });
  window.addEventListener("focus", () => { void checkWebBuild(); });
}
