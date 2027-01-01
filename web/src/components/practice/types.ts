export interface OptionItem {
  key: string;
  text: string;
}

export interface CompositionInfo {
  kind: "chinese" | "english_practical" | "english_continuation";
  label: string;
  maxScore: number;
  targetWordCount: number;
  wordUnit: "字" | "词";
  targetTimeSec: number;
}

export interface Question {
  id: string;
  paperId?: string;
  number: string | null;
  type: string;
  stem: string;
  material: string | null;
  materialGroup?: string | null;
  options: OptionItem[];
  figures?: Array<{ label?: string; bbox: number[]; sourceUrl: string }>;
  knowledgePoints: string[];
  difficulty: number | null;
  score?: number | null;
  suggestedTimeSec?: number | null;
  composition?: CompositionInfo | null;
}

export interface SessionResponse {
  answer: unknown;
  confidence: string | null;
  timeMs?: number | null;
  isCorrect: number | null;
  selfGrade: string | null;
  aiFeedback: string | null;
  gradingError?: string | null;
  errorCause: string | null;
  gradedBy: string;
  answered: boolean;
  draft?: boolean;
  officialAnswer?: unknown;
  pastStudentAnswer?: string | null;
  explanation?: string | null;
  answerStatus?: string | null;
  scoreEarned?: number | null;
  scoreMax?: number | null;
}

export interface AttemptSession {
  attemptId: string;
  mode: string;
  examMode: boolean;
  finished: boolean;
  title: string;
  paper: { id: string; title: string; subject: string | null; status: string } | null;
  examDurationMin?: number | null;
  examDurationSec?: number | null;
  examDurationSource?: string | null;
  plannedBudgetSec?: number | null;
  startedAt: string;
  finishedAt: string | null;
  elapsedSec: number;
  lastQuestionIndex?: number | null;
  lastQuestionId?: string | null;
  questions: Question[];
  responses: Record<string, SessionResponse>;
  scoreTotals?: { max: number; earned: number } | null;
}

export const TYPE_LABEL: Record<string, string> = {
  single: "单选",
  multiple: "多选",
  judge: "判断",
  fill: "填空",
  essay: "解答",
};

export interface InkStroke {
  color: string;
  width: number;
  points: Array<[number, number]>;
}

export interface InkAnswer {
  format: "ink";
  version: 1;
  baseWidth: number;
  height: number;
  strokes: InkStroke[];
  text?: string;
}

export function isInkAnswer(a: unknown): a is InkAnswer {
  return Boolean(a && typeof a === "object" && (a as { format?: unknown }).format === "ink" && Array.isArray((a as { strokes?: unknown }).strokes));
}

export function answerText(a: unknown): string {
  if (isInkAnswer(a)) {
    const hasStrokes = a.strokes.some((s) => s.points?.length);
    const text = typeof a.text === "string" ? a.text.trim() : "";
    if (hasStrokes && text) return `手写笔迹作答（补充：${text}）`;
    if (hasStrokes) return "手写笔迹作答";
    return text;
  }
  if (a == null || a === "") return "";
  if (Array.isArray(a)) return a.map(String).join(", ");
  if (typeof a === "boolean") return a ? "正确" : "错误";
  return String(a);
}

export function formatElapsed(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/** Human-friendly duration like “2 分钟” / “1 分 30 秒” / “45 秒”. */
export function formatDurationText(sec: number): string {
  const safe = Math.max(0, Math.round(sec));
  if (safe < 60) return `${safe} 秒`;
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return s === 0 ? `${m} 分钟` : `${m} 分 ${s} 秒`;
}

/** Short label for chips / answer sheet cells, e.g. “3分”, “1.5分”, “45秒”. */
export function formatShortDuration(sec: number): string {
  const safe = Math.max(0, Math.round(sec));
  if (safe % 60 === 0) return `${safe / 60}分`;
  if (safe < 60) return `${safe}秒`;
  const minutes = Math.round((safe / 60) * 10) / 10;
  return `${minutes}分`;
}

export function isUnansweredValue(ans: unknown): boolean {
  if (isInkAnswer(ans)) {
    const hasStrokes = ans.strokes.some((s) => Array.isArray(s.points) && s.points.length > 0);
    return !hasStrokes && !(typeof ans.text === "string" && ans.text.trim().length > 0);
  }
  if (ans == null) return true;
  if (typeof ans === "string") return ans.trim() === "";
  if (Array.isArray(ans)) return ans.length === 0;
  return false;
}
