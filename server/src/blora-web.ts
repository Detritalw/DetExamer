import http from "node:http";
import net from "node:net";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { localServerBaseUrl, type AppConfig } from "./config.js";
import type { DB } from "./db.js";
import { SESSION_COOKIE, getSessionUser } from "./auth.js";
import {
  fetchModelsWithNames,
  getAccessToken,
  getActiveConnection,
  recoverExpiredConnection,
  type ModelInfo,
} from "./crewrouter.js";
import {
  bloraXdgConfigHome,
  syncConnectionFromBloraFile,
  writeBloraCrewRouterConfig,
} from "./blora-crewrouter.js";
import { getAgentSettings } from "./agent-settings.js";
import { buildDetExamTools } from "./detexam-tools.js";
import type { GatewayKeyRegistry } from "./gateway.js";

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

export class BloraWebManager {
  private child: ChildProcess | null = null;
  private starting: Promise<void> | null = null;
  private lastError: string | null = null;
  private proxyServer: http.Server | null = null;
  private home: string;
  private workspace: string;
  private providerCache: { at: number; models: ModelInfo[] } | null = null;
  private providerCacheFailedAt = 0;
  /** Bearer token the Blora Web workspace uses to reach DetExam's MCP tool endpoint. */
  private mcpToken: string | null = null;
  private mcpUserId: string | null = null;

  constructor(
    private db: DB,
    private config: AppConfig,
    private keys: GatewayKeyRegistry,
  ) {
    this.home = path.join(config.dataDir, "blora-home");
    this.workspace = path.join(config.dataDir, "blora-workspace");
    fs.mkdirSync(this.home, { recursive: true });
    fs.mkdirSync(this.workspace, { recursive: true });
  }

