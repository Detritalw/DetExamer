import crypto from "node:crypto";
import type { DB } from "./db.js";
import type { AgentManager } from "./agent.js";
import { getAgentSettings } from "./agent-settings.js";
import {
  AGENT_GRADED_TYPES,
  AI_GRADE_SCHEMA,
  aiGradePrompt,
  applySelfGrade,
  normalizeAnswerForGrading,
  gradeResponse,
  verdictToGrade,
  type AgentGradeResult,
  type AgentVerdict,
  type GradeResult,
} from "./grading.js";
import { loadLatestPlan, scheduleReviewOnSubmit } from "./learning.js";
import { extractJsonFromText, safeParse, serializeQuestionForClient, type QuestionRow } from "./import.js";
import { onMistakeAttempt } from "./mistakes.js";
import { collectStats, dueCount } from "./review.js";
import { isInkAnswer, isInkAnswerEmpty, renderInkAnswerPng } from "./ink-answer.js";
import {
  compositionSpec,
  compositionVerdictFromScore,
  examCompositionKind,
  type CompositionSpec,
} from "./composition.js";
import {
  AI_COMPOSITION_GRADE_SCHEMA,
  clampCompositionScore,
  essayGradePrompt,
} from "./composition-grade.js";

export interface SubmitAnswerBody {
  answer?: unknown;
  confidence?: string | null;
  timeMs?: number | null;
  selfGrade?: string | null;
  errorCause?: string | null;
  forceGrade?: boolean;
  /** Teacher/student override score for an exam composition (0..maxScore). */
  compositionScore?: number | null;
}

export interface SubmitAnswerResult {
  status: number;
  body: Record<string, unknown>;
}

export type CustomSource =
  | { kind: "mistakes"; limit?: number }
  | { kind: "weak"; knowledgePoint?: string; limit?: number }
  | { kind: "random"; limit?: number }
  | {
      kind: "filter";
      limit?: number;
      subject?: string;
      knowledgePoints?: string[];
      types?: string[];
      onlyWrong?: boolean;
    }
  | { kind: "questionIds"; questionIds: string[] };

export interface AttemptRow {
  id: string;
  user_id: string;
  paper_id: string;
  mode: string;
  started_at: string;
  finished_at: string | null;
  title?: string | null;
  exam_mode?: number;
  last_question_index?: number | null;
  last_question_id?: string | null;
  active_elapsed_sec?: number;
  last_active_at?: string | null;
}

interface ResponseRow {
  id: string;
  attempt_id: string;
  question_id: string;
  user_id: string;
  answer_json: string;
  confidence: string | null;
  time_ms: number | null;
  is_correct: number | null;
  self_grade: string | null;
  error_cause: string | null;
  ai_feedback: string | null;
  graded_by: string | null;
  score_earned?: number | null;
  score_max?: number | null;
}

export function getAttemptRow(db: DB, userId: string, attemptId: string): AttemptRow | undefined {
  return db.prepare("SELECT * FROM attempts WHERE id = ? AND user_id = ?").get(attemptId, userId) as
    | AttemptRow
    | undefined;
}

export function listAttemptQuestions(db: DB, attempt: AttemptRow): QuestionRow[] {
  const linked = db
    .prepare(
      `SELECT q.* FROM attempt_questions aq
       JOIN questions q ON q.id = aq.question_id AND q.user_id = aq.user_id
       WHERE aq.attempt_id = ? ORDER BY aq.sort_order`,
    )
    .all(attempt.id) as QuestionRow[];
  if (linked.length > 0) return linked;
  return db
    .prepare("SELECT * FROM questions WHERE paper_id = ? AND user_id = ? ORDER BY sort_order")
    .all(attempt.paper_id, attempt.user_id) as QuestionRow[];
}

function isAttemptMember(db: DB, attempt: AttemptRow, questionId: string): QuestionRow | undefined {
  const hasLinks =
    (db.prepare("SELECT COUNT(*) AS n FROM attempt_questions WHERE attempt_id = ?").get(attempt.id) as { n: number }).n > 0;
  if (hasLinks) {
    return db
      .prepare(
        `SELECT q.* FROM attempt_questions aq JOIN questions q ON q.id = aq.question_id
         WHERE aq.attempt_id = ? AND aq.question_id = ? AND q.user_id = ?`,
      )
      .get(attempt.id, questionId, attempt.user_id) as QuestionRow | undefined;
  }
  return db
    .prepare("SELECT * FROM questions WHERE id = ? AND paper_id = ? AND user_id = ?")
    .get(questionId, attempt.paper_id, attempt.user_id) as QuestionRow | undefined;
}

function isAnswerEmpty(type: string, normalized: unknown): boolean {
  void type;
  if (isInkAnswer(normalized)) return isInkAnswerEmpty(normalized);
  if (normalized == null) return true;
  if (typeof normalized === "string") return normalized.trim() === "";
  if (Array.isArray(normalized)) return normalized.length === 0 || normalized.every((x) => String(x ?? "").trim() === "");
  return false;
}

/**
 * Snapshot for the runner & post-submit summary. Never leaks answers while an exam
 * is unfinished; returns drafts only as `{ answer, draft: true }` values.
 */
