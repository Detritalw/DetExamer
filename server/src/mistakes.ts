import crypto from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppConfig } from "./config.js";
import type { DB } from "./db.js";
import { requireUser } from "./auth.js";
import { getAgentSettings } from "./agent-settings.js";
import type { AgentManager } from "./agent.js";
import { extractJsonFields, extractJsonFromText, safeParse } from "./import.js";
import { isInkAnswer, summarizeAnswerForPrompt } from "./ink-answer.js";

interface Ctx {
  db: DB;
  config: AppConfig;
  agents: AgentManager;
}

let ctxRef: Ctx | null = null;

const ERROR_TYPE_VALUES = ["concept", "calculation", "misread", "memory", "method", "careless", "other"] as const;
type MistakeErrorType = (typeof ERROR_TYPE_VALUES)[number];
const PRIORITY_VALUES = ["high", "medium", "low"] as const;
type MistakePriority = (typeof PRIORITY_VALUES)[number];
const CONSOLIDATION_VALUES = ["needs_work", "improving", "consolidated"] as const;
type MistakeConsolidation = (typeof CONSOLIDATION_VALUES)[number];
const CONSOLIDATION_LABEL: Record<MistakeConsolidation, string> = {
  needs_work: "仍需巩固",
  improving: "正在进步",
  consolidated: "已能独立做对",
};

const MISTAKE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "title",
    "errorType",
    "rootCause",
    "correctApproach",
    "keyTakeaway",
    "tags",
    "knowledgePoints",
    "reviewTips",
    "priority",
    "consolidation",
  ],
  properties: {
    title: { type: "string" },
    errorType: { type: "string", enum: [...ERROR_TYPE_VALUES] },
    priority: { type: "string", enum: [...PRIORITY_VALUES] },
    consolidation: { type: "string", enum: [...CONSOLIDATION_VALUES] },
    rootCause: { type: "string" },
    correctApproach: { type: "string" },
    keyTakeaway: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
    knowledgePoints: { type: "array", items: { type: "string" } },
    reviewTips: { type: "string" },
  },
};

const MISTAKE_REPORT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["overview", "focusPoints", "errorPatterns", "studyPlan", "encouragement"],
  properties: {
    overview: { type: "string" },
    focusPoints: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["knowledgePoint", "mistakeCount", "advice"],
        properties: {
          knowledgePoint: { type: "string" },
          mistakeCount: { type: "integer" },
          advice: { type: "string" },
        },
      },
    },
    errorPatterns: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["type", "label", "count", "advice"],
        properties: {
          type: { type: "string", enum: [...ERROR_TYPE_VALUES] },
          label: { type: "string" },
          count: { type: "integer" },
          advice: { type: "string" },
        },
      },
    },
    studyPlan: { type: "array", items: { type: "string" } },
    encouragement: { type: "string" },
  },
};

export interface MistakeAnalysis {
  title: string;
  errorType: MistakeErrorType;
  rootCause: string;
  correctApproach: string;
  keyTakeaway: string;
  tags: string[];
  knowledgePoints: string[];
  reviewTips: string;
  priority: MistakePriority;
  consolidation: MistakeConsolidation;
}

export interface MistakeReport {
  overview: string;
  focusPoints: { knowledgePoint: string; mistakeCount: number; advice: string }[];
  errorPatterns: { type: MistakeErrorType; label: string; count: number; advice: string }[];
  studyPlan: string[];
  encouragement: string;
}

const chains = new Map<string, Promise<void>>();
const inFlightEntries = new Set<string>();
const summaryInFlight = new Set<string>();
const summaryForce = new Set<string>();

const ERROR_TYPE_LABEL: Record<MistakeErrorType, string> = {
  concept: "概念不清",
  calculation: "计算失误",
  misread: "审题错误",
  memory: "记忆缺口",
  method: "方法不当",
  careless: "粗心大意",
  other: "其他原因",
};

function enqueue(userId: string, job: () => Promise<void>): void {
  const prev = chains.get(userId) ?? Promise.resolve();
  const next = prev.then(job).catch((err) => {
    console.error("[mistakes]", err instanceof Error ? err.message : String(err));
  });
  chains.set(userId, next);
  void next.finally(() => {
    if (chains.get(userId) === next) chains.delete(userId);
  });
}

export function initMistakeService(ctx: Ctx): void {
  ctxRef = ctx;
  // Rows left in "analyzing" belong to a previous process; requeue them on demand.
  ctx.db.prepare("UPDATE mistake_entries SET status = 'pending' WHERE status = 'analyzing'").run();
}

