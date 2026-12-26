import crypto from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppConfig } from "./config.js";
import type { DB } from "./db.js";
import { requireUser } from "./auth.js";
import type { AgentManager } from "./agent.js";
import { collectStats, dueCount } from "./review.js";
import { extractJsonFields, extractJsonFromText, safeParse } from "./import.js";
import { resolvePlanLink } from "./learning.js";

interface Ctx {
  db: DB;
  config: AppConfig;
  agents: AgentManager;
}

const PRIORITY_VALUES = ["high", "medium", "low"] as const;
type Priority = (typeof PRIORITY_VALUES)[number];
const MASTERY_VALUES = ["excellent", "good", "fair", "weak", "starter"] as const;
type MasteryLabel = (typeof MASTERY_VALUES)[number];
const ACTION_KINDS = ["review", "practice", "error_fix", "plan"] as const;
type ActionKind = (typeof ACTION_KINDS)[number];

export interface AnalysisFocusPoint {
  knowledgePoint: string;
  mastery: number;
  priority: Priority;
  advice: string;
}

export interface AnalysisNextAction {
  title: string;
  detail: string;
  kind: ActionKind;
  knowledgePoint: string | null;
  link: string;
}

export interface AnalysisReport {
  verdict: string;
  overview: string;
  masteryLabel: MasteryLabel;
  focusPoints: AnalysisFocusPoint[];
  strengths: { knowledgePoint: string; evidence: string }[];
  risks: { label: string; detail: string }[];
  nextActions: AnalysisNextAction[];
}

const ANALYSIS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "overview", "masteryLabel", "focusPoints", "strengths", "risks", "nextActions"],
  properties: {
    verdict: { type: "string" },
    overview: { type: "string" },
    masteryLabel: { type: "string", enum: [...MASTERY_VALUES] },
    focusPoints: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["knowledgePoint", "mastery", "priority", "advice"],
        properties: {
          knowledgePoint: { type: "string" },
          mastery: { type: "integer" },
          priority: { type: "string", enum: [...PRIORITY_VALUES] },
          advice: { type: "string" },
        },
      },
    },
    strengths: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["knowledgePoint", "evidence"],
        properties: {
          knowledgePoint: { type: "string" },
          evidence: { type: "string" },
        },
      },
    },
    risks: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["label", "detail"],
        properties: {
          label: { type: "string" },
          detail: { type: "string" },
        },
      },
    },
    nextActions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "detail", "kind", "knowledgePoint"],
        properties: {
          title: { type: "string" },
          detail: { type: "string" },
          kind: { type: "string", enum: [...ACTION_KINDS] },
          knowledgePoint: { type: ["string", "null"] },
        },
      },
    },
  },
};

const chains = new Map<string, Promise<void>>();
const inFlight = new Set<string>();
const forceRefresh = new Set<string>();

const CAUSE_LABEL: Record<string, string> = {
  concept: "概念不清",
  calc: "计算失误",
  misread: "审题错误",
  memory: "记忆缺口",
};

function enqueue(userId: string, job: () => Promise<void>): void {
  const prev = chains.get(userId) ?? Promise.resolve();
  const next = prev.then(job).catch((err) => {
    console.error("[analysis]", err instanceof Error ? err.message : String(err));
  });
  chains.set(userId, next);
  void next.finally(() => {
    if (chains.get(userId) === next) chains.delete(userId);
  });
}

function gatherStats(db: DB, userId: string) {
  const stats = collectStats(db, userId);
  const dueReviews = dueCount(db, userId);
  const papers = (db.prepare("SELECT COUNT(*) AS n FROM papers WHERE user_id = ?").get(userId) as { n: number }).n;
  const mistakes = db
    .prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN mastered = 1 THEN 1 ELSE 0 END) AS mastered FROM mistake_entries WHERE user_id = ?")
    .get(userId) as { total: number; mastered: number | null };
  return {
    stats,
    dueReviews,
    papers,
    mistakesTotal: mistakes.total ?? 0,
    mistakesMastered: mistakes.mastered ?? 0,
    mistakesPending: Math.max(0, (mistakes.total ?? 0) - (mistakes.mastered ?? 0)),
  };
}

