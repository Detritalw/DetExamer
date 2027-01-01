import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppConfig } from "./config.js";
import type { DB } from "./db.js";
import { getSetting, setSetting } from "./db.js";
import {
  SESSION_COOKIE,
  createLocalUser,
  createSession,
  destroySession,
  getSessionUser,
  hashPassword,
  isSecureRequest,
  requireUser,
  sessionCookieOptions,
  sessionTokensFromRequest,
  userCount,
  validateUsername,
  verifyPassword,
  type UserRow,
} from "./auth.js";
import {
  buildRedirectUri,
  consumeOAuthState,
  exchangeCode,
  fetchIdentity,
  fetchModelsWithNames,
  getAccessToken,
  getActiveConnection,
  getCrewRouterConfig,
  getDynamicClient,
  getLatestConnection,
  isAllowedRedirectUri,
  pollDeviceToken,
  recoverExpiredConnection,
  requestOrigin,
  startDeviceAuthorization,
  normalizeBaseUrl,
  registerDynamicClient,
  revokeToken,
  saveConnection,
  saveCrewRouterConfig,
  saveDynamicClient,
} from "./crewrouter.js";
import {
  createNotification,
  getPrefs,
  listNotifications,
  markRead,
  savePrefs,
  subscribeNotifications,
  unreadCount,
  type NotificationPrefs,
} from "./notifications.js";
import type { GatewayKeyRegistry } from "./gateway.js";
import { AgentManager, getAgentSettings } from "./agent.js";
import { decrypt, encrypt } from "./crypto.js";
import { removeBloraCrewRouterConfig } from "./blora-crewrouter.js";
import { getCrewRouterPushInfo, recordPushStatus, sendCrewRouterBark } from "./crewrouter-push.js";
import type { BloraWebManager } from "./blora-web.js";

interface Ctx {
  db: DB;
  config: AppConfig;
  keys: GatewayKeyRegistry;
  agents: AgentManager;
  bloraWeb?: BloraWebManager;
}

const MODEL_NAMES_SCOPE = "console:read";

function addScope(scope: string, extra: string): string {
  const parts = String(scope || "").split(/\s+/).filter(Boolean);
  if (!parts.includes(extra)) parts.push(extra);
  return parts.join(" ");
}

function scopeHas(scope: string, item: string): boolean {
  return String(scope || "").split(/\s+/).includes(item);
}

/**
 * CrewRouter only accepts loopback-http or https redirect URIs for dynamic
 * client registration. Device-code flows (used for non-loopback HTTP access)
 * never use the redirect URI, so register with a loopback placeholder there.
 */
