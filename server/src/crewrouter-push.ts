import type { AppConfig } from "./config.js";
import type { DB } from "./db.js";
import { getSetting, setSetting } from "./db.js";
import { getAccessToken, getActiveConnection } from "./crewrouter.js";
import { getPrefs, type NotificationRow } from "./notifications.js";

export interface CrewRouterPushStatus {
  lastAttemptAt?: string;
  lastSuccessAt?: string;
  lastError?: string | null;
  lastTitle?: string;
}

interface CrewRouterBarkSettingsResponse {
  barkEnabled?: boolean;
  barkServerKey?: string;
  barkEndpoint?: string;
}

async function fetchBarkSettings(db: DB, config: AppConfig, userId: string) {
  const conn = await getActiveConnection(db, userId);
  if (!conn) return { connected: false as const };
  // Uses the user's CrewRouter OAuth token (scope console:read suffices for this endpoint).
  const token = await getAccessToken(db, config, conn);
  const res = await fetch(`${conn.base_url}/api/user/notification-settings`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) {
    throw new Error(`读取 CrewRouter 通知设置失败（HTTP ${res.status}），请到设置页重新连接 CrewRouter`);
  }
  const data = (await res.json()) as CrewRouterBarkSettingsResponse;
  const serverKey = String(data.barkServerKey || "").trim();
  const endpoint = String(data.barkEndpoint || "https://api.day.app").trim().replace(/\/+$/, "");
  return {
    connected: true as const,
    barkEnabled: data.barkEnabled === true,
    serverKey,
    endpoint,
  };
}

function validBarkEndpoint(endpoint: string): boolean {
  try {
    const u = new URL(endpoint);
    return (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password;
  } catch {
    return false;
  }
}

export function getPushStatus(db: DB, userId: string): CrewRouterPushStatus {
  return getSetting<CrewRouterPushStatus>(db, `crewrouter_push_status:${userId}`, {});
}

export function recordPushStatus(db: DB, userId: string, patch: Partial<CrewRouterPushStatus>): void {
  setSetting(db, `crewrouter_push_status:${userId}`, { ...getPushStatus(db, userId), ...patch });
}

export async function getCrewRouterPushInfo(db: DB, config: AppConfig, userId: string) {
  const prefs = getPrefs(db, userId);
  const last = getPushStatus(db, userId);
  try {
    const s = await fetchBarkSettings(db, config, userId);
    if (!s.connected) {
      return {
        connected: false,
        enabled: prefs.crewrouterPush,
        barkEnabled: false,
        barkConfigured: false,
        endpoint: null,
        error: null as string | null,
        last,
      };
    }
    return {
      connected: true,
      enabled: prefs.crewrouterPush,
      barkEnabled: s.barkEnabled,
      barkConfigured: s.barkEnabled && Boolean(s.serverKey),
      endpoint: s.endpoint,
      error: null as string | null,
      last,
    };
  } catch (err) {
    return {
      connected: true,
      enabled: prefs.crewrouterPush,
      barkEnabled: false,
      barkConfigured: false,
      endpoint: null,
      error: err instanceof Error ? err.message : String(err),
      last,
    };
  }
}

/**
 * Sends a push through the Bark channel configured in CrewRouter using the exact
 * request shape CrewRouter's own sendBark uses (POST <endpoint>/<serverKey> JSON).
 */
export async function sendCrewRouterBark(
  db: DB,
  config: AppConfig,
  userId: string,
  title: string,
  body: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const s = await fetchBarkSettings(db, config, userId);
    if (!s.connected) return { ok: false, error: "未连接 CrewRouter，请先在「设置 → 连接与模型」连接 CrewRouter" };
    if (!validBarkEndpoint(s.endpoint)) return { ok: false, error: "CrewRouter 中的 Bark 服务地址无效（仅支持 http/https）" };
    if (!s.serverKey) return { ok: false, error: "CrewRouter 中尚未填写 Bark Server Key，请先在 CrewRouter「通知设置」中配置" };
    if (!s.barkEnabled) return { ok: false, error: "CrewRouter 中的 Bark 推送开关未开启，请先在 CrewRouter「通知设置」中开启 Bark" };

    const res = await fetch(`${s.endpoint}/${encodeURIComponent(s.serverKey)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        title: title.slice(0, 200),
        body: (body || "").slice(0, 4000),
        group: "DetExam",
      }),
      signal: AbortSignal.timeout(10_000),
      // Never follow redirects with the secret key in the URL path.
      redirect: "error",
    });
    if (!res.ok) {
      const text = (await res.text().catch(() => "")).slice(0, 200);
      return { ok: false, error: `Bark 推送返回 HTTP ${res.status}${text ? `：${text}` : ""}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function inQuietHours(qh: { start: string; end: string } | null, date = new Date()): boolean {
  if (!qh || !qh.start || !qh.end) return false;
  const cur = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  if (qh.start <= qh.end) return cur >= qh.start && cur < qh.end;
  return cur >= qh.start || cur < qh.end;
}

/** Invoked asynchronously after a local notification row is committed. */
export async function maybePushViaCrewRouter(db: DB, config: AppConfig, row: NotificationRow): Promise<void> {
  const prefs = getPrefs(db, row.user_id);
  if (!prefs.crewrouterPush) return;
  if (prefs.categories[row.category] === false) return;
  if (inQuietHours(prefs.quietHours)) return;

  const res = await sendCrewRouterBark(db, config, row.user_id, row.title, row.body ?? "");
  const now = new Date().toISOString();
  if (res.ok) {
    recordPushStatus(db, row.user_id, { lastAttemptAt: now, lastSuccessAt: now, lastError: null, lastTitle: row.title });
  } else {
    recordPushStatus(db, row.user_id, { lastAttemptAt: now, lastError: res.error, lastTitle: row.title });
    console.warn(`[crewrouter-push] push failed for user ${row.user_id}: ${res.error}`);
  }
}