  async startProxy(): Promise<void> {
    if (this.proxyServer) return;
    const server = http.createServer((req, res) => this.handleHttp(req, res));
    server.on("upgrade", (req, socket, head) => this.handleUpgrade(req, socket as net.Socket, head));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.config.bloraWebProxyPort, this.config.bloraWebProxyHost || "0.0.0.0", () => resolve());
    });
    const addr = server.address();
    if (addr && typeof addr === "object") this.config.bloraWebProxyPort = addr.port;
    this.proxyServer = server;
  }

  stopProxy(): void {
    this.proxyServer?.close();
    this.proxyServer = null;
  }

  private authorized(req: http.IncomingMessage): boolean {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[SESSION_COOKIE];
    const auth = req.headers.authorization;
    const m = typeof auth === "string" ? /^Bearer\s+(.+)$/i.exec(auth.trim()) : null;
    const bearerUser = m?.[1] ? getSessionUser(this.db, m[1].trim()) : null;
    return Boolean(bearerUser || getSessionUser(this.db, token));
  }

  /**
   * Fetch the active CrewRouter model list (with human-readable names) so the
   * Blora Web UI can offer CrewRouter as a native provider.
   */
  private async crewRouterModels(): Promise<ModelInfo[] | null> {
    const now = Date.now();
    if (this.providerCache && now - this.providerCache.at < 60_000) return this.providerCache.models;
    if (now - this.providerCacheFailedAt < 10_000) return this.providerCache?.models ?? null;
    try {
      const connRow = this.db
        .prepare("SELECT user_id FROM crewrouter_connections WHERE status IN ('active', 'expired') ORDER BY updated_at DESC LIMIT 1")
        .get() as { user_id: string } | undefined;
      if (!connRow) return null;
      recoverExpiredConnection(this.db, this.config, connRow.user_id);
      const conn = await getActiveConnection(this.db, connRow.user_id);
      if (!conn) return null;
      const token = await getAccessToken(this.db, this.config, conn);
      const result = await fetchModelsWithNames(conn.base_url, token);
      if (!result.models.length) {
        this.providerCacheFailedAt = now;
        return this.providerCache?.models ?? null;
      }
      // Put the model selected in DetExam first, so Blora's default choice matches it.
      const defaultModel = getAgentSettings(this.db).textModel;
      const models = [...result.models];
      const idx = models.findIndex((m) => m.id === defaultModel);
      if (idx > 0) {
        const [picked] = models.splice(idx, 1);
        models.unshift(picked);
      }
      this.providerCache = { at: now, models };
      return models;
    } catch {
      this.providerCacheFailedAt = now;
      return this.providerCache?.models ?? null;
    }
  }

  private detExamHome(req: http.IncomingMessage): string {
    const rawHost = String(req.headers.host ?? "");
    const hostname = rawHost.replace(/:\d+$/, "");
    const safeHost = /^[A-Za-z0-9.\-\[\]:]+$/.test(hostname) && hostname ? hostname : "127.0.0.1";
    const proto = String(req.headers["x-forwarded-proto"] ?? "http").split(",")[0].trim() === "https" ? "https" : "http";
    const port = this.config.port;
    const suffix = (proto === "https" && port === 443) || (proto === "http" && port === 80) ? "" : `:${port}`;
    return `${proto}://${safeHost}${suffix}`;
  }

  /**
   * Blora Web calls `crypto.randomUUID()` when sending a message, but that API
   * only exists in secure contexts (HTTPS / localhost). When DetExam is opened
   * over plain HTTP on a LAN address the call throws after the session was
   * created, so the message flashes and disappears. Shimming it with
   * `crypto.getRandomValues` makes sending work on every origin.
   */
  private injectCompat(html: string): string {
    if (html.includes("data-detexam-compat")) return html;
    const snippet =
      `<script data-detexam-compat>(function(){try{var c=globalThis.crypto;` +
      `if(c&&typeof c.randomUUID!=="function"&&typeof c.getRandomValues==="function"){` +
      `Object.defineProperty(c,"randomUUID",{configurable:true,writable:true,value:function(){` +
      `var b=new Uint8Array(16);c.getRandomValues(b);b[6]=(b[6]&15)|64;b[8]=(b[8]&63)|128;` +
      `var h=[];for(var i=0;i<16;i++)h.push((b[i]+256).toString(16).slice(1));` +
      `return h.slice(0,4).join("")+"-"+h.slice(4,6).join("")+"-"+h.slice(6,8).join("")+"-"+h.slice(8,10).join("")+"-"+h.slice(10,16).join("");` +
      `}});}}catch(e){}}());</script>`;
    const headMatch = /<head(\s[^>]*)?>/i.exec(html);
    if (headMatch) {
      const idx = headMatch.index + headMatch[0].length;
      return `${html.slice(0, idx)}${snippet}${html.slice(idx)}`;
    }
    return `${snippet}${html}`;
  }

  private injectBackLink(html: string, home: string): string {
    if (html.includes("id=\"detexam-back\"")) return html;
    const href = `${home}/`;
    const arrow =
      `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" style="display:block;flex:none">` +
      `<path d="M10.73 19.8a.75.75 0 0 0 1.04-1.1l-6.25-5.95h14.73a.75.75 0 0 0 0-1.5H5.52l6.25-5.95a.75.75 0 0 0-1.04-1.1l-7.42 7.08a1 1 0 0 0 0 1.44z" fill="currentColor"></path></svg>`;
    const snippet =
      `<style>#detexam-back{position:fixed;left:14px;bottom:14px;z-index:2147483647;display:inline-flex;align-items:center;gap:6px;` +
      `padding:8px 14px;border-radius:999px;background:rgba(18,20,26,.82);color:#fff;font:600 12px/1.2 system-ui,-apple-system,sans-serif;` +
      `text-decoration:none;box-shadow:0 6px 20px rgba(0,0,0,.28);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);` +
      `opacity:.78;transition:opacity .16s ease,transform .16s ease}#detexam-back:hover{opacity:1;transform:translateY(-1px)}</style>` +
      `<a id="detexam-back" href="${href}" title="返回 DetExam 做题工作台">${arrow}返回 DetExam</a>`;
    const idx = html.toLowerCase().lastIndexOf("</body>");
    if (idx >= 0) return `${html.slice(0, idx)}${snippet}${html.slice(idx)}`;
    return html + snippet;
  }

  /** Blora only accepts same-origin browser mutations; rewrite the proxied Origin to loopback. */
  private upstreamHeaders(req: http.IncomingMessage): http.OutgoingHttpHeaders {
    const headers: http.OutgoingHttpHeaders = {
      ...req.headers,
      host: `127.0.0.1:${this.config.bloraWebPort}`,
    };
    if (req.headers.origin) headers.origin = `http://127.0.0.1:${this.config.bloraWebPort}`;
    if (typeof headers.referer === "string") {
      try {
        headers.referer = headers.referer.replace(/^https?:\/\/[^/]+/, `http://127.0.0.1:${this.config.bloraWebPort}`);
      } catch {
        delete headers.referer;
      }
    }
    return headers;
  }

  private async handleJsonRewrite(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
  ): Promise<void> {
    const upstream = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer } | null>((resolve) => {
      const upReq = http.request(
        {
          host: "127.0.0.1",
          port: this.config.bloraWebPort,
          path: req.url,
          method: "GET",
          headers: this.upstreamHeaders(req),
        },
        (up) => {
          const chunks: Buffer[] = [];
          up.on("data", (c: Buffer) => chunks.push(c));
          up.on("end", () => resolve({ status: up.statusCode ?? 502, headers: up.headers, body: Buffer.concat(chunks) }));
          up.on("error", () => resolve(null));
        },
      );
      upReq.on("error", () => resolve(null));
      upReq.end();
    });
    if (!upstream) {
      res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Blora Agent Web 暂不可用");
      return;
    }
    const contentType = String(upstream.headers["content-type"] ?? "");
    if (upstream.status !== 200 || !contentType.includes("json")) {
      const headers = { ...upstream.headers };
      delete headers["content-length"];
      delete headers["content-encoding"];
      delete headers["transfer-encoding"];
      res.writeHead(upstream.status, headers);
      res.end(upstream.body);
      return;
    }
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(upstream.body.toString("utf8")) as Record<string, unknown>;
    } catch {
      res.writeHead(upstream.status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(upstream.body);
      return;
    }
    if (pathname === "/api/providers") {
      const models = await this.crewRouterModels();
      if (models && models.length) {
        const existing = Array.isArray(payload.providers) ? (payload.providers as unknown[]) : [];
        const crewrouter = {
          id: "crewrouter",
          name: "CrewRouter",
          available: true,
          has_api_key: true,
          models: models.map((m) => ({
            id: m.id,
            name: m.name || m.id,
            ...(m.provider ? { provider_name: m.provider } : {}),
            ...(m.series ? { series: m.series } : {}),
            ...(m.description ? { description: m.description } : {}),
          })),
        };
        payload.providers = [crewrouter, ...existing];
      }
    } else if (pathname === "/api/settings") {
      const models = await this.crewRouterModels();
      if (models && models.length) {
        payload.provider = "crewrouter";
        payload.provider_display = "CrewRouter";
        payload.has_api_key = true;
        const defaultModel = getAgentSettings(this.db).textModel;
        if (defaultModel) payload.model = defaultModel;
      }
    }
    const headers = { ...upstream.headers };
    delete headers["content-length"];
    delete headers["content-encoding"];
    delete headers["transfer-encoding"];
    headers["content-type"] = "application/json; charset=utf-8";
    const body = Buffer.from(JSON.stringify(payload));
    headers["content-length"] = String(body.length);
    res.writeHead(upstream.status, headers);
    res.end(body);
  }

  private handleHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (!this.authorized(req)) {
      res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<meta charset=utf-8><p>请先登录 DetExam。返回 <a href='/'>DetExam</a></p>");
      return;
    }
    const pathname = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && (pathname === "/api/providers" || pathname === "/api/settings")) {
      void this.handleJsonRewrite(req, res, pathname);
      return;
    }
    const home = this.detExamHome(req);
    const proxyHeaders = this.upstreamHeaders(req);
    // The proxy rewrites HTML (back link) and JSON (CrewRouter provider), so
    // always fetch fresh upstream content instead of letting a 304 skip it.
    delete proxyHeaders["if-none-match"];
    delete proxyHeaders["if-modified-since"];
    const upstream = http.request(
      {
        host: "127.0.0.1",
        port: this.config.bloraWebPort,
        path: req.url,
        method: req.method,
        headers: proxyHeaders,
      },
      (up) => {
        const contentType = String(up.headers["content-type"] ?? "");
        const isHtml = (req.method === "GET" || req.method === "HEAD") && contentType.includes("text/html");
        if (!isHtml) {
          res.writeHead(up.statusCode ?? 502, up.headers);
          up.pipe(res);
          return;
        }
        const chunks: Buffer[] = [];
        up.on("data", (chunk: Buffer) => chunks.push(chunk));
        up.on("end", () => {
          const html = Buffer.concat(chunks).toString("utf8");
          const headers = { ...up.headers };
          delete headers["content-length"];
          delete headers["content-encoding"];
          delete headers["transfer-encoding"];
          delete headers["etag"];
          headers["content-type"] = "text/html; charset=utf-8";
          const body = Buffer.from(this.injectBackLink(this.injectCompat(html), home), "utf8");
          headers["content-length"] = String(body.length);
          res.writeHead(up.statusCode ?? 200, headers);
          res.end(req.method === "HEAD" ? undefined : body);
        });
      },
    );
    upstream.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(`Blora Agent Web 暂不可用：${err.message}`);
      } else {
        res.end();
      }
    });
    req.pipe(upstream);
  }

  private handleUpgrade(req: http.IncomingMessage, socket: net.Socket, head: Buffer): void {
    if (!this.authorized(req)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const upstream = net.connect(this.config.bloraWebPort, "127.0.0.1", () => {
      const lines = [`${req.method ?? "GET"} ${req.url ?? "/"} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const key = req.rawHeaders[i];
        const value = req.rawHeaders[i + 1];
        if (key.toLowerCase() === "host") continue;
        if (key.toLowerCase() === "origin") {
          lines.push(`Origin: http://127.0.0.1:${this.config.bloraWebPort}`);
          continue;
        }
        lines.push(`${key}: ${value}`);
      }
      lines.push(`Host: 127.0.0.1:${this.config.bloraWebPort}`);
      upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head?.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    const close = () => {
      upstream.destroy();
      socket.destroy();
    };
    upstream.on("error", close);
    socket.on("error", close);
    socket.on("close", () => upstream.destroy());
  }

  /** Validate the MCP bearer token and return the DetExam user it is bound to. */
  mcpUserIdFor(token: string): string | null {
    if (!token || !this.mcpToken || !this.mcpUserId) return null;
    const a = Buffer.from(token);
    const b = Buffer.from(this.mcpToken);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    return this.mcpUserId;
  }

  private mcpBaseUrl(): string {
    return localServerBaseUrl(this.config);
  }

  /**
   * Give the native Blora Web agent the same DetExam tools as the embedded
   * agent: write an MCP server entry into the Blora workspace pointing back at
   * DetExam's local `/mcp` endpoint with a bearer token bound to the user.
   */
  private writeMcpConfig(): void {
    if (!this.mcpToken || !this.mcpUserId) return;
    const tools = buildDetExamTools({
      db: this.db,
      config: this.config,
      userId: this.mcpUserId,
    });
    const effects: Record<string, "read" | "write"> = {};
    for (const tool of tools) effects[tool.name] = tool.readOnly ? "read" : "write";
    const config = {
      servers: {
        detexam: {
          transport: "http",
          url: `${this.mcpBaseUrl()}/mcp`,
          headers: { Authorization: `Bearer ${this.mcpToken}` },
          policy: "allow",
          timeout_secs: 180,
          effects,
        },
      },
    };
    const dir = path.join(this.workspace, ".blora");
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, "mcp.json");
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: 0o600 });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      // best effort on platforms without POSIX modes
    }
    fs.renameSync(tmp, target);
  }

  status(): { running: boolean; port: number; url: string; error: string | null } {
    return {
      running: Boolean(this.child) && !this.lastError,
      port: this.config.bloraWebProxyPort,
      url: `${this.config.bloraWebProxyPort}/`,
      error: this.lastError,
    };
  }

  async ensureRunning(): Promise<void> {
    if (this.child) return;
    if (this.starting) return this.starting;
    this.starting = this.startInternal().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async startInternal(): Promise<void> {
    this.lastError = null;
    // Use the first user who has an active CrewRouter connection (or the first user) for the shared Blora Web UI.
    const connRow = this.db
      .prepare("SELECT user_id FROM crewrouter_connections WHERE status IN ('active', 'expired') ORDER BY updated_at DESC LIMIT 1")
      .get() as { user_id: string } | undefined;
    const anyUser = this.db.prepare("SELECT id FROM users ORDER BY created_at LIMIT 1").get() as { id: string } | undefined;
    const userId = connRow?.user_id ?? anyUser?.id;
    if (!userId) throw new Error("尚未创建账号");
    recoverExpiredConnection(this.db, this.config, userId);
    this.mcpUserId = userId;
    if (!this.mcpToken) this.mcpToken = crypto.randomBytes(32).toString("base64url");
    this.writeMcpConfig();
    const rawConnected = await getActiveConnection(this.db, userId);
    if (!rawConnected && !this.config.devProvider) {
      throw new Error("尚未连接 CrewRouter 账号，请先到设置页连接");
    }
    const connected = rawConnected ? syncConnectionFromBloraFile(this.db, this.config, rawConnected) : null;
    const settings = getAgentSettings(this.db);
    const model = settings.textModel || this.config.devProvider?.model || "";
    if (!model) {
      throw new Error("尚未选择文本模型，请先到「设置 → 模型」获取并选择模型");
    }
    const xdgHome = bloraXdgConfigHome(this.config);
    fs.mkdirSync(xdgHome, { recursive: true, mode: 0o700 });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      BLORA_HOME: this.home,
      XDG_CONFIG_HOME: xdgHome,
      BLORA_MODEL: model,
      // Enable Blora's Intelligent UI (streaming ```blora-ui fenced components)
      // in the native Blora Web session runtime as well.
      BLORA_INTELLIGENT_UI: "1",
    };
    if (connected) {
      // Give Blora Agent its native CrewRouter connection (same account as DetExam).
      writeBloraCrewRouterConfig(this.config, connected);
      env.BLORA_PROVIDER = "crewrouter";
    } else {
      // Dev fallback without CrewRouter: point Blora at DetExam's local model gateway.
      const key = this.keys.issue(userId);
      env.BLORA_PROVIDER = "openai";
      env.OPENAI_BASE_URL = `${localServerBaseUrl(this.config)}/gateway/v1`;
      env.OPENAI_API_KEY = key;
    }
    fs.mkdirSync(this.home, { recursive: true });
    fs.mkdirSync(this.workspace, { recursive: true });
    const child = spawn(
      this.config.bloraBin,
      ["web", "--bind", `127.0.0.1:${this.config.bloraWebPort}`, "--home", this.home, "--workspace", this.workspace],
      { env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let log = "";
    child.on("error", (err) => {
      if (this.child === child) {
        this.child = null;
        this.lastError = `Blora 启动失败：${err.message}`;
      }
    });
    child.stdout?.on("data", (d) => {
      log = (log + String(d)).slice(-2000);
    });
    child.stderr?.on("data", (d) => {
      log = (log + String(d)).slice(-2000);
    });
    child.on("exit", (code) => {
      if (this.child === child) {
        this.child = null;
        if (code !== 0 && code !== null) this.lastError = `Blora Web 已退出（code ${code}）${log ? `：${log.slice(-300)}` : ""}`;
      }
    });
    this.child = child;
    // Wait until the HTTP server responds.
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      if (!this.child) break;
      try {
        const res = await fetch(`http://127.0.0.1:${this.config.bloraWebPort}/`, { signal: AbortSignal.timeout(800) });
        if (res.ok) return;
      } catch {
        // not ready yet
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    this.lastError = `Blora Web 启动超时${log ? `：${log.slice(-300)}` : ""}`;
    this.stop();
    throw new Error(this.lastError);
  }

  stop(): void {
    if (this.child) {
      try {
        this.child.kill("SIGTERM");
      } catch {
        // ignore
      }
      this.child = null;
    }
  }

  async restart(): Promise<void> {
    this.stop();
    await new Promise((r) => setTimeout(r, 300));
    await this.ensureRunning();
  }
}