type Gathered = ReturnType<typeof gatherStats>;

function buildSignature(g: Gathered): string {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        answered: g.stats.totals.answered,
        correct: g.stats.totals.correct,
        wrong: g.stats.totals.wrong,
        over: g.stats.totals.overconfident,
        under: g.stats.totals.underconfident,
        due: g.dueReviews,
        causes: g.stats.errorCauses.map((c) => `${c.cause}:${c.n}`),
        kp: g.stats.knowledgePoints.map((k) => `${k.name}:${k.attempts}:${k.correct}`),
        mistakes: `${g.mistakesTotal}:${g.mistakesMastered}`,
      }),
    )
    .digest("hex")
    .slice(0, 16);
}

function starterReport(): AnalysisReport {
  return {
    verdict: "先完成一次诊断练习",
    overview:
      "还没有作答记录，Blora 暂时无法评估掌握度。先做几道题，系统会自动分析你的正确率、信心校准、错因分布和知识点薄弱项。",
    masteryLabel: "starter",
    focusPoints: [],
    strengths: [],
    risks: [],
    nextActions: [
      {
        title: "完成一次诊断练习",
        detail: "任选一份已发布试卷做 5–10 道题并提交，学情评估会自动更新。",
        kind: "practice",
        knowledgePoint: null,
        link: "/practice",
      },
    ],
  };
}

function buildFallbackReport(db: DB, userId: string, g: Gathered): AnalysisReport {
  const t = g.stats.totals;
  const accuracy = Math.round(t.accuracy * 100);
  const kps = [...g.stats.knowledgePoints].sort((a, b) => a.mastery - b.mastery);
  const focus: AnalysisFocusPoint[] = kps.slice(0, 3).map((k) => ({
    knowledgePoint: k.name,
    mastery: Math.round(k.mastery * 100),
    priority: k.mastery < 0.5 ? "high" : "medium",
    advice: `当前 ${k.correct}/${k.attempts} 正确（掌握度 ${Math.round(k.mastery * 100)}%），建议先回顾错题再针对该知识点做 3–5 道练习。`,
  }));
  const strengths = [...kps]
    .reverse()
    .filter((k) => k.attempts > 0 && k.mastery >= 0.75)
    .slice(0, 2)
    .map((k) => ({ knowledgePoint: k.name, evidence: `${k.correct}/${k.attempts} 正确，掌握度 ${Math.round(k.mastery * 100)}%。` }));
  const risks: AnalysisReport["risks"] = [];
  if (t.overconfident > 0) {
    risks.push({ label: "判断过于自信", detail: `有 ${t.overconfident} 次高信心做错，建议作答时多检查关键依据。` });
  }
  if (g.stats.errorCauses.length > 0) {
    const top = [...g.stats.errorCauses].sort((a, b) => b.n - a.n)[0];
    risks.push({
      label: `${CAUSE_LABEL[top.cause] ?? top.cause}偏多`,
      detail: `共出现 ${top.n} 次，做同类题时重点留意这一环节。`,
    });
  }
  const nextActions: AnalysisNextAction[] = [];
  if (g.dueReviews > 0) {
    nextActions.push({
      title: `复习 ${g.dueReviews} 道到期题`,
      detail: "先完成到期复习，巩固即将遗忘的内容。",
      kind: "review",
      knowledgePoint: null,
      link: resolvePlanLink(db, userId, "review", null, null),
    });
  }
  if (g.mistakesPending > 0) {
    nextActions.push({
      title: `订正 ${g.mistakesPending} 道待巩固错题`,
      detail: "查看 Blora 的错因分析与关键提醒，把错题真正弄懂。",
      kind: "error_fix",
      knowledgePoint: null,
      link: "/mistakes",
    });
  }
  if (focus[0]) {
    nextActions.push({
      title: `专项练习「${focus[0].knowledgePoint}」`,
      detail: `先补最薄弱的知识点（掌握度 ${focus[0].mastery}%），做 3–5 道针对性练习。`,
      kind: "practice",
      knowledgePoint: focus[0].knowledgePoint,
      link: resolvePlanLink(db, userId, "practice", focus[0].knowledgePoint, 5),
    });
  }
  if (nextActions.length === 0) {
    nextActions.push({
      title: "查看今日计划",
      detail: "让 Blora 根据当前状态安排接下来该做什么。",
      kind: "plan",
      knowledgePoint: null,
      link: "/",
    });
  }
  const masteryLabel: MasteryLabel = accuracy >= 90 ? "excellent" : accuracy >= 75 ? "good" : accuracy >= 55 ? "fair" : "weak";
  return {
    verdict: masteryLabel === "excellent" ? "掌握扎实，保持节奏" : masteryLabel === "good" ? "基础不错，继续巩固薄弱点" : masteryLabel === "fair" ? "基础在建立，优先补薄弱知识点" : "基础偏弱，先系统补齐错题与薄弱点",
    overview: `累计作答 ${t.answered} 次，正确 ${t.correct} 次，正确率 ${accuracy}%。${focus[0] ? `当前最需要关注的是「${focus[0].knowledgePoint}」（掌握度 ${focus[0].mastery}%）。` : "继续积累作答数据，Blora 会给出更准确的评估。"}`,
    masteryLabel,
    focusPoints: focus,
    strengths,
    risks,
    nextActions,
  };
}

