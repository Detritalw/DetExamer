import crypto from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppConfig } from "./config.js";
import type { DB } from "./db.js";
import { requireUser } from "./auth.js";
import type { AgentManager } from "./agent.js";
import { collectStats, dueCount, scheduleReview } from "./review.js";
import { createNotification } from "./notifications.js";
import { extractJsonFields, extractJsonFromText, serializeQuestionForClient, safeParse, type QuestionRow } from "./import.js";

export const PLAN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "items"],
  properties: {
    summary: { type: "string" },
    items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "detail", "kind", "knowledgePoint", "targetCount", "durationMin"],
        properties: {
          title: { type: "string" },
          detail: { type: "string" },
          kind: { type: "string", enum: ["review", "practice", "error_fix", "new"] },
          knowledgePoint: { type: ["string", "null"] },
          targetCount: { type: ["integer", "null"] },
          durationMin: { type: ["integer", "null"] },
        },
      },
    },
  },
};

interface Ctx {
  db: DB;
  config: AppConfig;
  agents: AgentManager;
}

function today(): string {
  return new Date().toLocaleDateString("sv-SE");
}

export function registerLearningRoutes(app: FastifyInstance, ctx: Ctx): void {
  const { db, agents } = ctx;
  const user = (req: FastifyRequest) => requireUser(db, req);

  // record review result when a response is submitted (called from practice submit hook via explicit endpoint & auto on submit)
  app.post("/api/questions/:id/review", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { grade?: number };
    const grade = Math.min(4, Math.max(1, Number(body.grade) || 1));
    const state = scheduleReview(db, u.id, id, grade);
    return { state };
  });

  app.post("/api/review/:questionId/grade", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { questionId } = req.params as { questionId: string };
    const body = (req.body ?? {}) as { grade?: number };
    const grade = Math.min(4, Math.max(1, Number(body.grade) || 1));
    const state = scheduleReview(db, u.id, questionId, grade);
    return { state };
  });

  app.get("/api/review/due", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const rows = db
      .prepare(
        `SELECT rs.*, q.stem, q.material, q.material_group, q.type, q.options_json, q.answer_json, q.explanation, q.knowledge_points_json, q.number, q.paper_id, q.sort_order, q.confidence, q.answer_status, q.anchors_json, q.difficulty, q.score, q.updated_at
         FROM review_state rs JOIN questions q ON q.id = rs.question_id
         WHERE rs.user_id = ? AND rs.due_at <= ? AND rs.reps > 0 ORDER BY rs.due_at LIMIT 50`,
      )
      .all(u.id, new Date().toISOString()) as Array<Record<string, unknown>>;
    return {
      due: rows.map((r) => ({
        review: { stability: r.stability, difficulty: r.difficulty, dueAt: r.due_at, reps: r.reps, lapses: r.lapses },
        question: {
          id: r.question_id,
          paperId: r.paper_id,
          number: r.number,
          type: r.type,
          stem: r.stem,
          material: r.material ?? null,
          materialGroup: r.material_group ?? null,
          options: safeParse(String(r.options_json), []),
          answer: safeParse(String(r.answer_json), null),
          explanation: r.explanation,
          knowledgePoints: safeParse(String(r.knowledge_points_json), []),
          answerStatus: r.answer_status,
        },
      })),
    };
  });

  app.get("/api/stats", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    return collectStats(db, u.id);
  });

  app.get("/api/dashboard", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const stats = collectStats(db, u.id);
    const plan = loadLatestPlan(db, u.id, today());
    const papers = db.prepare("SELECT COUNT(*) AS n FROM papers WHERE user_id = ?").get(u.id) as { n: number };
    const wrongTotal = db
      .prepare("SELECT COUNT(DISTINCT question_id) AS n FROM responses WHERE user_id = ? AND is_correct = 0")
      .get(u.id) as { n: number };
    const mastered = db
      .prepare("SELECT COUNT(*) AS n FROM mistake_entries WHERE user_id = ? AND mastered = 1")
      .get(u.id) as { n: number };
    return {
      dueReviews: dueCount(db, u.id),
      totalQuestions: stats.totalQuestions,
      accuracy: stats.totals.accuracy,
      answered: stats.totals.answered,
      papers: papers.n,
      mistakesPending: Math.max(0, wrongTotal.n - mastered.n),
      plan,
    };
  });

  // ---------- plans ----------
  app.get("/api/plans/today", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    return { plan: loadLatestPlan(db, u.id, today()) };
  });

  app.get("/api/plans/latest", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const dateRow = db
      .prepare("SELECT date FROM plans WHERE user_id = ? ORDER BY date DESC, created_at DESC LIMIT 1")
      .get(u.id) as { date: string } | undefined;
    return { plan: dateRow ? loadLatestPlan(db, u.id, dateRow.date) : null };
  });

  app.post("/api/plans/generate", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const result = await generatePlanForUser(ctx, u.id, (req.body ?? {}) as PlanGenerateBody);
    return reply.code(result.status).send(result.body);
  });

  app.post("/api/plan-items/:id/toggle", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const item = db.prepare("SELECT * FROM plan_items WHERE id = ? AND user_id = ?").get(id, u.id) as
      | { id: string; done_at: string | null }
      | undefined;
    if (!item) return reply.code(404).send({ error: "计划项不存在" });
    const now = new Date().toISOString();
    db.prepare("UPDATE plan_items SET done_at = ? WHERE id = ?").run(item.done_at ? null : now, id);
    return { done: !item.done_at };
  });
}