function formatAnswer(value: unknown): string {
  if (isInkAnswer(value)) return summarizeAnswerForPrompt(value);
  if (value == null) return "（未作答）";
  if (typeof value === "string") return value.trim() || "（空）";
  if (typeof value === "boolean") return value ? "正确" : "错误";
  if (Array.isArray(value)) return value.map((v) => String(v)).join("、") || "（空）";
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function optionLines(options: unknown): string {
  if (!Array.isArray(options)) return "";
  return options
    .map((o) => {
      if (!o || typeof o !== "object") return "";
      const item = o as Record<string, unknown>;
      const key = item.key == null ? "" : String(item.key);
      const text = item.text == null ? "" : String(item.text);
      return key && text ? `${key}. ${text}` : text || key;
    })
    .filter(Boolean)
    .join("\n");
}

function normalizeAnalysis(
  raw: unknown,
  questionKnowledge: string[],
  fallbackConsolidation: MistakeConsolidation = "needs_work",
): MistakeAnalysis {
  const p = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const arr = (v: unknown) =>
    Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : [];
  const errorType = ERROR_TYPE_VALUES.includes(str(p.errorType) as MistakeErrorType)
    ? (str(p.errorType) as MistakeErrorType)
    : "other";
  const knowledgePoints = arr(p.knowledgePoints);
  const priority = PRIORITY_VALUES.includes(str(p.priority) as MistakePriority)
    ? (str(p.priority) as MistakePriority)
    : "medium";
  const consolidation = CONSOLIDATION_VALUES.includes(str(p.consolidation) as MistakeConsolidation)
    ? (str(p.consolidation) as MistakeConsolidation)
    : fallbackConsolidation;
  return {
    title: str(p.title) || questionKnowledge[0] || "错题整理",
    errorType,
    priority,
    consolidation,
    rootCause: str(p.rootCause),
    correctApproach: str(p.correctApproach),
    keyTakeaway: str(p.keyTakeaway),
    tags: Array.from(new Set(arr(p.tags))).slice(0, 6),
    knowledgePoints: knowledgePoints.length ? Array.from(new Set(knowledgePoints)) : questionKnowledge,
    reviewTips: str(p.reviewTips),
  };
}

function derivePriority(wrongCount: number, confidence: string | null, mastered: boolean): MistakePriority {
  if (mastered) return "low";
  if (wrongCount >= 2 || confidence === "high") return "high";
  return "medium";
}

function deriveConsolidation(
  latestCorrect: boolean | null,
  correctCount: number,
  mastered: boolean,
): MistakeConsolidation {
  if (mastered) return "consolidated";
  if (latestCorrect === true) return correctCount >= 2 ? "consolidated" : "improving";
  return "needs_work";
}

function isUsefulAnalysis(a: MistakeAnalysis): boolean {
  return Boolean(a.rootCause || a.correctApproach || a.keyTakeaway);
}

function ensureEntryForQuestion(db: DB, userId: string, questionId: string): string | null {
  const q = db
    .prepare("SELECT id, paper_id FROM questions WHERE id = ? AND user_id = ?")
    .get(questionId, userId) as { id: string; paper_id: string } | undefined;
  if (!q) return null;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT OR IGNORE INTO mistake_entries (id, user_id, question_id, paper_id, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
  ).run(crypto.randomUUID(), userId, q.id, q.paper_id, now, now);
  const row = db
    .prepare("SELECT id FROM mistake_entries WHERE user_id = ? AND question_id = ?")
    .get(userId, q.id) as { id: string } | undefined;
  return row?.id ?? null;
}

function syncWrongEntries(db: DB, userId: string): void {
  const rows = db
    .prepare("SELECT DISTINCT question_id FROM responses WHERE user_id = ? AND is_correct = 0")
    .all(userId) as Array<{ question_id: string }>;
  for (const row of rows) ensureEntryForQuestion(db, userId, row.question_id);
}

function queueEntryAnalysis(userId: string, entryId: string): void {
  const ctx = ctxRef;
  if (!ctx) return;
  const key = `${userId}:${entryId}`;
  if (inFlightEntries.has(key)) return;
  const db = ctx.db;
  const entry = db.prepare("SELECT id, question_id FROM mistake_entries WHERE id = ? AND user_id = ?").get(entryId, userId) as
    | { id: string; question_id: string }
    | undefined;
  if (!entry) return;
  inFlightEntries.add(key);
  db.prepare("UPDATE mistake_entries SET status = 'analyzing', error = NULL, updated_at = ? WHERE id = ?").run(
    new Date().toISOString(),
    entryId,
  );
  enqueue(userId, async () => {
    try {
      await analyzeEntry(ctx, userId, entryId, entry.question_id);
      scheduleReport(userId, false);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      db.prepare("UPDATE mistake_entries SET status = 'error', error = ?, updated_at = ? WHERE id = ?").run(
        message.slice(0, 500),
        new Date().toISOString(),
        entryId,
      );
    } finally {
      inFlightEntries.delete(key);
    }
  });
}

async function analyzeEntry(ctx: Ctx, userId: string, entryId: string, questionId: string): Promise<void> {
  const { db, agents } = ctx;
  const q = db.prepare("SELECT * FROM questions WHERE id = ? AND user_id = ?").get(questionId, userId) as
    | Record<string, unknown>
    | undefined;
  if (!q) throw new Error("题目不存在");
  const paper = db.prepare("SELECT title, subject FROM papers WHERE id = ? AND user_id = ?").get(q.paper_id, userId) as
    | { title: string; subject: string | null }
    | undefined;
  const questionKnowledge = safeParse<string[]>(String(q.knowledge_points_json), []);
  const options = safeParse<unknown>(String(q.options_json), []);
  const officialAnswer = safeParse<unknown>(String(q.answer_json), null);
  const responses = db
    .prepare(
      `SELECT answer_json, confidence, is_correct, self_grade, error_cause, ai_feedback, created_at, updated_at
       FROM responses WHERE user_id = ? AND question_id = ? ORDER BY updated_at DESC, created_at DESC LIMIT 8`,
    )
    .all(userId, questionId) as Array<Record<string, unknown>>;
  const latestAttempt = responses[0];
  const latestWrong = responses.find((r) => r.is_correct === 0) ?? latestAttempt;
  const counts = db
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN is_correct = 1 THEN 1 ELSE 0 END) AS correct,
              SUM(CASE WHEN is_correct = 0 THEN 1 ELSE 0 END) AS wrong
       FROM responses WHERE user_id = ? AND question_id = ?`,
    )
    .get(userId, questionId) as { total: number; correct: number | null; wrong: number | null };
  const wrongCountRow = { n: counts.wrong ?? 0 };
  const correctCount = counts.correct ?? 0;
  const fallbackConsolidation = deriveConsolidation(
    latestAttempt?.is_correct == null ? null : latestAttempt.is_correct === 1,
    correctCount,
    false,
  );
  const notes = db
    .prepare("SELECT data_json FROM annotations WHERE user_id = ? AND question_id = ? AND kind = 'note'")
    .all(userId, questionId) as Array<{ data_json: string }>;
  const noteTexts = notes
    .map((n) => safeParse<{ text?: string }>(n.data_json, {}).text)
    .filter((t): t is string => Boolean(t && t.trim()));

  const prompt = `你是 DetExam 的错题分析助手 Blora。请分析下面这道错题，帮学生真正弄懂，并整理成一条结构化的错题本记录。

试卷：${paper?.title ?? "（未知试卷）"}${paper?.subject ? `（${paper.subject}）` : ""}
题号：${q.number ?? "—"}
题型：${String(q.type ?? "")}
${q.material ? `材料（与题目共用，分析时必须结合材料）：\n${String(q.material)}\n` : ""}题目：${String(q.stem ?? "")}
${optionLines(options) ? `选项：\n${optionLines(options)}\n` : ""}
学生最近一次错误作答：${formatAnswer(safeParse(String(latestWrong?.answer_json ?? "null"), null))}
${latestWrong?.confidence ? `学生信心：${String(latestWrong.confidence)}\n` : ""}
${latestWrong?.error_cause ? `学生自选错误原因：${ERROR_TYPE_LABEL[latestWrong.error_cause as MistakeErrorType] ?? String(latestWrong.error_cause)}\n` : ""}
${latestWrong?.ai_feedback ? `AI 评分反馈：${String(latestWrong.ai_feedback)}\n` : ""}
学生在这个题上做错次数：${wrongCountRow.n}，做对次数：${correctCount}
${noteTexts.length ? `学生在题目上的批注：${noteTexts.join("；")}\n` : ""}
学生作答历史（最近的在前）：${responses
    .map((r) => `[${r.updated_at || r.created_at}] ${formatAnswer(safeParse(String(r.answer_json ?? "null"), null))}（${r.is_correct === 1 ? "对" : r.is_correct === 0 ? "错" : "待评"}）`)
    .join("；") || "无"}
正确答案：${formatAnswer(officialAnswer)}
官方解析：${String(q.explanation ?? "（无）")}
知识点：${questionKnowledge.join("、") || "（未标注）"}

要求：
1. 结合学生的具体错误作答来诊断，不要泛泛而谈；回答全部使用中文。
2. title：不超过 20 字的简短标题，概括这道题的核心考点或易错点。
3. errorType：从 concept（概念不清）/ calculation（计算失误）/ misread（审题错误）/ memory（记忆缺口）/ method（方法不当）/ careless（粗心大意）/ other 中选最符合的一个。
4. rootCause：具体说明学生为什么会做错（引用其作答中的问题）。
5. correctApproach：正确、清晰的解题思路或步骤。
6. keyTakeaway：一句话提醒，下次遇到同类题要注意什么。
7. tags：2–4 个标签（知识点 / 题型 / 易错点）。
8. knowledgePoints：1–3 个规范知识点名称。
9. reviewTips：可执行的复习或自测建议。
10. priority：综合错误次数、最近是否答对、作答信心和错误严重程度，评估这道错题的复习优先级：high（优先攻克，如反复错或高信心做错）、medium（建议巩固）、low（可快速回顾）。
11. consolidation：根据全部作答历史特别是最近一次作答，评估当前巩固状态：needs_work（仍不稳定或仍有误解）、improving（已经能答对但次数不够/仍有波动）、consolidated（近期已独立答对，思路稳定，可进入复习保持）。如果最近一次答对，请在 rootCause 中保留对历史错误的诊断，在 correctApproach 中确认正确思路，并相应调整 keyTakeaway 与 reviewTips 为保持性建议。
只输出符合 JSON Schema 的结构。如果可用工具里有 structured_output，请调用它提交；否则直接输出一个 JSON 对象，不要输出其他内容。`;

  const result = await agents.run(userId, prompt, {
    sessionKey: `mistake:${questionId}`,
    schema: MISTAKE_SCHEMA,
  });
  const primary = result.structured ?? extractJsonFromText(result.text);
  let analysis = normalizeAnalysis(primary, questionKnowledge, fallbackConsolidation);
  if (!isUsefulAnalysis(analysis)) {
    // Some models emit fenced JSON instead of structured_output, and streamed
    // deltas can garble one section; recover the individual valid fields.
    const fields = extractJsonFields(result.text, [
      "title",
      "errorType",
      "priority",
      "rootCause",
      "correctApproach",
      "keyTakeaway",
      "tags",
      "knowledgePoints",
      "reviewTips",
    ]);
    analysis = normalizeAnalysis(
      { ...(primary && typeof primary === "object" ? (primary as Record<string, unknown>) : {}), ...fields },
      questionKnowledge,
      fallbackConsolidation,
    );
  }
  if (!isUsefulAnalysis(analysis)) throw new Error("Blora 未返回有效的错题分析");
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE mistake_entries
     SET status = 'analyzed', title = ?, error_type = ?, analysis_json = ?, analyzed_at = ?, updated_at = ?, error = NULL, model = ?
     WHERE id = ?`,
  ).run(
    analysis.title,
    analysis.errorType,
    JSON.stringify(analysis),
    now,
    now,
    getAgentSettings(db).textModel || null,
    entryId,
  );
}