export function getAttemptSession(db: DB, userId: string, attemptId: string) {
  const attempt = getAttemptRow(db, userId, attemptId);
  if (!attempt) return null;
  const questions = listAttemptQuestions(db, attempt);
  const finished = attempt.finished_at != null;
  const examMode = Number(attempt.exam_mode ?? 0) === 1;
  const paper = db
    .prepare("SELECT id, title, subject, status, exam_duration_min, exam_duration_source FROM papers WHERE id = ? AND user_id = ?")
    .get(attempt.paper_id, userId) as
    | { id: string; title: string; subject: string | null; status: string; exam_duration_min?: number | null; exam_duration_source?: string | null }
    | undefined;

  const rows = db
    .prepare("SELECT * FROM responses WHERE attempt_id = ? AND user_id = ?")
    .all(attemptId, userId) as ResponseRow[];
  const byQuestion = new Map(rows.map((r) => [r.question_id, r]));
  const essaySpecFor = (q: QuestionRow): CompositionSpec | null => {
    const kind = examCompositionKind({ type: q.type, stem: q.stem, score: q.score, material: q.material }, paper?.subject);
    return kind ? compositionSpec(kind, { type: q.type, stem: q.stem, score: q.score, material: q.material }) : null;
  };

  const responses: Record<string, Record<string, unknown>> = {};
  for (const q of questions) {
    const r = byQuestion.get(q.id);
    if (!r) continue;
    const gradedBy = r.graded_by ?? "none";
    const parsedAnswer = safeParse<unknown>(r.answer_json, null);
    const answered = gradedBy !== "draft" && !isAnswerEmpty(q.type, parsedAnswer);
    if (!finished && examMode) {
      responses[q.id] = {
        answer: parsedAnswer,
        confidence: r.confidence,
        timeMs: r.time_ms,
        gradedBy: "draft",
        answered,
        draft: true,
        isCorrect: null,
      };
    } else {
      responses[q.id] = {
        answer: parsedAnswer,
        confidence: r.confidence,
        timeMs: r.time_ms,
        isCorrect: r.is_correct,
        selfGrade: r.self_grade,
        aiFeedback: r.ai_feedback,
        errorCause: r.error_cause,
        gradedBy,
        answered: gradedBy === "pending" ? answered : answered || r.is_correct != null,
        scoreEarned: r.score_earned ?? null,
        scoreMax: r.score_max ?? null,
        ...(finished || gradedBy !== "draft"
          ? { officialAnswer: safeParse<unknown>(q.answer_json, null), explanation: q.explanation, answerStatus: q.answer_status, pastStudentAnswer: q.student_answer ?? null }
          : {}),
      };
    }
  }

  const hideAnswers = !finished && examMode;
  // Whole-paper exam duration comes from the paper's Blora time plan; custom
  // subsets (mistakes / knowledge point / hand-picked questions) only get the
  // per-question suggested time whose sum is the planned budget.
  const isFullPaper = attempt.mode === "paper" && questions.length > 0 && Boolean(paper?.exam_duration_min);
  const examDurationSec = isFullPaper ? Math.round((paper!.exam_duration_min as number) * 60) : null;
  const sumSuggested = questions.reduce(
    (sum, q) => sum + (typeof q.suggested_time_sec === "number" && q.suggested_time_sec > 0 ? q.suggested_time_sec : 0),
    0,
  );
  const plannedBudgetSec = isFullPaper ? examDurationSec : sumSuggested > 0 ? sumSuggested : null;

  // Exam composition totals: full-score sum and earned-score sum for the paper's scored questions.
  let totalScoreMax = 0;
  let totalScoreEarned = 0;
  for (const q of questions) {
    const spec = essaySpecFor(q);
    const max = spec ? spec.maxScore : typeof q.score === "number" && q.score > 0 ? q.score : 0;
    if (max <= 0) continue;
    totalScoreMax += max;
    const r = byQuestion.get(q.id);
    if (r && typeof r.score_earned === "number") {
      totalScoreEarned += r.score_earned;
    } else if (r && typeof r.is_correct === "number" && !spec) {
      totalScoreEarned += r.is_correct === 1 ? max : 0;
    }
  }
  const scoreTotals = totalScoreMax > 0
    ? { max: Math.round(totalScoreMax * 10) / 10, earned: Math.round(totalScoreEarned * 10) / 10 }
    : null;

  return {
    attemptId: attempt.id,
    mode: attempt.mode,
    examMode,
    finished,
    title: attempt.title || paper?.title || "练习",
    paper: paper ? { id: paper.id, title: paper.title, subject: paper.subject, status: paper.status } : null,
    examDurationMin: isFullPaper ? (paper!.exam_duration_min ?? null) : null,
    examDurationSec,
    examDurationSource: isFullPaper ? (paper!.exam_duration_source ?? null) : null,
    plannedBudgetSec,
    startedAt: attempt.started_at,
    finishedAt: attempt.finished_at,
    lastQuestionIndex: typeof attempt.last_question_index === "number" ? attempt.last_question_index : null,
    lastQuestionId: attempt.last_question_id ?? null,
    elapsedSec:
      attempt.active_elapsed_sec && attempt.active_elapsed_sec > 0
        ? attempt.active_elapsed_sec
        : Math.max(
            0,
            Math.floor(
              ((attempt.finished_at ? new Date(attempt.finished_at).getTime() : Date.now()) - new Date(attempt.started_at).getTime()) /
                1000,
            ),
          ),
    questions: questions.map((q) => {
      const full = serializeQuestionForClient(q);
      const spec = essaySpecFor(q);
      const composition = spec
        ? {
            kind: spec.kind,
            label: spec.label,
            maxScore: spec.maxScore,
            targetWordCount: spec.targetWordCount,
            wordUnit: spec.wordUnit,
            targetTimeSec: spec.targetTimeSec,
          }
        : null;
      const merged = { ...full, composition };
      if (!hideAnswers) return merged;
      return { ...merged, answer: undefined, studentAnswer: undefined, explanation: null, answerStatus: undefined };
    }),
    responses,
    scoreTotals,
  };
}

export function listActiveAttempts(db: DB, userId: string, limit = 6) {
  const rows = db
    .prepare(
      `SELECT a.*, p.title AS paper_title, p.subject AS paper_subject,
              (SELECT MAX(updated_at) FROM responses WHERE attempt_id = a.id) AS last_answer_at
       FROM attempts a LEFT JOIN papers p ON p.id = a.paper_id
       WHERE a.user_id = ? AND a.finished_at IS NULL
       ORDER BY COALESCE(a.last_active_at, (SELECT MAX(updated_at) FROM responses WHERE attempt_id = a.id), a.started_at) DESC
       LIMIT 30`,
    )
    .all(userId) as Array<AttemptRow & { paper_title: string | null; paper_subject: string | null; last_answer_at: string | null }>;
  const now = Date.now();
  const out: Array<Record<string, unknown>> = [];
  for (const a of rows) {
    const questions = listAttemptQuestions(db, a);
    if (questions.length === 0) continue;
    const answeredRow = db
      .prepare("SELECT COUNT(*) AS n FROM responses WHERE attempt_id = ? AND answer_json NOT IN ('', '[]', 'null')")
      .get(a.id) as { n: number };
    const answered = answeredRow.n;
    const lastPos = typeof a.last_question_index === "number" ? a.last_question_index : 0;
    const touchedAt = a.last_active_at || a.last_answer_at || a.started_at;
    const ageMs = now - new Date(touchedAt).getTime();
    if (answered === 0 && lastPos === 0 && ageMs > 2 * 3600_000) continue;
    if (ageMs > 30 * 24 * 3600_000 && answered === 0) continue;
    out.push({
      id: a.id,
      title: a.title || a.paper_title || "练习",
      mode: a.mode,
      examMode: Number(a.exam_mode ?? 0) === 1,
      paperId: a.paper_id,
      subject: a.paper_subject,
      startedAt: a.started_at,
      updatedAt: touchedAt,
      answered,
      total: questions.length,
      lastQuestionIndex: typeof a.last_question_index === "number" ? a.last_question_index : null,
      elapsedSec: a.active_elapsed_sec && a.active_elapsed_sec > 0
        ? a.active_elapsed_sec
        : Math.max(0, Math.floor((now - new Date(a.started_at).getTime()) / 1000)),
    });
    if (out.length >= limit) break;
  }
  return out;
}

