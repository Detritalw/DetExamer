/**
 * Exam time planning: derive the paper's exam duration and allocate a strict
 * per-question time budget whose sum equals the exam duration exactly.
 *
 * Pure functions live here so they can be unit-tested without an LLM. The
 * Blora planning pass (see `import.ts`) feeds model-suggested times into
 * `normalizeTimePlan`, which guarantees the strict total invariant even if the
 * model returns imprecise numbers.
 */
import { compositionSpec, examCompositionKind } from "./composition.js";

/** Standard Gaokao subject durations (minutes), including legacy 文综/理综. */
export const GAOKAO_SUBJECT_MINUTES: Record<string, number> = {
  语文: 150,
  数学: 120,
  英语: 120,
  外语: 120,
  物理: 75,
  历史: 75,
  化学: 75,
  生物: 75,
  生物学: 75,
  政治: 75,
  思想政治: 75,
  地理: 75,
  文综: 150,
  理综: 150,
};

export const GAOKAO_DURATION_GUIDE = [
  "语文 150 分钟",
  "数学 120 分钟",
  "英语/外语 120 分钟",
  "物理 75 分钟",
  "历史 75 分钟",
  "化学 75 分钟",
  "生物/生物学 75 分钟",
  "政治/思想政治 75 分钟",
  "地理 75 分钟",
  "文综/理综 150 分钟",
].join("、");

const GAOKAO_TITLE_RE = /高考|普通高等学校招生|全国卷|新课标|新高考|全国[ⅠⅡⅢ]卷|(?:全国)?[甲乙]卷/;
const HIGH_SCHOOL_EXAM_RE = /高三|模拟|一模|二模|三模|四模|联考|统考|质检|学业质量|适应性测试/;

export function normalizeSubjectForDuration(subject: string | null | undefined): string | null {
  const s = (subject ?? "").trim();
  if (!s) return null;
  for (const key of Object.keys(GAOKAO_SUBJECT_MINUTES)) {
    if (s === key || s.includes(key)) return key;
  }
  return null;
}

/** Standard Gaokao duration for a subject, or null if the subject is not a known Gaokao subject. */
export function gaokaoStandardDuration(subject: string | null | undefined): number | null {
  const key = normalizeSubjectForDuration(subject);
  return key ? GAOKAO_SUBJECT_MINUTES[key] : null;
}

export function isGaokaoLikeTitle(title: string): boolean {
  return GAOKAO_TITLE_RE.test(title) || HIGH_SCHOOL_EXAM_RE.test(title);
}

/**
 * Extract an explicitly printed exam duration (e.g. “考试时间：120分钟”).
 * Only scans the head and tail of the text to avoid matching reading passages.
 */
export function detectExamDurationFromText(text: string): number | null {
  if (!text) return null;
  const sample = text.length > 8000 ? `${text.slice(0, 5000)}\n${text.slice(-2000)}` : text;
  const re = /(?:考试时间|考试时长|考试用时|答题时间|作答时间|作答时长|答题用时|时间限制|时限|限时|总时长|total\s+time|time\s+allowed)[^\d\n]{0,8}(\d{2,3})\s*(?:分钟|min(?:ute)?s?)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sample))) {
    const value = Number.parseInt(m[1], 10);
    if (Number.isFinite(value) && value >= 10 && value <= 600) return value;
  }
  return null;
}

export interface TimePlanQuestionInput {
  type: string;
  score: number | null;
  difficulty: number | null;
  stem: string;
  material?: string | null;
  materialGroup: string | null;
}

const TYPE_WEIGHT: Record<string, number> = {
  single: 1,
  multiple: 1.45,
  judge: 0.7,
  fill: 1.25,
  essay: 3.2,
};

/**
 * Deterministic fallback weights based on question type, score, difficulty and
 * reading length. Shared material length is split across its material group.
 */
export function heuristicQuestionWeights(questions: TimePlanQuestionInput[], subject?: string | null): number[] {
  const groupSizes = new Map<string, number>();
  for (const q of questions) {
    if (q.materialGroup) groupSizes.set(q.materialGroup, (groupSizes.get(q.materialGroup) ?? 0) + 1);
  }
  const scores = questions.map((q) => q.score).filter((s): s is number => typeof s === "number" && s > 0);
  const avgScore = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;
  return questions.map((q) => {
    const kind = examCompositionKind(q, subject);
    if (kind) {
      // Benchmark weight of a full exam essay relative to a 1-unit question.
      const spec = compositionSpec(kind, q);
      return Math.max(0.1, (spec.targetTimeSec / 150)); // ~200s essay per 1.3min MCQ unit
    }
    const base = TYPE_WEIGHT[q.type] ?? 1;
    let scoreFactor = 1;
    if (avgScore > 0 && typeof q.score === "number" && q.score > 0) {
      scoreFactor = Math.min(2.6, Math.max(0.5, 0.5 + 0.5 * (q.score / avgScore)));
    }
    const difficulty = typeof q.difficulty === "number" ? Math.min(5, Math.max(1, q.difficulty)) : 3;
    const difficultyFactor = 0.85 + 0.07 * difficulty;
    const groupSize = q.materialGroup ? groupSizes.get(q.materialGroup) ?? 1 : 1;
    const materialShare = (q.material?.length ?? 0) / groupSize;
    const readFactor = 1 + Math.min(1.2, ((q.stem?.length ?? 0) + materialShare) / 800 * 0.6);
    return Math.max(0.05, base * scoreFactor * difficultyFactor * readFactor);
  });
}

/**
 * Scale positive weights so integer seconds sum to exactly `totalSec`, while
 * keeping every question at a small positive minimum.
 */
export function normalizeTimePlan(weights: number[], totalSec: number): number[] {
  const n = weights.length;
  if (n === 0) return [];
  const total = Math.max(n, Math.round(totalSec));
  const minSec = Math.min(20, Math.max(1, Math.floor(total / n)));
  const distributable = total - n * minSec;
  const safeWeights = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 1));
  const sumW = safeWeights.reduce((a, b) => a + b, 0);
  const raw = safeWeights.map((w) => (w / sumW) * distributable);
  const floors = raw.map((v) => Math.floor(v));
  let left = total - n * minSec - floors.reduce((a, b) => a + b, 0);
  const order = raw
    .map((v, i) => ({ i, frac: v - Math.floor(v) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (let k = 0; k < left; k += 1) floors[order[k % n].i] += 1;
  return floors.map((v) => v + minSec);
}

/**
 * Fallback exam duration when the paper has no printed/standard duration and
 * the planning model is unavailable. Estimates from question mix, rounded to 5 min.
 */
export function estimateExamDurationMin(questions: TimePlanQuestionInput[], subject: string | null | undefined, title: string): number {
  if (isGaokaoLikeTitle(title)) {
    const standard = gaokaoStandardDuration(subject);
    if (standard) return standard;
  }
  const minutes = questions.reduce((sum, q) => {
    const kind = examCompositionKind(q, subject);
    if (kind) return sum + compositionSpec(kind, q).targetTimeSec / 60;
    if (q.type === "essay") return sum + (q.score && q.score >= 12 ? 12 : 9);
    if (q.type === "fill") return sum + 4;
    if (q.type === "multiple") return sum + 3;
    if (q.type === "judge") return sum + 1.5;
    return sum + (q.materialGroup ? 3 : 2);
  }, 0);
  const rounded = Math.ceil(minutes / 5) * 5;
  return Math.min(180, Math.max(15, rounded));
}
