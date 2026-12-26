import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api";

interface WebStatus {
  ok: boolean;
  running: boolean;
  port: number;
  url: string;
  error: string | null;
}

export function AgentPage() {
  const [status, setStatus] = useState<WebStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [restarting, setRestarting] = useState(false);

  const load = useCallback(async () => {
    try {
      const s = await api<WebStatus>("/api/agent/web/status");
      setStatus(s);
      setLoadError(null);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "无法启动 Blora Agent 界面");
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // Poll while not ready (e.g. waiting for user to connect CrewRouter / choose a model).
  useEffect(() => {
    if (status?.ok) return;
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, [status?.ok, load]);

  const webUrl = status?.ok && status.port
    ? `${window.location.protocol}//${window.location.hostname}:${status.port}/`
    : null;

  async function restart() {
    setRestarting(true);
    try {
      await api("/api/agent/web/restart", { method: "POST" });
      await load();
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "重启失败");
    } finally {
      setRestarting(false);
    }
  }

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">Blora Agent</div>
          <h1>Blora Agent</h1>
          <p>可以直接读写你的试卷、做题记录、复习、计划与错题本。</p>
        </div>
      </div>
      <div className="card agent-launch" style={{ maxWidth: 620 }}>
        {loadError && <div className="notice err" style={{ marginBottom: 12 }}>{loadError}</div>}
        {webUrl ? (
          <>
            <div className="row" style={{ gap: 8, marginBottom: 10 }}>
              <span className="pill ok">运行中</span>
              <span className="pill">CrewRouter 已配置</span>
            </div>
            <h3>Blora Agent 已就绪</h3>
            <p style={{ marginTop: 6 }}>进入 Blora Agent 界面开始对话。</p>
            <div className="row" style={{ marginTop: 16, flexWrap: "wrap" }}>
              <a className="btn primary" href={webUrl}>打开 Blora Agent</a>
              <button className="btn ghost" disabled={restarting} onClick={restart}>{restarting ? "重启中…" : "重启服务"}</button>
              <button className="btn ghost" onClick={load}>重新检测</button>
            </div>
          </>
        ) : (
          <>
            <div className="row" style={{ gap: 8, marginBottom: 10 }}>
              <span className={`pill ${status?.running ? "ok" : "warn"}`}>
                {status?.running ? "正在启动" : "尚未就绪"}
              </span>
            </div>
            <h3>Blora Agent 尚未就绪</h3>
            <p style={{ marginTop: 6 }}>
              {status?.error ?? "正在准备…"}
            </p>
            <div className="row" style={{ marginTop: 14, flexWrap: "wrap" }}>
              <Link className="btn primary" to="/settings">去设置</Link>
              <button className="btn ghost" onClick={load}>重新检测</button>
              <button className="btn ghost" disabled={restarting} onClick={restart}>{restarting ? "重启中…" : "重启服务"}</button>
            </div>
          </>
        )}
      </div>
    </>
  );
}