function reportNeedsRefresh(db: DB, userId: string): boolean {
  const analyzed = db
    .prepare("SELECT COUNT(*) AS n FROM mistake_entries WHERE user_id = ? AND status = 'analyzed'")
    .get(userId) as { n: number };
  if (!analyzed.n) return false;
  const report = db
    .prepare("SELECT based_on, generated_at FROM mistake_reports WHERE user_id = ?")
    .get(userId) as { based_on: number; generated_at: string } | undefined;
  if (!report) return true;
  if (report.based_on !== analyzed.n) return true;
  return Date.now() - new Date(report.generated_at).getTime() > 24 * 3600_000;
}

function scheduleReport(userId: string, force: boolean): void {
  const ctx = ctxRef;
  if (!ctx) return;
  const db = ctx.db;
  if (force) summaryForce.add(userId);
  if (summaryInFlight.has(userId)) return;
  if (!force && !summaryForce.has(userId) && !reportNeedsRefresh(db, userId)) return;
  summaryInFlight.add(userId);
  enqueue(userId, async () => {
    summaryForce.delete(userId);
    try {
      await generateReport(ctx, userId);
    } catch (err) {
      console.error("[mistakes-report]", err instanceof Error ? err.message : String(err));
    } finally {
      summaryInFlight.delete(userId);
      if (summaryForce.has(userId)) {
        scheduleReport(userId, true);
      } else {
        scheduleReport(userId, false);
      }
    }
  });
}

