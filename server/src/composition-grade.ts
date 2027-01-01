import { isInkAnswer } from "./ink-answer.js";

/**
 * Exam composition (考场作文) grading: instead of a three-way “correct/partial/wrong”
 * verdict meant for step-based solving, the model returns a concrete score out of
 * the paper's full score plus a band label and a short comment. The backend maps
 * that score to both `score_earned` (displayed as 卷面得分) and the legacy `is_correct`
 * flag (for stats/mistake filtering).
 */

export interface CompositionGradeInput {
  number: string | null;
  stem: string;
  material?: string | null;
  maxScore: number;
  wordCount: number;
  wordUnit: "字" | "词";
  targetWordCount: number;
  label: string;
  studentAnswer: unknown;
  hasInkImage?: boolean;
}

export const AI_COMPOSITION_GRADE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["score", "band", "feedback"],
  properties: {
    score: { type: "number" },
    band: { type: "string" },
    feedback: { type: "string" },
  },
};

function answerToText(answer: unknown): string {
  if (isInkAnswer(answer)) {
    const text = typeof answer.text === "string" ? answer.text.trim() : "";
    const hasStrokes = answer.strokes.some((s) => s.points.length > 0);
    if (hasStrokes && text) return `${text}\n（另有手写笔迹作答，见附带图片）`;
    if (hasStrokes) return "（手写笔迹作答，见附带图片）";
    if (text) return text;
    return "";
  }
  return typeof answer === "string" ? answer.trim() : answer == null ? "" : JSON.stringify(answer);
}

export function essayGradePrompt(input: CompositionGradeInput): string {
  const lines: string[] = [];
  lines.push(`你是一名经验丰富的高考阅卷教师。请对下面这篇${input.label}（满分 ${input.maxScore} 分）进行定档评分。`);
  lines.push("");
  if (input.number) lines.push(`题号：${input.number}`);
  lines.push(`题目：\n${input.stem}`);
  if (input.material) lines.push(`题目材料 / 要求：\n${input.material}`);
  lines.push(`作文要求：不少于约 ${input.targetWordCount} ${input.wordUnit}；当前正文约 ${input.wordCount} ${input.wordUnit}。`);
  const text = answerToText(input.studentAnswer);
  lines.push(`【学生作文正文（逐字阅读，不可臆测未写出内容）】\n${text || "（未作答）"}`);
  lines.push("");
  lines.push("评分标准：");
  if (input.label === "英语应用文") {
    lines.push("- 按内容要点覆盖（5分）、语言准确性（4分）、词汇句式丰富（3分）、语篇连贯衔接（2分）、文体格式得体（1分）综合给分，满分 15 分。");
    lines.push("- 词数明显不足（如少于 60 词）、遗漏要点、格式错误、语法错误较多应相应扣分。");
  } else if (input.label === "读后续写") {
    lines.push("- 按情节衔接与合理性、语言表达、与所给段落开头语的连贯性综合给出 0-25 分；与原文/开头语脱节、情节偏题或词数明显不足（少于 120 词）应降档。");
  } else {
    lines.push("- 对照高考语文作文等级评分标准（内容 20 + 表达 20 + 发展等级 20）给出 0-60 分：一类卷 51-60，二类卷 42-50，三类卷 33-41，四类卷 0-32。");
    lines.push("- 明确偏题或跑题应落入三类及以下；字数不足（每少 50 字扣 1 分）、缺标题（扣 2 分）、明显错别字多应扣分。");
  }
  lines.push("- 不要给“鼓励分/保底分”，也不要虚高；未作答或仅抄写题干给 0 分。");
  lines.push("");
  lines.push("只输出 JSON：{\"score\": 0-满分的数字, \"band\": \"档位或等级简述\", \"feedback\": \"2-4 句具体评语，指出切题度、内容与语言的主要问题和亮点\"}，不要输出其它内容。");
  return lines.join("\n");
}

export function clampCompositionScore(raw: unknown, maxScore: number): number | null {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(maxScore, Math.round(n * 2) / 2));
}
