import crypto from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppConfig } from "./config.js";
import { extractDisplayUserText, type DB } from "./db.js";
import { requireUser, type UserRow } from "./auth.js";
import type { AgentManager } from "./agent.js";
import { safeParse, serializeQuestionForClient, type QuestionRow } from "./import.js";
import {
  getAttemptRow,
  getAttemptSession,
  startAttempt,
  submitAttempt,
  submitResponse,
  type SubmitAnswerBody,
} from "./practice-service.js";
import { isInkAnswer, summarizeAnswerForPrompt } from "./ink-answer.js";

interface Ctx {
  db: DB;
  config: AppConfig;
  agents: AgentManager;
}

const TOOL_STEP_LABELS: Record<string, string> = {
  get_question: "查看了题目详情",
  get_paper: "查看了试卷上下文",
  add_annotation: "在题上添加了批注",
  update_annotation: "修改了题目批注",
  delete_annotation: "移除了批注",
  list_annotations: "查看了题目批注",
  get_learning_stats: "查看了学情数据",
};

function toolEventLabel(name: string): string {
  return TOOL_STEP_LABELS[name] || `调用了工具 ${name}`;
}

function clientQ(q: QuestionRow) {
  return serializeQuestionForClient(q);
}

export function registerPracticeRoutes(app: FastifyInstance, ctx: Ctx): void {
  const { db, agents } = ctx;
  const user = (req: FastifyRequest) => requireUser(db, req);

  app.get("/api/papers/:id/practice", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const q = (req.query ?? {}) as { mode?: string; resume?: string };
    const result = startAttempt(db, u.id, id, { examMode: q.mode === "exam", forceNew: true });
    return reply.code(result.status).send(result.body);
  });

  app.post("/api/attempts/:attemptId/responses/:questionId", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { attemptId, questionId } = req.params as { attemptId: string; questionId: string };
    const result = await submitResponse({ db, agents }, u.id, attemptId, questionId, (req.body ?? {}) as SubmitAnswerBody);
    if (result.status < 300) {
      try { db.prepare("UPDATE attempts SET last_active_at = ? WHERE id = ? AND user_id = ?").run(new Date().toISOString(), attemptId, u.id); } catch {}
    }
    return reply.code(result.status).send(result.body);
  });

  app.post("/api/attempts/:attemptId/finish", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { attemptId } = req.params as { attemptId: string };
    const attempt = getAttemptRow(db, u.id, attemptId);
    if (!attempt) return reply.code(404).send({ error: "答题记录不存在" });
    if (Number(attempt.exam_mode ?? 0) === 1) {
      const result = await submitAttempt({ db, agents }, u.id, attemptId);
      return reply.code(result.status).send(result.body);
    }
    db.prepare("UPDATE attempts SET finished_at = ? WHERE id = ? AND finished_at IS NULL").run(new Date().toISOString(), attemptId);
    return { ok: true, session: getAttemptSession(db, u.id, attemptId) };
  });

  // ---------- annotations ----------
  app.get("/api/questions/:id/annotations", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const rows = db
      .prepare("SELECT * FROM annotations WHERE question_id = ? AND user_id = ? ORDER BY created_at")
      .all(id, u.id) as Array<{ id: string; kind: string; data_json: string; created_at: string }>;
    return {
      annotations: rows.map((r) => ({ id: r.id, kind: r.kind, data: safeParse(r.data_json, {}), createdAt: r.created_at })),
    };
  });

  app.post("/api/questions/:id/annotations", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const q = db.prepare("SELECT 1 FROM questions WHERE id = ? AND user_id = ?").get(id, u.id);
    if (!q) return reply.code(404).send({ error: "题目不存在" });
    const body = (req.body ?? {}) as { kind?: string; data?: unknown };
    const aid = crypto.randomUUID();
    const now = new Date().toISOString();
    db.prepare("INSERT INTO annotations (id, question_id, user_id, kind, data_json, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
      aid,
      id,
      u.id,
      body.kind ?? "note",
      JSON.stringify(body.data ?? {}),
      now,
    );
    return { id: aid, kind: body.kind ?? "note", data: body.data ?? {}, createdAt: now };
  });

  app.delete("/api/annotations/:id", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    db.prepare("DELETE FROM annotations WHERE id = ? AND user_id = ?").run(id, u.id);
    return { ok: true };
  });

  app.put("/api/annotations/:id", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { data?: unknown };
    const existing = db.prepare("SELECT * FROM annotations WHERE id = ? AND user_id = ?").get(id, u.id) as
      | { data_json: string }
      | undefined;
    if (!existing) return reply.code(404).send({ error: "批注不存在" });
    const prev = safeParse(existing.data_json, {}) as Record<string, unknown>;
    const next = { ...prev, ...(body.data && typeof body.data === "object" ? (body.data as Record<string, unknown>) : {}) };
    db.prepare("UPDATE annotations SET data_json = ? WHERE id = ? AND user_id = ?").run(JSON.stringify(next), id, u.id);
    return { id, data: next };
  });

  // ---------- agent threads ----------
  function buildQuestionContext(q: QuestionRow, opts: { includeAnswer: boolean; annotations?: unknown[]; lastResponse?: unknown }) {
    const full = clientQ(q);
    const lines: string[] = [];
    lines.push(`当前题目 questionId（供 add_annotation 等工具参数直接使用，不要展示给学生或拿去查询）：${q.id}`);
    lines.push(`题目类型：${typeLabel(full.type)}`);
    if (full.number) lines.push(`题号：${full.number}`);
    lines.push(`题干：\n${full.stem}`);
    if (full.material) {
      const groupNote = full.materialGroup ? `（共用材料：${full.materialGroup}）` : "";
      lines.push(`材料${groupNote}：\n${full.material}`);
    }
    if (full.options?.length) {
      lines.push(`选项：\n${full.options.map((o: { key: string; text: string }) => `${o.key}. ${o.text}`).join("\n")}`);
    }
    if (opts.includeAnswer) {
      lines.push(`参考答案：${JSON.stringify(full.answer)}`);
      if (full.explanation) lines.push(`官方解析：\n${full.explanation}`);
      lines.push(`答案来源：${full.answerStatus}`);
    } else {
      lines.push(`（提示模式：你没有参考答案，也绝对不要猜测或给出完整答案/最终结果；你只能用引导性问题、概念提示和分步提示帮助学生自己得出答案。）`);
    }
    if (opts.lastResponse) {
      const lr = opts.lastResponse as Record<string, unknown>;
      const summary = isInkAnswer(lr?.answer)
        ? { ...(typeof lr === "object" && lr ? lr : {}), answer: summarizeAnswerForPrompt(lr.answer) }
        : opts.lastResponse;
      lines.push(`学生刚才的作答：${JSON.stringify(summary)}`);
    }
    if (opts.annotations?.length) {
      const annotationLines = (opts.annotations as Array<Record<string, unknown>>).map((a) => {
        const who = a.author === "blora" ? "Blora" : "学生";
        const kind = String(a.kind ?? "note");
        const idPart = a.id ? `[${String(a.id)}] ` : "";
        if (kind === "highlight") {
          return `- ${idPart}${who}高亮标记的关键原文：「${String(a.quote || a.text || "")}」`;
        }
        if (kind === "ink") {
          const excerpt = typeof a.excerpt === "string" && a.excerpt.trim() ? a.excerpt.trim() : "";
          if (excerpt) return `- ${idPart}${who}用笔画圈划出的题目内容：「${excerpt}」`;
          const nums = String(a.path ?? "").match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
          let cx = "50", cy = "50";
          if (nums.length >= 2) {
            const xs = nums.filter((_, i) => i % 2 === 0);
            const ys = nums.filter((_, i) => i % 2 === 1);
            cx = (xs.reduce((s, v) => s + v, 0) / xs.length / 10).toFixed(0);
            cy = (ys.reduce((s, v) => s + v, 0) / ys.length / 6).toFixed(0);
          }
          return `- ${idPart}${who}在题目（横向约 ${cx}%、纵向约 ${cy}%）处画了圈划笔画（靠近选项或边缘，未提取到连续文字）`;
        }
        const pos = typeof a.x === "number" && typeof a.y === "number" ? `（题目位置 x=${a.x}, y=${a.y}）` : "";
        return `- ${idPart}${who}的批注${pos}：${String(a.text ?? "（无文字）")}`;
      });
      lines.push(`题目上的已有批注（含学生圈出的具体原文，请认真查看并结合）：\n${annotationLines.join("\n")}`);
    } else {
      lines.push("题目上暂时没有批注。");
    }
    return lines.join("\n\n");
  }

  function typeLabel(t: string) {
    return { single: "单选", multiple: "多选", judge: "判断", fill: "填空", essay: "解答" }[t] ?? t;
  }

  async function ensureThread(u: UserRow, questionId: string, stage: string) {
    const existing = db
      .prepare("SELECT * FROM threads WHERE user_id = ? AND question_id = ? AND stage = ? ORDER BY created_at DESC LIMIT 1")
      .get(u.id, questionId, stage) as
      | { id: string; agent_key: string; agent_session_id: string | null }
      | undefined;
    if (existing) return existing;
    const id = crypto.randomUUID();
    const agentKey = `thread:${id}`;
    db.prepare(
      "INSERT INTO threads (id, user_id, question_id, stage, agent_session_id, agent_key, created_at) VALUES (?, ?, ?, ?, NULL, ?, ?)",
    ).run(id, u.id, questionId, stage, agentKey, new Date().toISOString());
    return { id, agent_key: agentKey, agent_session_id: null };
  }

  function loadResponseForQuestion(u: UserRow, questionId: string) {
    const r = db
      .prepare(
        `SELECT r.answer_json, r.is_correct, r.confidence, r.self_grade, r.ai_feedback FROM responses r WHERE r.user_id = ? AND r.question_id = ? ORDER BY r.created_at DESC LIMIT 1`,
      )
      .get(u.id, questionId) as
      | {
          answer_json: string;
          is_correct: number | null;
          confidence: string | null;
          self_grade: string | null;
          ai_feedback: string | null;
        }
      | undefined;
    if (!r) return null;
    return {
      answer: safeParse(r.answer_json, null),
      isCorrect: r.is_correct == null ? null : Boolean(r.is_correct),
      confidence: r.confidence,
      selfGrade: r.self_grade,
      aiFeedback: r.ai_feedback,
    };
  }

  function loadAnnotations(u: UserRow, questionId: string) {
    const rows = db
      .prepare("SELECT id, kind, data_json FROM annotations WHERE question_id = ? AND user_id = ? ORDER BY created_at")
      .all(questionId, u.id) as Array<{ id: string; kind: string; data_json: string }>;
    return rows.map((r) => {
      const data = safeParse<Record<string, unknown>>(r.data_json, {});
      const author = data.author === "blora" || data.source === "blora" ? "blora" : "user";
      return { id: r.id, kind: r.kind, ...data, author };
    });
  }

  const streamRun = async (
    reply: FastifyReply,
    u: UserRow,
    thread: { id: string },
    prompt: string,
    model: string | undefined,
    annotationQuestionId?: string,
    displayUserText?: string,
  ) => {
    const userMsgId = crypto.randomUUID();
    const now = new Date().toISOString();
    db.prepare("INSERT INTO messages (id, thread_id, role, content, created_at) VALUES (?, ?, 'user', ?, ?)").run(
      userMsgId,
      thread.id,
      displayUserText ?? extractDisplayUserText(prompt),
      now,
    );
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
    let unsubscribeTools: (() => void) | undefined;
    try {
      if (annotationQuestionId) {
        unsubscribeTools = agents.subscribeTools(
          u.id,
          (ev) => {
            if (ev.name === "add_annotation" || ev.name === "update_annotation" || ev.name === "delete_annotation") {
              const targetQ = ev.args?.questionId;
              if (typeof targetQ === "string" && targetQ !== annotationQuestionId) return;
              try {
                // Push the exact mutation immediately so the workbench animates in real time
                // without waiting for a refetch (stable keys prevent replays on full sync).
                const res = (ev.result ?? null) as Record<string, unknown> | null;
                if (ev.name === "add_annotation" && res && typeof res.id === "string" && res.kind) {
                  send("annotation", { action: "add", annotation: { id: res.id, kind: res.kind, data: res.data ?? {}, createdAt: res.createdAt } });
                } else if (ev.name === "update_annotation" && res && res.id) {
                  const row = db.prepare("SELECT question_id, kind FROM annotations WHERE id = ? AND user_id = ?").get(String(res.id), u.id) as
                    | { question_id: string; kind: string }
                    | undefined;
                  if (row && row.question_id === annotationQuestionId) {
                    send("annotation", { action: "update", annotation: { id: String(res.id), kind: row.kind, data: res.data ?? {} } });
                  }
                } else if (ev.name === "delete_annotation") {
                  const aid = typeof ev.args?.annotationId === "string" ? ev.args.annotationId : "";
                  if (aid) send("annotation", { action: "delete", id: aid });
                }
                send("annotations", { annotations: loadAnnotations(u, annotationQuestionId) });
              } catch {
                // ignore stream write failures
              }
            }
            try {
              send("tool", { name: ev.name, label: toolEventLabel(ev.name) });
            } catch {
              // ignore
            }
          },
          `thread:${thread.id}`,
        );
      }
      // Workbench prompts answer directly in Markdown; do not push the model into large blora-ui
      // code blocks (interactive components remain supported if the student explicitly asks).
      const uiPrompt = prompt;
      if (annotationQuestionId) agents.setSessionDefaultQuestion(`thread:${thread.id}`, annotationQuestionId);
      let firstStreamed = "";
      const result = await agents.runStream(u.id, uiPrompt, {
        sessionKey: `thread:${thread.id}`,
        model,
        intelligentUi: Boolean(annotationQuestionId),
        onDelta: (text) => { firstStreamed += text; send("delta", { text }); },
        onUiEvent: (ev) => {
          if (ev.type === "ui.streaming") send("ui.streaming", { uiId: ev.uiId, source: ev.source, blockIndex: ev.blockIndex });
          else send("ui.presented", { uiId: ev.uiId, source: ev.source, fallbackText: ev.fallbackText ?? "" });
        },
      });

      const looksUnfinished = (txt: string) => {
        const t = txt.trim();
        if (!t) return true;
        if (t.length > 200) return false;
        return /^(我先|让我先|接下来我|我需要先|首先我|我这就|我将会|下面我)/.test(t)
          || /(先定位|先查看|定位这道题|找到这道题的编号|在题干上.{0,12}标记)/.test(t);
      };

      let finalText = result.text || firstStreamed;
      const brokenToolTurn = result.finishReason === "tool_calls" && (result.toolCount ?? 0) === 0;
      if (looksUnfinished(finalText) || brokenToolTurn) {
        // Replace the stranded pre-tool narration in the client bubble, then ask once for direct text.
        send("delta", { text: "", replace: true });
        let retryStreamed = "";
        try {
          const retryResult = await agents.runStream(u.id,
            "刚才那一轮只输出了准备动作说明（如“我先定位/查看/留下标记”），没有给出正文。请立刻直接写出本轮完整的中文回答正文（清晰的 Markdown），第一句就是内容本身，严禁再写任何开场白、预告或过程说明。本轮无需调用任何工具。",
            {
              sessionKey: `thread:${thread.id}`,
              model,
              intelligentUi: Boolean(annotationQuestionId),
              onDelta: (text) => { retryStreamed += text; send("delta", { text }); },
            },
          );
          const candidate = retryResult.text || retryStreamed || finalText;
          finalText = looksUnfinished(candidate) && !looksUnfinished(finalText) ? finalText : candidate;
        } catch {
          // Keep whatever non-empty text we already have; below falls back to streamed text if finalText is chatter.
        }
        if (looksUnfinished(finalText) && firstStreamed.trim().length > finalText.trim().length) {
          finalText = firstStreamed;
        }
      }
      db.prepare(
        "INSERT INTO messages (id, thread_id, role, content, created_at) VALUES (?, ?, 'assistant', ?, ?)",
      ).run(crypto.randomUUID(), thread.id, finalText, new Date().toISOString());
      if (annotationQuestionId) {
        try {
          send("annotations", { annotations: loadAnnotations(u, annotationQuestionId) });
        } catch {
          // ignore
        }
      }
      send("done", { text: finalText });
    } catch (err) {
      send("error", { message: err instanceof Error ? err.message : String(err) });
    } finally {
      if (annotationQuestionId) agents.setSessionDefaultQuestion(`thread:${thread.id}`, undefined);
      unsubscribeTools?.();
      raw.end();
    }
  };

  app.post("/api/questions/:id/hint", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const q = db.prepare("SELECT * FROM questions WHERE id = ? AND user_id = ?").get(id, u.id) as QuestionRow | undefined;
    if (!q) return reply.code(404).send({ error: "题目不存在" });
    const body = (req.body ?? {}) as { message?: string; level?: number };
    const thread = await ensureThread(u, id, "hint");
    const annotations = loadAnnotations(u, id);
    const history = db
      .prepare("SELECT role, content FROM messages WHERE thread_id = ? ORDER BY created_at")
      .all(thread.id) as Array<{ role: string; content: string }>;
    const cleanHistoryContent = (m: { role: string; content: string }) => {
      const raw = m.role === "user" ? extractDisplayUserText(m.content) : m.content;
      return raw.replace(/```blora-ui[\s\S]*?(?:```|$)/g, "[交互组件略]").slice(0, 600);
    };
    const historyText = history
      .slice(-6)
      .map((m) => `${m.role === "user" ? "学生" : "Blora"}: ${cleanHistoryContent(m)}`)
      .join("\n");
    const ctxText = buildQuestionContext(q, { includeAnswer: false, annotations });
    const level = Math.min(4, Math.max(1, Number(body.level) || 1));
    const levelInstruction = [
      "",
      "当前是第 1 级提示：只给方向性的点拨（该关注什么条件/概念），不要写具体计算步骤。",
      "当前是第 2 级提示：点明涉及的概念或公式，可以给一个类比，但不要代算。",
      "当前是第 3 级提示：给出第一步该怎么做，后续仍引导学生自己完成。",
      "当前是第 4 级提示：可以逐步引导到接近结论，但最后一步仍请学生自己说出结果。",
    ][level] + `\n注意：本轮严格是第 ${level} 级提示，历史对话里出现过的其他提示级别编号一律忽略。`;
    const question = body.message?.trim()
      ? `学生追问：${body.message.trim()}`
      : "请给我下一级提示。";
    const prompt = `你是 DetExam 的学习助手 Blora。学生在做题过程中向你求助。

${ctxText}
${levelInstruction}

批注建议（可选辅助，不是回答的前置条件）：当前题目的 questionId 已在上方“当前题目 questionId”中给出，调用 add_annotation 时直接填入即可，不要调用 list_papers/get_paper 去查找编号。可以调用一次 add_annotation 用 kind="highlight" 高亮题干或选项中的关键词句（data: {"text": "原文中连续的词句", "target": "stem 或 options 或 all"}），或在学生圈划处附近用 kind="ink" 圈划重点（珊瑚色，data: {"shape": "ellipse", "x": 0..1, "y": 0..1, "w": 0..1, "h": 0..1}），注意不要和学生已有的批注重复。批注失败时直接忽略，务必给出完整的文字提示，不要反复重试工具。

回答格式：请使用清晰的 Markdown（小标题、加粗、列表、步骤等）组织回复。

${historyText ? `之前的对话：\n${historyText}\n\n` : ""}${question}`;
    await streamRun(reply, u, thread, prompt, undefined, id, body.message?.trim() || `给我第 ${level} 级提示`);
  });

  app.post("/api/questions/:id/explain", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const q = db.prepare("SELECT * FROM questions WHERE id = ? AND user_id = ?").get(id, u.id) as QuestionRow | undefined;
    if (!q) return reply.code(404).send({ error: "题目不存在" });
    const body = (req.body ?? {}) as { message?: string; attemptId?: string };
    if (body.attemptId) {
      const attempt = getAttemptRow(db, u.id, body.attemptId);
      if (attempt && Number(attempt.exam_mode ?? 0) === 1 && attempt.finished_at == null) {
        return reply.code(403).send({ error: "考试未交卷，暂不能查看解析；可以先向 Blora 要提示" });
      }
    }
    const thread = await ensureThread(u, id, "explain");
    const annotations = loadAnnotations(u, id);
    const lastResponse = loadResponseForQuestion(u, id);
    const history = db
      .prepare("SELECT role, content FROM messages WHERE thread_id = ? ORDER BY created_at")
      .all(thread.id) as Array<{ role: string; content: string }>;
    const cleanHistoryContent = (m: { role: string; content: string }) => {
      const raw = m.role === "user" ? extractDisplayUserText(m.content) : m.content;
      return raw.replace(/```blora-ui[\s\S]*?(?:```|$)/g, "[交互组件略]").slice(0, 600);
    };
    const historyText = history
      .slice(-6)
      .map((m) => `${m.role === "user" ? "学生" : "Blora"}: ${cleanHistoryContent(m)}`)
      .join("\n");
    const ctxText = buildQuestionContext(q, { includeAnswer: true, annotations, lastResponse });
    const question = body.message?.trim()
      ? `学生追问：${body.message.trim()}`
      : "学生已经提交作答。请解析这道题：先说明正确答案为什么对、其他选项/常见错误为什么不对或易错点在哪里，再总结涉及的知识点。如果学生做错了，针对他的答案具体指出错在哪一步。";
    const prompt = `你是 DetExam 的学习助手 Blora。学生已经提交作答，现在请你讲解这道题并回答追问。

${ctxText}

批注建议（可选辅助，不是讲解的前置条件）：questionId 用上方给出的“当前题目 questionId”直接填入（不要查列表找编号），可用一次 add_annotation 高亮讲解关键句（kind="highlight"，暖金色）或圈划重点（kind="ink"，珊瑚色），必要时附 1 条简短 kind="note" 批注。若工具调用失败直接忽略，确保正文讲解完整。直接在正文第一句切入讲解，不要输出“我先定位/查看”等过程说明。

回答格式：请使用清晰的 Markdown（小标题、加粗、列表、步骤、公式等）组织回复。

${historyText ? `\n之前的对话：\n${historyText}\n` : ""}\n${question}`;
    await streamRun(reply, u, thread, prompt, undefined, id, body.message?.trim() || "请解析这道题");
  });

  app.get("/api/questions/:id/threads", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const rows = db
      .prepare("SELECT * FROM threads WHERE user_id = ? AND question_id = ? ORDER BY created_at")
      .all(u.id, id) as Array<{ id: string; stage: string; created_at: string }>;
    return {
      threads: rows.map((t) => ({
        id: t.id,
        stage: t.stage,
        createdAt: t.created_at,
        messages: (db
          .prepare("SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at")
          .all(t.id) as Array<{ id: string; role: string; content: string; created_at: string }>).map((m) => ({
            ...m,
            content: m.role === "user" ? extractDisplayUserText(m.content) : m.content,
          })),
      })),
    };
  });
}
