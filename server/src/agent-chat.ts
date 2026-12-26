import crypto from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppConfig } from "./config.js";
import type { DB } from "./db.js";
import { requireUser } from "./auth.js";
import type { AgentManager } from "./agent.js";
import { dueCount } from "./review.js";
import { DETEXAM_INTELLIGENT_UI_PROMPT } from "./intelligent-ui-prompt.js";

interface Ctx {
  db: DB;
  config: AppConfig;
  agents: AgentManager;
}

export function registerAgentChatRoutes(app: FastifyInstance, ctx: Ctx): void {
  const { db, agents } = ctx;
  const user = (req: FastifyRequest) => requireUser(db, req);

  app.get("/api/agent/conversations", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const rows = db
      .prepare(
        `SELECT c.id, c.title, c.created_at, c.updated_at,
                (SELECT content FROM agent_messages m WHERE m.conversation_id = c.id ORDER BY m.created_at DESC LIMIT 1) AS last_message
         FROM agent_conversations c WHERE c.user_id = ? ORDER BY c.updated_at DESC LIMIT 60`,
      )
      .all(u.id) as Array<Record<string, unknown>>;
    return {
      conversations: rows.map((r) => ({
        id: r.id,
        title: r.title,
        lastMessage: r.last_message ? String(r.last_message).slice(0, 80) : "",
        updatedAt: r.updated_at,
      })),
    };
  });

  app.post("/api/agent/conversations", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const body = (req.body ?? {}) as { title?: string };
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    db.prepare("INSERT INTO agent_conversations (id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
      id,
      u.id,
      body.title?.trim() || "新对话",
      now,
      now,
    );
    return { conversation: { id, title: body.title?.trim() || "新对话", updatedAt: now } };
  });

  app.get("/api/agent/conversations/:id", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const conv = db
      .prepare("SELECT * FROM agent_conversations WHERE id = ? AND user_id = ?")
      .get(id, u.id) as { id: string; title: string; created_at: string; updated_at: string } | undefined;
    if (!conv) return reply.code(404).send({ error: "对话不存在" });
    const messages = db
      .prepare("SELECT id, role, content, created_at FROM agent_messages WHERE conversation_id = ? ORDER BY created_at")
      .all(id) as Array<{ id: string; role: string; content: string; created_at: string }>;
    return {
      conversation: { id: conv.id, title: conv.title, createdAt: conv.created_at, updatedAt: conv.updated_at },
      messages: messages.map((m) => ({ id: m.id, role: m.role, content: m.content, createdAt: m.created_at })),
    };
  });

  app.patch("/api/agent/conversations/:id", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { title?: string };
    const title = (body.title ?? "").trim();
    if (!title) return reply.code(400).send({ error: "标题不能为空" });
    const res = db
      .prepare("UPDATE agent_conversations SET title = ?, updated_at = ? WHERE id = ? AND user_id = ?")
      .run(title.slice(0, 80), new Date().toISOString(), id, u.id);
    if (res.changes === 0) return reply.code(404).send({ error: "对话不存在" });
    return { ok: true };
  });

  app.delete("/api/agent/conversations/:id", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    db.prepare("DELETE FROM agent_conversations WHERE id = ? AND user_id = ?").run(id, u.id);
    return { ok: true };
  });

  app.post("/api/agent/conversations/:id/messages", async (req, reply: FastifyReply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const conv = db
      .prepare("SELECT * FROM agent_conversations WHERE id = ? AND user_id = ?")
      .get(id, u.id) as { id: string; title: string } | undefined;
    if (!conv) return reply.code(404).send({ error: "对话不存在" });
    const body = (req.body ?? {}) as { message?: string };
    const text = (body.message ?? "").trim();
    if (!text) return reply.code(400).send({ error: "请输入内容" });

    const now = new Date().toISOString();
    db.prepare("INSERT INTO agent_messages (id, conversation_id, role, content, created_at) VALUES (?, ?, 'user', ?, ?)").run(
      crypto.randomUUID(),
      id,
      text,
      now,
    );
    // Auto-title on first message.
    const count = (db.prepare("SELECT COUNT(*) AS n FROM agent_messages WHERE conversation_id = ? AND role = 'user'").get(id) as { n: number }).n;
    if (count === 1 && conv.title === "新对话") {
      const title = text.replace(/\s+/g, " ").slice(0, 24) || "新对话";
      db.prepare("UPDATE agent_conversations SET title = ? WHERE id = ?").run(title, id);
    }

    const history = db
      .prepare("SELECT role, content FROM agent_messages WHERE conversation_id = ? ORDER BY created_at")
      .all(id) as Array<{ role: string; content: string }>;
    const historyText = history
      .slice(0, -1)
      .slice(-16)
      .map((m) => `${m.role === "user" ? "学生" : "Blora"}: ${m.content}`)
      .join("\n");
    const context = topContext(db, u.id);
    const prompt = `你是 DetExam 的 Blora 学习助手，正在和用户进行自由讨论。你可以讨论学习方法、讲解知识点、分析学习情况、给出学习建议；需要具体数据时调用提供给你的工具（list_papers、get_paper、get_question、list_recent_responses、get_learning_stats），不要编造数据。

当前状态：${context}

${historyText ? `对话历史：\n${historyText}\n\n` : ""}用户：${text}`;

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const send = (event: string, data: unknown) => {
      raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    try {
      const uiPrompt = `${DETEXAM_INTELLIGENT_UI_PROMPT}\n\n以下是学生的本轮请求（请结合上下文用中文回复）：\n\n${prompt}`;
      const result = await agents.runStream(u.id, uiPrompt, {
        sessionKey: `conv:${id}`,
        intelligentUi: true,
        onDelta: (t) => send("delta", { text: t }),
        onUiEvent: (ev) => {
          if (ev.type === "ui.streaming") send("ui.streaming", { uiId: ev.uiId, source: ev.source, blockIndex: ev.blockIndex });
          else send("ui.presented", { uiId: ev.uiId, source: ev.source, fallbackText: ev.fallbackText ?? "" });
        },
      });
      db.prepare("INSERT INTO agent_messages (id, conversation_id, role, content, created_at) VALUES (?, ?, 'assistant', ?, ?)").run(
        crypto.randomUUID(),
        id,
        result.text,
        new Date().toISOString(),
      );
      db.prepare("UPDATE agent_conversations SET updated_at = ? WHERE id = ?").run(new Date().toISOString(), id);
      send("done", { text: result.text });
    } catch (err) {
      send("error", { message: err instanceof Error ? err.message : String(err) });
    } finally {
      raw.end();
    }
  });
}

function topContext(db: DB, userId: string): string {
  const papers = db.prepare("SELECT COUNT(*) AS n FROM papers WHERE user_id = ?").get(userId) as { n: number };
  const answered = (
    db.prepare("SELECT COUNT(*) AS n FROM responses WHERE user_id = ?").get(userId) as { n: number }
  ).n;
  const due = dueCount(db, userId);
  const today = new Date().toLocaleDateString("sv-SE");
  return `日期 ${today}；试卷 ${papers.n} 份；累计作答 ${answered} 次；到期复习 ${due} 道。`;
}
