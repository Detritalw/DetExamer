import { isInkAnswer, normalizeInkAnswer } from "./ink-answer.js";

export function normalizeAnswerForGrading(type: string, raw: unknown): unknown {
  if (raw == null) return null;
  if (isInkAnswer(raw)) return normalizeInkAnswer(raw);
  if (type === "single" || type === "multiple") {
    if (Array.isArray(raw)) return raw.map((x) => String(x).trim().toUpperCase()).filter(Boolean).sort();
    if (typeof raw === "string") {
      return raw
        .split(/[,，\s]+/)
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean)
        .sort();
    }
    return [];
  }
  if (type === "judge") {
    if (typeof raw === "boolean") return raw;
    if (typeof raw === "string") {
      if (/^(true|对|正确|t|1)$/i.test(raw.trim())) return true;
      if (/^(false|错|错误|f|0)$/i.test(raw.trim())) return false;
    }
    return null;
  }
  if (type === "fill") {
    if (Array.isArray(raw)) return raw.map((x) => String(x).trim());
    if (typeof raw === "string") return raw.split(/[|｜]/).map((s) => s.trim());
    return [];
  }
  return typeof raw === "string" ? raw.trim() : raw;
}

export interface GradeResult {
  isCorrect: number | null;
  needsSelfGrade: boolean;
}

function eqText(a: string, b: string): boolean {
  const norm = (s: string) => s.replace(/\s+/g, "").replace(/[。．.，,；;]/g, "").toLowerCase();
  return norm(a) === norm(b);
}

function normalizeOfficial(type: string, official: unknown): unknown {
  if (type === "single" || type === "multiple") {
    if (Array.isArray(official)) return official.map((x) => String(x).trim().toUpperCase()).sort();
    if (typeof official === "string") return official.toUpperCase().replace(/[^A-Z]/g, "").split("").sort();
    return null;
  }
  if (type === "fill") {
    if (Array.isArray(official)) return official.map((x) => String(x).trim());
    if (typeof official === "string") return [official.trim()];
    return null;
  }
  if (type === "judge") return typeof official === "boolean" ? official : null;
  return official;
}

export const AGENT_GRADED_TYPES = new Set(["fill", "essay"]);

export type AgentVerdict = "correct" | "partial" | "wrong";

export interface AgentGradeResult {
  verdict: AgentVerdict;
  feedback: string;
}

export interface AgentGradeInput {
  type: "fill" | "essay";
  number: string | null;
  stem: string;
  material?: string | null;
  options: { key: string; text: string }[];
  officialAnswer: unknown;
  explanation: string | null;
  answerStatus: string | null;
  studentAnswer: unknown;
  hasInkImage?: boolean;
}

export const AI_GRADE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "feedback"],
  properties: {
    verdict: { type: "string", enum: ["correct", "partial", "wrong"] },
    feedback: { type: "string" },
  },
};

function formatAnswerForPrompt(answer: unknown): string {
  if (isInkAnswer(answer)) {
    const hasStrokes = answer.strokes.some((s) => s.points.length > 0);
    const text = typeof answer.text === "string" ? answer.text.trim() : "";
    if (hasStrokes && text) return `（手写笔迹作答，见所附图片；另有键盘补充文字：${text}）`;
    if (hasStrokes) return "（手写笔迹作答，见所附图片）";
    if (text) return text;
    return "（未作答）";
  }
  if (answer == null || answer === "") return "（未作答）";
  if (typeof answer === "string") return answer;
  if (Array.isArray(answer)) {
    if (answer.length === 0) return "（未作答）";
    return answer.map((a, i) => `空${i + 1}：${String(a)}`).join("；");
  }
  if (typeof answer === "boolean") return answer ? "正确" : "错误";
  return JSON.stringify(answer);
}

