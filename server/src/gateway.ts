import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppConfig } from "./config.js";
import type { DB } from "./db.js";
import { getActiveConnection, getAccessToken, refreshConnection } from "./crewrouter.js";

export class GatewayKeyRegistry {
  private keys = new Map<string, string>(); // key -> userId

  issue(userId: string): string {
    for (const [key, uid] of this.keys) if (uid === userId) return key;
    const key = `dgw_${crypto.randomUUID().replace(/-/g, "")}`;
    this.keys.set(key, userId);
    return key;
  }

  resolve(key: string | undefined): string | null {
    if (!key) return null;
    if (key === process.env.DETEXAM_GATEWAY_ADMIN_KEY) return this.keys.values().next().value ?? null;
    return this.keys.get(key) ?? null;
  }
}

function extractGatewayKey(req: FastifyRequest): string | undefined {
  const auth = req.headers.authorization;
  if (auth?.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  const header = req.headers["x-detexam-gateway-key"];
  return typeof header === "string" ? header : undefined;
}

export interface Upstream {
  url: string;
  token: string;
  baseUrl: string;
  connectionId?: string;
}

export async function resolveUpstream(db: DB, config: AppConfig, userId: string): Promise<Upstream | null> {
  const conn = await getActiveConnection(db, userId);
  if (conn) {
    const token = await getAccessToken(db, config, conn);
    return { url: conn.base_url, token, baseUrl: conn.base_url, connectionId: conn.id };
  }
  if (config.devProvider) {
    const base = config.devProvider.baseUrl.endsWith("/v1")
      ? config.devProvider.baseUrl
      : `${config.devProvider.baseUrl}/v1`;
    return { url: base.slice(0, -3), token: config.devProvider.apiKey, baseUrl: base.slice(0, -3) };
  }
  return null;
}

export function registerGateway(app: FastifyInstance, db: DB, config: AppConfig, keys: GatewayKeyRegistry): void {
  app.register(async (instance) => {
    instance.removeAllContentTypeParsers();
    instance.addContentTypeParser("*", { parseAs: "buffer" }, (_req, body, done) => done(null, body));

    instance.all("/gateway/v1/*", async (req: FastifyRequest, reply: FastifyReply) => {
      const userId = keys.resolve(extractGatewayKey(req));
      if (!userId) {
        return reply.code(401).send({ error: { code: "invalid_gateway_key", message: "invalid local gateway key" } });
      }
      const wildcard = (req.params as { "*": string })["*"] ?? "";
      const queryIndex = req.raw.url?.indexOf("?") ?? -1;
      const query = queryIndex >= 0 && req.raw.url ? req.raw.url.slice(queryIndex) : "";

      let upstream: Upstream | null;
      try {
        upstream = await resolveUpstream(db, config, userId);
      } catch (err) {
        return reply.code(401).send({
          error: { code: "crewrouter_token_invalid", message: err instanceof Error ? err.message : "token error" },
        });
      }
      if (!upstream) {
        return reply.code(401).send({
          error: { code: "no_crewrouter_connection", message: "CrewRouter account is not connected" },
        });
      }

      const started = Date.now();
      const body = req.body instanceof Buffer ? req.body : Buffer.alloc(0);
      const target = `${upstream.url}/v1/${wildcard}${query}`;

      const attempt = async (u: Upstream, allowRetry: boolean): Promise<void> => {
        const headers: Record<string, string> = {
          Authorization: `Bearer ${u.token}`,
          Accept: (req.headers.accept as string) ?? "application/json, text/event-stream",
        };
        if (req.headers["content-type"]) headers["Content-Type"] = req.headers["content-type"] as string;
        if (body.length > 0) headers["Content-Length"] = String(body.length);

        let res: Response;
        try {
          res = await fetch(target, {
            method: req.method,
            headers,
            body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
            signal: AbortSignal.timeout(300_000),
          });
        } catch (err) {
          reply.code(502).send({
            error: { code: "upstream_unreachable", message: err instanceof Error ? err.message : "upstream unreachable" },
          });
          return;
        }

        if (res.status === 401 && allowRetry && u.connectionId) {
          try {
            await res.body?.cancel();
            const fresh = await refreshConnection(db, config, u.connectionId);
            const { decrypt } = await import("./crypto.js");
            const newToken = decrypt(fresh.access_token_enc, config.masterKey);
            return attempt({ ...u, token: newToken }, false);
          } catch (err) {
            reply.code(401).send({
              error: { code: "crewrouter_token_invalid", message: err instanceof Error ? err.message : "refresh failed" },
            });
            return;
          }
        }

        reply.hijack();
        const raw = reply.raw;
        raw.statusCode = res.status;
        const passHeaders = ["content-type", "cache-control", "x-request-id", "retry-after"];
        for (const h of passHeaders) {
          const v = res.headers.get(h);
          if (v) raw.setHeader(h, v);
        }
        if (res.headers.get("content-type")?.includes("text/event-stream")) {
          raw.setHeader("Cache-Control", "no-cache, no-transform");
          raw.setHeader("X-Accel-Buffering", "no");
        }
        raw.flushHeaders?.();

        if (!res.body) {
          raw.end();
          return;
        }
        const reader = res.body.getReader();
        let clientClosed = false;
        req.raw.on("close", () => {
          clientClosed = true;
          reader.cancel().catch(() => {});
        });
        try {
          while (!clientClosed) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && !raw.write(value)) {
              await new Promise<void>((resolve) => raw.once("drain", resolve));
            }
          }
        } catch {
          // client disconnected or upstream aborted
        } finally {
          raw.end();
          db.prepare(
            `INSERT INTO ai_calls (id, user_id, purpose, model, status, duration_ms, created_at) VALUES (?, ?, 'gateway', ?, ?, ?, ?)`,
          ).run(
            crypto.randomUUID(),
            userId,
            null,
            res.ok ? "ok" : `http_${res.status}`,
            Date.now() - started,
            new Date().toISOString(),
          );
        }
      };

      await attempt(upstream, true);
    });
  });
}