function buildFallbackReport(rows: Array<Record<string, unknown>>, entries: Array<{ analysis: MistakeAnalysis; mastered: boolean }>): MistakeReport {
  const kp = new Map<string, number>();
  const et = new Map<MistakeErrorType, number>();
  for (const item of entries) {
    const a = item.analysis;
    for (const k of a.knowledgePoints.length ? a.knowledgePoints : ["未分类"]) {
      kp.set(k, (kp.get(k) ?? 0) + 1);
    }
    et.set(a.errorType, (et.get(a.errorType) ?? 0) + 1);
  }
  const focusPoints = [...kp.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([knowledgePoint, mistakeCount]) => ({
      knowledgePoint,
      mistakeCount,
      advice: `回顾该知识点的核心概念，重做对应的 ${mistakeCount} 道错题并口述解题思路。`,
    }));
  const errorPatterns = [...et.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([type, count]) => ({
      type,
      label: ERROR_TYPE_LABEL[type],
      count,
      advice: "结合错题回顾与自测，避免同类错误再次出现。",
    }));
  const unmastered = entries.filter((e) => !e.mastered).length;
  return {
    overview: `错题本共 ${rows.length} 道错题，已由 Blora 完成 ${entries.length} 道分析${unmastered ? `，其中 ${unmastered} 道仍需巩固` : ""}。`,
    focusPoints,
    errorPatterns,
    studyPlan: [
      "先按知识点分组重做未掌握的错题，写出完整思路后再对照正确解法。",
      "针对错误最集中的知识点，找 2–3 道同类题进行刻意练习。",
      "隔天不看答案复述错因与关键提醒，做一次间隔复习。",
    ],
    encouragement: "每弄懂一道错题，就少一个考场上的隐患，继续保持。",
  };
}