export interface PlanGenerateBody {
  examDate?: string | null;
  dailyMinutes?: number | null;
  focus?: string | null;
}

export interface PlanGenerateResult {
  status: number;
  body: Record<string, unknown>;
}

export async function generatePlanForUser(
  ctx: Ctx,
  userId: string,
  body: PlanGenerateBody,
): Promise<PlanGenerateResult> {
  const { db, agents } = ctx;
  const stats = collectStats(db, userId);
  const due = dueCount(db, userId);
  const planDate = today();
  const existing = db
    .prepare("SELECT * FROM plans WHERE user_id = ? AND date = ? ORDER BY created_at DESC LIMIT 1")
    .get(userId, planDate) as { id: string } | undefined;
  if (existing) {
    db.prepare("DELETE FROM plans WHERE id = ?").run(existing.id);
  }
  const summaryText = [
    `今日日期：${planDate}`,
    `待复习到期题：${due} 道`,
    `已作答：${stats.totals.answered} 次，正确率 ${Math.round(stats.totals.accuracy * 100)}%`,
    `高信心做错（自信但错误）：${stats.totals.overconfident} 次`,
    `低信心做对（猜对）：${stats.totals.underconfident} 次`,
    `错误原因分布：${stats.errorCauses.map((c) => `${c.cause}×${c.n}`).join("、") || "暂无"}`,
    `薄弱知识点：${stats.weakPoints.join("、") || "暂无（数据较少）"}`,
    `知识点掌握度：${stats.knowledgePoints.slice(0, 12).map((k) => `${k.name} ${Math.round(k.mastery * 100)}%（${k.correct}/${k.attempts}）`).join("；") || "暂无"}`,
    `可用学习时间：${body.dailyMinutes ?? 30} 分钟`,
    body.examDate ? `考试日期：${body.examDate}` : "未设置考试日期",
    body.focus ? `用户特别关注：${body.focus}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const prompt = `你是 DetExam 的学习规划助手 Blora。请根据下面的学情摘要，按照间隔重复、交错练习、刻意练习（优先薄弱知识点和错误原因）与元认知校准的原则，为今天生成一份可执行的学习计划。

学情摘要：
${summaryText}

要求：
1. 给出 2–5 个具体任务，每个任务有清晰的标题、说明、类型（review 复习到期题 / practice 知识点练习 / error_fix 错题订正 / new 新内容）、对应知识点、目标题量、预计时长（分钟）。
2. 总时长不超过可用时间；先复习到期题，再安排薄弱知识点练习，必要时安排错题订正；任务之间尽量交错不同知识点，不要连续刷同类。
3. 如果数据不足（没有作答记录），给出起步建议（如导入试卷并完成一次练习、建立基线），不要编造学情。
4. 即使学情数据不足，items 也必须包含 2–3 个可执行的起步任务（例如导入试卷、完成一次诊断练习、复盘并标记错因），不能返回空数组。
5. 用中文，语气直接、可执行；只输出符合 JSON Schema 的结构。如果可用工具里有 structured_output，请调用它提交；否则直接输出一个 JSON 对象（形如 {"summary": "...", "items": [...]}），不要输出其他内容。`;
  let result;
  try {
    result = await agents.run(userId, prompt, {
      sessionKey: "planner",
      schema: PLAN_SCHEMA,
    });
  } catch (err) {
    return { status: 502, body: { error: err instanceof Error ? err.message : "生成计划失败" } };
  }
  const primaryPayload = result.structured ?? extractJsonFromText(result.text);
  const loosePayload = extractJsonFields(result.text, ["summary", "items"]);
  const payload = {
    ...(primaryPayload && typeof primaryPayload === "object" ? (primaryPayload as Record<string, unknown>) : {}),
    ...loosePayload,
  } as {
    summary?: string;
    items?: Array<{
      title?: string;
      detail?: string;
      kind?: string;
      knowledgePoint?: string | null;
      targetCount?: number | null;
      durationMin?: number | null;
    }>;
  };
  const isPlaceholder = (v: unknown) => {
    const t = String(v ?? "").trim();
    return !t || /^[.。…·\-\s]+$/.test(t);
  };
  const rawItems = Array.isArray(payload.items) ? payload.items : [];
  const items = rawItems
    .map((it) => ({
      ...it,
      title: isPlaceholder(it.title) ? "" : String(it.title ?? "").trim(),
      detail: isPlaceholder(it.detail) ? null : String(it.detail ?? "").trim(),
    }))
    .filter((it) => it.title);
  const planSummary = isPlaceholder(payload.summary) ? null : String(payload.summary ?? "").trim();
  if (items.length === 0) {
    // Some models return summary-only or placeholder plans; fill in a concrete
    // starter plan instead of showing meaningless tasks.
    const total = Math.max(10, Number(body.dailyMinutes) || 30);
    const first = Math.min(10, total);
    items.push(
      {
        title: "导入一份试卷",
        detail: "到「试卷库」导入 PDF / Word / 图片试卷，等待解析完成后即可开始练习。",
        kind: "new",
        knowledgePoint: null,
        targetCount: 1,
        durationMin: first,
      },
      {
        title: "完成一次诊断练习",
        detail: "从题库任选一小组题作答并提交，建立初始正确率与信心校准数据。",
        kind: "practice",
        knowledgePoint: null,
        targetCount: 5,
        durationMin: Math.max(5, total - first),
      },
    );
  }
  const planId = crypto.randomUUID();
  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare("INSERT INTO plans (id, user_id, date, summary, created_at) VALUES (?, ?, ?, ?, ?)").run(
      planId,
      userId,
      planDate,
      planSummary,
      now,
    );
    const insert = db.prepare(
      `INSERT INTO plan_items (id, plan_id, user_id, sort_order, title, detail, kind, knowledge_point, target_count, duration_min, link, done_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    );
    items.forEach((it, i) => {
      const kind = ["review", "practice", "error_fix", "new"].includes(String(it.kind)) ? String(it.kind) : "task";
      const kp = it.knowledgePoint == null ? null : String(it.knowledgePoint);
      const targetCount = typeof it.targetCount === "number" ? it.targetCount : null;
      insert.run(
        crypto.randomUUID(),
        planId,
        userId,
        i,
        String(it.title ?? `任务 ${i + 1}`),
        it.detail == null ? null : String(it.detail),
        kind,
        kp,
        targetCount,
        typeof it.durationMin === "number" ? it.durationMin : null,
        resolvePlanLink(db, userId, kind, kp, targetCount),
        now,
      );
    });
  })();
  createNotification(db, {
    userId,
    category: "plan",
    kind: "plan.generated",
    title: "今日学习计划已生成",
    body: planSummary ?? `共 ${items.length} 个任务`,
    link: "/",
  });
  return { status: 200, body: { plan: loadLatestPlan(db, userId, planDate) } };
}

