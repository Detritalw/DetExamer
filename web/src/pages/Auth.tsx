import { useEffect, useRef, useState } from "react";
import { api, safeLocalGet, safeLocalSet, setSessionToken, withBasePath, type StatusResponse } from "../api";
import { IconCheck, IconCopy } from "../icons";
import { Wallpaper } from "../components/Wallpaper";

export function AuthPage({ status, onAuthed }: { status: StatusResponse; onAuthed?: () => void | Promise<void> }) {
  const initialParams = new URLSearchParams(window.location.search);
  const pendingId = initialParams.get("crewrouter") === "device" ? initialParams.get("pending") : null;

  const [baseUrl, setBaseUrl] = useState(() => safeLocalGet("detexam_crewrouter_url") ?? "");
  const [defaultUrl, setDefaultUrl] = useState("https://crewrouter.bloret.net");
  const [localMode, setLocalMode] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(() => {
    const p = new URLSearchParams(window.location.search);
    return p.get("crewrouter") === "error" ? `CrewRouter 授权未完成：${p.get("reason") ?? ""}` : null;
  });
  const [busy, setBusy] = useState(false);
  // Synchronous in-flight guard: prevents click + submit + Enter from double-sending.
  const submittingRef = useRef(false);

  useEffect(() => {
    if (pendingId) return;
    api<{ baseUrl: string; clientId: string }>("/api/auth/crewrouter/defaults")
      .then((r) => {
        setDefaultUrl(r.baseUrl);
        setBaseUrl((cur) => cur || r.baseUrl);
      })
      .catch(() => {});
  }, [pendingId]);

  if (pendingId) return <DeviceWaiting pendingId={pendingId} onAuthed={onAuthed} />;

  function goCrewRouter() {
    const url = baseUrl.trim() || defaultUrl;
    let normalized = url;
    if (!/^https?:\/\//i.test(normalized)) normalized = `https://${normalized}`;
    safeLocalSet("detexam_crewrouter_url", normalized);
    const redirectBase = withBasePath("/").replace(/\/+$/, "");
    window.location.href = withBasePath(
      `/api/auth/crewrouter/start?mode=login&baseUrl=${encodeURIComponent(normalized)}&redirectBase=${encodeURIComponent(redirectBase)}`,
    );
  }

  async function submitLocalLogin() {
    if (submittingRef.current) return;
    const u = username.trim();
    if (!u) {
      setError("请输入用户名");
      return;
    }
    if (!password) {
      setError("密码不能为空");
      return;
    }
    submittingRef.current = true;
    setError(null);
    setBusy(true);
    try {
      const res = await api<{ token?: string }>(status.initialized ? "/api/auth/login" : "/api/setup", {
        method: "POST",
        body: JSON.stringify({ username: u, password }),
      });
      if (res.token) setSessionToken(res.token);
      if (onAuthed) {
        try {
          window.history.replaceState(null, "", withBasePath("/"));
        } catch {
          // opaque-origin sandbox may disallow history URL changes
        }
        await onAuthed();
        submittingRef.current = false;
        setBusy(false);
      } else {
        window.location.reload();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "操作失败");
      submittingRef.current = false;
      setBusy(false);
    }
  }

  function onLocalSubmit(e: React.FormEvent) {
    e.preventDefault();
    void submitLocalLogin();
  }

  function onEnterKey(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") {
      e.preventDefault();
      void submitLocalLogin();
    }
  }

  return (
    <div className="auth-wrap">
      <Wallpaper />
      <div className="auth-card" style={{ textAlign: "center" }}>
        <div className="brand-dot" style={{ margin: "0 auto 12px" }} />
        <h1 style={{ marginTop: 0 }}>DetExam</h1>

        <div className="stack" style={{ textAlign: "left", marginTop: 22 }}>
          <div className="field">
            <label>CrewRouter 地址</label>
            <input
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") goCrewRouter(); }}
              placeholder={defaultUrl}
              autoFocus
            />
          </div>
          {error && !localMode && <div className="notice err">{error}</div>}
          <button type="button" className="btn primary" style={{ height: 42, width: "100%" }} onClick={goCrewRouter}>
            使用 CrewRouter 账号登录
          </button>
          <button
            type="button"
            className="btn ghost"
            style={{ width: "100%", fontSize: 12, height: 28 }}
            onClick={() => { setLocalMode((v) => !v); setError(null); }}
          >
            {localMode ? "收起本地账号" : "本地账号登录"}
          </button>
        </div>

        {localMode && (
          <form className="stack" style={{ textAlign: "left", marginTop: 10 }} onSubmit={onLocalSubmit} noValidate>
            <div className="field">
              <label>用户名</label>
              <input value={username} onChange={(e) => setUsername(e.target.value)} onKeyDown={onEnterKey} autoComplete="username" />
            </div>
            <div className="field">
              <label>密码</label>
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} onKeyDown={onEnterKey} autoComplete="current-password" />
            </div>
            {error && <div className="notice err">{error}</div>}
            <button
              type="submit"
              className="btn"
              style={{ height: 38 }}
              disabled={busy}
              onClick={(e) => {
                // Direct click handler keeps working in sandboxes that block form submit;
                // preventDefault suppresses native submit and ref guard dedupes Enter.
                e.preventDefault();
                void submitLocalLogin();
              }}
            >
              {busy ? "登录中…" : status.initialized ? "登录" : "创建并登录"}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}


interface DeviceState {
  status: "pending" | "connected" | "error";
  userCode?: string | null;
  verificationUri?: string | null;
  verificationUriComplete?: string | null;
  error?: string;
}

async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // fall through to textarea fallback (e.g. non-secure iframe)
    }
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand("copy");
  } finally {
    document.body.removeChild(ta);
  }
}