function normalizeReport(raw: unknown, fallback: MistakeReport): MistakeReport {
  const p = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const overview = str(p.overview);
  const focusPoints = Array.isArray(p.focusPoints)
    ? p.focusPoints
        .map((x) => {
          const o = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
          return {
            knowledgePoint: str(o.knowledgePoint),
            mistakeCount: typeof o.mistakeCount === "number" ? Math.max(0, Math.round(o.mistakeCount)) : 0,
            advice: str(o.advice),
          };
        })
        .filter((x) => x.knowledgePoint)
        .slice(0, 6)
    : [];
  const errorPatterns = Array.isArray(p.errorPatterns)
    ? p.errorPatterns
        .map((x) => {
          const o = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
          const type = ERROR_TYPE_VALUES.includes(str(o.type) as MistakeErrorType)
            ? (str(o.type) as MistakeErrorType)
            : "other";
          return {
            type,
            label: str(o.label) || ERROR_TYPE_LABEL[type],
            count: typeof o.count === "number" ? Math.max(0, Math.round(o.count)) : 0,
            advice: str(o.advice),
          };
        })
        .filter((x) => x.label)
        .slice(0, 6)
    : [];
  const studyPlan = Array.isArray(p.studyPlan)
    ? p.studyPlan.map((x) => String(x).trim()).filter(Boolean).slice(0, 8)
    : [];
  if (!overview && !focusPoints.length && !errorPatterns.length && !studyPlan.length) return fallback;
  return {
    overview: overview || fallback.overview,
    focusPoints: focusPoints.length ? focusPoints : fallback.focusPoints,
    errorPatterns: errorPatterns.length ? errorPatterns : fallback.errorPatterns,
    studyPlan: studyPlan.length ? studyPlan : fallback.studyPlan,
    encouragement: str(p.encouragement) || fallback.encouragement,
  };
}