function shuffle<T>(items: T[]): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function questionHasKp(q: QuestionRow, kp: string): boolean {
  const kps = safeParse<string[]>(q.knowledge_points_json, []);
  return Array.isArray(kps) && kps.some((k) => k === kp || k.includes(kp) || kp.includes(k));
}

/** Cross-paper question selection for custom / mistake / weak practice. */
export function buildCustomSourceQuestions(
  db: DB,
  userId: string,
  source: CustomSource,
): { questions: QuestionRow[]; title: string; mode: string } {
  const limit = Math.min(
    100,
    Math.max(1, Math.floor(source.kind === "questionIds" ? source.questionIds.length || 10 : source.limit ?? 10)),
  );

  if (source.kind === "questionIds") {
    const ids = Array.from(new Set(source.questionIds.filter(Boolean))).slice(0, 100);
    const byId = new Map<string, QuestionRow>();
    if (ids.length) {
      const placeholders = ids.map(() => "?").join(",");
      for (const q of db
        .prepare(`SELECT * FROM questions WHERE user_id = ? AND id IN (${placeholders})`)
        .all(userId, ...ids) as QuestionRow[]) {
        byId.set(q.id, q);
      }
    }
    const questions = ids.map((id) => byId.get(id)).filter((q): q is QuestionRow => Boolean(q));
    return { questions, title: `精选练习（${questions.length} 题）`, mode: "custom" };
  }

  if (source.kind === "mistakes") {
    const rows = db
      .prepare(
        `SELECT q.* FROM mistake_entries m JOIN questions q ON q.id = m.question_id
         WHERE m.user_id = ? AND m.mastered = 0
         ORDER BY m.updated_at DESC LIMIT ?`,
      )
      .all(userId, Math.max(limit * 3, 30)) as QuestionRow[];
    const picked = shuffle(rows).slice(0, limit);
    return { questions: picked, title: `错题重做（${picked.length} 题）`, mode: "mistake" };
  }

  if (source.kind === "weak") {
    const kp = (source.knowledgePoint ?? "").trim();
    const stats = collectStats(db, userId);
    const weakNames = kp ? [kp] : stats.weakPoints.slice(0, 3);
    const all = db
      .prepare("SELECT q.* FROM questions q JOIN papers p ON p.id = q.paper_id WHERE q.user_id = ? AND COALESCE(p.hide_in_library, 0) = 0")
      .all(userId) as QuestionRow[];
    const pool = (all.length ? all : (db.prepare("SELECT * FROM questions WHERE user_id = ?").all(userId) as QuestionRow[])).filter(
      (q) => (weakNames.length ? weakNames.some((k) => questionHasKp(q, k)) : true),
    );
    const picked = shuffle(pool).slice(0, limit);
    const label = weakNames[0] || "薄弱知识点";
    return { questions: picked, title: `${label} · 强化练习（${picked.length} 题）`, mode: "weak" };
  }

  if (source.kind === "random") {
    const pool = db
      .prepare("SELECT q.* FROM questions q JOIN papers p ON p.id = q.paper_id WHERE q.user_id = ? AND COALESCE(p.hide_in_library, 0) = 0")
      .all(userId) as QuestionRow[];
    const picked = shuffle(pool).slice(0, limit);
    return { questions: picked, title: `随机抽题（${picked.length} 题）`, mode: "custom" };
  }

  const conditions = ["q.user_id = ?", "COALESCE(p.hide_in_library, 0) = 0"];
  const params: unknown[] = [userId];
  if (source.subject && source.subject !== "all") {
    conditions.push("p.subject = ?");
    params.push(source.subject);
  }
  if (source.types?.length) {
    conditions.push(`q.type IN (${source.types.map(() => "?").join(",")})`);
    params.push(...source.types);
  }
  if (source.onlyWrong) {
    conditions.push(
      "EXISTS (SELECT 1 FROM responses r WHERE r.question_id = q.id AND r.user_id = ? AND r.is_correct = 0 AND COALESCE(r.graded_by, '') NOT IN ('draft', 'pending'))",
    );
    params.push(userId);
  }
  const rows = db
    .prepare(`SELECT q.* FROM questions q JOIN papers p ON p.id = q.paper_id WHERE ${conditions.join(" AND ")}`)
    .all(...params) as QuestionRow[];
  const kps = (source.knowledgePoints ?? []).map((k) => k.trim()).filter(Boolean);
  const filtered = kps.length ? rows.filter((q) => kps.some((k) => questionHasKp(q, k))) : rows;
  const picked = shuffle(filtered).slice(0, limit);
  const scopeLabel = source.subject && source.subject !== "all" ? `${source.subject} · ` : kps.length ? `${kps[0]} · ` : "自由";
  return { questions: picked, title: `${scopeLabel}组卷练习（${picked.length} 题）`, mode: "custom" };
}

export interface CreateOrResumeParams {
  paperId?: string;
  source?: CustomSource;
  examMode?: boolean;
  kp?: string;
  limit?: number;
  questionIds?: string[];
  resumeAttemptId?: string;
  forceNew?: boolean;
  title?: string;
}

