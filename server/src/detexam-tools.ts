import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { DB } from "./db.js";
import type { AppConfig } from "./config.js";
import type { AgentManager } from "./agent.js";
import { dueCount, collectStats, scheduleReview } from "./review.js";
import {
  createPaperFromUpload,
  replanPaperTimes,
  runPaperParse,
  safeParse,
  serializeQuestionForClient,
  type PaperRow,
  type QuestionRow,
} from "./import.js";
import { generatePlanForUser, loadLatestPlan } from "./learning.js";
import {
  analyzeMistake,
  getMistakesView,
  organizeMistakes,
  refreshMistakes,
  setMistakeMastered,
} from "./mistakes.js";
import { getAnalysisView, requestAnalysisEvaluation } from "./analysis.js";
import { createOrResumeAttempt, submitResponse, type SubmitAnswerBody } from "./practice-service.js";
import { getParseQueue } from "./parse-queue.js";
import {
  applyPlanEdits,
  assessBatch,
  confirmBatchGroups,
  getBatchDetail,
  listBatchSummaries,
  ownedBatch,
  type PlanGroupInput,
} from "./import-batches.js";
import { listNotifications, markRead, unreadCount } from "./notifications.js";
import { MAX_ZIP_UPLOAD_BYTES, expandZipToImportInputs, isZipFilename } from "./zip-import.js";
import { summarizeAnswerForTool } from "./ink-answer.js";
import {
  getReviewRow,
  getSessionRow,
  listSessionReviews,
  runEssayGrading,
  type EssayReviewRow,
  type EssaySessionRow,
} from "./essay-review.js";
import { countEssayLength, resolveRubricById } from "./essay-rubric.js";

export interface ToolContext {
  db: DB;
  config: AppConfig;
  agents?: AgentManager | null;
  userId: string;
}

export interface DetExamTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  readOnly: boolean;
  handler: (args: Record<string, unknown>, meta?: { sessionKey?: string }) => unknown | Promise<unknown>;
}

function err(message: string): Record<string, unknown> {
  return { error: message };
}

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value.trim() : fallback;
}