export function loadLatestPlan(db: DB, userId: string, date: string) {
  let plan = db
    .prepare("SELECT * FROM plans WHERE user_id = ? AND date = ? ORDER BY created_at DESC LIMIT 1")
    .get(userId, date) as { id: string; date: string; summary: string | null; created_at: string } | undefined;
  if (!plan) {
    plan = db
      .prepare("SELECT * FROM plans WHERE user_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(userId) as typeof plan;
  }
  if (!plan) return null;
  const items = db.prepare("SELECT * FROM plan_items WHERE plan_id = ? ORDER BY sort_order").all(plan.id) as Array<{
    id: string;
    title: string;
    detail: string | null;
    kind: string;
    knowledge_point: string | null;
    target_count: number | null;
    duration_min: number | null;
    link: string | null;
    done_at: string | null;
  }>;
  return {
    id: plan.id,
    date: plan.date,
    summary: plan.summary,
    createdAt: plan.created_at,
    isToday: plan.date === today(),
    items: items.map((i) => ({
      id: i.id,
      title: i.title,
      detail: i.detail,
      kind: i.kind,
      knowledgePoint: i.knowledge_point,
      targetCount: i.target_count,
      durationMin: i.duration_min,
      link: i.link,
      done: i.done_at != null,
    })),
  };
}

/**
 * Turn a Blora-generated plan item into a concrete in-app destination so the
 * Today page can jump straight into the right activity.
 */
export function resolvePlanLink(
  db: DB,
  userId: string,
  kind: string,
  knowledgePoint: string | null,
  targetCount: number | null,
): string {
  if (kind === "review") return dueCount(db, userId) > 0 ? "/practice?review=1" : "/practice";
  if (kind === "error_fix") return "/mistakes";
  if (kind === "new") return "/library";
  if (kind === "practice" || kind === "task") {
    const kp = (knowledgePoint ?? "").trim();
    if (kp) {
      const row = db
        .prepare(
          `SELECT q.paper_id AS paperId, COUNT(*) AS n
           FROM questions q JOIN papers p ON p.id = q.paper_id
           WHERE q.user_id = ? AND p.user_id = ? AND instr(q.knowledge_points_json, ?) > 0
           GROUP BY q.paper_id
           ORDER BY SUM(CASE WHEN EXISTS (
                      SELECT 1 FROM responses r WHERE r.question_id = q.id AND r.user_id = ? AND r.is_correct = 0
                    ) THEN 1 ELSE 0 END) DESC, MAX(q.updated_at) DESC
           LIMIT 1`,
        )
        .get(userId, userId, kp, userId) as { paperId: string; n: number } | undefined;
      if (row?.paperId) {
        const params = new URLSearchParams({ paper: row.paperId, kp });
        if (targetCount != null && targetCount > 0) params.set("n", String(Math.min(50, targetCount)));
        return `/practice?${params.toString()}`;
      }
    }
    return "/practice";
  }
  return "/";
}

export function scheduleReviewOnSubmit(
  db: DB,
  userId: string,
  questionId: string,
  isCorrect: number | null,
  confidence: string | null,
): void {
  if (isCorrect == null) return;
  let grade: number;
  if (isCorrect === 1) grade = confidence === "low" ? 2 : 3;
  else grade = 1;
  scheduleReview(db, userId, questionId, grade);
}
