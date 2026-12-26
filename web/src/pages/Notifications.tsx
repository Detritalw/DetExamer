import { useEffect, useState } from "react";
import { api, formatTime, type NotificationItem } from "../api";
import { GlassSwitch, TimePicker } from "../components/ui";

interface Prefs {
  categories: Record<string, boolean>;
  dailyDigestTime: string | null;
  quietHours: { start: string; end: string } | null;
  browserNotifications: boolean;
  crewrouterPush?: boolean;
}

interface CrewRouterPushInfo {
  connected: boolean;
  enabled: boolean;
  barkEnabled: boolean;
  barkConfigured: boolean;
  endpoint: string | null;
  error: string | null;
  last: { lastAttemptAt?: string; lastSuccessAt?: string; lastError?: string | null; lastTitle?: string };
}

const CATEGORY_LABEL: Record<string, string> = {
  import: "导入",
  plan: "学习计划",
  review: "复习",
  analysis: "学情",
  account: "账号与 AI",
  system: "系统",
};

export function NotificationsPage() {
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [prefs, setPrefs] = useState<Prefs | null>(null);
  const [crInfo, setCrInfo] = useState<CrewRouterPushInfo | null>(null);
  const [crTesting, setCrTesting] = useState(false);
  const [crMsg, setCrMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function loadCrInfo() {
    try {
      setCrInfo(await api<CrewRouterPushInfo>("/api/notifications/crewrouter"));
    } catch {
      // optional status endpoint failure shouldn't block notification preferences
    }
  }

  async function load() {
    try {
      const [n, p] = await Promise.all([
        api<{ items: NotificationItem[] }>("/api/notifications"),
        api<Prefs>("/api/notifications/prefs"),
      ]);
      setItems(n.items);
      setPrefs(p);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载失败");
    }
    void loadCrInfo();
  }
  useEffect(() => {
    load();
  }, []);

  async function testCrewRouterPush() {
    setCrTesting(true);
    setCrMsg(null);
    try {
      await api("/api/notifications/crewrouter-test", { method: "POST", body: JSON.stringify({}) });
      setCrMsg({ kind: "ok", text: "测试通知已通过 CrewRouter 推送发出，请查看你的设备通知栏（Bark）。" });
    } catch (e) {
      setCrMsg({ kind: "err", text: e instanceof Error ? e.message : "推送失败" });
    } finally {
      setCrTesting(false);
      void loadCrInfo();
    }
  }

  async function savePrefs(patch: Partial<Prefs>) {
    if (!prefs) return;
    const next = { ...prefs, ...patch, categories: { ...prefs.categories, ...(patch.categories ?? {}) } };
    setPrefs(next);
    await api("/api/notifications/prefs", { method: "PUT", body: JSON.stringify(patch) });
  }

  async function readAll() {
    await api("/api/notifications/read", { method: "POST", body: JSON.stringify({ ids: "all" }) });
    load();
  }

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">Notifications</div>
          <h1>通知</h1>
        </div>
        <button className="btn" onClick={readAll}>全部已读</button>
      </div>

      {error && <div className="notice err" style={{ marginBottom: 12 }}>{error}</div>}

      <div className="grid-2" style={{ alignItems: "start" }}>
        <div className="card" style={{ padding: 10, maxHeight: 560, overflow: "auto" }}>
          {items.length === 0 && <div className="muted small" style={{ padding: 24, textAlign: "center" }}>还没有通知</div>}
          {items.map((n) => (
            <div key={n.id} className={`notif-item ${n.read_at ? "read" : "unread"}`}>
              <span className="ndot" />
              <div>
                <div className="ntitle">
                  <span className="pill" style={{ marginRight: 6 }}>{CATEGORY_LABEL[n.category] ?? n.category}</span>
                  {n.title}
                </div>
                {n.body && <div className="nbody">{n.body}</div>}
                <div className="ntime">{formatTime(n.created_at)}</div>
              </div>
            </div>
          ))}
        </div>

        <div className="card">
          <h3>通知偏好</h3>
          <div className="stack" style={{ marginTop: 12 }}>
            <div>
              <div className="small muted" style={{ marginBottom: 6 }}>分类开关</div>
              <div className="ui-switch-grid">
                {Object.keys(CATEGORY_LABEL).map((k) => (
                  <label key={k} className="ui-check-row">
                    <GlassSwitch
                      checked={prefs?.categories[k] !== false}
                      onChange={(v) => savePrefs({ categories: { [k]: v } })}
                      ariaLabel={`${CATEGORY_LABEL[k]}通知`}
                    />
                    <span>{CATEGORY_LABEL[k]}</span>
                  </label>
                ))}
              </div>
            </div>
            <div className="field">
              <label>每日任务摘要时间</label>
              <TimePicker
                value={prefs?.dailyDigestTime ?? null}
                onChange={(v) => savePrefs({ dailyDigestTime: v })}
                ariaLabel="每日任务摘要时间"
              />
            </div>
            <div className="row between">
              <div>
                <div style={{ fontWeight: 600, fontSize: 13 }}>浏览器系统通知</div>
                <div className="small muted">页面在后台时弹出系统通知</div>
              </div>
              <button
                className="btn"
                onClick={async () => {
                  if (!("Notification" in window)) return;
                  const perm = await Notification.requestPermission();
                  savePrefs({ browserNotifications: perm === "granted" });
                }}
              >
                {prefs?.browserNotifications ? "已授权" : "授权"}
              </button>
            </div>

            <div style={{ borderTop: "1px solid var(--line)", paddingTop: 14 }}>
              <div className="row between" style={{ marginBottom: 6 }}>
                <div>
                  <div style={{ fontWeight: 600, fontSize: 13 }}>通过 CrewRouter 发送通知</div>
                  <div className="small muted">复用你在 CrewRouter 配置好的 Bark 推送通道</div>
                </div>
                <GlassSwitch
                  checked={Boolean(prefs?.crewrouterPush)}
                  onChange={(v) => {
                    savePrefs({ crewrouterPush: v }).then(loadCrInfo);
                    setCrMsg(null);
                  }}
                  ariaLabel="通过 CrewRouter 发送通知"
                />
              </div>

              <div className="small muted" style={{ lineHeight: 1.6, marginBottom: 10 }}>
                复习提醒、每日摘要等通知会按上方的分类开关与免打扰时段推送到你绑定的手机/设备（免打扰时段只保留站内通知）。
              </div>

              {!crInfo && <div className="small muted">正在检查 CrewRouter 推送状态…</div>}
              {crInfo && !crInfo.connected && (
                <div className="notice" style={{ marginBottom: 10 }}>
                  尚未连接 CrewRouter，请到「设置 → 连接与模型」连接后再开启。
                </div>
              )}
              {crInfo?.connected && crInfo.error && (
                <div className="notice err" style={{ marginBottom: 10 }}>{crInfo.error}</div>
              )}
              {crInfo?.connected && !crInfo.error && !crInfo.barkConfigured && (
                <div className="small muted" style={{ marginBottom: 10, lineHeight: 1.6 }}>
                  已连接 CrewRouter，但你在 CrewRouter 的「通知设置」里还未开启 Bark 推送或未填写 Server Key。请先在 CrewRouter 控制台开启 Bark，再回来测试。
                </div>
              )}
              {crInfo?.connected && crInfo.barkConfigured && (
                <div className="small ok-text" style={{ marginBottom: 10 }}>
                  CrewRouter Bark 通道已就绪（服务地址：{crInfo.endpoint}）
                </div>
              )}
              {crInfo?.last?.lastSuccessAt && (
                <div className="small muted" style={{ marginBottom: 8 }}>
                  最近一次推送成功：{formatTime(crInfo.last.lastSuccessAt)}
                </div>
              )}
              {prefs?.crewrouterPush && crInfo?.last?.lastError && (
                <div className="small err-text" style={{ marginBottom: 8 }}>上次推送失败：{crInfo.last.lastError}</div>
              )}

              <div className="row" style={{ gap: 8 }}>
                <button
                  type="button"
                  className="btn"
                  disabled={crTesting || (crInfo != null && !crInfo.connected)}
                  onClick={testCrewRouterPush}
                >
                  {crTesting ? "推送中…" : "发送测试通知"}
                </button>
              </div>
              {crMsg && <div className={`notice ${crMsg.kind === "err" ? "err" : ""}`} style={{ marginTop: 10 }}>{crMsg.text}</div>}
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
