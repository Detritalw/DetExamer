export interface OptionItem {
  key: string;
  text: string;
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
  knowledgePoints: string[];
  difficulty: number | null;
  score?: number | null;
}

export interface SessionResponse {
  answer: unknown;
  confidence: string | null;
  isCorrect: number | null;
  selfGrade: string | null;
  aiFeedback: string | null;
  gradingError?: string | null;
  errorCause: string | null;
  gradedBy: string;
  answered: boolean;
  draft?: boolean;
  officialAnswer?: unknown;
  explanation?: string | null;
  answerStatus?: string | null;
}

export interface AttemptSession {
  attemptId: string;
  mode: string;
  examMode: boolean;
  finished: boolean;
  title: string;
  paper: { id: string; title: string; subject: string | null; status: string } | null;
  startedAt: string;
  finishedAt: string | null;
  elapsedSec: number;
  lastQuestionIndex?: number | null;
  lastQuestionId?: string | null;
  questions: Question[];
  responses: Record<string, SessionResponse>;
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
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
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