export function createOrResumeAttempt(
  db: DB,
  userId: string,
  params: CreateOrResumeParams,
): { status: number; session?: Record<string, unknown>; resumable?: Record<string, unknown>; error?: string } {
  if (params.resumeAttemptId) {
    const existing = getAttemptRow(db, userId, params.resumeAttemptId);
    if (!existing || existing.finished_at != null) return { status: 404, error: "未完成的答题记录不存在" };
    const session = getAttemptSession(db, userId, existing.id);
    if (session) return { status: 200, session: session as unknown as Record<string, unknown> };
    return { status: 500, error: "恢复练习失败" };
  }

  const examMode = Boolean(params.examMode);
  const modeLabel = params.source?.kind ?? (params.kp ? "weak" : params.questionIds?.length ? "custom" : "paper");

  if (!params.forceNew && (params.paperId || params.source || params.kp || params.questionIds?.length)) {
    const active = listActiveAttempts(db, userId, 20);
    const match = active.find((a) => {
      if (Boolean(a.examMode) !== examMode) return false;
      if (params.paperId) return a.paperId === params.paperId && a.mode === "paper" && !params.kp;
      if (params.source?.kind === "mistakes") return a.mode === "mistake";
      if (params.kp?.trim()) return a.mode === "weak" && String(a.title ?? "").endsWith(` · ${params.kp.trim()}`);
      if (params.source?.kind === "weak" && !params.kp) return a.mode === "weak";
      return false;
    });
    if (match) {
      return { status: 200, resumable: { ...match, attemptId: match.id } as Record<string, unknown> };
    }
  }

  let questions: QuestionRow[] = [];
  let title = params.title?.trim() || "";
  let mode = modeLabel;
  let paperId = params.paperId || "";

  if (params.paperId) {
    const paper = db.prepare("SELECT id, title FROM papers WHERE id = ? AND user_id = ?").get(params.paperId, userId) as
      | { id: string; title: string }
      | undefined;
    if (!paper) return { status: 404, error: "试卷不存在" };
    questions = db
      .prepare("SELECT * FROM questions WHERE paper_id = ? AND user_id = ? ORDER BY sort_order")
      .all(params.paperId, userId) as QuestionRow[];
    if (params.questionIds?.length) {
      const wanted = new Set(params.questionIds);
      questions = questions.filter((q) => wanted.has(q.id));
    }
    if (params.kp?.trim()) {
      const kp = params.kp.trim();
      questions = questions.filter((q) => questionHasKp(q, kp));
    }
    if (typeof params.limit === "number" && params.limit > 0) {
      questions = questions.slice(0, Math.min(100, Math.floor(params.limit)));
    }
    if (!title) title = params.kp ? `${paper.title} · ${params.kp}` : paper.title;
    paperId = paper.id;
    mode = params.kp || params.questionIds?.length ? "custom" : "paper";
  } else {
    let spec: CustomSource | null = params.source ?? null;
    if (!spec && params.questionIds?.length) spec = { kind: "questionIds", questionIds: params.questionIds };
    if (!spec && params.kp) spec = { kind: "weak", knowledgePoint: params.kp, limit: params.limit };
    if (!spec) return { status: 400, error: "请指定试卷或组卷来源" };
    const built = buildCustomSourceQuestions(db, userId, spec);
    questions = built.questions;
    if (!title) title = built.title;
    mode = built.mode;
  }

  if (questions.length === 0) {
    return { status: 400, error: "没有符合条件的题目，换个筛选条件试试" };
  }
  // FK requires paper_id NOT NULL; keep all questions' real membership in attempt_questions.
  if (!paperId) paperId = questions[0].paper_id;

  const attemptId = crypto.randomUUID();
  const now = new Date().toISOString();
  const insertLink = db.prepare(
    "INSERT INTO attempt_questions (attempt_id, question_id, user_id, sort_order, created_at) VALUES (?, ?, ?, ?, ?)",
  );
  db.transaction(() => {
    db.prepare("INSERT INTO attempts (id, user_id, paper_id, mode, started_at, title, exam_mode) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      attemptId,
      userId,
      paperId,
      mode,
      now,
      title.slice(0, 120),
      examMode ? 1 : 0,
    );
    questions.forEach((q, idx) => insertLink.run(attemptId, q.id, userId, idx, now));
  })();

  const session = getAttemptSession(db, userId, attemptId);
  return { status: 200, session: session as unknown as Record<string, unknown> };
}

function loadResponseRow(db: DB, attemptId: string, questionId: string): ResponseRow | undefined {
  return db
    .prepare("SELECT * FROM responses WHERE attempt_id = ? AND question_id = ?")
    .get(attemptId, questionId) as ResponseRow | undefined;
}