function normalizeActionLink(db: DB, userId: string, kind: ActionKind, kp: string | null, stats: Gathered): string {
  if (kind === "plan") return "/";
  if (kind === "error_fix") return "/mistakes";
  if (kind === "review") return resolvePlanLink(db, userId, "review", kp, null);
  return resolvePlanLink(db, userId, "practice", kp, null);
}

function normalizeReport(db: DB, userId: string, raw: unknown, g: Gathered, fallback: AnalysisReport): AnalysisReport {
  const p = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const verdict = str(p.verdict);
  const overview = str(p.overview);
  const masteryLabel = MASTERY_VALUES.includes(str(p.masteryLabel) as MasteryLabel)
    ? (str(p.masteryLabel) as MasteryLabel)
    : fallback.masteryLabel;
  const focusPoints = Array.isArray(p.focusPoints)
    ? p.focusPoints
        .map((x) => {
          const o = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
          const masteryRaw = typeof o.mastery === "number" ? o.mastery : Number(o.mastery);
          return {
            knowledgePoint: str(o.knowledgePoint),
            mastery: Number.isFinite(masteryRaw) ? Math.max(0, Math.min(100, Math.round(masteryRaw))) : 50,
            priority: PRIORITY_VALUES.includes(str(o.priority) as Priority) ? (str(o.priority) as Priority) : "medium",
            advice: str(o.advice),
          };
        })
        .filter((x) => x.knowledgePoint)
        .slice(0, 5)
    : [];
  const strengths = Array.isArray(p.strengths)
    ? p.strengths
        .map((x) => {
          const o = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
          return { knowledgePoint: str(o.knowledgePoint), evidence: str(o.evidence) };
        })
        .filter((x) => x.knowledgePoint)
        .slice(0, 4)
    : [];
  const risks = Array.isArray(p.risks)
    ? p.risks
        .map((x) => {
          const o = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
          return { label: str(o.label), detail: str(o.detail) };
        })
        .filter((x) => x.label)
        .slice(0, 4)
    : [];
  const nextActions = Array.isArray(p.nextActions)
    ? p.nextActions
        .map((x) => {
          const o = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
          const kind = ACTION_KINDS.includes(str(o.kind) as ActionKind) ? (str(o.kind) as ActionKind) : "practice";
          const title = str(o.title);
          if (!title) return null;
          const kp = str(o.knowledgePoint) || null;
          return {
            title,
            detail: str(o.detail),
            kind,
            knowledgePoint: kp,
            link: normalizeActionLink(db, userId, kind, kp, g),
          };
        })
        .filter((x): x is AnalysisNextAction => Boolean(x))
        .slice(0, 5)
    : [];
  if (!verdict && !overview && focusPoints.length === 0 && nextActions.length === 0) return fallback;
  return {
    verdict: verdict || fallback.verdict,
    overview: overview || fallback.overview,
    masteryLabel,
    focusPoints: focusPoints.length ? focusPoints : fallback.focusPoints,
    strengths: strengths.length ? strengths : fallback.strengths,
    risks: risks.length ? risks : fallback.risks,
    nextActions: nextActions.length ? nextActions : fallback.nextActions,
  };
}

