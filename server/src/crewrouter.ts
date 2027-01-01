import crypto from "node:crypto";
import type { AppConfig } from "./config.js";
import type { DB } from "./db.js";
import { getSetting, setSetting } from "./db.js";
import { decrypt, encrypt, pkceChallenge, randomToken } from "./crypto.js";
import {
  bloraCrewRouterConfigPath,
  removeBloraCrewRouterConfig,
  syncConnectionFromBloraFile,
  writeBloraCrewRouterConfig,
} from "./blora-crewrouter.js";
import { withCrewRouterLock } from "./crewrouter-lock.js";

export interface CrewRouterConfig {
  baseUrl: string;
  clientId: string;
  scope: string;
}

export interface ConnectionRow {
  id: string;
  user_id: string;
  base_url: string;
  client_id: string;
  scope: string;
  access_token_enc: string;
  refresh_token_enc: string | null;
  access_expires_at: string;
  refresh_expires_at: string | null;
  crewrouter_username: string | null;
  status: string;
  last_refresh_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
  api_key_id?: string | number | null;
}

export interface DynamicClientRecord {
  clientId: string;
  redirectUri: string;
  scope: string;
  clientName: string;
  registeredAt: string;
}

type DynamicClientMap = Record<string, DynamicClientRecord>;

function normalizeRedirectKey(redirectUri: string): string {
  try {
    const url = new URL(redirectUri);
    // Loopback redirects ignore the port per RFC 8252, so reuse the registration across port changes.
    if (["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname)) {
      return `${url.protocol}//${url.hostname}${url.pathname}`;
    }
    return `${url.protocol}//${url.host}${url.pathname}${url.search}`;
  } catch {
    return redirectUri;
  }
}

function dynamicKey(baseUrl: string, redirectUri: string): string {
  return `${baseUrl}|${normalizeRedirectKey(redirectUri)}`;
}

export function getDynamicClient(db: DB, baseUrl: string, redirectUri: string): DynamicClientRecord | null {
  const map = getSetting<DynamicClientMap>(db, "crewrouter_dynamic_clients", {});
  return map[dynamicKey(baseUrl, redirectUri)] ?? null;
}

export function saveDynamicClient(db: DB, baseUrl: string, record: DynamicClientRecord): void {
  const map = getSetting<DynamicClientMap>(db, "crewrouter_dynamic_clients", {});
  map[dynamicKey(baseUrl, record.redirectUri)] = record;
  setSetting(db, "crewrouter_dynamic_clients", map);
}

async function discoverRegistrationEndpoint(baseUrl: string): Promise<string> {
  try {
    const res = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(6_000),
    });
    if (res.ok) {
      const meta = (await res.json()) as { registration_endpoint?: unknown };
      if (typeof meta.registration_endpoint === "string" && meta.registration_endpoint.startsWith("http")) {
        return meta.registration_endpoint;
      }
    }
  } catch {
    // fall through to conventional path
  }
  return `${baseUrl}/oauth/register`;
}

/**
 * RFC 7591 dynamic client registration (public client, no secret).
 * Returns null when the server does not support dynamic registration.
 */
