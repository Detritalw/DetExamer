import path from "node:path";
import fs from "node:fs";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import multipart from "@fastify/multipart";
import { loadConfig } from "./config.js";
import { requireUser } from "./auth.js";
import { openDb } from "./db.js";
import { registerRoutes } from "./routes.js";
import { registerPaperRoutes } from "./papers.js";
import { registerImportBatchRoutes } from "./import-batch-routes.js";
import { initParseQueue } from "./parse-queue.js";
import { recoverImportBatches } from "./import-batches.js";
import { registerPracticeRoutes } from "./practice.js";
import { registerPracticeSessionRoutes } from "./practice-session.js";
import { registerAgentPanelRoutes } from "./agent-panel.js";
import { registerLearningRoutes } from "./learning.js";
import { registerAgentChatRoutes } from "./agent-chat.js";
import { registerMistakeRoutes } from "./mistakes.js";
import { registerAnalysisRoutes } from "./analysis.js";
import { registerMcpRoutes } from "./mcp.js";
import { BloraWebManager } from "./blora-web.js";
import { startScheduler } from "./scheduler.js";
import { setNotificationPushHook } from "./notifications.js";
import { maybePushViaCrewRouter } from "./crewrouter-push.js";
import { GatewayKeyRegistry, registerGateway } from "./gateway.js";
import { AgentManager } from "./agent.js";
import { fetchIdentity, getAccessToken, getActiveConnection, refreshConnection } from "./crewrouter.js";