function dynamicRegistrationRedirect(redirectUri: string, port: number): string {
  try {
    const url = new URL(redirectUri);
    const loopback = ["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname);
    if (url.protocol === "https:" || (url.protocol === "http:" && loopback)) return redirectUri;
  } catch {
    // fall through to placeholder
  }
  return `http://127.0.0.1:${port}/api/auth/crewrouter/callback`;
}

function publicUser(u: UserRow) {
  return {
    id: u.id,
    username: u.username,
    displayName: u.display_name,
    avatarUrl: u.avatar_url,
    role: u.role,
  };
}

export function registerRoutes(app: FastifyInstance, ctx: Ctx): void {
  const { db, config, keys, agents, bloraWeb } = ctx;
  const refreshBloraWeb = () => {
    if (bloraWeb?.status().running) bloraWeb.restart().catch(() => {});
  };

  const me = (req: FastifyRequest) => requireUser(db, req);

  // ---------- bootstrap / auth ----------
  app.get("/api/status", async (req) => {
    const user = me(req);
    const initialized = userCount(db) > 0;
    let version = "0.1.0";
    try {
      const pkgPath = path.resolve(import.meta.dirname, "..", "..", "package.json");
      if (fs.existsSync(pkgPath)) version = JSON.parse(fs.readFileSync(pkgPath, "utf8")).version ?? version;
    } catch { /* ignore */ }
    return {
      version,
      initialized,
      user: user ? publicUser(user) : null,
      crewrouter: user ? connectionInfo(db, config, user.id) : null,
      blora: user ? await agents.status(user.id) : null,
    };
  });

  app.post("/api/setup", async (req, reply) => {
    if (userCount(db) > 0) return reply.code(409).send({ error: "已经初始化，请直接登录" });
    const body = (req.body ?? {}) as { username?: string; password?: string; displayName?: string };
    const username = (body.username ?? "").trim();
    const password = body.password ?? "";
    const invalid = validateUsername(username) ?? (password.length < 6 ? "密码至少 6 位" : null);
    if (invalid) return reply.code(400).send({ error: invalid });
    const user = createLocalUser(db, username, (body.displayName ?? username).trim() || username, password, "owner");
    const token = createSession(db, user.id);
    reply.setCookie(SESSION_COOKIE, token, sessionCookieOptions(isSecureRequest(req)));
    return { user: publicUser(user), token };
  });

  app.post("/api/auth/login", async (req, reply) => {
    const body = (req.body ?? {}) as { username?: string; password?: string };
    const username = (body.username ?? "").trim();
    const password = body.password ?? "";
    if (!username) return reply.code(400).send({ error: "请输入用户名" });
    if (!password) return reply.code(400).send({ error: "密码不能为空" });
    const row = db
      .prepare(
        `SELECT u.*, i.secret_hash FROM users u JOIN auth_identities i ON i.user_id = u.id AND i.provider = 'local' WHERE u.username = ?`,
      )
      .get(username) as (UserRow & { secret_hash: string | null }) | undefined;
    if (!row || !row.secret_hash || !verifyPassword(password, row.secret_hash)) {
      return reply.code(401).send({ error: "用户名或密码错误" });
    }
    if (row.status !== "active") return reply.code(403).send({ error: "账号已停用" });
    const token = createSession(db, row.id);
    reply.setCookie(SESSION_COOKIE, token, sessionCookieOptions(isSecureRequest(req)));
    return { user: publicUser(row), token };
  });

  app.post("/api/auth/logout", async (req, reply) => {
    // Destroy both the explicit Bearer session and any Cookie session, so an
    // old Cookie cannot resurrect a logged-out session in a cross-site iframe.
    for (const token of sessionTokensFromRequest(req)) destroySession(db, token);
    const secure = isSecureRequest(req);
    reply.clearCookie(SESSION_COOKIE, { path: "/", secure, sameSite: secure ? "none" : "lax" });
    return { ok: true };
  });

  app.get("/api/auth/me", async (req) => ({ user: me(req) ? publicUser(me(req)!) : null }));

  // ---------- CrewRouter OAuth ----------
  app.get("/api/crewrouter/config", async (req, reply) => {
    if (!me(req)) return reply.code(401).send({ error: "login required" });
    const cfg = getCrewRouterConfig(db, config);
    return { ...cfg, redirectUri: buildRedirectUri(config, { db, origin: requestOrigin(req) }) };
  });

  app.put("/api/crewrouter/config", async (req, reply) => {
    const user = me(req);
    if (!user) return reply.code(401).send({ error: "login required" });
    const body = (req.body ?? {}) as { baseUrl?: string; clientId?: string; scope?: string; redirectUri?: string };
    if (body.baseUrl && !/^https?:\/\//i.test(body.baseUrl)) {
      return reply.code(400).send({ error: "baseUrl 必须以 http(s):// 开头" });
    }
    if (typeof body.redirectUri === "string" && body.redirectUri.trim() && !isAllowedRedirectUri(body.redirectUri.trim())) {
      return reply.code(400).send({
        error: "回调地址只允许 https 或回环 http（127.0.0.1 / localhost / [::1]）",
      });
    }
    saveCrewRouterConfig(db, {
      ...(body.baseUrl ? { baseUrl: body.baseUrl } : {}),
      ...(typeof body.clientId === "string" ? { clientId: body.clientId.trim() } : {}),
      ...(body.scope ? { scope: body.scope } : {}),
      ...(typeof body.redirectUri === "string" ? { redirectUri: body.redirectUri.trim() } : {}),
    });
    const cfg = getCrewRouterConfig(db, config);
    return { ...cfg, redirectUri: buildRedirectUri(config, { db, origin: requestOrigin(req) }) };
  });


  /**
   * DetExam displays the CrewRouter account's name and avatar, so keep the
   * user's profile in sync whenever the identity is refreshed.
   */
  function syncCrewRouterProfile(
    userId: string,
    identity: { username: string; displayName?: string; avatarUrl?: string } | null,
  ): void {
    if (!identity) return;
    const displayName = (identity.displayName ?? identity.username ?? "").trim();
    if (displayName) {
      db.prepare("UPDATE users SET display_name = ? WHERE id = ?").run(displayName, userId);
    }
    if (identity.avatarUrl) {
      db.prepare("UPDATE users SET avatar_url = ? WHERE id = ?").run(identity.avatarUrl, userId);
    }
  }

  function ensureCrewRouterUser(
    identity: { username: string; displayName?: string; avatarUrl?: string } | null,
    username: string,
    mode: string,
    linkUserId: string | null,
  ): string {
    if (mode === "link" && linkUserId) {
      syncCrewRouterProfile(linkUserId, identity);
      return linkUserId;
    }
    const existing = db
      .prepare("SELECT user_id FROM auth_identities WHERE provider = 'crewrouter' AND subject = ?")
      .get(username) as { user_id: string } | undefined;
    if (existing) {
      syncCrewRouterProfile(existing.user_id, identity);
      return existing.user_id;
    }
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    let localUsername = username.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 28) || "crewrouter";
    if (db.prepare("SELECT 1 FROM users WHERE username = ?").get(localUsername)) {
      localUsername = `${localUsername}_${crypto.randomBytes(2).toString("hex")}`;
    }
    db.transaction(() => {
      db.prepare(
        "INSERT INTO users (id, username, display_name, avatar_url, role, status, created_at) VALUES (?, ?, ?, ?, ?, 'active', ?)",
      ).run(
        id,
        localUsername,
        identity?.displayName ?? username,
        identity?.avatarUrl ?? null,
        userCount(db) === 0 ? "owner" : "member",
        now,
      );
      db.prepare(
        "INSERT INTO auth_identities (id, user_id, provider, subject, secret_hash, created_at) VALUES (?, ?, 'crewrouter', ?, NULL, ?)",
      ).run(crypto.randomUUID(), id, username, now);
    })();
    return id;
  }

  function finishCrewRouterConnection(
    userId: string,
    cfg: { baseUrl: string; clientId: string; scope: string },
    tokens: { access_token: string; refresh_token?: string; expires_in?: number; scope?: string },
    username: string | null,
  ): UserRow {
    saveConnection(db, config, userId, cfg, tokens as never, username);
    saveCrewRouterConfig(db, { baseUrl: cfg.baseUrl, clientId: cfg.clientId, scope: cfg.scope });
    const user = db.prepare("SELECT * FROM users WHERE id = ?").get(userId) as UserRow;
    agents.reset(userId).catch(() => {});
    refreshBloraWeb();
    createNotification(db, {
      userId,
      category: "account",
      kind: "crewrouter.connected",
      title: "CrewRouter 账号已连接",
      body: `已连接 ${cfg.baseUrl}，AI 功能可用。`,
      link: "/settings",
    });
    return user;
  }

  function loginWithSession(userId: string, req: FastifyRequest, reply: FastifyReply): string {
    const token = createSession(db, userId);
    reply.setCookie(SESSION_COOKIE, token, sessionCookieOptions(isSecureRequest(req)));
    return token;
  }

  app.get("/api/auth/crewrouter/defaults", async () => {
    const cfg = getCrewRouterConfig(db, config);
    return { baseUrl: cfg.baseUrl, clientId: cfg.clientId };
  });

  app.get("/api/auth/crewrouter/start", async (req, reply) => {
    const user = me(req);
    const query = (req.query ?? {}) as { mode?: string; baseUrl?: string; clientId?: string; upgrade?: string; redirectBase?: string };
    if (!user && query.mode !== "login") return reply.code(401).send({ error: "login required" });
    // Preserve the reverse-proxy base path (e.g. "/exam") across OAuth/device redirects.
    let redirectBase = typeof query.redirectBase === "string" ? query.redirectBase.replace(/\/+$/, "") : "";
    if (!/^(\/[A-Za-z0-9._~-]+)*$/.test(redirectBase) || redirectBase.split("/").includes("..")) redirectBase = "";
    const baseHome = `${redirectBase || ""}/`;
    const base = getCrewRouterConfig(db, config);
    let baseUrl = base.baseUrl;
    if (typeof query.baseUrl === "string" && query.baseUrl.trim()) {
      const normalized = normalizeBaseUrl(query.baseUrl);
      if (!normalized) return reply.code(400).send({ error: "CrewRouter 地址格式不正确" });
      baseUrl = normalized;
    }
    const redirectUri = buildRedirectUri(config, { db, origin: requestOrigin(req) });
    const wantNames = query.upgrade === "names";
    const nameScope = addScope(base.scope, MODEL_NAMES_SCOPE);
    const savedCfg = getSetting<{ clientId?: string }>(db, "crewrouter_config", {});
    const envExplicit = Boolean(process.env.DETEXAM_CREWROUTER_CLIENT_ID);
    const explicitClientId = envExplicit ? base.clientId : (savedCfg.clientId ?? "").trim();
    let scope = base.scope;
    let clientId = typeof query.clientId === "string" && query.clientId.trim() ? query.clientId.trim() : "";
    if (!clientId) {
      if (!wantNames && explicitClientId) {
        // Explicitly configured by the user in settings/env: use as-is.
        clientId = explicitClientId;
      } else {
        // Dynamically registered clients are the only ones whose scopes DetExam
        // controls, so console:read (readable model names) is requested there.
        // "upgrade=names" skips an explicitly configured client that may not allow it.
        const regRedirect = dynamicRegistrationRedirect(redirectUri, config.port);
        const cached = getDynamicClient(db, baseUrl, regRedirect);
        if (cached && (!wantNames || scopeHas(cached.scope, MODEL_NAMES_SCOPE))) {
          clientId = cached.clientId;
          scope = cached.scope || base.scope;
        } else {
          const registered = await registerDynamicClient(baseUrl, {
            redirectUri: regRedirect,
            scope: wantNames ? nameScope : base.scope,
            clientName: "DetExam",
          });
          if (registered) {
            saveDynamicClient(db, baseUrl, registered);
            clientId = registered.clientId;
            scope = registered.scope;
          } else if (cached) {
            clientId = cached.clientId;
            scope = cached.scope || base.scope;
          } else {
            // Older servers or registration disabled: fall back to the default id;
            // updated CrewRouter auto-registers unknown public clients on first authorize.
            clientId = explicitClientId || base.clientId;
          }
        }
      }
    }
    const cfg = { baseUrl, clientId, scope };
    const mode = query.mode === "link" ? "link" : "login";
    if (wantNames && !scopeHas(cfg.scope, MODEL_NAMES_SCOPE)) {
      const page = new URL(mode === "link" ? `${redirectBase}/settings` : baseHome, requestOrigin(req));
      page.searchParams.set("crewrouter", "error");
      page.searchParams.set("reason", "无法申请模型名称权限（CrewRouter 客户端注册失败）");
      return reply.redirect(page.toString());
    }
    // Always use the RFC 8628 device authorization flow: no OAuth callback redirect
    // is needed, so login works cleanly behind reverse proxies and path prefixes.
    try {
      const device = await startDeviceAuthorization(cfg.baseUrl, cfg.clientId, cfg.scope);
      const pendingId = crypto.randomBytes(24).toString("base64url");
      const now = new Date();
      db.prepare(
        `INSERT INTO device_auth (id, mode, link_user_id, base_url, client_id, scope, device_code, user_code, verification_uri, verification_uri_complete, interval_sec, expires_at, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      ).run(
        pendingId,
        mode,
        mode === "link" ? user!.id : null,
        cfg.baseUrl,
        cfg.clientId,
        cfg.scope,
        device.device_code,
        device.user_code,
        device.verification_uri,
        device.verification_uri_complete ?? device.verification_uri,
        Math.max(2, device.interval ?? 5),
        new Date(now.getTime() + (device.expires_in ?? 600) * 1000).toISOString(),
        now.toISOString(),
        now.toISOString(),
      );
      return reply.redirect(`${mode === "link" ? `${redirectBase}/settings` : baseHome}?crewrouter=device&pending=${encodeURIComponent(pendingId)}`);
    } catch (err) {
      const page = new URL(mode === "link" ? `${redirectBase}/settings` : baseHome, requestOrigin(req));
      page.searchParams.set("crewrouter", "error");
      page.searchParams.set("reason", err instanceof Error ? err.message : "设备授权申请失败");
      return reply.redirect(page.toString());
    }
  });

  app.get("/api/auth/crewrouter/callback", async (req, reply) => {
    const query = (req.query ?? {}) as { code?: string; state?: string; error?: string };
    if (query.error) return reply.redirect(`/?crewrouter=error&reason=${encodeURIComponent(query.error)}`);
    if (!query.code || !query.state) return reply.code(400).send({ error: "missing code or state" });
    const state = consumeOAuthState(db, query.state);
    if (!state) return reply.code(400).send({ error: "授权状态无效或已过期，请重新发起登录" });
    const saved = getCrewRouterConfig(db, config);
    const cfg = {
      baseUrl: state.base_url || saved.baseUrl,
      clientId: state.client_id || saved.clientId,
      scope: state.scope || saved.scope,
    };
    let tokens;
    try {
      tokens = await exchangeCode(cfg, state.redirect_uri, query.code, state.verifier);
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : "token exchange failed" });
    }
    const identity = await fetchIdentity(cfg.baseUrl, tokens.access_token);
    const username = identity?.username ?? `crewrouter-${crypto.randomUUID().slice(0, 8)}`;
    const userId = ensureCrewRouterUser(identity, username, state.mode, state.link_user_id);
    if (state.mode !== "link") {
      db.prepare(
        `INSERT INTO auth_identities (id, user_id, provider, subject, secret_hash, created_at)
         SELECT ?, ?, 'crewrouter', ?, NULL, ? WHERE NOT EXISTS (SELECT 1 FROM auth_identities WHERE provider = 'crewrouter' AND subject = ?)`,
      ).run(crypto.randomUUID(), userId, username, new Date().toISOString(), username);
    }
    finishCrewRouterConnection(userId, cfg, tokens, username);
    loginWithSession(userId, req, reply);
    return reply.redirect("/settings?crewrouter=connected");
  });

  app.get("/api/auth/crewrouter/device/:pendingId", async (req, reply) => {
    const { pendingId } = req.params as { pendingId: string };
    const row = db.prepare("SELECT * FROM device_auth WHERE id = ?").get(pendingId) as
      | {
          id: string;
          mode: string;
          link_user_id: string | null;
          base_url: string;
          client_id: string;
          scope: string;
          device_code: string;
          user_code: string | null;
          verification_uri: string | null;
          verification_uri_complete: string | null;
          interval_sec: number;
          last_poll_at: string | null;
          expires_at: string;
          status: string;
          error: string | null;
          tokens_enc: string | null;
          session_token_enc: string | null;
          username: string | null;
          updated_at: string;
        }
      | undefined;
    if (!row) return reply.code(404).send({ error: "登录请求不存在或已失效" });
    if (row.status === "connected") {
      // Idempotent re-poll (e.g. response lost or effect re-run): hand back the
      // same session token while it is still valid so cookie-blocked clients log in.
      if (row.session_token_enc && Date.now() - new Date(row.updated_at).getTime() < 5 * 60_000) {
        try {
          const sessionToken = decrypt(row.session_token_enc, config.masterKey);
          const sessionUser = getSessionUser(db, sessionToken);
          if (sessionUser) {
            reply.setCookie(SESSION_COOKIE, sessionToken, sessionCookieOptions(isSecureRequest(req)));
            return { status: "connected", token: sessionToken };
          }
        } catch {
          // fall through to status-only response
        }
      }
      return { status: "connected" };
    }
    if (row.status === "error") return { status: "error", error: row.error ?? "授权失败" };
    if (new Date(row.expires_at).getTime() < Date.now()) {
      db.prepare("UPDATE device_auth SET status = 'error', error = '设备码已过期，请重新登录', updated_at = ? WHERE id = ?").run(
        new Date().toISOString(),
        row.id,
      );
      return { status: "error", error: "设备码已过期，请重新登录" };
    }

    let tokensJson = row.tokens_enc ? decrypt(row.tokens_enc, config.masterKey) : null;
    if (!tokensJson) {
      const lastPoll = row.last_poll_at ? new Date(row.last_poll_at).getTime() : 0;
      if (Date.now() - lastPoll < row.interval_sec * 1000) {
        return { status: "pending", userCode: row.user_code, verificationUri: row.verification_uri, verificationUriComplete: row.verification_uri_complete };
      }
      let result;
      try {
        result = await pollDeviceToken(row.base_url, row.client_id, row.device_code);
      } catch (err) {
        return reply.code(502).send({ error: err instanceof Error ? err.message : "轮询失败" });
      }
      if (result.status === "pending") {
        db.prepare("UPDATE device_auth SET last_poll_at = ?, updated_at = ? WHERE id = ?").run(
          new Date().toISOString(),
          new Date().toISOString(),
          row.id,
        );
        return { status: "pending", userCode: row.user_code, verificationUri: row.verification_uri, verificationUriComplete: row.verification_uri_complete };
      }
      if (result.status === "slow_down") {
        db.prepare("UPDATE device_auth SET interval_sec = interval_sec + 5, last_poll_at = ?, updated_at = ? WHERE id = ?").run(
          new Date().toISOString(),
          new Date().toISOString(),
          row.id,
        );
        return { status: "pending", userCode: row.user_code, verificationUri: row.verification_uri, verificationUriComplete: row.verification_uri_complete };
      }
      if (result.status === "error") {
        db.prepare("UPDATE device_auth SET status = 'error', error = ?, updated_at = ? WHERE id = ?").run(
          result.error,
          new Date().toISOString(),
          row.id,
        );
        return { status: "error", error: result.error };
      }
      const identity = await fetchIdentity(row.base_url, result.tokens.access_token);
      tokensJson = JSON.stringify(result.tokens);
      db.prepare(
        "UPDATE device_auth SET status = 'approved', tokens_enc = ?, username = ?, last_poll_at = ?, updated_at = ? WHERE id = ?",
      ).run(
        encrypt(tokensJson, config.masterKey),
        identity?.username ?? null,
        new Date().toISOString(),
        new Date().toISOString(),
        row.id,
      );
      row.username = identity?.username ?? null;
    }

    // Approved: finalise login exactly once (claim the row atomically).
    const claimed = db
      .prepare("UPDATE device_auth SET status = 'connected', updated_at = ? WHERE id = ? AND status IN ('pending','approved')")
      .run(new Date().toISOString(), row.id);
    if (claimed.changes === 0) {
      if (row.session_token_enc) {
        try {
          const sessionToken = decrypt(row.session_token_enc, config.masterKey);
          if (getSessionUser(db, sessionToken)) return { status: "connected", token: sessionToken };
        } catch {
          // ignore
        }
      }
      return { status: "connected" };
    }

    const cfg = { baseUrl: row.base_url, clientId: row.client_id, scope: row.scope };
    const tokens = JSON.parse(tokensJson) as {
      access_token: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
    };
    const identity = await fetchIdentity(row.base_url, tokens.access_token);
    const username = row.username ?? identity?.username ?? `crewrouter-${crypto.randomUUID().slice(0, 8)}`;
    const userId = ensureCrewRouterUser(identity, username, row.mode, row.link_user_id);
    if (row.mode !== "link") {
      db.prepare(
        `INSERT INTO auth_identities (id, user_id, provider, subject, secret_hash, created_at)
         SELECT ?, ?, 'crewrouter', ?, NULL, ? WHERE NOT EXISTS (SELECT 1 FROM auth_identities WHERE provider = 'crewrouter' AND subject = ?)`,
      ).run(crypto.randomUUID(), userId, username, new Date().toISOString(), username);
    }
    finishCrewRouterConnection(userId, cfg, tokens, username);
    const sessionToken = loginWithSession(userId, req, reply);
    db.prepare("UPDATE device_auth SET session_token_enc = ?, updated_at = ? WHERE id = ?").run(
      encrypt(sessionToken, config.masterKey),
      new Date().toISOString(),
      row.id,
    );
    return { status: "connected", token: sessionToken };
  });

  app.get("/api/auth/crewrouter/status", async (req, reply) => {
    const user = me(req);
    if (!user) return reply.code(401).send({ error: "login required" });
    return connectionInfo(db, config, user.id);
  });

  app.post("/api/auth/crewrouter/disconnect", async (req, reply) => {
    const user = me(req);
    if (!user) return reply.code(401).send({ error: "login required" });
    const conn = await getActiveConnection(db, user.id);
    if (conn) {
      const cfg = { baseUrl: conn.base_url, clientId: conn.client_id, scope: conn.scope };
      try {
        if (conn.refresh_token_enc) {
          await revokeToken(cfg, decrypt(conn.refresh_token_enc, config.masterKey), "refresh_token");
        }
        await revokeToken(cfg, decrypt(conn.access_token_enc, config.masterKey), "access_token");
      } catch {
        // best effort
      }
      db.prepare("DELETE FROM crewrouter_connections WHERE id = ?").run(conn.id);
      removeBloraCrewRouterConfig(config);
    }
    await agents.reset(user.id);
    refreshBloraWeb();
    return { ok: true };
  });

  app.get("/api/crewrouter/models", async (req, reply) => {
    const user = me(req);
    if (!user) return reply.code(401).send({ error: "login required" });
    const conn = await getActiveConnection(db, user.id);
    if (!conn) return reply.code(400).send({ error: "尚未连接 CrewRouter" });
    try {
      const token = await getAccessToken(db, config, conn);
      return await fetchModelsWithNames(conn.base_url, token);
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : "获取模型失败" });
    }
  });

  app.get("/api/settings/ai", async (req, reply) => {
    const user = me(req);
    if (!user) return reply.code(401).send({ error: "login required" });
    return getAgentSettings(db);
  });

  app.put("/api/settings/ai", async (req, reply) => {
    const user = me(req);
    if (!user) return reply.code(401).send({ error: "login required" });
    const body = (req.body ?? {}) as { textModel?: string; visionModel?: string };
    if (typeof body.textModel === "string") setSetting(db, "ai_text_model", body.textModel);
    if (typeof body.visionModel === "string") setSetting(db, "ai_vision_model", body.visionModel);
    await agents.reset(user.id);
    refreshBloraWeb();
    return getAgentSettings(db);
  });

  app.get("/api/settings/blora", async (req, reply) => {
    const user = me(req);
    if (!user) return reply.code(401).send({ error: "login required" });
    return { bloraBin: config.bloraBin };
  });

  app.put("/api/settings/blora", async (req, reply) => {
    const user = me(req);
    if (!user) return reply.code(401).send({ error: "login required" });
    const body = (req.body ?? {}) as { bloraBin?: string };
    const bloraBin = String(body.bloraBin ?? "").trim() || process.env.BLORA_BIN || "blora";
    if (bloraBin.length > 500) return reply.code(400).send({ error: "路径过长" });
    setSetting(db, "blora_bin", bloraBin);
    config.bloraBin = bloraBin;
    bloraWeb?.stop();
    await agents.closeAll().catch(() => {});
    return { bloraBin: config.bloraBin };
  });

  // ---------- AI test ----------
  app.get("/api/ai/status", async (req, reply) => {
    const user = me(req);
    if (!user) return reply.code(401).send({ error: "login required" });
    recoverExpiredConnection(db, config, user.id);
    const conn = await getLatestConnection(db, user.id);
    return {
      agent: await agents.status(user.id),
      crewrouterConnected: Boolean(conn && conn.status === "active"),
      connectionStatus: conn?.status ?? null,
      devProvider: Boolean(config.devProvider),
      models: getAgentSettings(db),
    };
  });

  app.post("/api/ai/test", async (req, reply) => {
    const user = me(req);
    if (!user) return reply.code(401).send({ error: "login required" });
    const body = (req.body ?? {}) as { message?: string };
    const text = (body.message ?? "").trim();
    if (!text) return reply.code(400).send({ error: "请输入消息" });
    try {
      const result = await agents.chat(user.id, text);
      return result;
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---------- notifications ----------
  app.get("/api/notifications", async (req, reply) => {
    const user = me(req);
    if (!user) return reply.code(401).send({ error: "login required" });
    return { items: listNotifications(db, user.id), unread: unreadCount(db, user.id) };
  });

  app.post("/api/notifications/read", async (req, reply) => {
    const user = me(req);
    if (!user) return reply.code(401).send({ error: "login required" });
    const body = (req.body ?? {}) as { ids?: string[] | "all" };
    const changed = markRead(db, user.id, body.ids ?? "all");
    return { changed, unread: unreadCount(db, user.id) };
  });

  app.get("/api/notifications/prefs", async (req, reply) => {
    const user = me(req);
    if (!user) return reply.code(401).send({ error: "login required" });
    return getPrefs(db, user.id);
  });

  app.put("/api/notifications/prefs", async (req, reply) => {
    const user = me(req);
    if (!user) return reply.code(401).send({ error: "login required" });
    const body = (req.body ?? {}) as Partial<NotificationPrefs>;
    const current = getPrefs(db, user.id);
    savePrefs(db, user.id, {
      ...current,
      ...body,
      categories: { ...current.categories, ...(body.categories ?? {}) },
    });
    return getPrefs(db, user.id);
  });

  app.get("/api/notifications/crewrouter", async (req, reply) => {
    const user = me(req);
    if (!user) return reply.code(401).send({ error: "login required" });
    return getCrewRouterPushInfo(db, config, user.id);
  });

  app.post("/api/notifications/crewrouter-test", async (req, reply) => {
    const user = me(req);
    if (!user) return reply.code(401).send({ error: "login required" });
    const r = await sendCrewRouterBark(db, config, user.id, "DetExam 测试通知", "这是一条通过 CrewRouter（Bark）推送的测试通知，学习提醒可以正常送达了。");
    const now = new Date().toISOString();
    recordPushStatus(db, user.id, {
      lastAttemptAt: now,
      ...(r.ok ? { lastSuccessAt: now, lastError: null } : { lastError: r.error }),
      lastTitle: "DetExam 测试通知",
    });
    if (!r.ok) return reply.code(400).send({ error: r.error });
    return { ok: true };
  });

  app.get("/api/notifications/stream", async (req, reply) => {
    const user = me(req);
    if (!user) return reply.code(401).send({ error: "login required" });
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    raw.write(`event: hello\ndata: ${JSON.stringify({ unread: unreadCount(db, user.id) })}\n\n`);
    const unsubscribe = subscribeNotifications(user.id, (n) => {
      raw.write(`event: notification\ndata: ${JSON.stringify(n)}\n\n`);
    });
    const ping = setInterval(() => raw.write(": ping\n\n"), 25_000);
    req.raw.on("close", () => {
      clearInterval(ping);
      unsubscribe();
    });
  });
}

function connectionInfo(db: DB, config: AppConfig, userId: string) {
  recoverExpiredConnection(db, config, userId);
  const row = db
    .prepare("SELECT * FROM crewrouter_connections WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1")
    .get(userId) as
    | {
        base_url: string;
        client_id: string;
        scope: string;
        crewrouter_username: string | null;
        status: string;
        access_expires_at: string;
        updated_at: string;
      }
    | undefined;
  if (!row) return { connected: false as const };
  return {
    connected: true as const,
    baseUrl: row.base_url,
    clientId: row.client_id,
    scope: row.scope,
    username: row.crewrouter_username,
    status: row.status,
    accessExpiresAt: row.access_expires_at,
    updatedAt: row.updated_at,
  };
}