export async function registerDynamicClient(
  baseUrl: string,
  opts: { redirectUri: string; scope: string; clientName?: string },
): Promise<DynamicClientRecord | null> {
  const endpoint = await discoverRegistrationEndpoint(baseUrl);
  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        client_name: opts.clientName ?? "DetExam",
        redirect_uris: [opts.redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: opts.scope,
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  const text = await res.text();
  try {
    const data = JSON.parse(text) as { client_id?: unknown; scope?: unknown };
    if (typeof data.client_id !== "string" || !data.client_id) return null;
    // Some servers narrow the requested scopes (e.g. older CrewRouter versions
    // that don't know console:read). Authorize with what was actually granted.
    const grantedScope =
      typeof data.scope === "string" && data.scope.trim() ? data.scope.trim() : opts.scope;
    return {
      clientId: data.client_id,
      redirectUri: opts.redirectUri,
      scope: grantedScope,
      clientName: opts.clientName ?? "DetExam",
      registeredAt: new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function getCrewRouterConfig(db: DB, config: AppConfig): CrewRouterConfig {
  const saved = getSetting<Partial<CrewRouterConfig>>(db, "crewrouter_config", {});
  return {
    baseUrl: (saved.baseUrl ?? config.crewrouterBaseUrl).replace(/\/+$/, ""),
    clientId: saved.clientId ?? config.crewrouterClientId,
    scope: saved.scope ?? config.crewrouterScope,
  };
}

export function saveCrewRouterConfig(db: DB, patch: Partial<CrewRouterConfig>): CrewRouterConfig {
  const current = getSetting<Partial<CrewRouterConfig>>(db, "crewrouter_config", {});
  const next = { ...current, ...patch };
  if (next.baseUrl) next.baseUrl = next.baseUrl.replace(/\/+$/, "");
  setSetting(db, "crewrouter_config", next);
  return next as CrewRouterConfig;
}

export function isAllowedRedirectUri(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol === "https:") return true;
    if (url.protocol === "http:") {
      return ["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname);
    }
    return false;
  } catch {
    return false;
  }
}

/** Incoming browser origin, honouring reverse-proxy headers. */
export function requestOrigin(req: { protocol: string; headers: Record<string, unknown> }): string {
  const protoHeader = req.headers["x-forwarded-proto"];
  const hostHeader = req.headers["x-forwarded-host"] ?? req.headers.host;
  const proto = (typeof protoHeader === "string" && protoHeader.split(",")[0].trim()) || req.protocol || "http";
  const host = (typeof hostHeader === "string" && hostHeader.split(",")[0].trim()) || "127.0.0.1";
  return `${proto}://${host}`;
}

export function buildRedirectUri(
  config: AppConfig,
  opts: { db?: DB; origin?: string } = {},
): string {
  if (config.crewrouterRedirectUri) return config.crewrouterRedirectUri;
  if (opts.db) {
    const saved = getSetting<{ redirectUri?: string }>(opts.db, "crewrouter_config", {});
    if (saved.redirectUri && saved.redirectUri.trim()) return saved.redirectUri.trim();
  }
  const origin = opts.origin ?? `http://127.0.0.1:${config.port}`;
  return `${origin.replace(/\/+$/, "")}/api/auth/crewrouter/callback`;
}

export function normalizeBaseUrl(input: string): string | null {
  let value = input.trim().replace(/\/+$/, "");
  if (!value) return null;
  if (!/^https?:\/\//i.test(value)) value = `https://${value}`;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!url.hostname) return null;
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

export function createOAuthState(
  db: DB,
  opts: {
    redirectUri: string;
    mode: "login" | "link";
    linkUserId?: string | null;
    baseUrl?: string;
    clientId?: string;
    scope?: string;
  },
): { state: string; verifier: string; challenge: string } {
  const state = randomToken(24);
  const verifier = randomToken(48);
  const now = Date.now();
  db.prepare("DELETE FROM oauth_states WHERE expires_at < ?").run(new Date(now).toISOString());
  db.prepare(
    `INSERT INTO oauth_states (state, verifier, redirect_uri, mode, link_user_id, base_url, client_id, scope, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    state,
    verifier,
    opts.redirectUri,
    opts.mode,
    opts.linkUserId ?? null,
    opts.baseUrl ?? null,
    opts.clientId ?? null,
    opts.scope ?? null,
    new Date(now).toISOString(),
    new Date(now + 10 * 60 * 1000).toISOString(),
  );
  return { state, verifier, challenge: pkceChallenge(verifier) };
}

export interface OAuthStateRow {
  state: string;
  verifier: string;
  redirect_uri: string;
  mode: "login" | "link";
  link_user_id: string | null;
  base_url: string | null;
  client_id: string | null;
  scope: string | null;
  expires_at: string;
}

export function consumeOAuthState(db: DB, state: string): OAuthStateRow | null {
  const row = db.prepare("SELECT * FROM oauth_states WHERE state = ?").get(state) as OAuthStateRow | undefined;
  if (!row) return null;
  db.prepare("DELETE FROM oauth_states WHERE state = ?").run(state);
  if (new Date(row.expires_at).getTime() < Date.now()) return null;
  return row;
}

export function authorizeUrl(cfg: CrewRouterConfig, redirectUri: string, state: string, challenge: string): string {
  const url = new URL(`${cfg.baseUrl}/oauth/authorize`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", cfg.clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", cfg.scope);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

export async function exchangeCode(
  cfg: CrewRouterConfig,
  redirectUri: string,
  code: string,
  verifier: string,
): Promise<TokenResponse> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: cfg.clientId,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });
  const res = await fetch(`${cfg.baseUrl}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`token exchange failed (${res.status}): ${text.slice(0, 300)}`);
  const data = JSON.parse(text) as TokenResponse;
  if (!data.access_token) throw new Error("token exchange returned no access_token");
  return data;
}

export async function revokeToken(cfg: CrewRouterConfig, token: string, hint: "access_token" | "refresh_token"): Promise<void> {
  try {
    await fetch(`${cfg.baseUrl}/oauth/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token, token_type_hint: hint, client_id: cfg.clientId }),
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    // best-effort revocation
  }
}

export interface CrewRouterIdentity {
  username: string;
  displayName?: string;
  avatarUrl?: string;
}

/**
 * CrewRouter's leaderboard exposes the signed-in user's avatar (the /oauth/me
 * endpoint only carries username + scopes). Best-effort: requires console:read.
 */
async function fetchAvatarByUsername(
  baseUrl: string,
  accessToken: string,
  username: string,
): Promise<string | undefined> {
  try {
    const base = baseUrl.replace(/\/+$/, "");
    const res = await fetch(`${base}/api/user/leaderboard?days=all&q=${encodeURIComponent(username)}`, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return undefined;
    const data = (await res.json()) as { leaderboard?: Array<Record<string, unknown>> };
    const rows = Array.isArray(data.leaderboard) ? data.leaderboard : [];
    const row = rows.find((r) => r.isCurrentUser === true) ?? rows.find((r) => r.username === username);
    const avatar = row && typeof row.avatar === "string" ? row.avatar.trim() : "";
    if (!avatar) return undefined;
    return /^https?:\/\//i.test(avatar) ? avatar : `${base}/${avatar.replace(/^\/+/, "")}`;
  } catch {
    return undefined;
  }
}

export async function fetchIdentity(baseUrl: string, accessToken: string): Promise<CrewRouterIdentity | null> {
  try {
    const res = await fetch(`${baseUrl}/oauth/me`, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const raw = (await res.json()) as Record<string, unknown>;
    const data = ((raw.user ?? raw.account ?? raw) as Record<string, unknown>) ?? {};
    const username = String(data.username ?? data.name ?? data.nickname ?? "").trim();
    if (!username) return null;
    const inlineAvatar = data.avatar ? String(data.avatar) : data.avatar_url ? String(data.avatar_url) : undefined;
    const avatarUrl = inlineAvatar ?? (await fetchAvatarByUsername(baseUrl, accessToken, username));
    return {
      username,
      displayName: data.nickname ? String(data.nickname) : data.display_name ? String(data.display_name) : undefined,
      avatarUrl,
    };
  } catch {
    return null;
  }
}

export interface DeviceCodeResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval?: number;
}

export async function startDeviceAuthorization(
  baseUrl: string,
  clientId: string,
  scope: string,
): Promise<DeviceCodeResponse> {
  const res = await fetch(`${baseUrl}/oauth/device/code`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ client_id: clientId, scope }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok) {
    let detail = text.slice(0, 200);
    try {
      const j = JSON.parse(text) as { error?: string; error_description?: string };
      detail = j.error_description || j.error || detail;
    } catch {
      // keep raw
    }
    throw new Error(`设备授权申请失败（${res.status}）：${detail}`);
  }
  const data = JSON.parse(text) as DeviceCodeResponse;
  if (!data.device_code || !data.user_code || !data.verification_uri) {
    throw new Error("设备授权响应缺少必要字段");
  }
  return data;
}

export type DevicePollResult =
  | { status: "pending" }
  | { status: "slow_down" }
  | { status: "error"; error: string }
  | { status: "approved"; tokens: TokenResponse };

export async function pollDeviceToken(baseUrl: string, clientId: string, deviceCode: string): Promise<DevicePollResult> {
  const res = await fetch(`${baseUrl}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: deviceCode,
      client_id: clientId,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    data = {};
  }
  if (res.ok) {
    const tokens = data as unknown as TokenResponse;
    if (!tokens.access_token) return { status: "error", error: "令牌响应缺少 access_token" };
    return { status: "approved", tokens };
  }
  const err = String(data.error ?? "");
  if (err === "authorization_pending") return { status: "pending" };
  if (err === "slow_down") return { status: "slow_down" };
  if (err === "access_denied") return { status: "error", error: "用户在 CrewRouter 拒绝了授权" };
  if (err === "expired_token") return { status: "error", error: "设备码已过期，请重新登录" };
  return { status: "error", error: String(data.error_description ?? err ?? `HTTP ${res.status}`) };
}

export function saveConnection(
  db: DB,
  config: AppConfig,
  userId: string,
  cfg: CrewRouterConfig,
  tokens: TokenResponse,
  username: string | null,
): ConnectionRow {
  const now = new Date();
  const accessExpires = new Date(now.getTime() + (tokens.expires_in ?? 900) * 1000).toISOString();
  const refreshExpires = tokens.refresh_token
    ? new Date(now.getTime() + 30 * 24 * 3600 * 1000).toISOString()
    : null;
  const existing = db
    .prepare("SELECT * FROM crewrouter_connections WHERE user_id = ? AND base_url = ?")
    .get(userId, cfg.baseUrl) as ConnectionRow | undefined;
  const accessEnc = encrypt(tokens.access_token, config.masterKey);
  const refreshEnc = tokens.refresh_token ? encrypt(tokens.refresh_token, config.masterKey) : null;
  if (existing) {
    db.prepare(
      `UPDATE crewrouter_connections SET client_id = ?, scope = ?, access_token_enc = ?, refresh_token_enc = COALESCE(?, refresh_token_enc),
       access_expires_at = ?, refresh_expires_at = COALESCE(?, refresh_expires_at), crewrouter_username = ?, status = 'active', updated_at = ?
       WHERE id = ?`,
    ).run(
      cfg.clientId,
      tokens.scope ?? cfg.scope,
      accessEnc,
      refreshEnc,
      accessExpires,
      refreshExpires,
      username ?? existing.crewrouter_username,
      now.toISOString(),
      existing.id,
    );
    const saved = db.prepare("SELECT * FROM crewrouter_connections WHERE id = ?").get(existing.id) as ConnectionRow;
    try {
      writeBloraCrewRouterConfig(config, saved);
    } catch {
      // Blora config is best-effort; the connection itself is saved.
    }
    return saved;
  }
  const id = crypto.randomUUID();
  db.prepare(
    `INSERT INTO crewrouter_connections (id, user_id, base_url, client_id, scope, access_token_enc, refresh_token_enc, access_expires_at, refresh_expires_at, crewrouter_username, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
  ).run(
    id,
    userId,
    cfg.baseUrl,
    cfg.clientId,
    tokens.scope ?? cfg.scope,
    accessEnc,
    refreshEnc,
    accessExpires,
    refreshExpires,
    username,
    now.toISOString(),
    now.toISOString(),
  );
  const saved = db.prepare("SELECT * FROM crewrouter_connections WHERE id = ?").get(id) as ConnectionRow;
  try {
    writeBloraCrewRouterConfig(config, saved);
  } catch {
    // best-effort
  }
  return saved;
}


const inflightRefresh = new Map<string, Promise<ConnectionRow>>();

export async function getActiveConnection(db: DB, userId: string): Promise<ConnectionRow | null> {
  return (
    (db
      .prepare(
        "SELECT * FROM crewrouter_connections WHERE user_id = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 1",
      )
      .get(userId) as ConnectionRow | undefined) ?? null
  );
}

/**
 * Latest connection for a user in any state. Used to recover a connection that
 * was previously marked expired when the refresh chain can prove it is alive
 * again (e.g. Blora refreshed the shared token file).
 */
export async function getLatestConnection(db: DB, userId: string): Promise<ConnectionRow | null> {
  return (
    (db
      .prepare("SELECT * FROM crewrouter_connections WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1")
      .get(userId) as ConnectionRow | undefined) ?? null
  );
}

export async function refreshConnection(db: DB, config: AppConfig, connectionId: string): Promise<ConnectionRow> {
  const key = connectionId;
  const existing = inflightRefresh.get(key);
  if (existing) return existing;
  const promise = withCrewRouterLock(
    bloraCrewRouterConfigPath(config) + ".lock",
    () => doRefresh(db, config, connectionId),
  ).finally(() => inflightRefresh.delete(key));
  inflightRefresh.set(key, promise);
  return promise;
}

/**
 * CrewRouter only answers with a definitive credential failure as HTTP 400
 * `invalid_grant` (revoked, expired or replayed refresh token). Any other
 * error — timeouts, 5xx from the gateway, aborted sockets — is transient and
 * must keep the connection usable so the next request can retry.
 */
function isDefinitiveRefreshFailure(status: number, body: string): boolean {
  if (status === 400) {
    try {
      const data = JSON.parse(body) as { error?: unknown };
      return data.error === "invalid_grant" || data.error === "unauthorized_client";
    } catch {
      return true;
    }
  }
  return status === 401;
}

class RefreshCooldownError extends Error {}
const transientRefreshFailures = new Map<string, { at: number; message: string }>();
const TRANSIENT_RETRY_MS = 15_000;

async function doRefresh(db: DB, config: AppConfig, connectionId: string): Promise<ConnectionRow> {
  const initial = db.prepare("SELECT * FROM crewrouter_connections WHERE id = ?").get(connectionId) as
    | ConnectionRow
    | undefined;
  if (!initial) throw new Error("connection not found");
  if (initial.status !== "active") throw new Error("connection is not active");

  // Re-read inside the lock: another caller (or Blora Agent) may have rotated
  // the single-use refresh token while we were waiting for it.
  const latest = db.prepare("SELECT * FROM crewrouter_connections WHERE id = ?").get(connectionId) as
    | ConnectionRow
    | undefined;
  if (!latest || latest.status !== "active") throw new Error("connection is not active");
  const synced = syncConnectionFromBloraFile(db, config, latest);
  if (synced.access_token_enc !== latest.access_token_enc) {
    const expiresAt = new Date(synced.access_expires_at).getTime();
    if (expiresAt - Date.now() >= 120_000) {
      transientRefreshFailures.delete(connectionId);
      return synced;
    }
  }
  const row = synced;

  const cooldown = transientRefreshFailures.get(connectionId);
  if (cooldown && Date.now() - cooldown.at < TRANSIENT_RETRY_MS) {
    throw new RefreshCooldownError(cooldown.message);
  }

  if (!row.refresh_token_enc) {
    markExpired(db, connectionId, config);
    throw new Error("connection has no refresh token");
  }
  const refreshToken = decrypt(row.refresh_token_enc, config.masterKey);
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: row.client_id,
  });
  let res: Response;
  try {
    res = await fetch(`${row.base_url}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    const message = `token refresh failed: ${err instanceof Error ? err.message : String(err)}`;
    transientRefreshFailures.set(connectionId, { at: Date.now(), message });
    throw new Error(message);
  }
  const text = await res.text();
  if (!res.ok) {
    if (!isDefinitiveRefreshFailure(res.status, text)) {
      const message = `token refresh temporarily unavailable (${res.status})`;
      transientRefreshFailures.set(connectionId, { at: Date.now(), message });
      throw new Error(message);
    }
    // invalid_grant / revoked: the refresh chain is dead. Never reuse an old refresh token.
    markExpired(db, connectionId, config);
    throw new Error(`token refresh rejected (${res.status})`);
  }
  const tokens = JSON.parse(text) as TokenResponse;
  if (!tokens.access_token) {
    markExpired(db, connectionId, config);
    throw new Error("token refresh returned no access_token");
  }
  transientRefreshFailures.delete(connectionId);
  const now = new Date();
  const accessExpires = new Date(now.getTime() + (tokens.expires_in ?? 900) * 1000).toISOString();
  const refreshExpires = tokens.refresh_token
    ? new Date(now.getTime() + 30 * 24 * 3600 * 1000).toISOString()
    : row.refresh_expires_at;
  // Rotate atomically: write the new pair immediately so the old refresh token is never replayed.
  db.prepare(
    `UPDATE crewrouter_connections SET access_token_enc = ?, refresh_token_enc = ?, access_expires_at = ?, refresh_expires_at = ?, last_refresh_at = ?, updated_at = ? WHERE id = ?`,
  ).run(
    encrypt(tokens.access_token, config.masterKey),
    tokens.refresh_token ? encrypt(tokens.refresh_token, config.masterKey) : row.refresh_token_enc,
    accessExpires,
    refreshExpires,
    now.toISOString(),
    now.toISOString(),
    connectionId,
  );
  const updated = db.prepare("SELECT * FROM crewrouter_connections WHERE id = ?").get(connectionId) as ConnectionRow;
  try {
    // Already inside the refresh lock — write the shared Blora file directly.
    writeBloraCrewRouterConfig(config, updated);
  } catch {
    // best-effort
  }
  return updated;
}

function markExpired(db: DB, connectionId: string, config?: AppConfig): void {
  db.prepare("UPDATE crewrouter_connections SET status = 'expired', updated_at = ? WHERE id = ?").run(
    new Date().toISOString(),
    connectionId,
  );
  // Only drop Blora's copy when no other connection is active for any user;
  // the file is shared by the Blora Web process.
  const remaining = db
    .prepare("SELECT COUNT(*) AS n FROM crewrouter_connections WHERE status = 'active'")
    .get() as { n: number };
  if (config && remaining.n === 0) removeBloraCrewRouterConfig(config);
}

export async function getAccessToken(db: DB, config: AppConfig, connection: ConnectionRow): Promise<string> {
  // Pick up tokens refreshed by Blora Agent (shared OAuth chain) before checking expiry.
  const current = syncConnectionFromBloraFile(db, config, connection);
  const expiresAt = new Date(current.access_expires_at).getTime();
  if (expiresAt - Date.now() < 120_000) {
    const fresh = await refreshConnection(db, config, current.id);
    return decrypt(fresh.access_token_enc, config.masterKey);
  }
  return decrypt(current.access_token_enc, config.masterKey);
}

/**
 * Recover a connection marked expired if the shared Blora token file proves
 * the OAuth chain is still alive (e.g. a transient 5xx during an earlier
 * refresh incorrectly expired it, or Blora rotated it successfully).
 */
export function recoverExpiredConnection(db: DB, config: AppConfig, userId: string): ConnectionRow | null {
  const latest = db
    .prepare("SELECT * FROM crewrouter_connections WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1")
    .get(userId) as ConnectionRow | undefined;
  if (!latest || latest.status === "active") return latest ?? null;
  const file = syncConnectionFromBloraFile(db, config, { ...latest, status: "active" });
  if (file.access_token_enc === latest.access_token_enc) return latest;
  const expiresAt = new Date(file.access_expires_at).getTime();
  if (expiresAt <= Date.now()) return latest;
  if (latest.refresh_expires_at && new Date(latest.refresh_expires_at).getTime() <= Date.now()) return latest;
  db.prepare("UPDATE crewrouter_connections SET status = 'active', updated_at = ? WHERE id = ?").run(
    new Date().toISOString(),
    latest.id,
  );
  transientRefreshFailures.delete(latest.id);
  return db.prepare("SELECT * FROM crewrouter_connections WHERE id = ?").get(latest.id) as ConnectionRow;
}

export async function fetchModels(
  baseUrl: string,
  accessToken: string,
): Promise<{ id: string; raw: Record<string, unknown> }[]> {
  const res = await fetch(`${baseUrl}/v1/models`, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`models request failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  const data = (await res.json()) as { data?: Array<Record<string, unknown>> };
  const list = Array.isArray(data.data) ? data.data : [];
  return list
    .map((m) => ({ id: String(m.id ?? ""), raw: m }))
    .filter((m) => m.id);
}

export interface ModelNameMeta {
  name?: string;
  alias?: string;
  provider?: string;
  series?: string;
  description?: string;
  upstreamId?: string;
}

export interface ModelInfo {
  id: string;
  /** Human-friendly label; falls back to the id when no metadata is available. */
  name: string;
  provider?: string;
  series?: string;
  description?: string;
  upstreamId?: string;
}

export interface ModelListResult {
  models: ModelInfo[];
  /** Whether human-readable names were loaded from CrewRouter's model library. */
  namesAvailable: boolean;
  /** True when the OAuth token lacks the console:read scope needed for model names. */
  insufficientScope: boolean;
}

/**
 * Read model names / providers from the CrewRouter console API. The gateway's
 * /v1/models endpoint only returns opaque model ids for OAuth tokens.
 * Best-effort: older servers or tokens without console:read just yield no names.
 */
export async function fetchModelNames(
  baseUrl: string,
  accessToken: string,
): Promise<{ ok: boolean; insufficientScope: boolean; byId: Map<string, ModelNameMeta> }> {
  const byId = new Map<string, ModelNameMeta>();
  try {
    const res = await fetch(`${baseUrl}/api/user/models`, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      let insufficientScope = res.status === 403;
      if (insufficientScope) {
        try {
          const text = await res.text();
          const body = JSON.parse(text) as { code?: unknown; error?: unknown };
          insufficientScope =
            body.code === "insufficient_scope" || String(body.error ?? "").includes("授权范围");
        } catch {
          // keep status-based guess
        }
      }
      return { ok: false, insufficientScope, byId };
    }
    const data = (await res.json()) as unknown;
    const rows = Array.isArray(data)
      ? data
      : Array.isArray((data as { data?: unknown })?.data)
        ? ((data as { data: unknown[] }).data)
        : [];
    for (const raw of rows) {
      if (!raw || typeof raw !== "object") continue;
      const row = raw as Record<string, unknown>;
      const id = typeof row.id === "string" ? row.id : "";
      if (!id) continue;
      const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
      byId.set(id, {
        name: str(row.name),
        alias: str(row.alias),
        provider: str(row.provider_name) ?? str(row.provider),
        series: str(row.series),
        description: str(row.description),
        upstreamId: str(row.upstream_model_id),
      });
    }
    return { ok: true, insufficientScope: false, byId };
  } catch {
    return { ok: false, insufficientScope: false, byId };
  }
}

export async function fetchModelsWithNames(
  baseUrl: string,
  accessToken: string,
): Promise<ModelListResult> {
  const [rawModels, meta] = await Promise.all([
    fetchModels(baseUrl, accessToken),
    fetchModelNames(baseUrl, accessToken),
  ]);
  const models: ModelInfo[] = rawModels.map(({ id, raw }) => {
    const info = meta.byId.get(id);
    const rawName =
      typeof raw.name === "string" && raw.name.trim()
        ? raw.name.trim()
        : typeof raw.display_name === "string" && raw.display_name.trim()
          ? raw.display_name.trim()
          : typeof raw.displayName === "string" && raw.displayName.trim()
            ? raw.displayName.trim()
            : "";
    const name = info?.name || info?.alias || rawName || id;
    const rawDescription =
      typeof raw.description === "string" && raw.description.trim() ? raw.description.trim() : undefined;
    return {
      id,
      name,
      provider: info?.provider,
      series: info?.series,
      description: rawDescription ?? info?.description,
      upstreamId: info?.upstreamId,
    };
  });
  const named = models.some((m) => m.name && m.name !== m.id);
  return {
    models,
    namesAvailable: meta.ok || named,
    insufficientScope: meta.insufficientScope,
  };
}