async function generateReport(ctx: Ctx, userId: string): Promise<void> {
  const { db, agents } = ctx;
  const rows = db
    .prepare(
      `SELECT e.*, q.number, q.type, q.stem, q.knowledge_points_json, p.title AS paper_title
       FROM mistake_entries e JOIN questions q ON q.id = e.question_id JOIN papers p ON p.id = e.paper_id
       WHERE e.user_id = ? AND e.status = 'analyzed'
       ORDER BY e.mastered ASC, e.analyzed_at DESC`,
    )
    .all(userId) as Array<Record<string, unknown>>;
  const parsed = rows.map((row) => {
    const analysis = normalizeAnalysis(
      safeParse<unknown>(String(row.analysis_json ?? "{}"), {}),
      safeParse<string[]>(String(row.knowledge_points_json ?? "[]"), []),
      masteredFlag(row.mastered),
    );
    return { row, analysis, mastered: Boolean(row.mastered) };
  });
  if (!parsed.length) return;
  const fallback = buildFallbackReport(rows, parsed);
  const listText = parsed
    .map(({ row, analysis, mastered }, i) => {
      return `${i + 1}. ${analysis.title}（${ERROR_TYPE_LABEL[analysis.errorType]}，巩固：${CONSOLIDATION_LABEL[analysis.consolidation] ?? analysis.consolidation}，${mastered ? "已掌握" : "待巩固"}，试卷：${row.paper_title ?? "—"}）
   知识点：${analysis.knowledgePoints.join("、") || "未分类"}
   错因：${analysis.rootCause || analysis.keyTakeaway || "—"}
   关键提醒：${analysis.keyTakeaway || "—"}
   标签：${analysis.tags.join("、") || "—"}`;
    })
    .join("\n");
  const counts = new Map<string, number>();
  for (const { analysis } of parsed) {
    for (const k of analysis.knowledgePoints.length ? analysis.knowledgePoints : ["未分类"]) {
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
  }
  const statsText = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${k} ${n} 道`)
    .join("、");
  const prompt = `你是 DetExam 的错题整理助手 Blora。请基于学生错题本中已经分析过的错题，自动归纳整理，形成一份清晰、可执行的复习报告。

错题数量：${parsed.length} 道（已掌握 ${parsed.filter((p) => p.mastered).length} 道）
知识点分布：${statsText || "暂无"}
错题清单：
${listText}

整理要求：
1. overview：2–3 句总体诊断，指出最突出的薄弱环节与进步点，基于上面的数据，不要编造。
2. focusPoints：2–4 个最需要优先攻克的知识点/主题；每项含 knowledgePoint、mistakeCount（整数）、advice（具体怎么补）。
3. errorPatterns：归纳主要错误模式；每项含 type（枚举：concept / calculation / misread / memory / method / careless / other）、label（中文短标签）、count（整数）、advice（针对性改进方法）。
4. studyPlan：3–5 条具体可执行的复习步骤，按优先级排序，优先处理待巩固（未掌握）的错题。
5. encouragement：一句简短、真诚的鼓励。
6. 全部使用中文，语气直接、具体。只输出符合 JSON Schema 的结构。如果可用工具里有 structured_output，请调用它提交；否则直接输出一个 JSON 对象，不要输出其他内容。`;
  let raw: unknown = null;
  try {
    const result = await agents.run(userId, prompt, {
      sessionKey: "mistakes-organizer",
      schema: MISTAKE_REPORT_SCHEMA,
    });
    raw = result.structured ?? extractJsonFromText(result.text);
  } catch (err) {
    // Keep the notebook usable even if the organizer call fails; store a deterministic summary.
    console.error("[mistakes-report] organizer failed:", err instanceof Error ? err.message : String(err));
  }
  const report = normalizeReport(raw, fallback);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO mistake_reports (user_id, data_json, based_on, generated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET data_json = excluded.data_json, based_on = excluded.based_on, generated_at = excluded.generated_at`,
  ).run(userId, JSON.stringify(report), parsed.length, now);
}

function masteredFlag(value: unknown): MistakeConsolidation {
  return value ? "consolidated" : "needs_work";
}

/**
 * Called after every graded attempt on a question in the mistake notebook so
 * Blora can re-evaluate the error and consolidation progress from the latest
 * results (wrong answers create the notebook entry automatically).
 */
export function onMistakeAttempt(userId: string, questionId: string, isCorrect: number | null): void {
  const ctx = ctxRef;
  if (!ctx) return;
  const db = ctx.db;
  if (isCorrect === 0) {
    const entryId = ensureEntryForQuestion(db, userId, questionId);
    if (entryId) queueEntryAnalysis(userId, entryId);
    return;
  }
  if (isCorrect === 1) {
    const entry = db
      .prepare("SELECT id FROM mistake_entries WHERE user_id = ? AND question_id = ?")
      .get(userId, questionId) as { id: string } | undefined;
    if (entry) queueEntryAnalysis(userId, entry.id);
  }
}

function schedulePendingForUser(db: DB, userId: string): void {
  const rows = db
    .prepare("SELECT id FROM mistake_entries WHERE user_id = ? AND status = 'pending'")
    .all(userId) as Array<{ id: string }>;
  for (const row of rows) queueEntryAnalysis(userId, row.id);
}

export function refreshMistakes(db: DB, userId: string): void {
  syncWrongEntries(db, userId);
  schedulePendingForUser(db, userId);
  scheduleReport(userId, false);
}