export function aiGradePrompt(input: AgentGradeInput): string {
  const lines: string[] = [];
  lines.push("你是一名严谨、公正的阅卷老师（Blora）。请根据题目、参考答案和评分标准评估学生的作答。");
  lines.push("");
  lines.push(`题目类型：${input.type === "fill" ? "填空" : "解答"}`);
  if (input.number) lines.push(`题号：${input.number}`);
  if (input.material) lines.push(`材料（与题目共用，批改时必须结合材料内容）：\n${input.material}`);
  lines.push(`题干：\n${input.stem}`);
  if (input.options.length > 0) {
    lines.push(`选项：\n${input.options.map((o) => `${o.key}. ${o.text}`).join("\n")}`);
  }
  if (input.officialAnswer == null) {
    lines.push("参考答案：（未提供，请先自行完整求解再评估学生作答）");
  } else {
    lines.push(`参考答案：${formatAnswerForPrompt(input.officialAnswer)}`);
  }
  if (input.explanation) lines.push(`官方解析：\n${input.explanation}`);
  if (input.answerStatus && input.answerStatus !== "confirmed") {
    lines.push(`注意：参考答案来源为「${input.answerStatus}」，可能不完全可靠；如果学生的解法与参考答案不一致但数学上正确，应判为正确。`);
  }
  lines.push(`学生作答：${formatAnswerForPrompt(input.studentAnswer)}`);
  lines.push("");
  if (input.hasInkImage) {
    lines.push("手写作答说明（重要）：");
    lines.push("- 学生的作答以手写字迹写在本次消息附带的作答图片中，请仔细辨认图片中的文字、数字、字母、公式、分式、符号与解题步骤。");
    lines.push("- 填空题若图片中有按顺序书写的多个空答案，请结合题目空格顺序与参考答案逐空对照；若同时提供了键盘补充文字，需与手写内容一并参考。");
    lines.push("- 个别字迹或符号确实难以辨认时，在 feedback 中明确指出哪一处辨认不确定，不要因为局部看不清就当作完全未作答。");
    lines.push("");
  }
  lines.push("评分标准：");
  if (input.type === "fill") {
    lines.push("- 逐个空与参考答案比较，语义等价即可（等价分数/小数、可省略的单位、同义表述等都算对）。");
    lines.push("- 全部空正确 → correct；只有部分空正确 → partial；全部错误或未作答 → wrong。");
  } else {
    lines.push("- 按解题思路与关键步骤判断：思路、关键步骤和最终结果都正确 → correct。");
    lines.push("- 思路正确但关键步骤有遗漏、最终结果有误或只完成了一部分 → partial。");
    lines.push("- 思路或关键步骤错误、答非所问、几乎未作答 → wrong。");
  }
  lines.push("- 忽略格式、标点、空格和书写顺序的差异，不要因为表达风格扣分。");
  lines.push("- feedback 用中文简明说明判断依据（1-4 句），指出正确之处以及错误或缺失之处。");
  lines.push("");
  lines.push('只输出符合给定 JSON Schema 的结构（形如 {"verdict":"correct|partial|wrong","feedback":"..."}）。如果可用工具里有 structured_output，请调用它提交；否则直接输出这个 JSON 对象，不要输出其他内容。');
  return lines.join("\n");
}

export function applySelfGrade(selfGrade: string | null): GradeResult {
  if (selfGrade === "correct") return { isCorrect: 1, needsSelfGrade: false };
  if (selfGrade === "partial") return { isCorrect: 0, needsSelfGrade: false };
  if (selfGrade === "wrong") return { isCorrect: 0, needsSelfGrade: false };
  return { isCorrect: null, needsSelfGrade: true };
}

export function verdictToGrade(verdict: AgentVerdict): GradeResult {
  return { isCorrect: verdict === "correct" ? 1 : 0, needsSelfGrade: false };
}

export function gradeResponse(
  type: string,
  normalized: unknown,
  officialRaw: unknown,
  selfGrade: string | null,
): GradeResult {
  if (type === "essay") {
    // Subjective: use self grade if provided (correct | partial | wrong), else null and ask for self grading.
    return applySelfGrade(selfGrade);
  }
  if (type === "fill" && selfGrade) {
    return applySelfGrade(selfGrade);
  }
  const official = normalizeOfficial(type, officialRaw);
  if (official == null || (Array.isArray(official) && official.length === 0)) {
    return { isCorrect: null, needsSelfGrade: true };
  }
  if (type === "single" || type === "multiple") {
    const a = (normalized as string[]) ?? [];
    const b = official as string[];
    return { isCorrect: JSON.stringify(a) === JSON.stringify(b) ? 1 : 0, needsSelfGrade: false };
  }
  if (type === "judge") {
    return { isCorrect: normalized === official ? 1 : 0, needsSelfGrade: false };
  }
  if (type === "fill") {
    const a = (normalized as string[]) ?? [];
    const b = official as string[];
    if (a.length !== b.length) return { isCorrect: 0, needsSelfGrade: false };
    const ok = a.every((v, i) => eqText(v, b[i]));
    return { isCorrect: ok ? 1 : 0, needsSelfGrade: false };
  }
  return { isCorrect: null, needsSelfGrade: true };
}
