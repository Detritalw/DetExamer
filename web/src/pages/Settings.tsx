import { BloraPageLoader } from "../components/BloraLoader";
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api, withBasePath, type ConnectionInfo, type User } from "../api";
import { PALETTES, type useTheme } from "../theme";
import { DeviceWaiting } from "./Auth";
import { ModelLibraryDialog, modelMeta, prettyModelName, shortId, type ModelInfo } from "../components/ModelLibrary";
import { useConfirm } from "../components/ui";
import { IntelligentReply } from "../components/IntelligentUI";
import { getPerfPreference, setPerfPreference, isLowEndHardware, type PerfPreference } from "../perf";
import { UpdatesPanel } from "../update/UpdatesPanel";

interface CrewConfig {
  baseUrl: string;
  clientId: string;
  scope: string;
  redirectUri: string;
}

interface ModelsResponse {
  models: ModelInfo[];
  namesAvailable?: boolean;
  insufficientScope?: boolean;
}

function modelById(models: ModelInfo[], id: string): ModelInfo | undefined {
  return models.find((m) => m.id === id);
}

function modelHint(m: ModelInfo | undefined, fallbackId: string): string | null {
  if (!m) return fallbackId ? `当前 ID：${fallbackId}` : null;
  if (m.description) return m.description;
  if (m.provider) return `供应商：${m.provider}`;
  return null;
}

interface AiStatus {
  agent: { ok: boolean; error?: string };
  crewrouterConnected: boolean;
  connectionStatus: string | null;
  devProvider: boolean;
  models: { textModel: string; visionModel: string };
}

type TabId = "connection" | "account" | "appearance" | "advanced" | "update";

const TABS: { id: TabId; label: string; hint: string }[] = [
  { id: "connection", label: "连接与模型", hint: "CrewRouter 登录、模型选择" },
  { id: "account", label: "账号", hint: "本机账号信息" },
  { id: "appearance", label: "外观", hint: "浅色 / 深色与配色" },
  { id: "update", label: "版本与更新", hint: "自动更新与检查更新" },
  { id: "advanced", label: "高级", hint: "OAuth 参数" },
];