export function getMistakesView(db: DB, userId: string): Record<string, unknown> {
  refreshMistakes(db, userId);
    const rows = db
      .prepare(
        `SELECT e.*, q.number, q.type, q.stem, q.material, q.material_group, q.options_json, q.answer_json, q.explanation,
                q.knowledge_points_json, q.answer_status, q.student_answer, q.capture_meta_json, p.title AS paper_title, p.subject AS paper_subject, p.origin AS paper_origin
         FROM mistake_entries e
         JOIN questions q ON q.id = e.question_id
         JOIN papers p ON p.id = e.paper_id
         WHERE e.user_id = ?
         ORDER BY e.mastered ASC, CASE e.status WHEN 'analyzing' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, e.updated_at DESC`,
      )
      .all(userId) as Array<Record<string, unknown>>;
    const latestWrongStmt = db.prepare(
      `SELECT answer_json, confidence, error_cause, ai_feedback, created_at
       FROM responses WHERE user_id = ? AND question_id = ? AND is_correct = 0
       ORDER BY created_at DESC LIMIT 1`,
    );
    const wrongCountStmt = db.prepare(
      "SELECT COUNT(*) AS n FROM responses WHERE user_id = ? AND question_id = ? AND is_correct = 0",
    );
    const noteStmt = db.prepare(
      "SELECT data_json FROM annotations WHERE user_id = ? AND question_id = ? AND kind = 'note' ORDER BY created_at",
    );
    const entries = rows.map((r) => {
      const latestWrong = latestWrongStmt.get(userId, r.question_id) as
        | { answer_json: string; confidence: string | null; error_cause: string | null; ai_feedback: string | null; created_at: string }
        | undefined;
      const wrongCount = (wrongCountStmt.get(userId, r.question_id) as { n: number }).n;
      const attemptRow = db
        .prepare(
          `SELECT COUNT(*) AS total,
                  SUM(CASE WHEN is_correct = 1 THEN 1 ELSE 0 END) AS correct,
                  SUM(CASE WHEN is_correct = 0 THEN 1 ELSE 0 END) AS wrong
           FROM responses WHERE user_id = ? AND question_id = ?`,
        )
        .get(userId, r.question_id) as { total: number; correct: number | null; wrong: number | null };
      const latestAttempt = db
        .prepare(
          "SELECT is_correct FROM responses WHERE user_id = ? AND question_id = ? ORDER BY updated_at DESC, created_at DESC LIMIT 1",
        )
        .get(userId, r.question_id) as { is_correct: number | null } | undefined;
      const fallbackConsolidation = deriveConsolidation(
        latestAttempt?.is_correct == null ? null : latestAttempt.is_correct === 1,
        attemptRow.correct ?? 0,
        Boolean(r.mastered),
      );
      const notes = (noteStmt.all(userId, r.question_id) as Array<{ data_json: string }>)
        .map((n) => safeParse<{ text?: string }>(n.data_json, {}).text?.trim())
        .filter((t): t is string => Boolean(t));
      const knowledgePoints = safeParse<string[]>(String(r.knowledge_points_json ?? "[]"), []);
      return {
        id: r.id,
        questionId: r.question_id,
        paperId: r.paper_id,
        paperTitle: r.paper_title,
        paperSubject: r.paper_subject,
        number: r.number,
        type: r.type,
        stem: r.stem,
        material: r.material ?? null,
        materialGroup: r.material_group ?? null,
        options: safeParse<unknown>(String(r.options_json ?? "[]"), []),
        answer: safeParse<unknown>(String(r.answer_json ?? "null"), null),
        answerStatus: r.answer_status,
        knowledgePoints,
        confidence: latestWrong?.confidence ?? null,
        errorCause: latestWrong?.error_cause ?? null,
        aiFeedback: latestWrong?.ai_feedback ?? null,
        wrongCount,
        attempts: {
          total: attemptRow.total ?? 0,
          correct: attemptRow.correct ?? 0,
          wrong: attemptRow.wrong ?? 0,
          latestCorrect: latestAttempt?.is_correct === 1,
        },
        answeredAt: latestWrong?.created_at ?? null,
        paperOrigin: (r.paper_origin as string | undefined) ?? "import",
        essaySessionId: (() => {
          const meta = safeParse<{ essaySessionId?: unknown }>(String(r.capture_meta_json || "{}"), {});
          return typeof meta.essaySessionId === "string" ? meta.essaySessionId : null;
        })(),
        essayReviewId: (() => {
          const meta = safeParse<{ essayReviewId?: unknown }>(String(r.capture_meta_json || "{}"), {});
          return typeof meta.essayReviewId === "string" ? meta.essayReviewId : null;
        })(),
        studentAnswer: (r.student_answer as string | null | undefined) ?? null,
        redNotes: (() => {
          const meta = safeParse<{ redNotes?: unknown[] }>(String(r.capture_meta_json || "{}"), {});
          return Array.isArray(meta.redNotes) ? meta.redNotes.map(String).filter(Boolean) : [];
        })(),
        figures: (() => {
          const meta = safeParse<{ figures?: Array<Record<string, unknown>> }>(String(r.capture_meta_json || "{}"), {});
          const list = Array.isArray(meta.figures) ? meta.figures : [];
          return list
            .filter((f) => f && Array.isArray(f.bbox) && (f.bbox as unknown[]).length >= 4 && typeof f.sourceUrl === "string" && f.sourceUrl)
            .map((f) => ({ label: typeof f.label === "string" ? f.label : "配图", bbox: f.bbox as number[], sourceUrl: f.sourceUrl as string }));
        })(),
        annotatedNotes: notes,
        status: r.status,
        error: r.error,
        title: r.title,
        errorType: r.error_type,
        analysis: (() => {
          if (!r.analysis_json) return null;
          const raw = safeParse<Record<string, unknown> | null>(String(r.analysis_json), null);
          if (!raw || typeof raw !== "object") return null;
          const analysis = normalizeAnalysis(raw, knowledgePoints, fallbackConsolidation);
          if (!PRIORITY_VALUES.includes(String(raw.priority) as MistakePriority)) {
            analysis.priority = derivePriority(wrongCount, latestWrong?.confidence ?? null, Boolean(r.mastered));
          }
          return analysis;
        })(),
        mastered: Boolean(r.mastered),
        masteredAt: r.mastered_at,
        analyzedAt: r.analyzed_at,
        model: r.model,
        updatedAt: r.updated_at,
      };
    });
    const counts = {
      total: entries.length,
      analyzed: entries.filter((e) => e.status === "analyzed").length,
      pending: entries.filter((e) => e.status === "pending" || e.status === "analyzing").length,
      error: entries.filter((e) => e.status === "error").length,
      mastered: entries.filter((e) => e.mastered).length,
    };
    const reportRow = db
      .prepare("SELECT data_json, based_on, generated_at FROM mistake_reports WHERE user_id = ?")
      .get(userId) as { data_json: string; based_on: number; generated_at: string } | undefined;
    return {
      entries,
      counts,
      report: reportRow ? safeParse<unknown>(reportRow.data_json, null) : null,
      reportAt: reportRow?.generated_at ?? null,
      organizing: summaryInFlight.has(userId),
    };
}