export function DeviceWaiting({
  pendingId,
  backHref = "/",
  backLabel = "返回登录页",
  onAuthed,
}: {
  pendingId: string;
  backHref?: string;
  backLabel?: string;
  onAuthed?: () => void | Promise<void>;
}) {
  const [state, setState] = useState<DeviceState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const doneRef = useRef(false);

  useEffect(() => {
    let alive = true;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const r = await api<DeviceState & { token?: string }>(`/api/auth/crewrouter/device/${encodeURIComponent(pendingId)}`);
        if (!alive || doneRef.current) return;
        setState(r);
        setError(null);
        if (r.status === "connected") {
          doneRef.current = true;
          if (r.token) setSessionToken(r.token);
          if (onAuthed) {
            try {
              window.history.replaceState(null, "", withBasePath(backHref));
            } catch {
              // opaque origin fallback below
            }
            await onAuthed();
          } else {
            window.location.href = withBasePath(backHref);
          }
          return;
        }
        if (r.status === "error") return;
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : "查询授权状态失败");
      }
      if (alive) timer = window.setTimeout(poll, 3000);
    };
    poll();
    return () => {
      alive = false;
      if (timer) window.clearTimeout(timer);
    };
  }, [pendingId]);

  const link = state?.verificationUriComplete;
  return (
    <div className="auth-wrap">
      <Wallpaper />
      <div className="auth-card" style={{ textAlign: "center" }}>
        <div className="brand-dot" style={{ margin: "0 auto 12px" }} />
        <h1 style={{ marginTop: 0 }}>在 CrewRouter 完成授权</h1>
        {state?.userCode && (
          <div style={{ margin: "14px 0" }}>
            <div className="small muted">验证码</div>
            <div style={{ font: "700 28px/1.2 var(--font-mono)", letterSpacing: ".12em" }}>{state.userCode}</div>
          </div>
        )}
        {link && (
          <div style={{ textAlign: "left", margin: "12px 0" }}>
            <div className="small muted" style={{ marginBottom: 6 }}>授权链接</div>
            <div
              className="wb-link-box"
              style={{
                font: "13px/1.5 var(--font-mono)",
                wordBreak: "break-all",
                userSelect: "all",
                padding: "10px 12px",
                borderRadius: 10,
                background: "var(--field, rgba(0,0,0,.04))",
                border: "1px solid var(--line, rgba(0,0,0,.08))",
              }}
            >
              <a href={link} target="_blank" rel="noreferrer">{link}</a>
            </div>
            <div className="row" style={{ gap: 8, marginTop: 10, flexWrap: "wrap" }}>
              <a className="btn primary" style={{ flex: 1, height: 42, minWidth: 150 }} href={link} target="_blank" rel="noreferrer">
                打开 CrewRouter 授权页
              </a>
              <button
                type="button"
                className="btn ghost"
                style={{ height: 42, display: "inline-flex", alignItems: "center", gap: 6 }}
                onClick={async () => {
                  try {
                    await copyText(link);
                    setCopied(true);
                    window.setTimeout(() => setCopied(false), 2000);
                  } catch {
                    // link text is selectable for manual copy
                  }
                }}
              >
                {copied ? <IconCheck /> : <IconCopy />}
                {copied ? "已复制" : "复制链接"}
              </button>
            </div>
          </div>
        )}
        {state?.status === "error" && <div className="notice err" style={{ marginTop: 12 }}>{state.error}</div>}
        {error && <div className="notice err" style={{ marginTop: 12 }}>{error}</div>}
        <p className="small muted" style={{ marginTop: 14 }}>
          {state?.status === "error" ? "" : "确认授权后会自动跳转。"}
        </p>
        <button type="button" className="btn ghost" style={{ marginTop: 8 }} onClick={() => { window.location.href = withBasePath(backHref); }}>
          {backLabel}
        </button>
      </div>
    </div>
  );
}