function num(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

function bool(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (value === "true" || value === 1 || value === "1") return true;
  if (value === "false" || value === 0 || value === "0") return false;
  return undefined;
}

function today(): string {
  return new Date().toLocaleDateString("sv-SE");
}

function stripSpaces(s: string): string {
  return String(s ?? "").replace(/\s+/g, "");
}

function clamp01(v: number, allowZero = false): number {
  return Math.min(1, Math.max(allowZero ? 0.01 : 0, v));
}

function normalizeAnnotationColor(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(s) ? s : undefined;
}

function sanitizeInkPath(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.trim();
  if (s.length < 6 || s.length > 12000) return undefined;
  if (!/^[MmLlCcQqZz0-9eE+.,\-\s]+$/.test(s)) return undefined;
  const numbers = s.match(/-?\d+(?:\.\d+)?/g) ?? [];
  if (numbers.length < 4 || numbers.length > 2400) return undefined;
  return s;
}

function buildShapePath(shape: string, cx: number, cy: number, w: number, h: number): string {
  const fmt = (n: number) => n.toFixed(1);
  if (shape === "ellipse" || shape === "circle") {
    const pts: string[] = [];
    const steps = 56;
    for (let i = 0; i <= steps; i++) {
      const a = (i / steps) * Math.PI * 2 - Math.PI / 2;
      pts.push(`${fmt(cx + Math.cos(a) * (w / 2))} ${fmt(cy + Math.sin(a) * (h / 2))}`);
    }
    return `M ${pts.join(" L ")}`;
  }
  if (shape === "rect") {
    const x0 = cx - w / 2, x1 = cx + w / 2, y0 = cy - h / 2, y1 = cy + h / 2;
    return `M ${fmt(x0)} ${fmt(y0)} L ${fmt(x1)} ${fmt(y0)} L ${fmt(x1)} ${fmt(y1)} L ${fmt(x0)} ${fmt(y1)} L ${fmt(x0)} ${fmt(y0)}`;
  }
  if (shape === "underline") {
    const y = cy + h / 2;
    const x0 = cx - w / 2, x1 = cx + w / 2;
    return `M ${fmt(x0)} ${fmt(y)} L ${fmt((x0 + x1) / 2)} ${fmt(y - 1.5)} L ${fmt(x1)} ${fmt(y)}`;
  }
  // arrow pointing to (cx, cy)
  const x0 = cx - w, y0 = cy - h * 0.8;
  const tipX = cx + w * 0.5, tipY = cy + h * 0.2;
  return `M ${fmt(x0)} ${fmt(y0)} L ${fmt(tipX)} ${fmt(tipY)} M ${fmt(tipX - w * 0.22)} ${fmt(tipY - h * 0.18)} L ${fmt(tipX)} ${fmt(tipY)} L ${fmt(tipX - w * 0.16)} ${fmt(tipY + h * 0.22)}`;
}

function serializePaper(p: PaperRow, questionCount: number) {
  return {
    id: p.id,
    title: p.title,
    subject: p.subject,
    status: p.status,
    sourceName: p.source_name,
    sourceMime: p.source_mime,
    pageCount: p.page_count,
    parseStatus: p.parse_status,
    parseError: p.parse_error,
    parseActivity: p.parse_activity ?? null,
    examDurationMin: p.exam_duration_min ?? null,
    examDurationSource: p.exam_duration_source ?? null,
    timePlanNote: p.time_plan_note ?? null,
    questionCount,
    createdAt: p.created_at,
    updatedAt: p.updated_at,
  };
}

function ownedPaper(ctx: ToolContext, paperId: string): PaperRow | undefined {
  return ctx.db.prepare("SELECT * FROM papers WHERE id = ? AND user_id = ?").get(paperId, ctx.userId) as
    | PaperRow
    | undefined;
}

function detectMime(name: string): string {
  const ext = path.extname(name).toLowerCase();
  const map: Record<string, string> = {
    ".pdf": "application/pdf",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".md": "text/markdown",
    ".txt": "text/plain",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
  };
  return map[ext] ?? "application/octet-stream";
}

function insideDataDir(ctx: ToolContext, candidate: string): string | null {
  const dataDir = path.resolve(ctx.config.dataDir);
  const resolved = path.resolve(dataDir, candidate);
  const rel = path.relative(dataDir, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return resolved;
}

/**
 * The complete DetExam tool surface, bound to one user. Used both as host
 * tools for the embedded Blora SDK agent and as the tool list served by the
 * local MCP endpoint that Blora Web connects to.
 */
export function buildDetExamTools(ctx: ToolContext): DetExamTool[] {
  const { db, config, agents } = ctx;
  const userId = ctx.userId;

  const parseLater = (paperId: string) => {
    const queue = getParseQueue();
    if (queue) {
      queue.retryPaper(paperId);
      return;
    }
    if (!agents) throw new Error("解析服务不可用");
    const agentRun = (uid: string, prompt: string, options: Parameters<AgentManager["run"]>[2]) =>
      agents.run(uid, prompt, options);
    void runPaperParse(db, config, agentRun, paperId).catch((err) => console.error("[parse]", err));
  };

  const compactBatchForTool = (batchId: string) => {
    const d = getBatchDetail(db, batchId) as Record<string, any> | null;
    if (!d) return null;
    return {
      id: d.id,
      mode: d.mode,
      status: d.status,
      assessError: d.assessError,
      counts: d.counts,
      pendingGroups: (d.pendingGroups as Array<any>).map((g) => ({
        groupId: g.id,
        title: g.title,
        subject: g.subject,
        examDurationMin: g.examDurationMin ?? null,
        confidence: g.confidence,
        warnings: g.warnings,
        files: (g.files as Array<any>).map((f) => ({ fileId: f.id, name: f.name, relPath: f.relPath, role: f.role })),
      })),
      committedGroups: (d.committedGroups as Array<any>).map((g) => ({
        groupId: g.id,
        paperId: g.paperId,
        title: g.title,
        status: g.status,
        report: g.paper?.report ?? null,
        error: g.paper?.parseError ?? null,
      })),
      unassignedFiles: (d.unassignedFiles as Array<any>).map((f) => ({ fileId: f.id, name: f.name, relPath: f.relPath, suggestedRole: f.role })),
      excludedFiles: (d.excludedFiles as Array<any>).map((f) => ({ fileId: f.id, name: f.name, reason: f.existingPaperId ? "与已有试卷源文件重复" : "已排除" })),
      skippedFiles: (d.skippedFiles as Array<any>).map((f) => ({ name: f.name, status: f.status, reason: f.error })),
    };
  };

  return [
    // ---------- profile & overview ----------
    {
      name: "get_profile",
      description: "Get the current DetExam user profile (username, display name) and overall counts.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      readOnly: true,
      handler: () => {
        const u = db
          .prepare("SELECT id, username, display_name, avatar_url, role, created_at FROM users WHERE id = ?")
          .get(userId) as Record<string, unknown> | undefined;
        if (!u) return err("用户不存在");
        const papers = (db.prepare("SELECT COUNT(*) AS n FROM papers WHERE user_id = ?").get(userId) as { n: number }).n;
        const questions = (db.prepare("SELECT COUNT(*) AS n FROM questions WHERE user_id = ?").get(userId) as { n: number }).n;
        const responses = (db.prepare("SELECT COUNT(*) AS n FROM responses WHERE user_id = ?").get(userId) as { n: number }).n;
        return {
          user: { id: u.id, username: u.username, displayName: u.display_name, role: u.role, createdAt: u.created_at },
          counts: { papers, questions, responses, dueReviews: dueCount(db, userId) },
        };
      },
    },
    {
      name: "get_dashboard",
      description: "Get the DetExam dashboard summary: due reviews, total questions, accuracy, answered count, papers, pending mistakes and today's plan.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      readOnly: true,
      handler: () => {
        const stats = collectStats(db, userId);
        const plan = loadLatestPlan(db, userId, today());
        const papers = db.prepare("SELECT COUNT(*) AS n FROM papers WHERE user_id = ?").get(userId) as { n: number };
        const wrongTotal = db
          .prepare("SELECT COUNT(DISTINCT question_id) AS n FROM responses WHERE user_id = ? AND is_correct = 0")
          .get(userId) as { n: number };
        const mastered = db
          .prepare("SELECT COUNT(*) AS n FROM mistake_entries WHERE user_id = ? AND mastered = 1")
          .get(userId) as { n: number };
        return {
          dueReviews: dueCount(db, userId),
          totalQuestions: stats.totalQuestions,
          accuracy: stats.totals.accuracy,
          answered: stats.totals.answered,
          papers: papers.n,
          mistakesPending: Math.max(0, wrongTotal.n - mastered.n),
          plan,
          weakPoints: stats.weakPoints,
        };
      },
    },
    {
      name: "get_learning_stats",
      description:
        "Get aggregate learning statistics: accuracy totals, error causes, due reviews, knowledge point mastery and weak points.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      readOnly: true,
      handler: () => ({ ...collectStats(db, userId), dueReviews: dueCount(db, userId) }),
    },

    // ---------- papers ----------
    {
      name: "list_papers",
      description: "List the user's papers in DetExam (id, title, subject, status, parseStatus, questionCount, timestamps).",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      readOnly: true,
      handler: () => {
        const rows = db
          .prepare(
            `SELECT p.*, (SELECT COUNT(*) FROM questions q WHERE q.paper_id = p.id) AS question_count
             FROM papers p WHERE p.user_id = ? ORDER BY p.created_at DESC`,
          )
          .all(userId) as Array<PaperRow & { question_count: number }>;
        return { papers: rows.map((p) => serializePaper(p, p.question_count)) };
      },
    },
    {
      name: "get_paper",
      description: "Get one paper together with all its questions (stem, options, answer, explanation, knowledge points, difficulty, score, answerStatus).",
      parameters: {
        type: "object",
        properties: { paperId: { type: "string" } },
        required: ["paperId"],
        additionalProperties: false,
      },
      readOnly: true,
      handler: (args) => {
        const paperId = str(args.paperId);
        const paper = ownedPaper(ctx, paperId);
        if (!paper) return err("试卷不存在");
        const questions = db
          .prepare("SELECT * FROM questions WHERE paper_id = ? ORDER BY sort_order")
          .all(paperId) as QuestionRow[];
        return {
          paper: serializePaper(paper, questions.length),
          questions: questions.map(serializeQuestionForClient),
        };
      },
    },
    {
      name: "create_paper",
      description: "Create a new empty paper (draft) in DetExam. Add questions with add_question afterwards.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string" },
          subject: { type: "string" },
        },
        required: ["title"],
        additionalProperties: false,
      },
      readOnly: false,
      handler: (args) => {
        const title = str(args.title);
        if (!title) return err("标题不能为空");
        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const subject = str(args.subject) || null;
        db.prepare(
          `INSERT INTO papers (id, user_id, title, subject, status, parse_status, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'draft', 'ready', ?, ?)`,
        ).run(id, userId, title.slice(0, 200), subject, now, now);
        const paper = ownedPaper(ctx, id)!;
        return { paper: serializePaper(paper, 0) };
      },
    },
    {
      name: "update_paper",
      description:
        "Update a paper's title, subject, status (draft/published) or examDurationMin (whole-paper exam duration in minutes; passing examDurationMin re-plans per-question suggested times so they sum strictly to the exam duration). Publishing requires at least one question.",
      parameters: {
        type: "object",
        properties: {
          paperId: { type: "string" },
          title: { type: "string" },
          subject: { type: ["string", "null"] },
          status: { type: "string", enum: ["draft", "published"] },
          examDurationMin: { type: ["integer", "null"], minimum: 10, maximum: 600 },
        },
        required: ["paperId"],
        additionalProperties: false,
      },
      readOnly: false,
      handler: async (args) => {
        const paperId = str(args.paperId);
        const paper = ownedPaper(ctx, paperId);
        if (!paper) return err("试卷不存在");
        const title = typeof args.title === "string" && args.title.trim() ? args.title.trim() : paper.title;
        const subject =
          args.subject === undefined ? paper.subject : args.subject == null ? null : String(args.subject).trim() || null;
        const status = args.status === "draft" || args.status === "published" ? args.status : paper.status;
        if (status === "published") {
          const count = (db.prepare("SELECT COUNT(*) AS n FROM questions WHERE paper_id = ?").get(paperId) as { n: number }).n;
          if (count === 0) return err("试卷还没有题目，无法发布");
        }
        const now = new Date().toISOString();
        let examDurationMin = paper.exam_duration_min ?? null;
        let examDurationSource = paper.exam_duration_source ?? null;
        if ("examDurationMin" in args) {
          if (args.examDurationMin == null) {
            examDurationMin = null;
            examDurationSource = null;
          } else {
            const v = num(args.examDurationMin);
            if (!v || v < 10 || v > 600) return err("考试时长需在 10–600 分钟之间");
            examDurationMin = Math.round(v);
            examDurationSource = "user";
          }
        }
        db.prepare("UPDATE papers SET title = ?, subject = ?, status = ?, exam_duration_min = ?, exam_duration_source = ?, updated_at = ? WHERE id = ?").run(
          title,
          subject,
          status,
          examDurationMin,
          examDurationSource,
          now,
          paperId,
        );
        if ("examDurationMin" in args) {
          if (!agents) return err("Agent 服务不可用，暂时无法重新规划做题时间");
          try {
            await replanPaperTimes(db, config, (uid, prompt, options) => agents.run(uid, prompt, options), paperId, {
              examDurationMin,
            });
          } catch (e) {
            return err(e instanceof Error ? e.message : "时间规划失败");
          }
        }
        return { ok: true, paper: serializePaper(ownedPaper(ctx, paperId)!, (db.prepare("SELECT COUNT(*) AS n FROM questions WHERE paper_id = ?").get(paperId) as { n: number }).n) };
      },
    },
    {
      name: "plan_paper_time",
      description:
        "Run Blora's time planner to set/adjust examDurationMin and allocate per-question suggestedTimeSec (seconds). Strictly guarantees the sum of every question's suggestedTimeSec equals examDurationMin×60. Use after importing or editing questions, or when the user specifies exam duration (e.g. Gaokao: 语文150, 数学120, 英语120, 物理/历史/化学/生物/政治/地理75 分钟).",
      parameters: {
        type: "object",
        properties: {
          paperId: { type: "string" },
          examDurationMin: { type: ["integer", "null"], minimum: 10, maximum: 600 },
        },
        required: ["paperId"],
        additionalProperties: false,
      },
      readOnly: false,
      handler: async (args) => {
        const paperId = str(args.paperId);
        if (!ownedPaper(ctx, paperId)) return err("试卷不存在");
        if (!agents) return err("Agent 服务不可用，无法执行时间规划");
        const options: { examDurationMin?: number | null } = {};
        if ("examDurationMin" in args) {
          if (args.examDurationMin == null) options.examDurationMin = null;
          else {
            const v = num(args.examDurationMin);
            if (!v || v < 10 || v > 600) return err("考试时长需在 10–600 分钟之间");
            options.examDurationMin = Math.round(v);
          }
        }
        try {
          const plan = await replanPaperTimes(db, config, (uid, prompt, o) => agents.run(uid, prompt, o), paperId, options);
          const questions = db
            .prepare("SELECT * FROM questions WHERE paper_id = ? ORDER BY sort_order")
            .all(paperId) as QuestionRow[];
          const sumSec = questions.reduce((s, q) => s + (q.suggested_time_sec ?? 0), 0);
          return {
            ok: true,
            examDurationMin: plan.examDurationMin,
            examDurationSource: plan.source,
            sumSuggestedSec: sumSec,
            timePlanNote: plan.note,
            paper: serializePaper(ownedPaper(ctx, paperId)!, questions.length),
            questions: questions.map(serializeQuestionForClient),
          };
        } catch (e) {
          return err(e instanceof Error ? e.message : "时间规划失败");
        }
      },
    },
    {
      name: "delete_paper",
      description: "Delete a paper and all its questions, responses, notes and source files.",
      parameters: {
        type: "object",
        properties: { paperId: { type: "string" } },
        required: ["paperId"],
        additionalProperties: false,
      },
      readOnly: false,
      handler: (args) => {
        const paperId = str(args.paperId);
        if (!ownedPaper(ctx, paperId)) return err("试卷不存在");
        db.prepare("DELETE FROM papers WHERE id = ?").run(paperId);
        fs.rmSync(path.join(config.filesDir, paperId), { recursive: true, force: true });
        return { ok: true };
      },
    },
    {
      name: "get_paper_text",
      description: "Read the extracted source text of an uploaded paper (from PDF/DOCX extraction). Supports offset and limit characters.",
      parameters: {
        type: "object",
        properties: {
          paperId: { type: "string" },
          offset: { type: "integer", minimum: 0 },
          limit: { type: "integer", minimum: 1, maximum: 100000 },
        },
        required: ["paperId"],
        additionalProperties: false,
      },
      readOnly: true,
      handler: (args) => {
        const paperId = str(args.paperId);
        if (!ownedPaper(ctx, paperId)) return err("试卷不存在");
        const file = path.join(config.filesDir, paperId, "extracted.txt");
        if (!fs.existsSync(file)) return { text: null };
        const full = fs.readFileSync(file, "utf8");
        const offset = Math.max(0, num(args.offset) ?? 0);
        const limit = Math.min(100000, Math.max(1, num(args.limit) ?? 30000));
        return { text: full.slice(offset, offset + limit), totalLength: full.length, offset, limit };
      },
    },
    {
      name: "list_paper_sources",
      description: "List the original source files (name, mime, index) uploaded for a paper.",
      parameters: {
        type: "object",
        properties: { paperId: { type: "string" } },
        required: ["paperId"],
        additionalProperties: false,
      },
      readOnly: true,
      handler: (args) => {
        const paperId = str(args.paperId);
        if (!ownedPaper(ctx, paperId)) return err("试卷不存在");
        const rows = db
          .prepare("SELECT name, mime FROM files WHERE paper_id = ? AND kind LIKE 'source:%' ORDER BY rowid")
          .all(paperId) as Array<{ name: string; mime: string }>;
        return { sources: rows.map((r, index) => ({ index, name: r.name, mime: r.mime })) };
      },
    },
    {
      name: "reparse_paper",
      description: "Re-run Blora extraction/parsing on a paper's uploaded source files. Returns immediately; parsing continues in the background.",
      parameters: {
        type: "object",
        properties: { paperId: { type: "string" } },
        required: ["paperId"],
        additionalProperties: false,
      },
      readOnly: false,
      handler: (args) => {
        const paperId = str(args.paperId);
        const paper = ownedPaper(ctx, paperId);
        if (!paper) return err("试卷不存在");
        if (paper.parse_status === "extracting" || paper.parse_status === "parsing") return err("正在解析中");
        const files = db
          .prepare("SELECT COUNT(*) AS n FROM files WHERE paper_id = ? AND kind LIKE 'source:%'")
          .get(paperId) as { n: number };
        if (files.n === 0) return err("这份试卷没有上传源文件，无法重新解析");
        db.prepare("UPDATE papers SET parse_status = 'uploaded', parse_error = NULL, parse_activity = '排队等待 Blora 解析…', updated_at = ? WHERE id = ?").run(
          new Date().toISOString(),
          paperId,
        );
        parseLater(paperId);
        return { ok: true, queued: true };
      },
    },
    {
      name: "import_paper",
      description:
        "Import one or more local files (ZIP/PDF/DOCX/Markdown/TXT/image) as a new paper and start parsing. A .zip path is unpacked automatically (paths & directory structure flattened into that one paper's source files; OS junk skipped). Parsing plans per-question suggestedTimeSec strictly within the exam duration (printed duration > explicit examDurationMin > Gaokao standard by subject > AI estimate). Paths are resolved relative to the DetExam data directory and must stay inside it.",
      parameters: {
        type: "object",
        properties: {
          paths: { type: "array", items: { type: "string" }, minItems: 1 },
          title: { type: "string" },
          subject: { type: "string" },
          examDurationMin: {
            type: ["integer", "null"],
            minimum: 10,
            maximum: 600,
            description: "Optional explicit whole-paper exam duration in minutes (e.g. Gaokao: 语文150, 数学120, 英语120, 物理/历史/化学/生物/政治/地理75). Omit to let paper text / Gaokao standard decide.",
          },
        },
        required: ["paths"],
        additionalProperties: false,
      },
      readOnly: false,
      handler: async (args) => {
        const paths = Array.isArray(args.paths) ? args.paths.map((p) => String(p)) : [];
        if (paths.length === 0) return err("请提供至少一个文件路径");
        if (args.examDurationMin != null && (!num(args.examDurationMin) || num(args.examDurationMin)! < 10 || num(args.examDurationMin)! > 600)) {
          return err("考试时长需在 10–600 分钟之间");
        }
        const inputs: Array<{ name: string; mime: string; buffer: Buffer }> = [];
        const zipSkipped: string[] = [];
        for (const raw of paths) {
          const resolved = insideDataDir(ctx, raw);
          if (!resolved) return err(`路径必须位于 DetExam 数据目录内：${raw}`);
          let stat: fs.Stats;
          try {
            stat = fs.statSync(resolved);
          } catch {
            return err(`文件不存在：${raw}`);
          }
          if (!stat.isFile()) return err(`不是文件：${raw}`);
          const name = path.basename(resolved);
          if (isZipFilename(name)) {
            if (stat.size > MAX_ZIP_UPLOAD_BYTES) return err(`ZIP 文件超过 ${Math.round(MAX_ZIP_UPLOAD_BYTES / 1024 / 1024)}MB 限制：${raw}`);
            try {
              const { inputs: inner, skipped } = await expandZipToImportInputs(
                fs.readFileSync(resolved),
                name,
                50,
              );
              inputs.push(...inner);
              zipSkipped.push(...skipped.map((s) => `${name} · ${s}`));
            } catch (e) {
              return err(e instanceof Error ? e.message : String(e));
            }
            continue;
          }
          if (stat.size > 20 * 1024 * 1024) return err(`文件超过 20MB 限制：${raw}`);
          inputs.push({ name, mime: detectMime(name), buffer: fs.readFileSync(resolved) });
        }
        if (inputs.length === 0) return err(zipSkipped[0] || "没有可导入的文件");
        if (inputs.length > 50) return err("ZIP 内文件过多（单卷最多合并 50 个文件），请分批或拆分导入");
        const paper = createPaperFromUpload(db, config, userId, inputs);
        if (str(args.title)) {
          db.prepare("UPDATE papers SET title = ?, updated_at = ? WHERE id = ?").run(
            str(args.title),
            new Date().toISOString(),
            paper.id,
          );
        }
        if (str(args.subject)) {
          db.prepare("UPDATE papers SET subject = ? WHERE id = ?").run(str(args.subject), paper.id);
        }
        if (args.examDurationMin != null) {
          db.prepare("UPDATE papers SET exam_duration_min = ?, exam_duration_source = 'user' WHERE id = ?").run(
            Math.round(num(args.examDurationMin)!),
            paper.id,
          );
        }
        parseLater(paper.id);
        const refreshed = ownedPaper(ctx, paper.id)!;
        return { paper: serializePaper(refreshed, 0), ...(zipSkipped.length ? { zipSkippedFiles: zipSkipped.slice(0, 20) } : {}) };
      },
    },
    {
      name: "list_import_batches",
      description: "List recent upload/import batches (folder or multi-file uploads awaiting grouping review or being parsed in background).",
      parameters: {
        type: "object",
        properties: { limit: { type: "integer", minimum: 1, maximum: 50 } },
        additionalProperties: false,
      },
      readOnly: true,
      handler: (args) => ({ batches: listBatchSummaries(db, userId, num(args.limit) ?? 8) }),
    },
    {
      name: "get_import_batch",
      description: "Inspect an upload batch's suggested paper groups, file roles (question/answer/explanation/mixed), unassigned files and per-paper parse/audit status.",
      parameters: {
        type: "object",
        properties: { batchId: { type: "string" } },
        required: ["batchId"],
        additionalProperties: false,
      },
      readOnly: true,
      handler: (args) => {
        const batchId = str(args.batchId);
        if (!ownedBatch(db, userId, batchId)) return err("导入批次不存在");
        return compactBatchForTool(batchId);
      },
    },
    {
      name: "assess_import_batch",
      description: "Run AI grouping/role assessment on an uploaded import batch (also runs extraction of text samples). Use after files were uploaded to a batch and grouping has not been done yet, or to re-group remaining unconfirmed files.",
      parameters: {
        type: "object",
        properties: { batchId: { type: "string" } },
        required: ["batchId"],
        additionalProperties: false,
      },
      readOnly: false,
      handler: async (args) => {
        const batchId = str(args.batchId);
        const batch = ownedBatch(db, userId, batchId);
        if (!batch) return err("导入批次不存在");
        if (!agents) return err("Agent 服务不可用，无法执行智能分组");
        const queue = getParseQueue();
        if (!queue) return err("解析队列未就绪");
        const agentRun = (uid: string, prompt: string, options: Parameters<AgentManager["run"]>[2]) =>
          agents.run(uid, prompt, options);
        await assessBatch(db, config, agentRun, queue, batchId);
        return compactBatchForTool(batchId);
      },
    },
    {
      name: "update_import_plan",
      description: "Adjust pending (not yet imported) groups in an upload batch: move files between groups, merge/split groups, change titles, examDurationMin (minutes) or roles. Groups omitted from `groups` release their files back to unassigned. Committed groups are untouched.",
      parameters: {
        type: "object",
        properties: {
          batchId: { type: "string" },
          groups: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                title: { type: "string" },
                subject: { type: ["string", "null"] },
                examDurationMin: { type: ["integer", "null"], minimum: 10, maximum: 600, description: "Optional exam duration (minutes) for this paper group; overrides Gaokao standard / paper text during parsing." },
                files: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: { fileId: { type: "string" }, role: { type: "string", enum: ["question", "answer", "explanation", "mixed", "unknown"] } },
                    required: ["fileId"],
                    additionalProperties: false,
                  },
                },
              },
              required: ["files"],
              additionalProperties: false,
            },
          },
        },
        required: ["batchId", "groups"],
        additionalProperties: false,
      },
      readOnly: false,
      handler: (args) => {
        const batchId = str(args.batchId);
        if (!ownedBatch(db, userId, batchId)) return err("导入批次不存在");
        const groups = Array.isArray(args.groups) ? (args.groups as unknown as PlanGroupInput[]) : [];
        applyPlanEdits(db, batchId, userId, groups);
        return compactBatchForTool(batchId);
      },
    },
    {
      name: "confirm_import_batch",
      description: "Confirm pending groups in an upload batch and enqueue them for background paper parsing. Use mode='all' for every pending group, groupIds for specific groups, or mode='highConfidence' for only high-confidence groups.",
      parameters: {
        type: "object",
        properties: {
          batchId: { type: "string" },
          mode: { type: "string", enum: ["all", "highConfidence", "ids"] },
          groupIds: { type: "array", items: { type: "string" } },
        },
        required: ["batchId"],
        additionalProperties: false,
      },
      readOnly: false,
      handler: (args) => {
        const batchId = str(args.batchId);
        if (!ownedBatch(db, userId, batchId)) return err("导入批次不存在");
        const queue = getParseQueue();
        if (!queue) return err("解析队列未就绪");
        const mode = args.mode === "highConfidence" || args.mode === "auto" ? "auto" : Array.isArray(args.groupIds) ? "ids" : "all";
        const r = confirmBatchGroups(db, config, queue, batchId, {
          mode,
          groupIds: Array.isArray(args.groupIds) ? args.groupIds.map(String) : undefined,
        });
        return { ...r, batch: compactBatchForTool(batchId) };
      },
    },
    {
      name: "retry_import_batch",
      description: "Retry parsing for all failed paper groups in an import batch through the background parse queue.",
      parameters: {
        type: "object",
        properties: { batchId: { type: "string" } },
        required: ["batchId"],
        additionalProperties: false,
      },
      readOnly: false,
      handler: (args) => {
        const batchId = str(args.batchId);
        if (!ownedBatch(db, userId, batchId)) return err("导入批次不存在");
        const queue = getParseQueue();
        if (!queue) return err("解析队列未就绪");
        const requeued = queue.retryFailedForBatch(batchId);
        return { ok: true, requeued, batch: compactBatchForTool(batchId) };
      },
    },
    {
      name: "get_pending_question",
      description: "Get the pending question (if any) that Blora asked while parsing a paper and is waiting for the user to answer.",
      parameters: {
        type: "object",
        properties: { paperId: { type: "string" } },
        required: ["paperId"],
        additionalProperties: false,
      },
      readOnly: true,
      handler: (args) => {
        if (!agents) return { question: null };
        const q = agents.getPendingQuestion(userId, str(args.paperId));
        return { question: q };
      },
    },
    {
      name: "answer_pending_question",
      description: "Answer (or skip) the pending question Blora asked while parsing an uploaded paper.",
      parameters: {
        type: "object",
        properties: {
          paperId: { type: "string" },
          answer: { type: "string" },
          requestId: { type: "string" },
          skip: { type: "boolean" },
        },
        required: ["paperId"],
        additionalProperties: false,
      },
      readOnly: false,
      handler: (args) => {
        if (!agents) return err("Agent 服务不可用");
        const paperId = str(args.paperId);
        const answer = str(args.answer);
        if (!bool(args.skip) && !answer) return err("请输入回答");
        const ok = agents.answerQuestion(userId, paperId, bool(args.skip) ? null : answer, str(args.requestId) || undefined);
        if (!ok) return err("没有待回答的问题");
        return { ok: true };
      },
    },

    // ---------- questions ----------
    {
      name: "get_question",
      description: "Get one question by id together with the user's recent answers and grading results.",
      parameters: {
        type: "object",
        properties: { questionId: { type: "string" } },
        required: ["questionId"],
        additionalProperties: false,
      },
      readOnly: true,
      handler: (args) => {
        const qid = str(args.questionId);
        const q = db.prepare("SELECT * FROM questions WHERE id = ? AND user_id = ?").get(qid, userId) as
          | QuestionRow
          | undefined;
        if (!q) return err("题目不存在");
        const responses = db
          .prepare(
            "SELECT attempt_id, answer_json, confidence, is_correct, self_grade, ai_feedback, error_cause, graded_by, created_at FROM responses WHERE user_id = ? AND question_id = ? ORDER BY created_at DESC LIMIT 5",
          )
          .all(userId, qid) as Array<Record<string, unknown>>;
        return {
          question: serializeQuestionForClient(q),
          responses: responses.map((r) => ({
            attemptId: r.attempt_id,
            answer: summarizeAnswerForTool(safeParse(String(r.answer_json), null)),
            confidence: r.confidence,
            isCorrect: r.is_correct == null ? null : Boolean(r.is_correct),
            selfGrade: r.self_grade,
            aiFeedback: r.ai_feedback,
            errorCause: r.error_cause,
            gradedBy: r.graded_by,
            answeredAt: r.created_at,
          })),
        };
      },
    },
    {
      name: "add_question",
      description:
        "Add a question to a paper. Types: single, multiple, judge, fill, essay. Options are [{key, text}]; answer depends on type (single: key, multiple: [keys], judge: boolean, fill/essay: text). Pass suggestedTimeSec (seconds) to set suggested solving time; keep sum equal to examDurationMin.",
      parameters: {
        type: "object",
        properties: {
          paperId: { type: "string" },
          type: { type: "string", enum: ["single", "multiple", "judge", "fill", "essay"] },
          stem: { type: "string" },
          material: { type: ["string", "null"], description: "Shared reading material/passage for this question, if any." },
          materialGroup: { type: ["string", "null"], description: "Group key shared by questions that use the same material." },
          number: { type: "string" },
          options: { type: "array", items: { type: "object" } },
          answer: {},
          explanation: { type: "string" },
          knowledgePoints: { type: "array", items: { type: "string" } },
          difficulty: { type: "number" },
          score: { type: "number" },
          suggestedTimeSec: { type: ["integer", "null"], minimum: 1, description: "Suggested solving time in seconds for this question." },
          answerStatus: { type: "string", enum: ["confirmed", "ai-derived", "uncertain"] },
        },
        required: ["paperId", "type", "stem"],
        additionalProperties: false,
      },
      readOnly: false,
      handler: (args) => {
        const paperId = str(args.paperId);
        if (!ownedPaper(ctx, paperId)) return err("试卷不存在");
        const type = str(args.type) || "essay";
        const stem = typeof args.stem === "string" ? args.stem : "";
        if (!stem.trim()) return err("题干不能为空");
        const maxRow = db.prepare("SELECT COALESCE(MAX(sort_order), -1) AS m FROM questions WHERE paper_id = ?").get(paperId) as {
          m: number;
        };
        const qid = crypto.randomUUID();
        const now = new Date().toISOString();
        db.prepare(
          `INSERT INTO questions (id, paper_id, user_id, sort_order, number, type, stem, material, material_group, options_json, answer_json, explanation, knowledge_points_json, difficulty, score, suggested_time_sec, confidence, answer_status, anchors_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, '[]', ?, ?)`,
        ).run(
          qid,
          paperId,
          userId,
          maxRow.m + 1,
          args.number == null ? null : String(args.number),
          type,
          stem,
          args.material == null ? null : String(args.material).trim() || null,
          args.materialGroup == null ? null : String(args.materialGroup).trim() || null,
          JSON.stringify(args.options ?? []),
          JSON.stringify(args.answer ?? null),
          args.explanation == null ? null : String(args.explanation),
          JSON.stringify(args.knowledgePoints ?? []),
          num(args.difficulty) ?? null,
          num(args.score) ?? null,
          args.suggestedTimeSec != null && num(args.suggestedTimeSec)! > 0 ? Math.round(num(args.suggestedTimeSec)!) : null,
          ["confirmed", "ai-derived", "uncertain"].includes(str(args.answerStatus)) ? str(args.answerStatus) : "uncertain",
          now,
          now,
        );
        db.prepare("UPDATE papers SET updated_at = ? WHERE id = ?").run(now, paperId);
        const created = db.prepare("SELECT * FROM questions WHERE id = ?").get(qid) as QuestionRow;
        return { question: serializeQuestionForClient(created) };
      },
    },
    {
      name: "update_question",
      description: "Update fields of an existing question (number, type, stem, material, materialGroup, options, answer, explanation, knowledgePoints, difficulty, score, suggestedTimeSec (seconds), answerStatus). When materialGroup is set, updating material applies to all questions in the group. When changing per-question time budgets, consider calling plan_paper_time afterwards to keep sum(suggestedTimeSec) equal to examDurationMin.",
      parameters: {
        type: "object",
        properties: {
          questionId: { type: "string" },
          number: { type: ["string", "null"] },
          type: { type: "string", enum: ["single", "multiple", "judge", "fill", "essay"] },
          stem: { type: "string" },
          material: { type: ["string", "null"] },
          materialGroup: { type: ["string", "null"] },
          options: { type: "array", items: { type: "object" } },
          answer: {},
          explanation: { type: ["string", "null"] },
          knowledgePoints: { type: "array", items: { type: "string" } },
          difficulty: { type: ["number", "null"] },
          score: { type: ["number", "null"] },
          suggestedTimeSec: { type: ["integer", "null"], minimum: 1, description: "Suggested solving time in seconds." },
          answerStatus: { type: "string", enum: ["confirmed", "ai-derived", "uncertain"] },
        },
        additionalProperties: false,
      },
      readOnly: false,
      handler: (args, meta) => {
        const qid = str(args.questionId) || ctx.agents?.resolveSessionDefaultQuestion(meta?.sessionKey) || "";
        const q = db.prepare("SELECT * FROM questions WHERE id = ? AND user_id = ?").get(qid, userId) as
          | QuestionRow
          | undefined;
        if (!q) return err("题目不存在");
        const pick = <T>(key: string, fallback: T, parse: (v: unknown) => T): T =>
          key in args ? parse(args[key]) : fallback;
        const next = {
          number: pick("number", q.number, (v) => (v == null ? null : String(v))),
          type: pick("type", q.type, (v) => (typeof v === "string" ? v : q.type)),
          stem: pick("stem", q.stem, (v) => (typeof v === "string" ? v : q.stem)),
          material: pick("material", q.material, (v) => (v == null ? null : String(v).trim() || null)),
          material_group: pick("materialGroup", q.material_group, (v) => (v == null ? null : String(v).trim() || null)),
          options_json: pick("options", q.options_json, (v) => JSON.stringify(v ?? [])),
          answer_json: pick("answer", q.answer_json, (v) => JSON.stringify(v ?? null)),
          explanation: pick("explanation", q.explanation, (v) => (v == null ? null : String(v))),
          knowledge_points_json: pick("knowledgePoints", q.knowledge_points_json, (v) => JSON.stringify(v ?? [])),
          difficulty: pick("difficulty", q.difficulty, (v) => (typeof v === "number" ? v : num(v) ?? null)),
          score: pick("score", q.score, (v) => (typeof v === "number" ? v : num(v) ?? null)),
          suggested_time_sec: pick("suggestedTimeSec", q.suggested_time_sec ?? null, (v) =>
            v == null ? null : num(v) != null && num(v)! > 0 ? Math.round(num(v)!) : null,
          ),
          answer_status: pick("answerStatus", q.answer_status, (v) => (typeof v === "string" ? v : q.answer_status)),
        };
        const now = new Date().toISOString();
        db.prepare(
          `UPDATE questions SET number = ?, type = ?, stem = ?, material = ?, material_group = ?, options_json = ?, answer_json = ?, explanation = ?, knowledge_points_json = ?, difficulty = ?, score = ?, suggested_time_sec = ?, answer_status = ?, updated_at = ? WHERE id = ?`,
        ).run(
          next.number,
          next.type,
          next.stem,
          next.material,
          next.material_group,
          next.options_json,
          next.answer_json,
          next.explanation,
          next.knowledge_points_json,
          next.difficulty,
          next.score,
          next.suggested_time_sec,
          next.answer_status,
          now,
          qid,
        );
        if ("material" in args && next.material_group) {
          db.prepare(
            "UPDATE questions SET material = ?, updated_at = ? WHERE paper_id = ? AND user_id = ? AND material_group = ?",
          ).run(next.material, now, q.paper_id, userId, next.material_group);
        }
        const updated = db.prepare("SELECT * FROM questions WHERE id = ?").get(qid) as QuestionRow;
        return { question: serializeQuestionForClient(updated) };
      },
    },
    {
      name: "delete_question",
      description: "Delete one question (and its responses, notes, review state).",
      parameters: {
        type: "object",
        properties: { questionId: { type: "string" } },
        additionalProperties: false,
      },
      readOnly: false,
      handler: (args, meta) => {
        const qid = str(args.questionId) || ctx.agents?.resolveSessionDefaultQuestion(meta?.sessionKey) || "";
        const q = db.prepare("SELECT id FROM questions WHERE id = ? AND user_id = ?").get(qid, userId);
        if (!q) return err("题目不存在");
        db.prepare("DELETE FROM questions WHERE id = ?").run(qid);
        return { ok: true };
      },
    },

    // ---------- practice ----------
    {
      name: "start_practice",
      description:
        "Start a practice or exam attempt (for one paper or custom questionIds across papers) and return its attemptId and questions (answers hidden unless includeAnswers is true). The user opens /practice?attempt=<attemptId> to take it.",
      parameters: {
        type: "object",
        properties: {
          paperId: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 100 },
          knowledgePoint: { type: "string" },
          questionIds: { type: "array", items: { type: "string" } },
          examMode: { type: "boolean" },
          includeAnswers: { type: "boolean" },
        },
        additionalProperties: false,
      },
      readOnly: false,
      handler: (args) => {
        const result = createOrResumeAttempt(db, userId, {
          paperId: str(args.paperId) || undefined,
          limit: num(args.limit),
          kp: str(args.knowledgePoint) || undefined,
          questionIds: Array.isArray(args.questionIds) ? args.questionIds.map(String) : undefined,
          examMode: bool(args.examMode) === true,
          forceNew: true,
        });
        if (result.error || !result.session) return err(result.error || "无法开始练习");
        const session = result.session as unknown as {
          attemptId: string;
          examMode: boolean;
          title: string;
          examDurationMin?: number | null;
          examDurationSec?: number | null;
          plannedBudgetSec?: number | null;
          questions: Array<Record<string, unknown>>;
        };
        return {
          attemptId: session.attemptId,
          examMode: session.examMode,
          title: session.title,
          examDurationMin: session.examDurationMin ?? null,
          examDurationSec: session.examDurationSec ?? null,
          plannedBudgetSec: session.plannedBudgetSec ?? null,
          link: `/practice?attempt=${session.attemptId}`,
          questions: bool(args.includeAnswers)
            ? session.questions
            : session.questions.map((q) => ({ ...q, answer: undefined, explanation: null, answerStatus: undefined })),
        };
      },
    },
    {
      name: "submit_answer",
      description:
        "Submit an answer for one question in an attempt. Grades automatically (objective and fill by rules; fill/essay by Blora unless selfGrade is provided), stores the response, and schedules review. confidence: high/medium/low; selfGrade: correct/partial/wrong; errorCause: concept/calc/misread/memory/...",
      parameters: {
        type: "object",
        properties: {
          attemptId: { type: "string" },
          questionId: { type: "string" },
          answer: {},
          confidence: { type: ["string", "null"], enum: ["high", "medium", "low", null] },
          selfGrade: { type: ["string", "null"], enum: ["correct", "partial", "wrong", null] },
          errorCause: { type: ["string", "null"] },
          timeMs: { type: ["integer", "null"] },
        },
        required: ["attemptId", "questionId"],
        additionalProperties: false,
      },
      readOnly: false,
      handler: async (args) => {
        const body: SubmitAnswerBody = {
          answer: args.answer,
          confidence: (args.confidence as string | null | undefined) ?? null,
          selfGrade: (args.selfGrade as string | null | undefined) ?? null,
          errorCause: (args.errorCause as string | null | undefined) ?? null,
          timeMs: num(args.timeMs) ?? null,
        };
        const result = await submitResponse({ db, agents }, userId, str(args.attemptId), str(args.questionId), body);
        return result.body;
      },
    },
    {
      name: "finish_attempt",
      description: "Mark a practice attempt as finished.",
      parameters: {
        type: "object",
        properties: { attemptId: { type: "string" } },
        required: ["attemptId"],
        additionalProperties: false,
      },
      readOnly: false,
      handler: (args) => {
        const attemptId = str(args.attemptId);
        const attempt = db.prepare("SELECT id FROM attempts WHERE id = ? AND user_id = ?").get(attemptId, userId);
        if (!attempt) return err("答题记录不存在");
        db.prepare("UPDATE attempts SET finished_at = ? WHERE id = ?").run(new Date().toISOString(), attemptId);
        return { ok: true };
      },
    },
    {
      name: "list_attempts",
      description: "List the user's practice attempts with paper title, timestamps and answer counts.",
      parameters: {
        type: "object",
        properties: {
          paperId: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 50 },
        },
        additionalProperties: false,
      },
      readOnly: true,
      handler: (args) => {
        const limit = Math.min(50, Math.max(1, num(args.limit) ?? 20));
        const paperId = str(args.paperId);
        const rows = db
          .prepare(
            `SELECT a.id, a.paper_id, a.mode, a.started_at, a.finished_at, p.title AS paper_title,
                    (SELECT COUNT(*) FROM responses r WHERE r.attempt_id = a.id) AS answered,
                    (SELECT COUNT(*) FROM responses r WHERE r.attempt_id = a.id AND r.is_correct = 1) AS correct,
                    (SELECT COUNT(*) FROM responses r WHERE r.attempt_id = a.id AND r.is_correct = 0) AS wrong
             FROM attempts a JOIN papers p ON p.id = a.paper_id
             WHERE a.user_id = ? AND (? = '' OR a.paper_id = ?)
             ORDER BY a.started_at DESC LIMIT ?`,
          )
          .all(userId, paperId, paperId, limit) as Array<Record<string, unknown>>;
        return {
          attempts: rows.map((r) => ({
            id: r.id,
            paperId: r.paper_id,
            paperTitle: r.paper_title,
            mode: r.mode,
            startedAt: r.started_at,
            finishedAt: r.finished_at,
            answered: r.answered,
            correct: r.correct,
            wrong: r.wrong,
          })),
        };
      },
    },
    {
      name: "get_attempt",
      description: "Get one attempt with all submitted responses and their grading results.",
      parameters: {
        type: "object",
        properties: { attemptId: { type: "string" } },
        required: ["attemptId"],
        additionalProperties: false,
      },
      readOnly: true,
      handler: (args) => {
        const attemptId = str(args.attemptId);
        const attempt = db
          .prepare(
            `SELECT a.*, p.title AS paper_title FROM attempts a JOIN papers p ON p.id = a.paper_id WHERE a.id = ? AND a.user_id = ?`,
          )
          .get(attemptId, userId) as Record<string, unknown> | undefined;
        if (!attempt) return err("答题记录不存在");
        const rows = db
          .prepare(
            `SELECT r.question_id, r.answer_json, r.confidence, r.is_correct, r.self_grade, r.ai_feedback, r.error_cause, r.graded_by, r.time_ms, r.created_at,
                    q.number, q.type, q.stem, q.material, q.material_group, q.options_json, q.answer_json AS official_answer_json, q.explanation, q.knowledge_points_json
             FROM responses r JOIN questions q ON q.id = r.question_id
             WHERE r.attempt_id = ? ORDER BY q.sort_order`,
          )
          .all(attemptId) as Array<Record<string, unknown>>;
        return {
          attempt: {
            id: attempt.id,
            paperId: attempt.paper_id,
            paperTitle: attempt.paper_title,
            startedAt: attempt.started_at,
            finishedAt: attempt.finished_at,
          },
          responses: rows.map((r) => ({
            questionId: r.question_id,
            number: r.number,
            type: r.type,
            stem: r.stem,
            material: r.material ?? null,
            materialGroup: r.material_group ?? null,
            options: safeParse(String(r.options_json), []),
            officialAnswer: safeParse(String(r.official_answer_json), null),
            explanation: r.explanation,
            knowledgePoints: safeParse(String(r.knowledge_points_json), []),
            answer: summarizeAnswerForTool(safeParse(String(r.answer_json), null)),
            confidence: r.confidence,
            isCorrect: r.is_correct == null ? null : Boolean(r.is_correct),
            selfGrade: r.self_grade,
            aiFeedback: r.ai_feedback,
            errorCause: r.error_cause,
            gradedBy: r.graded_by,
            timeMs: r.time_ms,
            answeredAt: r.created_at,
          })),
        };
      },
    },
    {
      name: "list_recent_responses",
      description: "List the user's recent answered questions (question, paper, user answer, correctness, confidence, error cause, feedback).",
      parameters: {
        type: "object",
        properties: { limit: { type: "integer", minimum: 1, maximum: 50 } },
        additionalProperties: false,
      },
      readOnly: true,
      handler: (args) => {
        const limit = Math.min(50, Math.max(1, num(args.limit) ?? 15));
        const rows = db
          .prepare(
            `SELECT r.question_id, r.answer_json, r.confidence, r.is_correct, r.self_grade, r.ai_feedback, r.error_cause, r.created_at,
                    q.number, q.type, q.stem, q.material, q.knowledge_points_json, q.paper_id, p.title AS paper_title
             FROM responses r JOIN questions q ON q.id = r.question_id JOIN papers p ON p.id = q.paper_id
             WHERE r.user_id = ? ORDER BY r.created_at DESC LIMIT ?`,
          )
          .all(userId, limit) as Array<Record<string, unknown>>;
        return {
          responses: rows.map((r) => ({
            questionId: r.question_id,
            paperId: r.paper_id,
            paperTitle: r.paper_title,
            number: r.number,
            type: r.type,
            stem: r.stem,
            material: r.material ?? null,
            knowledgePoints: safeParse(String(r.knowledge_points_json), []),
            userAnswer: safeParse(String(r.answer_json), null),
            confidence: r.confidence,
            isCorrect: r.is_correct == null ? null : Boolean(r.is_correct),
            selfGrade: r.self_grade,
            aiFeedback: r.ai_feedback,
            errorCause: r.error_cause,
            answeredAt: r.created_at,
          })),
        };
      },
    },
    {
      name: "list_annotations",
      description: "List the user's annotations (text notes, pins, ink) on a question.",
      parameters: {
        type: "object",
        properties: { questionId: { type: "string" } },
        required: ["questionId"],
        additionalProperties: false,
      },
      readOnly: true,
      handler: (args) => {
        const qid = str(args.questionId);
        const rows = db
          .prepare("SELECT id, kind, data_json, created_at FROM annotations WHERE question_id = ? AND user_id = ? ORDER BY created_at")
          .all(qid, userId) as Array<{ id: string; kind: string; data_json: string; created_at: string }>;
        return { annotations: rows.map((r) => ({ id: r.id, kind: r.kind, data: safeParse(r.data_json, {}), createdAt: r.created_at })) };
      },
    },
    {
      name: "add_annotation",
      description:
        "在题目上添加批注（Blora 标识 author='blora'，questionId 可省略，默认当前正在讨论的题目）。支持三种 kind：1) highlight 高亮原文：data={ text:'题干/选项/材料中的原句或关键词（保持原文用字）', target?:'stem'|'options'|'material'|'all', color?:'#RRGGBB' }，界面以暖金色扫入高亮；2) ink 笔画圈划：data={ shape?:'ellipse'|'rect'|'underline'|'arrow', x?:0..1, y?:0..1, w?:0..1, h?:0..1, path?:'M x y L x y ...（1000x600 坐标系）', color?:'#RRGGBB' }（x,y 为相对整张题目卡片归一化的中心坐标，默认 0.5,0.5；w 默认 0.22、h 默认 0.07），界面以珊瑚色实时描绘笔画，与学生 accent 色笔画区分；3) note 文字批注：data={ text:'1-2句简短批注', x?:0..1, y?:0..1 }。优先用高亮/圈划指出具体位置，配合简短文字批注。",
      parameters: {
        type: "object",
        properties: {
          questionId: { type: "string" },
          kind: { type: "string", enum: ["note", "highlight", "ink"] },
          data: {
            type: "object",
            properties: {
              text: { type: "string" },
              quote: { type: "string" },
              target: { type: "string", enum: ["stem", "options", "material", "all"] },
              shape: { type: "string", enum: ["ellipse", "circle", "rect", "underline", "arrow"] },
              path: { type: "string" },
              x: { type: "number" },
              y: { type: "number" },
              w: { type: "number" },
              h: { type: "number" },
              color: { type: "string" },
            },
          },
        },
        additionalProperties: false,
      },
      readOnly: false,
      handler: (args, meta) => {
        const qid = str(args.questionId) || ctx.agents?.resolveSessionDefaultQuestion(meta?.sessionKey) || "";
        const qRow = db.prepare("SELECT * FROM questions WHERE id = ? AND user_id = ?").get(qid, userId) as
          | QuestionRow
          | undefined;
        if (!qRow) return err("题目不存在");
        const aid = crypto.randomUUID();
        const now = new Date().toISOString();
        const kind = str(args.kind) || "note";
        const rawData = args.data && typeof args.data === "object" ? (args.data as Record<string, unknown>) : {};
        const color = normalizeAnnotationColor(rawData.color);

        let data: Record<string, unknown>;
        if (kind === "highlight") {
          const quote = str(rawData.quote) || str(rawData.text);
          if (quote.length < 1 || quote.length > 120) return err("highlight 需要 data.text（1–120 字原文片段）");
          const qClient = serializeQuestionForClient(qRow);
          const target = ["stem", "options", "material", "all"].includes(str(rawData.target)) ? str(rawData.target) : "all";
          const optText = (qClient.options ?? []).map((o: { text: string }) => o.text).join("\n");
          const haystack = stripSpaces(
            target === "stem" ? qClient.stem : target === "options" ? optText : target === "material" ? (qClient.material ?? "") : `${qClient.stem}\n${optText}\n${qClient.material ?? ""}`,
          );
          if (!haystack.includes(stripSpaces(quote))) {
            return err("未在题目对应区域找到该原文片段：请从题干、选项或材料中原样摘录连续的词句（不要改写、不要拼接不连续句子），或改用 kind='note'。");
          }
          data = {
            quote,
            text: quote,
            target,
            color: color || "#f6b93b",
            author: "blora",
            source: "blora",
          };
        } else if (kind === "ink") {
          let path = sanitizeInkPath(rawData.path);
          if (!path) {
            const shape = str(rawData.shape) || "ellipse";
            const cx = clamp01(num(rawData.x) ?? 0.5) * 1000;
            const cy = clamp01(num(rawData.y) ?? 0.5) * 600;
            const w = (clamp01(num(rawData.w) ?? 0.22, true) || 0.22) * 1000;
            const h = (clamp01(num(rawData.h) ?? 0.07, true) || 0.07) * 600;
            path = buildShapePath(shape, cx, cy, w, h);
          }
          if (!path) return err("ink 需要有效的 data.path（M/L 坐标序列）或 data.shape（ellipse/rect/underline/arrow）配合 x,y");
          data = {
            path,
            color: color || "#e85d3f",
            author: "blora",
            source: "blora",
          };
          if (str(rawData.excerpt)) data.excerpt = str(rawData.excerpt);
        } else {
          const text = str(rawData.text);
          if (!text) return err("note 批注需要 data.text");
          data = { ...rawData, text, author: "blora", source: "blora" };
          delete data.color;
        }

        db.prepare("INSERT INTO annotations (id, question_id, user_id, kind, data_json, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
          aid,
          qid,
          userId,
          kind === "highlight" || kind === "ink" || kind === "note" ? kind : "note",
          JSON.stringify(data),
          now,
        );
        return { id: aid, kind: kind === "highlight" || kind === "ink" || kind === "note" ? kind : "note", data, createdAt: now };
      },
    },
    {
      name: "update_annotation",
      description: "Merge new fields into an existing annotation's data (e.g. replace text).",
      parameters: {
        type: "object",
        properties: {
          annotationId: { type: "string" },
          data: { type: "object" },
        },
        required: ["annotationId", "data"],
        additionalProperties: false,
      },
      readOnly: false,
      handler: (args) => {
        const aid = str(args.annotationId);
        const existing = db.prepare("SELECT data_json FROM annotations WHERE id = ? AND user_id = ?").get(aid, userId) as
          | { data_json: string }
          | undefined;
        if (!existing) return err("批注不存在");
        const prev = safeParse(existing.data_json, {}) as Record<string, unknown>;
        const next = { ...prev, ...(args.data && typeof args.data === "object" ? (args.data as Record<string, unknown>) : {}), author: prev.author ?? "blora" };
        db.prepare("UPDATE annotations SET data_json = ? WHERE id = ? AND user_id = ?").run(JSON.stringify(next), aid, userId);
        return { id: aid, data: next };
      },
    },
    {
      name: "delete_annotation",
      description: "Delete one annotation by id.",
      parameters: {
        type: "object",
        properties: { annotationId: { type: "string" } },
        required: ["annotationId"],
        additionalProperties: false,
      },
      readOnly: false,
      handler: (args) => {
        const aid = str(args.annotationId);
        const existing = db.prepare("SELECT 1 FROM annotations WHERE id = ? AND user_id = ?").get(aid, userId);
        if (!existing) return err("批注不存在");
        db.prepare("DELETE FROM annotations WHERE id = ? AND user_id = ?").run(aid, userId);
        return { ok: true };
      },
    },
    {
      name: "get_question_threads",
      description: "List the user's hint/explain conversation threads and messages for a question.",
      parameters: {
        type: "object",
        properties: { questionId: { type: "string" } },
        required: ["questionId"],
        additionalProperties: false,
      },
      readOnly: true,
      handler: (args) => {
        const qid = str(args.questionId);
        const rows = db
          .prepare("SELECT * FROM threads WHERE user_id = ? AND question_id = ? ORDER BY created_at")
          .all(userId, qid) as Array<{ id: string; stage: string; created_at: string }>;
        return {
          threads: rows.map((t) => ({
            id: t.id,
            stage: t.stage,
            createdAt: t.created_at,
            messages: db
              .prepare("SELECT id, role, content, created_at FROM messages WHERE thread_id = ? ORDER BY created_at")
              .all(t.id) as Array<Record<string, unknown>>,
          })),
        };
      },
    },

    // ---------- spaced review ----------
    {
      name: "get_due_reviews",
      description: "List questions that are due for spaced review, with their review state and question content.",
      parameters: {
        type: "object",
        properties: { limit: { type: "integer", minimum: 1, maximum: 50 } },
        additionalProperties: false,
      },
      readOnly: true,
      handler: (args) => {
        const limit = Math.min(50, Math.max(1, num(args.limit) ?? 20));
        const rows = db
          .prepare(
            `SELECT rs.question_id, rs.stability, rs.difficulty, rs.due_at, rs.reps, rs.lapses, rs.last_review_at,
                    q.paper_id, q.number, q.type, q.stem, q.material, q.material_group, q.options_json, q.knowledge_points_json, q.answer_status, p.title AS paper_title
             FROM review_state rs JOIN questions q ON q.id = rs.question_id JOIN papers p ON p.id = q.paper_id
             WHERE rs.user_id = ? AND rs.due_at <= ? AND rs.reps > 0 ORDER BY rs.due_at LIMIT ?`,
          )
          .all(userId, new Date().toISOString(), limit) as Array<Record<string, unknown>>;
        return {
          due: rows.map((r) => ({
            questionId: r.question_id,
            paperId: r.paper_id,
            paperTitle: r.paper_title,
            number: r.number,
            type: r.type,
            stem: r.stem,
            material: r.material ?? null,
            materialGroup: r.material_group ?? null,
            options: safeParse(String(r.options_json), []),
            knowledgePoints: safeParse(String(r.knowledge_points_json), []),
            review: {
              stability: r.stability,
              difficulty: r.difficulty,
              dueAt: r.due_at,
              reps: r.reps,
              lapses: r.lapses,
              lastReviewAt: r.last_review_at,
            },
          })),
        };
      },
    },
    {
      name: "grade_review",
      description: "Record a spaced-review result for a question. grade: 1=Again (wrong), 2=Hard, 3=Good, 4=Easy.",
      parameters: {
        type: "object",
        properties: {
          questionId: { type: "string" },
          grade: { type: "integer", minimum: 1, maximum: 4 },
        },
        required: ["questionId", "grade"],
        additionalProperties: false,
      },
      readOnly: false,
      handler: (args) => {
        const qid = str(args.questionId);
        const q = db.prepare("SELECT id FROM questions WHERE id = ? AND user_id = ?").get(qid, userId);
        if (!q) return err("题目不存在");
        const grade = Math.min(4, Math.max(1, Math.round(num(args.grade) ?? 1)));
        const state = scheduleReview(db, userId, qid, grade);
        return { state };
      },
    },

    // ---------- plans ----------
    {
      name: "get_plan_today",
      description: "Get today's study plan, or the latest plan if none was generated for today.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      readOnly: true,
      handler: () => ({ plan: loadLatestPlan(db, userId, today()) }),
    },
    {
      name: "get_latest_plan",
      description: "Get the most recently generated study plan.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      readOnly: true,
      handler: () => {
        const dateRow = db
          .prepare("SELECT date FROM plans WHERE user_id = ? ORDER BY date DESC, created_at DESC LIMIT 1")
          .get(userId) as { date: string } | undefined;
        return { plan: dateRow ? loadLatestPlan(db, userId, dateRow.date) : null };
      },
    },
    {
      name: "generate_plan",
      description:
        "Generate (or regenerate) today's study plan with Blora based on current learning stats. Options: examDate, dailyMinutes, focus.",
      parameters: {
        type: "object",
        properties: {
          examDate: { type: ["string", "null"] },
          dailyMinutes: { type: ["integer", "null"], minimum: 5, maximum: 600 },
          focus: { type: ["string", "null"] },
        },
        additionalProperties: false,
      },
      readOnly: false,
      handler: async (args) => {
        if (!agents) return err("生成学习计划需要 AI 服务");
        const result = await generatePlanForUser(
          { db, config, agents },
          userId,
          {
            examDate: (args.examDate as string | null | undefined) ?? null,
            dailyMinutes: num(args.dailyMinutes) ?? null,
            focus: (args.focus as string | null | undefined) ?? null,
          },
        );
        return result.body;
      },
    },
    {
      name: "toggle_plan_item",
      description: "Toggle a study plan item's done state, or set it explicitly with done.",
      parameters: {
        type: "object",
        properties: {
          itemId: { type: "string" },
          done: { type: "boolean" },
        },
        required: ["itemId"],
        additionalProperties: false,
      },
      readOnly: false,
      handler: (args) => {
        const itemId = str(args.itemId);
        const item = db.prepare("SELECT id, done_at FROM plan_items WHERE id = ? AND user_id = ?").get(itemId, userId) as
          | { id: string; done_at: string | null }
          | undefined;
        if (!item) return err("计划项不存在");
        const explicit = bool(args.done);
        const nextDone = typeof explicit === "boolean" ? explicit : !item.done_at;
        const now = new Date().toISOString();
        db.prepare("UPDATE plan_items SET done_at = ? WHERE id = ?").run(nextDone ? now : null, itemId);
        return { done: nextDone };
      },
    },

    // ---------- mistakes ----------
    {
      name: "list_mistakes",
      description: "Get the mistake notebook: wrong-question entries with analyses, wrong counts, attempts, notes, mastery state and the overall mistake report.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      readOnly: true,
      handler: () => {
        const view = getMistakesView(db, userId);
        return view;
      },
    },
    {
      name: "sync_mistakes",
      description: "Sync wrong answers into the mistake notebook and queue analysis for new entries.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      readOnly: false,
      handler: () => {
        refreshMistakes(db, userId);
        return { ok: true };
      },
    },
    {
      name: "organize_mistakes",
      description: "Queue Blora to regenerate the overall mistake-notebook report from analyzed entries.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      readOnly: false,
      handler: () => organizeMistakes(db, userId).body,
    },
    {
      name: "analyze_mistake",
      description: "Queue Blora to (re)analyze one mistake notebook entry by entry id.",
      parameters: {
        type: "object",
        properties: { entryId: { type: "string" } },
        required: ["entryId"],
        additionalProperties: false,
      },
      readOnly: false,
      handler: (args) => {
        const result = analyzeMistake(db, userId, str(args.entryId));
        return result.body;
      },
    },
    {
      name: "set_mistake_mastered",
      description: "Toggle or explicitly set whether a mistake entry is mastered.",
      parameters: {
        type: "object",
        properties: {
          entryId: { type: "string" },
          mastered: { type: "boolean" },
        },
        required: ["entryId"],
        additionalProperties: false,
      },
      readOnly: false,
      handler: (args) => {
        const result = setMistakeMastered(db, userId, str(args.entryId), bool(args.mastered));
        return result.body;
      },
    },

    // ---------- analysis ----------
    {
      name: "get_analysis",
      description: "Get the learning analysis view: stats, due reviews, mistake counts and the AI analysis report (focus points, strengths, risks, next actions).",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      readOnly: true,
      handler: () => {
        if (!agents) return err("分析服务不可用");
        return getAnalysisView({ db, config, agents }, userId);
      },
    },
    {
      name: "evaluate_analysis",
      description: "Queue Blora to force-regenerate the learning analysis report from current data.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      readOnly: false,
      handler: () => {
        if (!agents) return err("分析服务不可用");
        const result = requestAnalysisEvaluation({ db, config, agents }, userId);
        return result.body;
      },
    },

    // ---------- notifications ----------
    {
      name: "list_notifications",
      description: "List the user's notifications with unread count.",
      parameters: {
        type: "object",
        properties: { limit: { type: "integer", minimum: 1, maximum: 100 } },
        additionalProperties: false,
      },
      readOnly: true,
      handler: (args) => {
        const limit = Math.min(100, Math.max(1, num(args.limit) ?? 30));
        const rows = listNotifications(db, userId, limit);
        return {
          unread: unreadCount(db, userId),
          notifications: rows.map((n) => ({
            id: n.id,
            category: n.category,
            kind: n.kind,
            title: n.title,
            body: n.body,
            link: n.link,
            priority: n.priority,
            createdAt: n.created_at,
            readAt: n.read_at,
          })),
        };
      },
    },
    {
      name: "mark_notifications_read",
      description: "Mark notifications as read, either all unread ones or specific ids.",
      parameters: {
        type: "object",
        properties: {
          ids: { type: "array", items: { type: "string" } },
          all: { type: "boolean" },
        },
        additionalProperties: false,
      },
      readOnly: false,
      handler: (args) => {
        if (bool(args.all)) {
          const changed = markRead(db, userId, "all");
          return { ok: true, changed };
        }
        const ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
        if (ids.length === 0) return err("请提供 ids 或 all: true");
        const changed = markRead(db, userId, ids);
        return { ok: true, changed };
      },
    },

    // ---------- essay review ----------
    {
      name: "review_essay",
      description: "Grade a student's essay finely against Gaokao rubrics (Chinese 60, English practical writing 15, English continuation writing 25) or a custom rubric. Returns band, dimension scores, deductions, span annotations anchored to exact quotes, and 5-8 polish comparisons (never a full ghostwritten essay). Also stores the review so the user can view inline highlights and revision comparisons in /essays.",
      parameters: {
        type: "object",
        properties: {
          essayText: { type: "string", description: "学生定稿作文正文（必填）" },
          sessionId: { type: "string", description: "若要对已有作文档案提交新版复评，传档案 ID" },
          essayKind: { type: "string", enum: ["chinese_gaokao", "english_practical", "english_continuation", "custom"] },
          rubricId: { type: "string", description: "内置细则 id 或自定义细则 id，优先于 essayKind" },
          title: { type: "string" },
          subject: { type: "string", description: "语文 / 英语 等" },
          promptMaterial: { type: "string", description: "作文题目材料或导语" },
          promptRequirements: { type: "string", description: "写作要求（文体、字数、标题等）" },
          maxScore: { type: "number", description: "自定义满分（默认按模板）" },
          targetWordCount: { type: "number", description: "要求字数/词数（默认按模板）" },
          rubricText: { type: "string", description: "自定义评分细则文本（学校评分标准全文）" },
          questionId: { type: "string", description: "关联题库作文题 ID（可选）" },
        },
        additionalProperties: false,
      },
      readOnly: false,
      handler: async (args) => {
        const text = str(args.essayText);
        if (!text) return err("请提供作文正文 essayText");
        const now = new Date().toISOString();
        let session: EssaySessionRow | undefined;
        if (str(args.sessionId)) {
          session = getSessionRow(db, str(args.sessionId), userId);
          if (!session) return err("指定的作文档案不存在");
        }
        const rubric = resolveRubricById(db, str(args.rubricId) || str(args.essayKind) || (session ? session.essay_kind : ""));
        const maxScore = num(args.maxScore) && Number(args.maxScore) > 0 ? Math.min(200, Number(args.maxScore)) : (session ? session.max_score : rubric.defaultMaxScore);
        const targetWordCount = args.targetWordCount !== undefined && Number(args.targetWordCount) >= 0
          ? Number(args.targetWordCount)
          : (session && session.custom_target_word_count ? session.custom_target_word_count : rubric.defaultTargetWordCount);
        const rubricText = str(args.rubricText) || (session ? session.rubric_text : rubric.promptText);
        const promptMaterial = str(args.promptMaterial) || (session?.prompt_material ?? "") || null;
        const promptRequirements = str(args.promptRequirements) || (session?.prompt_requirements ?? "") || null;

        if (!session) {
          const sid = crypto.randomUUID();
          db.prepare(
            `INSERT INTO essay_sessions (id, user_id, title, subject, essay_kind, max_score, rubric_text, custom_target_word_count, prompt_material, prompt_requirements, question_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            sid, userId, str(args.title) || "未命名作文", str(args.subject) || rubric.subject, rubric.kind, maxScore,
            rubricText, targetWordCount > 0 ? targetWordCount : null, promptMaterial, promptRequirements,
            str(args.questionId) || null, now, now,
          );
          session = getSessionRow(db, sid)!;
        } else {
          db.prepare("UPDATE essay_sessions SET rubric_text = ?, prompt_material = ?, prompt_requirements = ?, updated_at = ? WHERE id = ?")
            .run(rubricText, promptMaterial, promptRequirements, now, session.id);
        }

        const versions = listSessionReviews(db, session.id);
        const last = versions[versions.length - 1];
        const rid = crypto.randomUUID();
        const wc = countEssayLength(text, session.essay_kind, rubric.wordUnit).count;
        const meta = {
          viaAgentTool: true,
          rubricSnapshot: { dimensions: rubric.dimensions, bands: rubric.bands, targetWordCount, wordUnit: rubric.wordUnit, maxScore },
        };
        db.prepare(
          `INSERT INTO essay_reviews (id, session_id, user_id, version_no, parent_review_id, essay_text, source_type, source_meta_json, status, word_count, max_score, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'reviewing', ?, ?, ?, ?)`,
        ).run(
          rid, session.id, userId, last ? last.version_no + 1 : 1, last?.id ?? null, text,
          last ? "revision" : "text", JSON.stringify(meta), wc, session.max_score, now, now,
        );
        const done = await runEssayGrading(db, config, rid);
        if (!done || done.status !== "ready") return err(done?.error || "作文批改失败");
        const s = serializeToolReview(db, session.id, done);
        return { ...s, link: `/essays/${session.id}?review=${done.id}` };
      },
    },
    {
      name: "get_essay_review",
      description: "Read an essay review report (scores, band, annotations, polish comparisons, revision comparison with previous version) and version history from the essay archive.",
      parameters: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
          reviewId: { type: "string" },
        },
        additionalProperties: false,
      },
      readOnly: true,
      handler: (args) => {
        const rid = str(args.reviewId);
        if (rid) {
          const r = getReviewRow(db, rid, userId);
          if (!r) return err("批改记录不存在");
          const versions = listSessionReviews(db, r.session_id);
          return { ...serializeToolReview(db, r.session_id, r), link: `/essays/${r.session_id}?review=${r.id}`, versions: versions.map((v) => ({ reviewId: v.id, versionNo: v.version_no, status: v.status, score: v.total_score, band: v.band })) };
        }
        const sid = str(args.sessionId);
        if (!sid) return err("请提供 sessionId 或 reviewId");
        const session = getSessionRow(db, sid, userId);
        if (!session) return err("作文档案不存在");
        const versions = listSessionReviews(db, session.id);
        const latestReady = [...versions].reverse().find((v) => v.status === "ready") ?? versions[versions.length - 1];
        if (!latestReady) return err("该作文还没有提交任何批改");
        return {
          session: { id: session.id, title: session.title, essayKind: session.essay_kind, maxScore: session.max_score },
          ...serializeToolReview(db, session.id, latestReady),
          link: `/essays/${session.id}?review=${latestReady.id}`,
          versions: versions.map((v) => ({ reviewId: v.id, versionNo: v.version_no, status: v.status, score: v.total_score, band: v.band })),
        };
      },
    },
  ];
}


function serializeToolReview(_db: DB, sessionId: string, r: EssayReviewRow) {
  const anns = JSON.parse(r.annotations_json || "[]") as Array<Record<string, unknown>>;
  return {
    ok: r.status === "ready",
    status: r.status,
    error: r.error,
    sessionId,
    reviewId: r.id,
    versionNo: r.version_no,
    essayKind: r.source_type,
    totalScore: r.total_score,
    maxScore: r.max_score,
    band: r.band,
    wordCount: r.word_count,
    summary: r.summary,
    dimensions: JSON.parse(r.dimensions_json || "[]"),
    deductions: JSON.parse(r.deductions_json || "[]"),
    themeAnalysis: JSON.parse(r.theme_analysis_json || "{}"),
    topSuggestions: JSON.parse(r.top_suggestions_json || "[]"),
    annotations: anns.slice(0, 40).map((a) => ({
      kind: a.kind, quote: a.quote, comment: a.comment, replacement: a.replacement, placed: a.placed, start: a.start, end: a.end,
    })),
    polishExamples: JSON.parse(r.polish_examples_json || "[]"),
    comparison: r.comparison_json ? JSON.parse(r.comparison_json) : null,
  };
}

/** Run a tool and always produce a JSON string suitable for an agent. */
export async function runDetExamTool(
  tools: DetExamTool[],
  name: string,
  args: Record<string, unknown>,
): Promise<{ text: string; isError: boolean }> {
  const tool = tools.find((t) => t.name === name);
  if (!tool) return { text: JSON.stringify({ error: `未知工具：${name}` }), isError: true };
  try {
    const value = await tool.handler(args ?? {});
    const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
    return { text, isError: false };
  } catch (e) {
    return { text: JSON.stringify({ error: e instanceof Error ? e.message : String(e) }), isError: true };
  }
}