async function generateReport(ctx: Ctx, userId: string): Promise<void> {
  const { db, agents } = ctx;
  const g = gatherStats(db, userId);
  if (g.stats.totals.answered === 0) return;
  const fallback = buildFallbackReport(db, userId, g);
  const t = g.stats.totals;
  const kpLines = [...g.stats.knowledgePoints]
    .sort((a, b) => a.mastery - b.mastery)
    .slice(0, 16)
    .map(
      (k) =>
        `- ${k.name}：作答 ${k.attempts} 次，正确 ${k.correct} 次，正确率 ${Math.round(k.accuracy * 100)}%，掌握度 ${Math.round(k.mastery * 100)}%${k.due ? `，${k.due} 道到期` : ""}`,
    )
    .join("\n");
  const causeText = g.stats.errorCauses
    .map((c) => `${CAUSE_LABEL[c.cause] ?? c.cause} ${c.n} 次`)
    .join("、") || "暂无";
  const prompt = `你是 DetExam 的学情评估助手 Blora。请根据下面这名学生真实的作答统计，给出清晰、具体、可执行的学情评估和接下来该做什么。

学情数据：
- 累计作答：${t.answered} 次，正确 ${t.correct} 次，错误 ${t.wrong} 次，正确率 ${Math.round(t.accuracy * 100)}%
- 到期需复习：${g.dueReviews} 道
- 高信心做错（自信但错误）：${t.overconfident} 次；低信心做对（猜对）：${t.underconfident} 次
- 错因分布（学生自选）：${causeText}
- 薄弱知识点（系统统计）：${g.stats.weakPoints.join("、") || "暂无"}
- 错题本：共 ${g.mistakesTotal} 道，已掌握 ${g.mistakesMastered} 道，待巩固 ${g.mistakesPending} 道
- 试卷数：${g.papers}
- 知识点掌握度（从弱到强）：
${kpLines || "- 暂无带知识点的作答数据"}

要求：
1. verdict：一句不超过 24 字的总体判断（如“基础尚可，优先补论述类文本阅读”），直接、具体。
2. masteryLabel：excellent / good / fair / weak / starter 之一，综合正确率、掌握度和作答量评估。
3. overview：2–3 句总体评估，指出做得好的地方与最关键的问题，必须基于数据，不要编造。
4. focusPoints：2–4 个最该优先攻克的知识点，每项包含 knowledgePoint、mastery（0–100 整数，根据掌握度）、priority（high/medium/low）、advice（具体怎么补，1–2 句）。只用上面出现的知识点。
5. strengths：0–3 个相对掌握较好的知识点，每项包含 knowledgePoint、evidence（引用数据说明）。
6. risks：0–3 条需要提醒的风险（如“判断过于自信”“计算失误偏多”“复习到期积压”），每项包含 label、detail；没有就给空数组。
7. nextActions：3–4 个接下来可直接执行的行动，按优先级排序；每项包含 title、detail、kind（review 复习到期 / practice 知识点练习 / error_fix 错题订正 / plan 查看今日计划）、knowledgePoint（可为 null，practice 尽量填一个上面对应的知识点）。要具体可执行，不要泛泛而谈。
8. 全部使用中文，语气直接、真诚。只输出符合 JSON Schema 的结构。如果可用工具里有 structured_output，请调用它提交；否则直接输出一个 JSON 对象，不要输出其他内容。`;

  let raw: unknown = null;
  try {
    const result = await agents.run(userId, prompt, {
      sessionKey: "analysis-evaluator",
      schema: ANALYSIS_SCHEMA,
    });
    const primary = result.structured ?? extractJsonFromText(result.text);
    const fields = extractJsonFields(result.text, [
      "verdict",
      "overview",
      "masteryLabel",
      "focusPoints",
      "strengths",
      "risks",
      "nextActions",
    ]);
    raw = { ...(primary && typeof primary === "object" ? (primary as Record<string, unknown>) : {}), ...fields };
    if (Object.keys(raw as Record<string, unknown>).length === 0) raw = primary;
  } catch (err) {
    console.error("[analysis] evaluate failed:", err instanceof Error ? err.message : String(err));
  }
  const report = normalizeReport(db, userId, raw, g, fallback);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO analysis_reports (user_id, data_json, signature, generated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET data_json = excluded.data_json, signature = excluded.signature, generated_at = excluded.generated_at`,
  ).run(userId, JSON.stringify(report), buildSignature(g), now);
}

function reportNeedsRefresh(db: DB, userId: string, signature: string): boolean {
  const row = db
    .prepare("SELECT signature, generated_at FROM analysis_reports WHERE user_id = ?")
    .get(userId) as { signature: string; generated_at: string } | undefined;
  if (!row) return true;
  if (row.signature !== signature) return true;
  return Date.now() - new Date(row.generated_at).getTime() > 24 * 3600_000;
}

function scheduleEvaluation(ctx: Ctx, userId: string, force: boolean): void {
  const { db } = ctx;
  if (force) forceRefresh.add(userId);
  if (inFlight.has(userId)) return;
  if (!force && !forceRefresh.has(userId)) {
    const g = gatherStats(db, userId);
    if (g.stats.totals.answered === 0) return;
    if (!reportNeedsRefresh(db, userId, buildSignature(g))) return;
  }
  inFlight.add(userId);
  enqueue(userId, async () => {
    forceRefresh.delete(userId);
    try {
      await generateReport(ctx, userId);
    } finally {
      inFlight.delete(userId);
      if (forceRefresh.has(userId)) {
        scheduleEvaluation(ctx, userId, true);
      } else {
        scheduleEvaluation(ctx, userId, false);
      }
    }
  });
}

export function getAnalysisView(ctx: Ctx, userId: string): Record<string, unknown> {
  const { db } = ctx;
  const g = gatherStats(db, userId);
  if (g.stats.totals.answered === 0) {
    return {
      stats: g.stats,
      dueReviews: g.dueReviews,
      papers: g.papers,
      mistakesPending: g.mistakesPending,
      mistakesTotal: g.mistakesTotal,
      mistakesMastered: g.mistakesMastered,
      report: starterReport(),
      reportAt: null,
      organizing: false,
      starter: true,
    };
  }
  const signature = buildSignature(g);
  if (reportNeedsRefresh(db, userId, signature)) scheduleEvaluation(ctx, userId, false);
  const row = db
    .prepare("SELECT data_json, generated_at FROM analysis_reports WHERE user_id = ?")
    .get(userId) as { data_json: string; generated_at: string } | undefined;
  return {
    stats: g.stats,
    dueReviews: g.dueReviews,
    papers: g.papers,
    mistakesPending: g.mistakesPending,
    mistakesTotal: g.mistakesTotal,
    mistakesMastered: g.mistakesMastered,
    report: row ? safeParse<AnalysisReport | null>(row.data_json, null) : null,
    reportAt: row?.generated_at ?? null,
    organizing: inFlight.has(userId),
    starter: false,
  };
}

export function requestAnalysisEvaluation(ctx: Ctx, userId: string): { status: number; body: Record<string, unknown> } {
  const g = gatherStats(ctx.db, userId);
  if (g.stats.totals.answered === 0) {
    return { status: 400, body: { error: "还没有作答记录，先完成一次练习再评估" } };
  }
  scheduleEvaluation(ctx, userId, true);
  return { status: 200, body: { ok: true, queued: true } };
}

export function registerAnalysisRoutes(app: FastifyInstance, ctx: Ctx): void {
  const { db } = ctx;
  const user = (req: FastifyRequest) => requireUser(db, req);

  app.get("/api/analysis", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    return getAnalysisView(ctx, u.id);
  });

  app.post("/api/analysis/evaluate", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const result = requestAnalysisEvaluation(ctx, u.id);
    return reply.code(result.status).send(result.body);
  });
}
