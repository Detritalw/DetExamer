import { useEffect, useState } from "react";
import { type User } from "../api";
import {
  type UpdateSnapshot,
  getUpdateSnapshot,
  subscribeUpdates,
  checkAllUpdates,
  restartNow,
  openExternalUrl,
  applyServerUpdate,
  setServerAutoUpdate,
  setAutoRestart,
  startServerProgressPolling,
  applyWebRefresh,
} from "./updateStore";

export function UpdatesPanel({ user, currentVersion }: { user: User; currentVersion?: string }) {
  const versionProp = currentVersion;
  const [snap, setSnap] = useState<UpdateSnapshot>(getUpdateSnapshot);
  const [tip, setTip] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const isAdmin = user.role === "owner" || user.role === "admin";

  useEffect(() => subscribeUpdates(setSnap), []);

  useEffect(() => {
    void checkAllUpdates(false);
  }, []);

  const doCheck = async () => {
    setBusy(true);
    setTip(null);
    try {
      await checkAllUpdates(true);
      setTip("检查完成（当前仓库尚无正式 Release 时显示为尚未发布正式版）。");
    } finally {
      setBusy(false);
    }
  };

  const srv = snap.serverStatus;
  const desktopMode = snap.isDesktop || srv?.runtime === "desktop";

  return (
    <div className="stack">
      <section className="card">
        <div className="row between" style={{ marginBottom: 12 }}>
          <div>
            <h3 style={{ margin: 0 }}>版本与更新</h3>
            <p className="small muted" style={{ margin: "4px 0 0" }}>更新通道：GitHub 正式 Release（稳定版）</p>
          </div>
          <button className="btn primary" disabled={busy} onClick={doCheck}>
            {busy || snap.state === "checking" ? "正在检查…" : "立即检查更新"}
          </button>
        </div>

        {tip && <div className="notice ok" style={{ marginBottom: 12 }}>{tip}</div>}
        {snap.error && <div className="notice err" style={{ marginBottom: 12 }}>更新检查异常：{snap.error}</div>}

        <div className="update-kv">
          <div className="muted">运行形态</div>
          <div>
            {desktopMode
              ? `桌面客户端（${snap.desktopEnv?.os ?? "desktop"}${snap.desktopEnv?.isAppImage ? " · AppImage" : ""}）`
              : srv?.runtime === "docker" ? "Docker 容器部署" : srv?.runtime === "host" ? "自建服务器（主机部署）" : "Web / 移动端浏览器"}
          </div>
          <div className="muted">当前版本</div>
          <div>{desktopMode ? snap.desktopEnv?.appVersion ?? snap.currentVersion ?? "-" : srv?.currentVersion ?? versionProp ?? "-"}</div>
          <div className="muted">最新正式版</div>
          <div>
            {snap.latestVersion ?? srv?.latestVersion ?? (srv && !srv.error ? "尚未发布正式版" : "尚未获取")}
            {srv?.updateAvailable ? " · 有可用更新" : srv?.latestVersion ? " · 已是最新" : ""}
          </div>
          <div className="muted">上次检查时间</div>
          <div>{snap.lastCheckedAt ? new Date(snap.lastCheckedAt).toLocaleString("zh-CN") : srv?.checkedAt ? new Date(srv.checkedAt).toLocaleString("zh-CN") : "尚未检查"}</div>
        </div>
      </section>

      {desktopMode && (
        <section className="card">
          <h3 style={{ marginTop: 0 }}>桌面客户端更新</h3>
          {snap.desktopEnv?.canAutoInstall ? (
            <>
              <p className="small muted">Windows NSIS 与 Linux AppImage 支持后台静默下载与自动重启安装。</p>
              <label className="row between" style={{ padding: "8px 0", cursor: "pointer" }}>
                <span>空闲时自动重启安装已下载的新版本</span>
                <input type="checkbox" checked={snap.autoRestart} onChange={(e) => setAutoRestart(e.target.checked)} />
              </label>
              {(snap.state === "ready-restart" || snap.state === "waiting-idle") && (
                <div className="row between" style={{ marginTop: 12, padding: 10, background: "var(--field)", borderRadius: 10 }}>
                  <span>{snap.message ?? "新版本已下载完成"}</span>
                  <button className="btn primary" onClick={restartNow}>立即重启</button>
                </div>
              )}
            </>
          ) : (
            <p className="small muted">
              当前平台安装包不支持直接替换（macOS 未配置 Apple 开发者证书签名、或 Linux `.deb` 包）。
              检测到新版本时会弹出提醒，并跳转 GitHub Release 页面下载安装。
            </p>
          )}
          {snap.downloadUrl && (snap.state === "available-manual" || srv?.updateAvailable) && (
            <div style={{ marginTop: 12 }}>
              <button className="btn primary" onClick={() => void openExternalUrl(snap.downloadUrl!)}>前往 GitHub 下载新版</button>
            </div>
          )}
        </section>
      )}

      <section className="card">
        <h3 style={{ marginTop: 0 }}>Web / 前端版本</h3>
        <p className="small muted">前端页面每 2 分钟及切回窗口时自动检测新版本；发现新版本后会提示刷新，避免旧缓存停留在过期页面。</p>
        {snap.webBuildPending && (
          <button className="btn primary" onClick={() => void applyWebRefresh()}>立即刷新到新版本</button>
        )}
      </section>

      {!desktopMode && srv && (
        <section className="card">
          <h3 style={{ marginTop: 0 }}>服务端自更新</h3>
          {srv.runtime === "docker" && (
            <>
              <p className="small muted">当前运行在 Docker 容器内。推荐启用 compose 的 Watchtower profile 自动拉取 GHCR 镜像更新；也可手动执行：</p>
              <pre style={{ padding: 10, background: "var(--field)", borderRadius: 8, overflowX: "auto", fontSize: 12 }}>{srv.manualCommand}</pre>
            </>
          )}
          {srv.runtime === "host" && (
            <>
              <div className="row between" style={{ marginBottom: 10 }}>
                <span className="muted">部署方式</span>
                <span>{srv.installKind === "managed-symlink" ? "托管目录（支持原子切换自更新）" : "源码目录（使用更新命令）"}</span>
              </div>
              {isAdmin && srv.installKind === "managed-symlink" && (
                <label className="row between" style={{ padding: "8px 0", cursor: "pointer" }}>
                  <span>后台自动更新服务端（空闲时下载并自动重启）</span>
                  <input
                    type="checkbox"
                    checked={Boolean(srv.autoUpdateEnabled)}
                    onChange={async (e) => {
                      try {
                        await setServerAutoUpdate(e.target.checked);
                        setTip(e.target.checked ? "已开启服务端自动更新。" : "已关闭服务端自动更新。");
                      } catch (err) {
                        setTip(err instanceof Error ? err.message : "保存失败");
                      }
                    }}
                  />
                </label>
              )}
              {srv.manualCommand && (
                <div style={{ marginTop: 8 }}>
                  <div className="small muted" style={{ marginBottom: 4 }}>手动更新 / 命令行更新命令：</div>
                  <pre style={{ padding: 10, background: "var(--field)", borderRadius: 8, overflowX: "auto", fontSize: 12 }}>{srv.manualCommand}</pre>
                </div>
              )}
              {isAdmin && srv.updateAvailable && srv.installKind === "managed-symlink" && (
                <div style={{ marginTop: 12 }} className="row" >
                  <button className="btn primary" disabled={busy || ["downloading", "installing", "restarting"].includes(snap.serverProgress?.state ?? "")} onClick={async () => {
                    setBusy(true);
                    await applyServerUpdate(true);
                    startServerProgressPolling();
                    setBusy(false);
                  }}>立即更新服务端</button>
                </div>
              )}
              {!isAdmin && <p className="small muted" style={{ marginTop: 8 }}>服务端更新操作仅主账号或管理员可执行。</p>}
              {snap.serverProgress?.message && <div className="notice ok" style={{ marginTop: 12 }}>{snap.serverProgress.message}</div>}
            </>
          )}
        </section>
      )}
    </div>
  );
}
