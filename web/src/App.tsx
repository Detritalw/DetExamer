import { useCallback, useEffect, useRef, useState } from "react";
import { Navigate, Route, useNavigate } from "react-router-dom";
import { api, clearSessionToken, type StatusResponse, type User } from "./api";
import { useTheme } from "./theme";
import { AuthPage } from "./pages/Auth";
import { Shell } from "./components/Shell";
import { Wallpaper } from "./components/Wallpaper";
import { HomePage } from "./pages/Home";
import { LibraryPage } from "./pages/Library";
import { PaperEditor } from "./pages/PaperEditor";
import { PracticePage } from "./pages/Practice";
import { MistakesPage } from "./pages/Mistakes";
import { AnalysisPage } from "./pages/Analysis";
import { NotificationsPage } from "./pages/Notifications";
import { SettingsPage } from "./pages/Settings";
import { AgentPage } from "./pages/Agent";
import { MorePage } from "./pages/More";
import { EssaysPage, EssayCreatePage } from "./pages/Essays";
import { EssayDetailPage } from "./pages/EssayDetail";
import { ConfirmProvider } from "./components/ui";
import { RouteTransition } from "./components/RouteTransition";
import { BloraPageLoader } from "./components/BloraLoader";
import { startLiquidLens } from "./liquid";
import { useLowPowerMode } from "./perf";
import { UpdateManager } from "./update/UpdateManager";

export default function App() {
  const theme = useTheme();
  const lowPower = useLowPowerMode();
  useEffect(() => {
    if (lowPower) return;
    return startLiquidLens();
  }, [lowPower]);
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const statusRef = useRef<StatusResponse | null>(null);
  statusRef.current = status;

  const refresh = useCallback(async () => {
    try {
      const s = await api<StatusResponse>("/api/status");
      setStatus(s);
      setLoadError(null);
      if (!s.user) clearSessionToken();
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "无法连接后端");
    }
  }, []);

  const handleLogout = useCallback(async () => {
    try {
      await api("/api/auth/logout", { method: "POST" });
    } catch {
      // 即使网络异常也清理本地令牌
    } finally {
      clearSessionToken();
    }
    await refresh();
  }, [refresh]);

  useEffect(() => {
    refresh();
    // CrewRouter connection state can change in the background (token refresh,
    // reconnect, another tab). Re-check periodically and when the tab regains
    // focus so the UI does not stay on a stale "未连接" banner.
    const timer = window.setInterval(() => {
      if (statusRef.current?.user) void refresh();
    }, 60_000);
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [refresh]);

  if (loadError) {
    return (
      <div className="auth-wrap">
        <Wallpaper />
        <div className="auth-card">
          <h1>无法连接 DetExam 服务</h1>
          <p className="sub">{loadError}</p>
          <button className="btn primary" onClick={refresh}>重试</button>
        </div>
      </div>
    );
  }
  if (!status) return <div className="auth-wrap"><Wallpaper /><div className="blora-loader-card"><BloraPageLoader text="正在连接 DetExam…" /></div></div>;

  if (!status.user) {
    return (
      <AuthPage status={status} onAuthed={refresh} />
    );
  }

  return (
    <ConfirmProvider>
      <UpdateManager />
      <Shell
        user={status.user}
        crewrouter={status.crewrouter}
        onLogout={handleLogout}
        theme={theme}
        onRefresh={refresh}
      >
        <RouteTransition>
          <Route path="/" element={<HomePage user={status.user} crewrouter={status.crewrouter} />} />
          <Route path="/library" element={<LibraryPage />} />
          <Route path="/library/:id" element={<PaperEditor />} />
          <Route path="/practice" element={<PracticePage />} />
          <Route path="/mistakes" element={<MistakesPage />} />
          <Route path="/essays" element={<EssaysPage />} />
          <Route path="/essays/new" element={<EssayCreatePage />} />
          <Route path="/essays/:sessionId" element={<EssayDetailPage />} />
          <Route path="/analysis" element={<AnalysisPage />} />
          <Route path="/notifications" element={<NotificationsPage />} />
          <Route path="/agent" element={<AgentPage />} />
          <Route path="/settings" element={<SettingsPage user={status.user} onRefresh={refresh} theme={theme} />} />
          <Route path="/more" element={<MorePage user={status.user} crewrouter={status.crewrouter} onLogout={handleLogout} />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </RouteTransition>
      </Shell>
    </ConfirmProvider>
  );
}