export function organizeMistakes(db: DB, userId: string): { status: number; body: Record<string, unknown> } {
  const analyzed = db
    .prepare("SELECT COUNT(*) AS n FROM mistake_entries WHERE user_id = ? AND status = 'analyzed'")
    .get(userId) as { n: number };
  if (!analyzed.n) return { status: 400, body: { error: "还没有已分析的错题，Blora 正在先分析错题" } };
  scheduleReport(userId, true);
  return { status: 200, body: { ok: true, queued: true } };
}

export function analyzeMistake(db: DB, userId: string, entryId: string): { status: number; body: Record<string, unknown> } {
  const entry = db.prepare("SELECT id FROM mistake_entries WHERE id = ? AND user_id = ?").get(entryId, userId);
  if (!entry) return { status: 404, body: { error: "错题不存在" } };
  queueEntryAnalysis(userId, entryId);
  return { status: 200, body: { ok: true, queued: true } };
}

export function setMistakeMastered(
  db: DB,
  userId: string,
  entryId: string,
  mastered?: boolean,
): { status: number; body: Record<string, unknown> } {
  const entry = db.prepare("SELECT id, mastered FROM mistake_entries WHERE id = ? AND user_id = ?").get(entryId, userId) as
    | { id: string; mastered: number }
    | undefined;
  if (!entry) return { status: 404, body: { error: "错题不存在" } };
  const next = typeof mastered === "boolean" ? mastered : !entry.mastered;
  const now = new Date().toISOString();
  db.prepare("UPDATE mistake_entries SET mastered = ?, mastered_at = ?, updated_at = ? WHERE id = ?").run(
    next ? 1 : 0,
    next ? now : null,
    now,
    entryId,
  );
  return { status: 200, body: { mastered: next, masteredAt: next ? now : null } };
}

interface CtxRoutes extends Ctx {}

export function registerMistakeRoutes(app: FastifyInstance, ctx: CtxRoutes): void {
  const { db } = ctx;
  initMistakeService(ctx);
  const user = (req: FastifyRequest) => requireUser(db, req);

  app.get("/api/mistakes", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    return getMistakesView(db, u.id);
  });

  app.post("/api/mistakes/sync", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    refreshMistakes(db, u.id);
    return { ok: true };
  });

  app.post("/api/mistakes/organize", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const result = organizeMistakes(db, u.id);
    return reply.code(result.status).send(result.body);
  });

  app.post("/api/mistakes/:id/analyze", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const result = analyzeMistake(db, u.id, id);
    return reply.code(result.status).send(result.body);
  });

  app.post("/api/mistakes/:id/master", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const result = setMistakeMastered(db, u.id, id);
    return reply.code(result.status).send(result.body);
  });
}

