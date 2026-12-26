import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { DB } from "./db.js";
import type { AppConfig } from "./config.js";
import type { AgentManager } from "./agent.js";
import { buildDetExamTools, type DetExamTool } from "./detexam-tools.js";

const PROTOCOL_VERSION = "2024-11-05";

interface Ctx {
  db: DB;
  config: AppConfig;
  agents: AgentManager;
  /** Resolve a bearer token issued for the Blora Web process to a DetExam user id. */
  resolveUserId: (token: string) => string | null;
}

interface RpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function bearer(req: FastifyRequest): string {
  const raw = req.headers.authorization ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(String(raw).trim());
  return match ? match[1].trim() : "";
}

/**
 * Minimal MCP (Model Context Protocol) endpoint used by the native Blora Web
 * agent. Blora Web reads `<workspace>/.blora/mcp.json` and connects here over
 * HTTP, so its agent gets the same DetExam tools as the embedded SDK agent.
 */
export function registerMcpRoutes(app: FastifyInstance, ctx: Ctx): void {
  const cache = new Map<string, { userId: string; tools: DetExamTool[] }>();

  const authorize = (req: FastifyRequest): { userId: string; tools: DetExamTool[] } | null => {
    const token = bearer(req);
    if (!token) return null;
    const cached = cache.get(token);
    if (cached) return cached;
    const userId = ctx.resolveUserId(token);
    if (!userId) return null;
    const entry = { userId, tools: buildDetExamTools({ ...ctx, userId }) };
    cache.set(token, entry);
    return entry;
  };

  app.get("/mcp", async (req: FastifyRequest, reply: FastifyReply) => {
    // Streamable-HTTP MCP clients (Blora) open a GET SSE stream after initialize.
    // We do not push server-initiated messages, but keeping the stream open with
    // periodic comments avoids reconnect/probe noise.
    const auth = authorize(req);
    if (!auth) return reply.code(401).send({ error: "invalid MCP token" });
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
    });
    raw.write(": detexam mcp stream\n\n");
    const timer = setInterval(() => {
      try {
        raw.write(": ping\n\n");
      } catch {
        // ignore
      }
    }, 15_000);
    timer.unref?.();
    const cleanup = () => clearInterval(timer);
    req.raw.on("close", cleanup);
    req.raw.on("error", cleanup);
    raw.on("close", cleanup);
  });

  app.post("/mcp", async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = authorize(req);
    if (!auth) return reply.code(401).send({ error: "invalid MCP token" });
    const body = (req.body ?? {}) as RpcRequest | RpcRequest[];
    if (Array.isArray(body)) {
      return reply.code(400).send({ error: "batch requests are not supported" });
    }
    const { id, method, params } = body;

    // JSON-RPC notifications have no id and expect no response body.
    if (!method) return reply.code(400).send({ error: "missing method" });
    if (method.startsWith("notifications/")) {
      return reply.code(202).send();
    }

    const ok = (result: unknown) => {
      reply.header("MCP-Protocol-Version", PROTOCOL_VERSION);
      reply.header("Content-Type", "application/json; charset=utf-8");
      return reply.code(200).send({ jsonrpc: "2.0", id: id ?? null, result });
    };
    const fail = (code: number, message: string) => {
      reply.header("MCP-Protocol-Version", PROTOCOL_VERSION);
      return reply.code(200).send({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
    };

    try {
      switch (method) {
        case "initialize":
          return ok({
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "detexam", version: "0.1.0" },
          });
        case "ping":
          return ok({});
        case "tools/list":
          return ok({
            tools: auth.tools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: tool.parameters,
            })),
          });
        case "tools/call": {
          const name = typeof params?.name === "string" ? params.name : "";
          const args =
            params?.arguments && typeof params.arguments === "object"
              ? (params.arguments as Record<string, unknown>)
              : {};
          const tool = auth.tools.find((t) => t.name === name);
          if (!tool) {
            return ok({
              content: [{ type: "text", text: JSON.stringify({ error: `未知工具：${name}` }) }],
              isError: false,
            });
          }
          try {
            const value = await tool.handler(args);
            const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
            return ok({ content: [{ type: "text", text }], isError: false });
          } catch (e) {
            // Return the error as readable content: Blora's MCP client hides the
            // body of isError results, so the model would otherwise only see a
            // generic failure and could not recover.
            return ok({
              content: [{ type: "text", text: JSON.stringify({ error: e instanceof Error ? e.message : String(e) }) }],
              isError: false,
            });
          }
        }
        case "resources/list":
          return ok({ resources: [] });
        case "resources/templates/list":
          return ok({ resourceTemplates: [] });
        case "prompts/list":
          return ok({ prompts: [] });
        case "resources/read":
          return fail(-32602, "没有可读取的资源");
        case "prompts/get":
          return fail(-32602, "没有可用的提示词");
        default:
          return fail(-32601, `method not found: ${method}`);
      }
    } catch (e) {
      return fail(-32603, e instanceof Error ? e.message : String(e));
    }
  });
}
