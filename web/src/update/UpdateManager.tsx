import { useEffect, useState } from "react";
import { getUpdateSnapshot, subscribeUpdates, startUpdateService, restartNow, applyWebRefresh, dismissWebUpdate, openExternalUrl } from "./updateStore";

export function UpdateManager() {
  const [snap, setSnap] = useState(getUpdateSnapshot);
  const [dismissedManualVersion, setDismissedManualVersion] = useState<string | null>(null);

  useEffect(() => {
    startUpdateService();
    return subscribeUpdates(setSnap);
  }, []);

  const showWeb = Boolean(snap.webBuildPending);
  const showDesktopManual = snap.state === "available-manual" && snap.latestVersion !== dismissedManualVersion;
  const showDesktopProgress = ["downloading", "ready-restart", "waiting-idle"].includes(snap.state);
  const showServerProgress = snap.state === "server-updating" && snap.serverProgress?.message;

  if (!showWeb && !showDesktopManual && !showDesktopProgress && !showServerProgress) return null;

  return (
    <div className="update-toast-stack" role="status" aria-live="polite">
      {showWeb && (
        <div className="update-toast card">
          <div className="update-toast-title">页面有新构建{snap.latestVersion ? `（v${snap.latestVersion}）` : ""}</div>
          <p className="sub">检测到网页资源已更新（版本号未变时仅为本地重新构建）；可立即刷新生效，未保存的作答请先提交。</p>
          <div className="row" style={{ gap: 8, marginTop: 8 }}>
            <button className="btn primary small" onClick={() => void applyWebRefresh()}>立即刷新</button>
            <button className="btn ghost small" onClick={dismissWebUpdate}>稍后</button>
          </div>
        </div>
      )}

      {showDesktopProgress && (
        <div className="update-toast card">
          <div className="update-toast-title">桌面端自动更新 · {snap.latestVersion ?? ""}</div>
          <p className="sub">{snap.message ?? "正在准备更新…"}</p>
          {snap.state === "downloading" && snap.progress !== null && (
            <div className="update-progress-bar"><div style={{ width: `${Math.min(100, snap.progress)}%` }} /></div>
          )}
          {(snap.state === "ready-restart" || snap.state === "waiting-idle") && (
            <div className="row" style={{ gap: 8, marginTop: 8 }}>
              <button className="btn primary small" onClick={restartNow}>立即重启</button>
            </div>
          )}
        </div>
      )}

      {showDesktopManual && (
        <div className="update-toast card">
          <div className="update-toast-title">发现新版本 {snap.latestVersion}</div>
          <p className="sub">{snap.message}</p>
          <div className="row" style={{ gap: 8, marginTop: 8 }}>
            <button className="btn primary small" onClick={() => snap.downloadUrl && void openExternalUrl(snap.downloadUrl)}>前往下载</button>
            <button className="btn ghost small" onClick={() => setDismissedManualVersion(snap.latestVersion)}>忽略</button>
          </div>
        </div>
      )}

      {showServerProgress && (
        <div className="update-toast card">
          <div className="update-toast-title">服务端更新</div>
          <p className="sub">{snap.serverProgress?.message}</p>
          {typeof snap.serverProgress?.percent === "number" && (
            <div className="update-progress-bar"><div style={{ width: `${snap.serverProgress.percent}%` }} /></div>
          )}
        </div>
      )}
    </div>
  );
}