function BloraBinSetting() {
  const [bloraBin, setBloraBin] = useState("");
  const [busy, setBusy] = useState(false);
  const [tip, setTip] = useState<string | null>(null);

  useEffect(() => {
    api<{ bloraBin: string }>("/api/settings/blora")
      .then((r) => setBloraBin(r.bloraBin))
      .catch(() => {});
  }, []);

  async function save() {
    setBusy(true);
    try {
      const r = await api<{ bloraBin: string }>("/api/settings/blora", {
        method: "PUT",
        body: JSON.stringify({ bloraBin }),
      });
      setBloraBin(r.bloraBin);
      setTip("已保存，Blora 子进程将在下次启动时使用该路径。");
    } catch (e) {
      setTip(e instanceof Error ? e.message : "保存失败");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="field">
      <label>Blora 可执行文件路径</label>
      <div className="row" style={{ gap: 8 }}>
        <input value={bloraBin} onChange={(e) => setBloraBin(e.target.value)} placeholder="blora" />
        <button className="btn primary" disabled={busy} onClick={save}>保存</button>
      </div>
      {tip && <div className="small muted" style={{ marginTop: 6 }}>{tip}</div>}
    </div>
  );
}

function PerfModeSetting() {
  const [pref, setPref] = useState<PerfPreference>(() => getPerfPreference());
  const opts: { id: PerfPreference; label: string }[] = [
    { id: "auto", label: "自动" },
    { id: "low", label: "流畅优先" },
    { id: "full", label: "完整动效" },
  ];
  const desc = pref === "low"
    ? "已关闭毛玻璃模糊、晶液透镜与页面转场动画，低配设备最流畅。"
    : pref === "full"
      ? "始终开启毛玻璃与动画效果。"
      : isLowEndHardware()
        ? "已根据当前设备配置自动切换到流畅模式（关闭毛玻璃与多余动画）。"
        : "当前设备配置较好，保留毛玻璃与动画效果；低配设备会自动关闭。";
  return (
    <div>
      <div className="small muted" style={{ marginBottom: 8 }}>界面流畅度</div>
      <div className="segment">
        {opts.map((o) => (
          <button
            key={o.id}
            className={pref === o.id ? "on" : ""}
            onClick={() => { setPerfPreference(o.id); setPref(o.id); }}
          >{o.label}</button>
        ))}
      </div>
      <p className="small muted" style={{ margin: "8px 0 0" }}>{desc}</p>
    </div>
  );
}

export function SettingsPage({ user, onRefresh, theme }: { user: User; onRefresh: () => void; theme: ReturnType<typeof useTheme> }) {
  const [params, setParams] = useSearchParams();
  const notice = params.get("crewrouter");
  const reason = params.get("reason");
  const pendingId = notice === "device" ? params.get("pending") : null;
  const initialTab = (params.get("tab") as TabId) || "connection";
  const [tab, setTab] = useState<TabId>(TABS.some((t) => t.id === initialTab) ? initialTab : "connection");
  const [config, setConfig] = useState<CrewConfig | null>(null);
  const [conn, setConn] = useState<ConnectionInfo | null>(null);
  const [aiStatus, setAiStatus] = useState<AiStatus | null>(null);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [namesAvailable, setNamesAvailable] = useState(true);
  const [insufficientScope, setInsufficientScope] = useState(false);
  const [textModel, setTextModel] = useState("");
  const [visionModel, setVisionModel] = useState("");
  const [picker, setPicker] = useState<"text" | "vision" | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(
    notice === "connected"
      ? { kind: "ok", text: "CrewRouter 账号已连接。" }
      : notice === "error"
        ? { kind: "err", text: reason ? `CrewRouter 授权未完成：${reason}` : "CrewRouter 授权未完成，请重试。" }
        : null,
  );
  const [busy, setBusy] = useState(false);
  const [chatInput, setChatInput] = useState("请用一句话介绍你自己。");
  const [chatLog, setChatLog] = useState<{ role: "user" | "assistant"; text: string; animate?: boolean }[]>([]);
  const confirm = useConfirm();

  function selectTab(id: TabId) {
    setTab(id);
    setMsg(null);
    const next = new URLSearchParams(params);
    next.set("tab", id);
    next.delete("crewrouter");
    setParams(next, { replace: true });
  }

  async function loadAll() {
    const [c, s, ai] = await Promise.all([
      api<CrewConfig>("/api/crewrouter/config"),
      api<ConnectionInfo>("/api/auth/crewrouter/status"),
      api<AiStatus>("/api/ai/status"),
    ]);
    setConfig(c);
    setConn(s);
    setAiStatus(ai);
    setTextModel(ai.models?.textModel ?? "");
    setVisionModel(ai.models?.visionModel ?? "");
  }

  useEffect(() => {
    loadAll().catch((e) => setMsg({ kind: "err", text: e instanceof Error ? e.message : "加载失败" }));
  }, []);

  const connected = Boolean(conn?.connected && conn.status === "active");

  useEffect(() => {
    if (!connected || models.length > 0) return;
    loadModels(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected]);

  if (pendingId) {
    return <DeviceWaiting pendingId={pendingId} backHref="/settings" backLabel="返回设置" />;
  }

  if (!config) {
    return (
      <>
        <div className="page-head"><div><div className="eyebrow">设置</div><h1>设置</h1></div></div>
        <BloraPageLoader text="正在加载…" />
      </>
    );
  }

  async function connect() {
    setBusy(true);
    try {
      await api("/api/crewrouter/config", { method: "PUT", body: JSON.stringify({ baseUrl: config!.baseUrl }) });
      window.location.href = withBasePath("/api/auth/crewrouter/start?mode=link");
    } catch (e) {
      setMsg({ kind: "err", text: e instanceof Error ? e.message : "地址无效" });
      setBusy(false);
    }
  }

  async function loadModels(silent = false) {
    setBusy(true);
    try {
      const r = await api<ModelsResponse>("/api/crewrouter/models");
      setModels(r.models);
      setNamesAvailable(r.namesAvailable !== false);
      setInsufficientScope(Boolean(r.insufficientScope));
      if (!silent) {
        setMsg({ kind: "ok", text: `已获取 ${r.models.length} 个可用模型。` });
      }
    } catch (e) {
      if (!silent) setMsg({ kind: "err", text: e instanceof Error ? e.message : "获取模型失败" });
    } finally {
      setBusy(false);
    }
  }

  async function saveModels() {
    if (!textModel.trim()) {
      setMsg({ kind: "err", text: "请先选择文本模型。" });
      return;
    }
    await api("/api/settings/ai", { method: "PUT", body: JSON.stringify({ textModel, visionModel }) });
    setMsg({ kind: "ok", text: "模型设置已保存。" });
    loadAll();
  }

  async function disconnect() {
    if (!(await confirm({ title: "解除 CrewRouter 绑定", message: "解除后 AI 功能将不可用，直到重新连接。确定解除吗？", confirmText: "解除绑定", danger: true }))) return;
    setBusy(true);
    try {
      await api("/api/auth/crewrouter/disconnect", { method: "POST" });
      setMsg({ kind: "ok", text: "已解除 CrewRouter 绑定。" });
      await loadAll();
      onRefresh();
    } catch (e) {
      setMsg({ kind: "err", text: e instanceof Error ? e.message : "解除失败" });
    } finally {
      setBusy(false);
    }
  }

  async function saveConfig() {
    setBusy(true);
    try {
      const c = await api<CrewConfig>("/api/crewrouter/config", {
        method: "PUT",
        body: JSON.stringify({
          baseUrl: config!.baseUrl,
          clientId: config!.clientId,
          scope: config!.scope,
          redirectUri: config!.redirectUri.trim(),
        }),
      });
      setConfig(c);
      setMsg({ kind: "ok", text: "设置已保存。" });
    } catch (e) {
      setMsg({ kind: "err", text: e instanceof Error ? e.message : "保存失败" });
    } finally {
      setBusy(false);
    }
  }

  async function sendTest() {
    const text = chatInput.trim();
    if (!text || busy) return;
    setChatLog((l) => [...l, { role: "user", text }]);
    setChatInput("");
    setBusy(true);
    try {
      const r = await api<{ text: string }>("/api/ai/test", { method: "POST", body: JSON.stringify({ message: text }) });
      setChatLog((l) => [...l, { role: "assistant", text: r.text || "（空回复）", animate: true }]);
    } catch (e) {
      setChatLog((l) => [...l, { role: "assistant", text: `调用失败：${e instanceof Error ? e.message : "未知错误"}` }]);
    } finally {
      setBusy(false);
    }
  }

  const selectedTextModel = modelById(models, textModel);
  const selectedVisionModel = modelById(models, visionModel);
  const textHint = modelHint(selectedTextModel, textModel);
  const visionHint = modelHint(selectedVisionModel, visionModel);
  const upgradeForNames = () => {
    window.location.href = withBasePath("/api/auth/crewrouter/start?mode=link&upgrade=names");
  };

  return (
    <>
      <div className="page-head" style={{ marginBottom: 14 }}>
        <div>
          <div className="eyebrow">设置</div>
          <h1>设置</h1>
        </div>
      </div>

      <div className="settings-layout">
        <nav className="settings-tabs" aria-label="设置分类">
          {TABS.map((t) => (
            <button key={t.id} className={`settings-tab ${tab === t.id ? "on" : ""}`} onClick={() => selectTab(t.id)}>
              <span className="settings-tab-label">{t.label}</span>
              <span className="settings-tab-hint">{t.hint}</span>
            </button>
          ))}
        </nav>

        <div className="settings-panel">
          {msg && <div className={`notice ${msg.kind === "err" ? "err" : "ok"}`} style={{ marginBottom: 14 }}>{msg.text}</div>}

          {tab === "connection" && (
            <div className="stack">
              <section className="card">
                <div className="row between" style={{ marginBottom: 10 }}>
                  <h3>CrewRouter 账号</h3>
                  <span className={`pill ${connected ? "ok" : conn?.connected ? "err" : "warn"}`}>
                    {connected ? "已连接" : conn?.connected ? "授权已失效" : "未连接"}
                  </span>
                </div>

                {connected ? (
                  <>
                    <p className="small" style={{ marginBottom: 12 }}>
                      当前账号 <strong>{conn?.username ?? "（未知）"}</strong>
                      <span className="muted"> · {conn?.baseUrl}</span>
                    </p>
                    <div className="row">
                      <button className="btn" disabled={busy} onClick={connect}>重新授权</button>
                      <button className="btn danger" disabled={busy} onClick={disconnect}>解除绑定</button>
                    </div>
                  </>
                ) : (
                  <>
                    <p className="small muted" style={{ marginBottom: 12 }}>
                      登录 CrewRouter 后即可使用 AI 功能。
                    </p>
                    <div className="row" style={{ alignItems: "flex-end" }}>
                      <div className="field" style={{ flex: 1, minWidth: 240 }}>
                        <label>CrewRouter 地址</label>
                        <input
                          value={config.baseUrl}
                          onChange={(e) => setConfig({ ...config, baseUrl: e.target.value })}
                          placeholder="https://crewrouter.bloret.net"
                          onKeyDown={(e) => { if (e.key === "Enter") connect(); }}
                        />
                      </div>
                      <button className="btn primary" disabled={busy} onClick={connect}>连接 CrewRouter</button>
                    </div>
                  </>
                )}
              </section>

              <section className={`card ${connected ? "" : "card-dim"}`}>
                <div className="row between" style={{ marginBottom: 8 }}>
                  <div className="row" style={{ gap: 8 }}>
                    <h3>模型</h3>
                    {models.length > 0 && <span className="pill">{models.length} 个可用模型</span>}
                  </div>
                  <button className="btn" disabled={busy || !connected} onClick={() => loadModels(false)}>获取可用模型</button>
                </div>
                <p className="small muted" style={{ marginBottom: 12 }}>
                  文本模型用于提示、解析、计划与 Blora Agent；视觉模型用于扫描件和拍照试卷。
                </p>
                {models.length > 0 && !namesAvailable && (
                  <div className="notice" style={{ marginBottom: 12 }}>
                    {insufficientScope
                      ? "当前授权只能读到模型 ID；补充“读取控制台数据”权限后可显示模型名称。"
                      : "未能读取模型名称，暂时只显示模型 ID。"}
                    {insufficientScope && (
                      <button className="btn" style={{ marginLeft: 10 }} disabled={busy} onClick={upgradeForNames}>
                        重新授权以显示名称
                      </button>
                    )}
                  </div>
                )}
                {models.length > 0 ? (
                  <div className="grid-2">
                    <div className="field">
                      <label>文本模型</label>
                      <button type="button" className="model-pick-trigger" onClick={() => setPicker("text")} title={textModel || undefined}>
                        {textModel ? (
                          <>
                            <span className="mp-trigger-name">{prettyModelName(selectedTextModel ?? { id: textModel })}</span>
                            <span className="mp-trigger-meta">
                              {modelMeta(selectedTextModel) || `ID：${shortId(textModel)}`}
                            </span>
                          </>
                        ) : (
                          <span className="mp-trigger-placeholder">从模型库选择（共 {models.length} 个）…</span>
                        )}
                        <span className="mp-caret">▾</span>
                      </button>
                      {textHint && <div className="small muted" style={{ marginTop: 6 }}>{textHint}</div>}
                    </div>
                    <div className="field">
                      <label>视觉模型</label>
                      <button type="button" className="model-pick-trigger" onClick={() => setPicker("vision")} title={visionModel || undefined}>
                        {visionModel ? (
                          <>
                            <span className="mp-trigger-name">{prettyModelName(selectedVisionModel ?? { id: visionModel })}</span>
                            <span className="mp-trigger-meta">
                              {modelMeta(selectedVisionModel) || `ID：${shortId(visionModel)}`}
                            </span>
                          </>
                        ) : (
                          <span className="mp-trigger-placeholder">
                            {textModel ? "未单独指定，使用文本模型" : "使用文本模型 / 默认"}
                          </span>
                        )}
                        <span className="mp-caret">▾</span>
                      </button>
                      {visionHint && <div className="small muted" style={{ marginTop: 6 }}>{visionHint}</div>}
                    </div>
                  </div>
                ) : (
                  <div className="grid-2">
                    <div className="field">
                      <label>文本模型</label>
                      <input value={textModel} onChange={(e) => setTextModel(e.target.value)} placeholder="连接后点“获取可用模型”选择" />
                      {textHint && <div className="small muted" style={{ marginTop: 6 }}>{textHint}</div>}
                    </div>
                    <div className="field">
                      <label>视觉模型</label>
                      <input value={visionModel} onChange={(e) => setVisionModel(e.target.value)} />
                      {visionHint && <div className="small muted" style={{ marginTop: 6 }}>{visionHint}</div>}
                    </div>
                  </div>
                )}
                <div className="row" style={{ marginTop: 12 }}>
                  <button className="btn primary" onClick={saveModels}>保存模型</button>
                </div>

                <details className="details" style={{ marginTop: 14 }}>
                  <summary>测试 AI 连接</summary>
                  <div style={{ marginTop: 8 }}>
                    {aiStatus?.agent.ok ? (
                      <p className="small muted">Blora Agent 已就绪。</p>
                    ) : (
                      <p className="small muted">{aiStatus?.agent.error ?? "连接 CrewRouter 并保存模型后可用。"}</p>
                    )}
                    <div className="chat-box" style={{ marginTop: 8 }}>
                      {chatLog.map((m, i) => (
                        <div key={i} className={`bubble ${m.role}${m.role === "assistant" ? " md-bubble intui-bubble" : ""}`}>
                          {m.role === "assistant" ? <IntelligentReply text={m.text} animate={Boolean(m.animate)} storageKey={`settings-test-${i}`} /> : m.text}
                        </div>
                      ))}
                    </div>
                    <div className="row" style={{ marginTop: 8 }}>
                      <input
                        className="ui-input"
                        style={{ flex: 1, height: 36 }}
                        value={chatInput}
                        onChange={(e) => setChatInput(e.target.value)}
                        onKeyDown={(e) => { if (e.key === "Enter") sendTest(); }}
                      />
                      <button className="btn" disabled={busy} onClick={sendTest}>{busy ? "…" : "发送"}</button>
                    </div>
                  </div>
                </details>
              </section>
            </div>
          )}

          {tab === "account" && (
            <section className="card">
              <h3>本机账号</h3>
              <div className="stack" style={{ marginTop: 12 }}>
                <div className="row between"><span className="muted small">显示名</span><strong>{user.displayName}</strong></div>
                <div className="row between"><span className="muted small">用户名</span><span>{user.username}</span></div>
                <div className="row between"><span className="muted small">角色</span><span>{user.role === "owner" ? "本机主账号" : "成员"}</span></div>
              </div>
              <p className="small muted" style={{ marginTop: 14 }}>
                所有数据保存在本机，按账号隔离。
              </p>
            </section>
          )}

          {tab === "appearance" && (
            <section className="card">
              <h3>外观</h3>
              <div className="stack" style={{ marginTop: 16 }}>
                <div>
                  <div className="small muted" style={{ marginBottom: 8 }}>明暗</div>
                  <div className="segment">
                    <button className={theme.mode === "light" ? "on" : ""} onClick={() => theme.setMode("light")}>浅色</button>
                    <button className={theme.mode === "dark" ? "on" : ""} onClick={() => theme.setMode("dark")}>深色</button>
                  </div>
                </div>
                <PerfModeSetting />
                <div>
                  <div className="small muted" style={{ marginBottom: 8 }}>配色</div>
                  <div className="row" style={{ gap: 12 }}>
                    {PALETTES.map((p) => (
                      <button
                        key={p.id}
                        className={`palette-option ${theme.palette === p.id ? "on" : ""}`}
                        onClick={() => theme.setPalette(p.id)}
                      >
                        <span className="swatch" style={{ background: p.color }} />
                        {p.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </section>
          )}

          {tab === "advanced" && (
            <>
            <section className="card">
              <h3>高级（OAuth 参数）</h3>
              <div className="stack" style={{ marginTop: 14 }}>
                <div className="field">
                  <label>CrewRouter 地址</label>
                  <input value={config.baseUrl} onChange={(e) => setConfig({ ...config, baseUrl: e.target.value })} />
                </div>
                <div className="field">
                  <label>OAuth client_id（留空自动注册）</label>
                  <input value={config.clientId} onChange={(e) => setConfig({ ...config, clientId: e.target.value })} />
                </div>
                <div className="field">
                  <label>Scope</label>
                  <input value={config.scope} onChange={(e) => setConfig({ ...config, scope: e.target.value })} />
                </div>
                <div className="field">
                  <label>回调地址（留空自动生成）</label>
                  <input
                    value={config.redirectUri}
                    onChange={(e) => setConfig({ ...config, redirectUri: e.target.value })}
                    placeholder={`${window.location.origin}/api/auth/crewrouter/callback`}
                  />
                </div>
                <div>
                  <button className="btn primary" disabled={busy} onClick={saveConfig}>保存</button>
                </div>
              </div>
            </section>
            <section className="card" style={{ marginTop: 16 }}>
              <h3>Blora 引擎</h3>
              <p className="small muted" style={{ margin: "6px 0 12px" }}>桌面版默认使用内置 Blora 可执行文件；如使用自定义编译版本，可在此填写绝对路径。</p>
              <BloraBinSetting />
            </section>
            </>
          )}

          {tab === "update" && (
            <UpdatesPanel user={user} />
          )}
        </div>
      </div>

      {picker && (
        <ModelLibraryDialog
          title={picker === "text" ? "选择文本模型" : "选择视觉模型"}
          subtitle={picker === "text" ? "用于提示、解析、计划与 Blora Agent" : "用于扫描件和拍照试卷"}
          models={models}
          selectedId={picker === "text" ? textModel : visionModel}
          allowDefault={picker === "vision"}
          defaultLabel="使用文本模型 / 默认"
          onSelect={(id) => (picker === "text" ? setTextModel(id) : setVisionModel(id))}
          onClose={() => setPicker(null)}
        />
      )}
    </>
  );
}