async function main() {
  const config = loadConfig();
  const db = openDb(config.dataDir);
  const keys = new GatewayKeyRegistry();
  const agents = new AgentManager(db, config, keys);
  const bloraWeb = new BloraWebManager(db, config, keys);
  await bloraWeb.startProxy();

  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "info" }, bodyLimit: 20 * 1024 * 1024, trustProxy: true });

  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: Number(process.env.DETEXAM_MAX_FILE_BYTES || 20 * 1024 * 1024), files: Number(process.env.DETEXAM_MAX_BATCH_FILES || 500) } });

  const parseQueue = initParseQueue(db, config, (userId, prompt, options) => agents.run(userId, prompt, options));
  recoverImportBatches(db);
  parseQueue.start();

  // CSRF guard for state-changing API calls: allow requests whose Origin host matches
  // this server (direct or via a reverse proxy with TLS termination / path prefix),
  // plus loopback origins and an explicit DETEXAM_ALLOWED_ORIGINS allowlist.
  const extraAllowedOrigins = (process.env.DETEXAM_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  const frameAncestors = (process.env.DETEXAM_FRAME_ANCESTORS ?? "'self' https://file.5gzhike.com https://5gzhike.com https://www.5gzhike.com https://detrital.eno.ink").trim();
  app.addHook("onRequest", async (req, reply) => {
    const pathOnly = req.url.split("?")[0] ?? "";
    if (!pathOnly.startsWith("/api/")) return;
    const method = req.method.toUpperCase();
    if (method === "GET" || method === "HEAD") return;
    const origin = req.headers.origin;
    if (method === "OPTIONS") {
      // Preflight from an opaque-origin sandbox (Origin: null) using Bearer tokens.
      if (origin === "null") {
        return reply
          .code(204)
          .header("Access-Control-Allow-Origin", "*")
          .header("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS")
          .header("Access-Control-Allow-Headers", "Content-Type, Authorization")
          .send();
      }
      return;
    }
    if (!origin) return;
    // Opaque-origin sandbox (Origin: null): allow unauthenticated login endpoints and
    // token-authenticated requests (Bearer headers cannot be forged cross-site forms).
    const hasBearer = /^Bearer\s+\S+/i.test(String(req.headers.authorization ?? ""));
    if (origin === "null" && (hasBearer || pathOnly === "/api/auth/login" || pathOnly === "/api/setup" || pathOnly.startsWith("/api/auth/crewrouter/device/"))) {
      return;
    }
    try {
      const originUrl = new URL(origin);
      const cleanOrigin = origin.replace(/\/+$/, "");
      if (extraAllowedOrigins.includes(cleanOrigin)) return;
      const host = originUrl.hostname;
      if (host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1") return;
      if (originUrl.protocol !== "https:" && originUrl.protocol !== "http:") {
        reply.code(403).send({ error: "cross-origin request rejected" });
        return;
      }
      const firstHeader = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)?.split(",")[0]?.trim();
      const forwardedHeader = firstHeader(req.headers.forwarded);
      const forwardedHost = forwardedHeader?.match(/(?:^|;)\s*host=("?)([^;"]+)\1/i)?.[2]?.trim();
      const candidates = [req.headers.host, firstHeader(req.headers["x-forwarded-host"]), forwardedHost];
      for (const rawHost of candidates) {
        if (!rawHost) continue;
        try {
          const candidateHost = new URL(`http://${rawHost.trim()}`).host;
          if (originUrl.host.toLowerCase() === candidateHost.toLowerCase()) return;
        } catch {
          // ignore malformed forwarded host entry
        }
      }
    } catch {
      // fallthrough
    }
    reply.code(403).send({ error: "cross-origin request rejected" });
  });

  // Cross-iframe embedding & caching headers (outer page may be on file.5gzhike.com).
  app.addHook("onSend", async (req, reply, payload) => {
    const pathOnly = req.url.split("?")[0] ?? "";
    const origin = req.headers.origin;
    if (origin === "null" && pathOnly.startsWith("/api/")) {
      // Opaque-origin sandbox (no allow-same-origin). Wildcard ACAO without
      // Access-Control-Allow-Credentials never exposes cookie-authenticated data.
      reply.header("Access-Control-Allow-Origin", "*");
    }
    if (pathOnly.startsWith("/api/")) {
      reply.header("Cache-Control", "no-store");
      return payload;
    }
    const contentType = String(reply.getHeader("content-type") ?? "");
    if (contentType.includes("text/html")) {
      // Do not emit X-Frame-Options on HTML documents; allow cross-origin embedding
      // via CSP frame-ancestors. Never cache index.html in special-browser WebViews.
      reply.removeHeader("X-Frame-Options");
      if (frameAncestors && frameAncestors !== "*") {
        reply.header("Content-Security-Policy", `frame-ancestors ${frameAncestors}`);
      }
      reply.header("Cache-Control", "no-store");
    } else if (contentType.startsWith("application/javascript") || contentType.startsWith("text/css")) {
      // <script type="module" crossorigin> / <link crossorigin> from an opaque-origin sandbox
      // requires CORS on static assets.
      reply.header("Access-Control-Allow-Origin", "*");
    }
    return payload;
  });

  // Serve SSE and streaming without compression buffering concerns; default JSON parser handles API bodies.
  registerRoutes(app, { db, config, keys, agents, bloraWeb });
  registerPaperRoutes(app, { db, config, agents });
  registerImportBatchRoutes(app, { db, config, agents, parseQueue });
  registerPracticeRoutes(app, { db, config, agents });
  registerPracticeSessionRoutes(app, { db, config, agents });
  registerAgentPanelRoutes(app, { db, config, agents });
  registerLearningRoutes(app, { db, config, agents });
  registerAgentChatRoutes(app, { db, config, agents });
  registerMistakeRoutes(app, { db, config, agents });
  registerAnalysisRoutes(app, { db, config, agents });
  registerMcpRoutes(app, {
    db,
    config,
    agents,
    resolveUserId: (token) => bloraWeb.mcpUserIdFor(token),
  });
  app.get("/api/agent/web/status", async (req, reply) => {
    const user = requireUser(db, req);
    if (!user) return reply.code(401).send({ error: "login required" });
    try {
      await bloraWeb.ensureRunning();
      return { ...bloraWeb.status(), ok: true };
    } catch (err) {
      return { ...bloraWeb.status(), ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
  app.post("/api/agent/web/restart", async (req, reply) => {
    const user = requireUser(db, req);
    if (!user) return reply.code(401).send({ error: "login required" });
    try {
      await bloraWeb.restart();
      return { ...bloraWeb.status(), ok: true };
    } catch (err) {
      return { ...bloraWeb.status(), ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
  registerGateway(app, db, config, keys);

  if (config.webDist) {
    await app.register(fastifyStatic, { root: config.webDist, prefix: "/" });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === "GET" && !req.url.startsWith("/api/") && !req.url.startsWith("/gateway/")) {
        return reply.type("text/html").send(fs.readFileSync(path.join(config.webDist!, "index.html")));
      }
      return reply.code(404).send({ error: "not found" });
    });
  }

  setNotificationPushHook((row) => {
    void maybePushViaCrewRouter(db, config, row).catch((err) => {
      app.log.warn({ err }, "CrewRouter notification push failed");
    });
  });
  const stopScheduler = startScheduler(db);
  // Keep CrewRouter OAuth tokens fresh even while idle: Blora Agent shares the
  // same token chain through its config file, and access tokens live only 15 min.
  const refreshTimer = setInterval(() => {
    const rows = db
      .prepare("SELECT id, access_expires_at FROM crewrouter_connections WHERE status = 'active'")
      .all() as Array<{ id: string; access_expires_at: string }>;
    for (const row of rows) {
      if (new Date(row.access_expires_at).getTime() - Date.now() < 5 * 60_000) {
        refreshConnection(db, config, row.id).catch((err) => {
          app.log.warn({ err }, "background token refresh failed");
        });
      }
    }
  }, 60_000);
  refreshTimer.unref?.();
  // Keep the displayed profile (name + avatar) aligned with the CrewRouter account.
  const syncProfiles = async () => {
    const rows = db
      .prepare("SELECT user_id FROM crewrouter_connections WHERE status = 'active'")
      .all() as Array<{ user_id: string }>;
    for (const row of rows) {
      try {
        const conn = await getActiveConnection(db, row.user_id);
        if (!conn) continue;
        const token = await getAccessToken(db, config, conn);
        const identity = await fetchIdentity(conn.base_url, token);
        if (!identity) continue;
        const displayName = (identity.displayName ?? identity.username ?? "").trim();
        if (displayName) db.prepare("UPDATE users SET display_name = ? WHERE id = ?").run(displayName, row.user_id);
        if (identity.avatarUrl) db.prepare("UPDATE users SET avatar_url = ? WHERE id = ?").run(identity.avatarUrl, row.user_id);
      } catch (err) {
        app.log.warn({ err }, "CrewRouter profile sync failed");
      }
    }
  };
  const profileTimer = setInterval(() => { void syncProfiles(); }, 10 * 60_000);
  profileTimer.unref?.();
  await app.listen({ port: config.port, host: config.host });
  app.log.info(`DetExam listening on http://${config.host}:${config.port}`);
  if (config.devProvider) app.log.info(`Dev provider enabled: ${config.devProvider.baseUrl}`);
  void syncProfiles();

  const shutdown = async () => {
    clearInterval(refreshTimer);
    clearInterval(profileTimer);
    stopScheduler();
    parseQueue.stop();
    bloraWeb.stop();
    bloraWeb.stopProxy();
    setTimeout(() => process.exit(0), 1500).unref();
    await agents.closeAll().catch(() => {});
    await app.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