function upsertResponse(
  db: DB,
  attemptId: string,
  questionId: string,
  userId: string,
  fields: {
    answerJson: string;
    confidence: string | null;
    timeMs: number | null;
    isCorrect: number | null;
    selfGrade: string | null;
    errorCause: string | null;
    aiFeedback: string | null;
    gradedBy: string;
    scoreEarned?: number | null;
    scoreMax?: number | null;
  },
): string {
  const existing = loadResponseRow(db, attemptId, questionId);
  const now = new Date().toISOString();
  const scoreEarned = fields.scoreEarned ?? null;
  const scoreMax = fields.scoreMax ?? null;
  if (existing) {
    db.prepare(
      `UPDATE responses SET answer_json = ?, confidence = ?, time_ms = ?, is_correct = ?, self_grade = ?, error_cause = ?, ai_feedback = ?, graded_by = ?, score_earned = ?, score_max = ?, updated_at = ? WHERE id = ?`,
    ).run(
      fields.answerJson,
      fields.confidence,
      fields.timeMs,
      fields.isCorrect,
      fields.selfGrade,
      fields.errorCause,
      fields.aiFeedback,
      fields.gradedBy,
      scoreEarned,
      scoreMax,
      now,
      existing.id,
    );
    return existing.id;
  }
  const id = crypto.randomUUID();
  db.prepare(
    `INSERT INTO responses (id, attempt_id, question_id, user_id, answer_json, confidence, time_ms, is_correct, self_grade, error_cause, ai_feedback, graded_by, score_earned, score_max, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    attemptId,
    questionId,
    userId,
    fields.answerJson,
    fields.confidence,
    fields.timeMs,
    fields.isCorrect,
    fields.selfGrade,
    fields.errorCause,
    fields.aiFeedback,
    fields.gradedBy,
    scoreEarned,
    scoreMax,
    now,
    now,
  );
  return id;
}

export function saveDraftResponse(
  db: DB,
  userId: string,
  attemptId: string,
  questionId: string,
  body: SubmitAnswerBody,
): SubmitAnswerResult {
  const attempt = getAttemptRow(db, userId, attemptId);
  if (!attempt) return { status: 404, body: { error: "答题记录不存在" } };
  if (attempt.finished_at != null) return { status: 409, body: { error: "本次练习已交卷，不能再修改答案" } };
  const q = isAttemptMember(db, attempt, questionId);
  if (!q) return { status: 404, body: { error: "题目不属于本次练习" } };
  const existing = loadResponseRow(db, attemptId, questionId);
  if (existing && existing.graded_by && !["draft", "pending"].includes(existing.graded_by)) {
    return { status: 200, body: { saved: true, draft: false, gradedBy: existing.graded_by, isCorrect: existing.is_correct } };
  }
  const normalized = normalizeAnswerForGrading(q.type, body.answer);
  upsertResponse(db, attemptId, questionId, userId, {
    answerJson: JSON.stringify(normalized ?? null),
    confidence: body.confidence ?? existing?.confidence ?? null,
    timeMs: body.timeMs ?? existing?.time_ms ?? null,
    isCorrect: null,
    selfGrade: null,
    errorCause: existing?.error_cause ?? null,
    aiFeedback: null,
    gradedBy: "draft",
  });
  return {
    status: 200,
    body: {
      saved: true,
      draft: true,
      answered: !isAnswerEmpty(q.type, normalized),
      isCorrect: null,
      needsSelfGrade: false,
      gradedBy: "draft",
    },
  };
}

async function gradeWithAgent(
  db: DB,
  agents: AgentManager | null | undefined,
  userId: string,
  q: QuestionRow,
  normalized: unknown,
  official: unknown,
): Promise<AgentGradeResult> {
  if (!agents) throw new Error("AI 判分服务不可用");
  const full = serializeQuestionForClient(q);
  const settings = getAgentSettings(db);
  const hasInkImage = isInkAnswer(normalized) && normalized.strokes.some((s) => s.points.length > 0);
  const prompt = aiGradePrompt({
    type: q.type as "fill" | "essay",
    number: full.number,
    stem: full.stem,
    material: full.material,
    options: full.options as { key: string; text: string }[],
    officialAnswer: official,
    explanation: q.explanation,
    answerStatus: q.answer_status,
    studentAnswer: normalized,
    hasInkImage,
  });
  let attachments: unknown[] | undefined;
  let workspaceFiles: { relativePath: string; sourcePath: string }[] | undefined;
  if (hasInkImage && isInkAnswer(normalized)) {
    const img = renderInkAnswerPng(normalized);
    attachments = [
      {
        id: `att_${img.sha256.slice(0, 16)}`,
        kind: "image",
        mime: "image/png",
        name: "handwriting.png",
        path: img.relativePath,
        sha256: img.sha256,
        bytes: img.png.length,
        width: img.width,
        height: img.height,
      },
    ];
    workspaceFiles = [{ relativePath: img.relativePath, sourcePath: img.filePath }];
  }
  const model = hasInkImage ? settings.visionModel || settings.textModel || undefined : settings.textModel || undefined;
  const result = await agents.run(userId, prompt, {
    schema: AI_GRADE_SCHEMA,
    model,
    attachments,
    workspaceFiles,
    sessionKey: `grade:${q.id}`,
  });
  const raw = result.structured ?? extractJsonFromText(result.text);
  const payload = (raw ?? null) as Partial<AgentGradeResult> | null;
  const verdict = payload && typeof payload.verdict === "string" ? payload.verdict : "";
  if (!["correct", "partial", "wrong"].includes(verdict)) {
    throw new Error("评估结果格式不正确");
  }
  return {
    verdict: verdict as AgentVerdict,
    feedback: typeof payload?.feedback === "string" ? payload.feedback.trim() : "",
  };
}

export interface CompositionGradeResult {
  score: number;
  band: string;
  feedback: string;
}

/**
 * Ask Blora for a 0..maxScore composition score (考场作文按卷面满分给分),
 * rather than a correct/wrong verdict meant for step-based solving.
 */
async function gradeCompositionWithAgent(
  db: DB,
  agents: AgentManager | null | undefined,
  userId: string,
  q: QuestionRow,
  spec: CompositionSpec,
  normalized: unknown,
): Promise<CompositionGradeResult> {
  if (!agents) throw new Error("AI 判分服务不可用");
  const settings = getAgentSettings(db);
  const full = serializeQuestionForClient(q);
  const hasInkImage = isInkAnswer(normalized) && normalized.strokes.some((s) => s.points.length > 0);
  const answerText = isInkAnswer(normalized)
    ? (normalized.text ?? "")
    : typeof normalized === "string" ? normalized : "";
  const wordCount = spec.wordUnit === "词"
    ? (answerText.trim() ? answerText.trim().split(/\s+/).filter(Boolean).length : 0)
    : answerText.replace(/\s+/g, "").length;
  const prompt = essayGradePrompt({
    number: full.number,
    stem: full.stem,
    material: full.material,
    maxScore: spec.maxScore,
    wordCount,
    wordUnit: spec.wordUnit,
    targetWordCount: spec.targetWordCount,
    label: spec.label,
    studentAnswer: normalized,
    hasInkImage,
  });
  let attachments: unknown[] | undefined;
  let workspaceFiles: { relativePath: string; sourcePath: string }[] | undefined;
  if (hasInkImage && isInkAnswer(normalized)) {
    const img = renderInkAnswerPng(normalized);
    attachments = [
      {
        id: `att_${img.sha256.slice(0, 16)}`,
        kind: "image",
        mime: "image/png",
        name: "composition.png",
        path: img.relativePath,
        sha256: img.sha256,
        bytes: img.png.length,
        width: img.width,
        height: img.height,
      },
    ];
    workspaceFiles = [{ relativePath: img.relativePath, sourcePath: img.filePath }];
  }
  const model = hasInkImage ? settings.visionModel || settings.textModel || undefined : settings.textModel || undefined;
  const result = await agents.run(userId, prompt, {
    schema: AI_COMPOSITION_GRADE_SCHEMA,
    model,
    attachments,
    workspaceFiles,
    sessionKey: `composition-grade:${q.id}`,
  });
  const raw = result.structured ?? extractJsonFromText(result.text);
  const payload = (raw ?? null) as Partial<CompositionGradeResult> | null;
  const score = clampCompositionScore(payload?.score, spec.maxScore);
  if (score == null) throw new Error("作文评分结果格式不正确");
  return {
    score,
    band: typeof payload?.band === "string" ? payload.band.trim() : "",
    feedback: typeof payload?.feedback === "string" ? payload.feedback.trim() : "",
  };
}

function resolveComposition(q: QuestionRow, subject: string | null | undefined): CompositionSpec | null {
  const kind = examCompositionKind({ type: q.type, stem: q.stem, score: q.score, material: q.material }, subject);
  return kind ? compositionSpec(kind, { type: q.type, stem: q.stem, score: q.score, material: q.material }) : null;
}

/** Grade a single question (used by practice submit, post-exam manual re-grade, and tools). */
export async function gradeQuestion(
  ctx: { db: DB; agents?: AgentManager | null },
  userId: string,
  attemptId: string,
  questionId: string,
  body: SubmitAnswerBody,
): Promise<SubmitAnswerResult> {
  const { db } = ctx;
  const attempt = getAttemptRow(db, userId, attemptId);
  if (!attempt) return { status: 404, body: { error: "答题记录不存在" } };
  const q = isAttemptMember(db, attempt, questionId);
  if (!q) return { status: 404, body: { error: "题目不属于本次练习" } };

  const normalized = normalizeAnswerForGrading(q.type, body.answer);
  const official = safeParse<unknown>(q.answer_json, null);
  const existing = loadResponseRow(db, attemptId, questionId);
  const paperRow = db
    .prepare("SELECT subject FROM papers WHERE id = ? AND user_id = ?")
    .get(attempt.paper_id, userId) as { subject: string | null } | undefined;
  const composition = resolveComposition(q, paperRow?.subject);

  const answerJson = JSON.stringify(normalized ?? null);
  const manualSelfGrade = typeof body.selfGrade === "string" && body.selfGrade.trim() ? body.selfGrade.trim() : null;
  const manualCompositionScore =
    composition && typeof body.compositionScore === "number" && Number.isFinite(body.compositionScore)
      ? Math.max(0, Math.min(composition.maxScore, Math.round(body.compositionScore * 2) / 2))
      : null;

  let grade: GradeResult;
  let selfGrade: string | null = manualSelfGrade;
  let aiFeedback: string | null = existing?.ai_feedback ?? null;
  let gradedBy = "rule";
  let gradingError: string | null = null;
  let scoreEarned: number | null = null;
  let scoreMax: number | null = null;

  if (composition) {
    scoreMax = composition.maxScore;
    const answered = !isAnswerEmpty(q.type, normalized);
    if (manualCompositionScore != null) {
      scoreEarned = manualCompositionScore;
      const v = compositionVerdictFromScore(scoreEarned, composition.maxScore);
      grade = { isCorrect: v.isCorrect, needsSelfGrade: false };
      selfGrade = v.verdict;
      gradedBy = "self";
    } else if (manualSelfGrade) {
      const ratio = manualSelfGrade === "correct" ? 1 : manualSelfGrade === "partial" ? 0.6 : 0;
      scoreEarned = Math.round(composition.maxScore * ratio * 2) / 2;
      const v = compositionVerdictFromScore(scoreEarned, composition.maxScore);
      grade = { isCorrect: v.isCorrect, needsSelfGrade: false };
      selfGrade = manualSelfGrade;
      gradedBy = "self";
    } else if (!answered) {
      scoreEarned = 0;
      grade = { isCorrect: 0, needsSelfGrade: false };
      selfGrade = "wrong";
      gradedBy = "self";
    } else {
      const reuseExisting =
        existing &&
        existing.answer_json === answerJson &&
        existing.graded_by &&
        !["none", "draft", "pending"].includes(existing.graded_by) &&
        typeof existing.score_earned === "number";
      if (reuseExisting) {
        scoreEarned = existing.score_earned ?? 0;
        grade = { isCorrect: existing.is_correct, needsSelfGrade: false };
        selfGrade = existing.self_grade;
        aiFeedback = existing.ai_feedback;
        gradedBy = existing.graded_by!;
      } else {
        try {
          const ai = await gradeCompositionWithAgent(db, ctx.agents, userId, q, composition, normalized);
          scoreEarned = ai.score;
          const v = compositionVerdictFromScore(ai.score, composition.maxScore);
          grade = { isCorrect: v.isCorrect, needsSelfGrade: false };
          selfGrade = v.verdict;
          aiFeedback = [ai.band ? `【${ai.band}】` : "", ai.feedback].filter(Boolean).join(" ").trim() || null;
          gradedBy = "ai";
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.error("[grading]", message);
          gradingError = `Blora 作文评分失败：${message}`;
          selfGrade = null;
          aiFeedback = null;
          scoreEarned = null;
          grade = { isCorrect: null, needsSelfGrade: true };
          gradedBy = "none";
        }
      }
    }
  } else if (manualSelfGrade) {
    grade = applySelfGrade(manualSelfGrade);
    gradedBy = "self";
  } else if (AGENT_GRADED_TYPES.has(q.type)) {
    const reuseExisting =
      existing &&
      existing.answer_json === answerJson &&
      existing.graded_by &&
      !["none", "draft", "pending"].includes(existing.graded_by);
    if (reuseExisting) {
      grade = { isCorrect: existing.is_correct, needsSelfGrade: existing.is_correct == null };
      selfGrade = existing.self_grade;
      aiFeedback = existing.ai_feedback;
      gradedBy = existing.graded_by!;
    } else {
      try {
        const ai = await gradeWithAgent(db, ctx.agents, userId, q, normalized, official);
        grade = verdictToGrade(ai.verdict);
        selfGrade = ai.verdict;
        aiFeedback = ai.feedback || null;
        gradedBy = "ai";
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error("[grading]", message);
        gradingError = `Blora 评估失败：${message}`;
        selfGrade = null;
        aiFeedback = null;
        if (isInkAnswer(normalized)) {
          // Handwriting cannot be matched by string rules; fall back to self-grading
          // (unless keyboard-only text is present on a fill question).
          if (!normalized.strokes.length && q.type === "fill" && normalized.text?.trim()) {
            grade = gradeResponse("fill", normalized.text, official, null);
            gradedBy = "rule";
          } else {
            grade = { isCorrect: null, needsSelfGrade: true };
            gradedBy = "none";
          }
        } else if (q.type === "fill") {
          grade = gradeResponse("fill", normalized, official, null);
          gradedBy = "rule";
        } else {
          grade = { isCorrect: null, needsSelfGrade: true };
          gradedBy = "none";
        }
      }
    }
  } else {
    grade = gradeResponse(q.type, normalized, official, null);
    gradedBy = "rule";
  }

  const confidence = body.confidence !== undefined ? body.confidence : (existing?.confidence ?? null);
  const timeMs = body.timeMs ?? existing?.time_ms ?? null;
  const errorCause = body.errorCause !== undefined ? body.errorCause : (existing?.error_cause ?? null);
  upsertResponse(db, attemptId, questionId, userId, {
    answerJson,
    confidence: confidence ?? null,
    timeMs,
    isCorrect: grade.isCorrect,
    selfGrade,
    errorCause,
    aiFeedback,
    gradedBy,
    scoreEarned,
    scoreMax,
  });
  // Exam compositions are scored against the paper's full score and kept out of
  // the generic wrong-question review drill (they have the essay review flow).
  if (!composition) {
    scheduleReviewOnSubmit(db, userId, q.id, grade.isCorrect, confidence ?? null);
    const gradedAttemptChanged =
      (grade.isCorrect === 0 || grade.isCorrect === 1) &&
      (!existing || existing.is_correct !== grade.isCorrect || existing.answer_json !== answerJson);
    if (gradedAttemptChanged) onMistakeAttempt(userId, q.id, grade.isCorrect);
  }

  return {
    status: 200,
    body: {
      isCorrect: grade.isCorrect,
      needsSelfGrade: grade.needsSelfGrade,
      selfGrade,
      aiFeedback,
      errorCause,
      confidence: confidence ?? null,
      gradedBy,
      gradingError,
      scoreEarned,
      scoreMax,
      ...(composition ? { composition: { label: composition.label, maxScore: composition.maxScore, targetWordCount: composition.targetWordCount, wordUnit: composition.wordUnit } } : {}),
      officialAnswer: official,
      explanation: q.explanation,
      answerStatus: q.answer_status,
      pastStudentAnswer: q.student_answer ?? null,
      normalizedAnswer: normalized,
    },
  };
}

/**
 * Backwards-compatible submit entry point (HTTP route + submit_answer tool).
 * During an unfinished exam it saves a draft instead of grading, unless forceGrade is set.
 */
export async function submitResponse(
  ctx: { db: DB; agents?: AgentManager | null },
  userId: string,
  attemptId: string,
  questionId: string,
  body: SubmitAnswerBody,
): Promise<SubmitAnswerResult> {
  const attempt = getAttemptRow(ctx.db, userId, attemptId);
  if (!attempt) return { status: 404, body: { error: "答题记录不存在" } };
  if (Number(attempt.exam_mode ?? 0) === 1 && attempt.finished_at == null && !body.forceGrade) {
    return saveDraftResponse(ctx.db, userId, attemptId, questionId, body);
  }
  return gradeQuestion(ctx, userId, attemptId, questionId, body);
}

/**
 * Finish / submit an attempt:
 * - Grades objective questions synchronously (immediate feedback).
 * - Marks subjective answered questions `pending` and grades them with Blora in the background (pool of 3).
 * - Unanswered fill falls back to rule; unanswered essay becomes 0 and can be self-graded later.
 */
export async function submitAttempt(
  ctx: { db: DB; agents?: AgentManager | null },
  userId: string,
  attemptId: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const { db } = ctx;
  const attempt = getAttemptRow(db, userId, attemptId);
  if (!attempt) return { status: 404, body: { error: "答题记录不存在" } };
  const questions = listAttemptQuestions(db, attempt);

  const subjectiveQueue: string[] = [];
  const now = new Date().toISOString();
  const paperRow = db
    .prepare("SELECT subject FROM papers WHERE id = ? AND user_id = ?")
    .get(attempt.paper_id, userId) as { subject: string | null } | undefined;
  const compositionOf = (q: QuestionRow) => resolveComposition(q, paperRow?.subject);

  for (const q of questions) {
    const existing = loadResponseRow(db, attemptId, q.id);
    if (existing?.graded_by && !["draft", "pending"].includes(existing.graded_by)) continue;

    const normalized = normalizeAnswerForGrading(q.type, existing ? safeParse<unknown>(existing.answer_json, null) : null);
    const official = safeParse<unknown>(q.answer_json, null);
    const confidence = existing?.confidence ?? null;
    const timeMs = existing?.time_ms ?? null;
    const errorCause = existing?.error_cause ?? null;
    const answered = !isAnswerEmpty(q.type, normalized);
    const answerJson = JSON.stringify(normalized ?? null);
    const comp = compositionOf(q);

    if (comp) {
      if (!answered) {
        // Blank composition: record 0 / fullScore for the paper total, but do not
        // schedule spaced review or add a large essay to the mistake retry queue.
        upsertResponse(db, attemptId, q.id, userId, {
          answerJson,
          confidence,
          timeMs,
          isCorrect: 0,
          selfGrade: "wrong",
          errorCause,
          aiFeedback: null,
          gradedBy: "self",
          scoreEarned: 0,
          scoreMax: comp.maxScore,
        });
        continue;
      }
      // Answered compositions are queued for Blora's score-based grading below.
      upsertResponse(db, attemptId, q.id, userId, {
        answerJson,
        confidence,
        timeMs,
        isCorrect: null,
        selfGrade: null,
        errorCause,
        aiFeedback: null,
        gradedBy: "pending",
        scoreEarned: null,
        scoreMax: comp.maxScore,
      });
      subjectiveQueue.push(q.id);
      continue;
    }

    if (!answered && q.type === "essay") {
      upsertResponse(db, attemptId, q.id, userId, {
        answerJson,
        confidence,
        timeMs,
        isCorrect: 0,
        selfGrade: "wrong",
        errorCause,
        aiFeedback: null,
        gradedBy: "self",
      });
      scheduleReviewOnSubmit(db, userId, q.id, 0, confidence);
      onMistakeAttempt(userId, q.id, 0);
      continue;
    }

    if (AGENT_GRADED_TYPES.has(q.type) && answered) {
      upsertResponse(db, attemptId, q.id, userId, {
        answerJson,
        confidence,
        timeMs,
        isCorrect: null,
        selfGrade: null,
        errorCause,
        aiFeedback: null,
        gradedBy: "pending",
      });
      subjectiveQueue.push(q.id);
      continue;
    }

    const grade = gradeResponse(q.type, normalized, official, null);
    upsertResponse(db, attemptId, q.id, userId, {
      answerJson,
      confidence,
      timeMs,
      isCorrect: grade.isCorrect,
      selfGrade: null,
      errorCause,
      aiFeedback: null,
      gradedBy: "rule",
    });
    scheduleReviewOnSubmit(db, userId, q.id, grade.isCorrect, confidence);
    onMistakeAttempt(userId, q.id, grade.isCorrect);
  }

  if (attempt.finished_at == null) {
    db.prepare("UPDATE attempts SET finished_at = ? WHERE id = ?").run(now, attemptId);
  }

  const backgroundGrading = async () => {
    const pool = Array.from({ length: 3 }, async () => {
      while (subjectiveQueue.length > 0) {
        const qid = subjectiveQueue.shift();
        if (!qid) break;
        const row = loadResponseRow(db, attemptId, qid);
        if (!row || row.graded_by !== "pending") continue;
        const studentAnswer = safeParse<unknown>(row.answer_json, null);
        await gradeQuestion(ctx, userId, attemptId, qid, {
          answer: studentAnswer,
          confidence: row.confidence,
          timeMs: row.time_ms,
          errorCause: row.error_cause,
        });
      }
    });
    await Promise.all(pool);
  };
  void backgroundGrading().catch((err) => console.error("[grading] background pool failed", err));

  return {
    status: 200,
    body: {
      ok: true,
      finished: true,
      session: getAttemptSession(db, userId, attemptId),
    },
  };
}

/** Legacy entry used by GET /api/papers/:id/practice and the start_practice tool. */
export interface StartAttemptResult {
  status: number;
  body: Record<string, unknown>;
}

export function startAttempt(
  db: DB,
  userId: string,
  paperId: string,
  options: {
    includeAnswers?: boolean;
    limit?: number;
    knowledgePoint?: string;
    questionIds?: string[];
    examMode?: boolean;
    forceNew?: boolean;
  } = {},
): StartAttemptResult {
  const result = createOrResumeAttempt(db, userId, {
    paperId,
    limit: options.limit,
    kp: options.knowledgePoint,
    questionIds: options.questionIds,
    examMode: options.examMode,
    forceNew: options.forceNew ?? true,
  });
  if (result.status !== 200 || !result.session) {
    return { status: result.status || 400, body: { error: result.error || "无法开始练习" } };
  }
  const session = result.session as unknown as {
    attemptId: string;
    paper: { id: string; title: string; subject: string | null; status: string } | null;
    questions: Array<Record<string, unknown>>;
  };
  return {
    status: 200,
    body: {
      attemptId: session.attemptId,
      paper: session.paper,
      questions: options.includeAnswers
        ? session.questions
        : session.questions.map((q) => ({ ...q, answer: undefined, explanation: null, answerStatus: undefined })),
    },
  };
}

/** Aggregate payload for the learning hub landing page. */
export function buildPracticeHub(db: DB, userId: string) {
  const stats = collectStats(db, userId);
  const dueReviews = dueCount(db, userId);
  const unmasteredMistakes = (
    db.prepare("SELECT COUNT(*) AS n FROM mistake_entries WHERE user_id = ? AND mastered = 0").get(userId) as { n: number }
  ).n;

  const papers = db
    .prepare("SELECT id, title, subject, status, parse_status, exam_duration_min, updated_at FROM papers WHERE user_id = ? AND COALESCE(hide_in_library, 0) = 0 ORDER BY updated_at DESC")
    .all(userId) as Array<{
    id: string;
    title: string;
    subject: string | null;
    status: string;
    parse_status: string;
    exam_duration_min?: number | null;
    updated_at: string;
  }>;

  const qCountStmt = db.prepare("SELECT COUNT(*) AS n FROM questions WHERE paper_id = ?");
  const attemptsStmt = db.prepare("SELECT COUNT(*) AS n FROM attempts WHERE paper_id = ? AND user_id = ? AND finished_at IS NOT NULL");
  const lastAttemptStmt = db.prepare(
    "SELECT id FROM attempts WHERE paper_id = ? AND user_id = ? AND finished_at IS NOT NULL ORDER BY started_at DESC LIMIT 1",
  );
  const lastAccStmt = db.prepare(
    "SELECT COUNT(*) AS total, SUM(CASE WHEN is_correct = 1 THEN 1 ELSE 0 END) AS correct FROM responses WHERE attempt_id = ? AND COALESCE(graded_by, '') NOT IN ('draft', 'pending')",
  );
  const activeStmt = db.prepare(
    "SELECT id, exam_mode FROM attempts WHERE paper_id = ? AND user_id = ? AND finished_at IS NULL ORDER BY COALESCE(last_active_at, started_at) DESC LIMIT 1",
  );

  const paperCards = papers.map((p) => {
    const questionCount = (qCountStmt.get(p.id) as { n: number }).n;
    const attemptsCount = (attemptsStmt.get(p.id, userId) as { n: number }).n;
    const lastAttempt = lastAttemptStmt.get(p.id, userId) as { id: string } | undefined;
    let lastAccuracy: number | null = null;
    if (lastAttempt) {
      const row = lastAccStmt.get(lastAttempt.id) as { total: number; correct: number | null };
      if (row.total > 0) lastAccuracy = Math.round(((row.correct ?? 0) / row.total) * 100);
    }
    const active = activeStmt.get(p.id, userId) as { id: string; exam_mode?: number } | undefined;
    return {
      id: p.id,
      title: p.title,
      subject: p.subject,
      status: p.status,
      parseStatus: p.parse_status,
      examDurationMin: p.exam_duration_min ?? null,
      updatedAt: p.updated_at,
      questionCount,
      attemptsCount,
      lastAccuracy,
      activeAttemptId: active?.id ?? null,
      activeAttemptExamMode: active ? Number(active.exam_mode ?? 0) === 1 : null,
    };
  });

  const today = new Date().toISOString().slice(0, 10);
  return {
    dueReviews,
    unmasteredMistakes,
    weakPoints: stats.weakPoints,
    knowledgePoints: stats.knowledgePoints.slice(0, 24).map((k) => ({ name: k.name, mastery: k.mastery, attempts: k.attempts })),
    stats: { totalQuestions: stats.totalQuestions, ...stats.totals },
    activeAttempts: listActiveAttempts(db, userId, 6),
    plan: loadLatestPlan(db, userId, today),
    papers: paperCards,
  };
}
