import { normalizeTimePlan } from "./time-plan.js";

/**
 * 考场作文（真正的高考大作文）与题库里的“解答/简答”题区分开：
 * - essay 类型同时被导入器用来表示 3-15 分的简答、翻译、赏析小问，和 60 分语文作文、
 *   15 分英语应用文、25 分读后续写。这里给出统一的识别与卷面标准，供时间规划、
 *   整卷考试作答与评分、成绩单汇总共同使用。
 */
export type CompositionKind = "chinese" | "english_practical" | "english_continuation";

export interface CompositionInput {
  type: string;
  stem?: string | null;
  score?: number | null;
  material?: string | null;
}

export interface CompositionSpec {
  kind: CompositionKind;
  label: string;
  maxScore: number;
  targetWordCount: number;
  wordUnit: "字" | "词";
  targetTimeSec: number;
}

const CONTINUE_RE = /读后续写|续写两段|根据所给段落开头语|故事进行续写|续写故事/;
const ENGLISH_WORK_RE = /词数|words?|英文|英语|英文报|征稿|应用文|书信|电子邮件|邮件|倡议书|演讲稿|投稿|notice|essay|letter|proposal/i;
const CHINESE_WRITE_RE = /根据要求写作|根据下列材料|根据上述材料|材料作文|不少于\s*800\s*字|写一篇|作文|文体自选|立意自定|自拟标题/;

function isEnglishSubject(subject: string | null | undefined, stem: string): boolean {
  const s = (subject ?? "").trim();
  if (s) return /英语|外语|English/i.test(s);
  return /英语|英文|English|words?\b/i.test(stem);
}

export function examCompositionKind(q: CompositionInput, subject?: string | null): CompositionKind | null {
  if (q.type !== "essay") return null;
  const stem = String(q.stem ?? "");
  const text = `${stem}\n${q.material ?? ""}`;
  const score = typeof q.score === "number" ? q.score : null;

  if (CONTINUE_RE.test(text) || (score != null && score >= 20 && score <= 30 && isEnglishSubject(subject, text) && /续写/.test(text))) {
    return "english_continuation";
  }

  if (isEnglishSubject(subject, text)) {
    // 英语作文分值通常在 15（应用文）或 25（续写）；低分的语法填空/简答不归为作文。
    if (score != null && score < 10) return null;
    if (ENGLISH_WORK_RE.test(text) || (score != null && score >= 14)) {
      if (score != null && score >= 20) return "english_continuation";
      if (/续写/.test(text)) return "english_continuation";
      return "english_practical";
    }
    return null;
  }

  // 语文（及其它学科）：必须是明确写作任务且属于大作文分值区间（默认 60，常见 40-70）。
  const writeSignal = CHINESE_WRITE_RE.test(text) || /写作|作文|不少于\s*\d+\s*字/.test(text);
  if (!writeSignal) return null;
  if (score != null && score < 30) return null;
  return "chinese";
}

export function compositionSpec(kind: CompositionKind, q: CompositionInput = { type: "essay" }): CompositionSpec {
  const score = typeof q.score === "number" && q.score > 0 ? q.score : null;
  if (kind === "chinese") {
    const maxScore = score && score >= 35 && score <= 80 ? Math.round(score) : 60;
    return {
      kind,
      label: "语文作文",
      maxScore,
      targetWordCount: 800,
      wordUnit: "字",
      targetTimeSec: Math.round(50 * 60 * (maxScore / 60)),
    };
  }
  if (kind === "english_continuation") {
    const maxScore = score && score >= 20 && score <= 30 ? Math.round(score) : 25;
    return {
      kind,
      label: "读后续写",
      maxScore,
      targetWordCount: 150,
      wordUnit: "词",
      targetTimeSec: Math.round(30 * 60 * (maxScore / 25)),
    };
  }
  const maxScore = score && score >= 12 && score <= 18 ? Math.round(score) : 15;
  return {
    kind,
    label: "英语应用文",
    maxScore,
    targetWordCount: 80,
    wordUnit: "词",
    targetTimeSec: Math.round(15 * 60 * (maxScore / 15)),
  };
}

/**
 * Keep composition budgets near their exam-realistic target while still
 * summing exactly to `totalSec`:
 * - Every composition gets at least ~72% and at most ~140% of its target budget
 *   (e.g. Chinese 800-char essay ≈ 50 min, practical writing ≈ 15 min).
 * - The correction comes out of non-composition questions proportionally so
 *   other sections absorb it naturally; every non-composition question keeps
 *   at least 15s and every composition at least 60s.
 */
export function applyCompositionBudgets(
  questions: Array<CompositionInput>,
  timesSec: number[],
  totalSec: number,
  subject?: string | null,
): number[] {
  const n = questions.length;
  if (!n || timesSec.length !== n) return timesSec;
  const targetTotal = Math.max(n, Math.round(totalSec));
  const kinds = questions.map((q) => examCompositionKind(q, subject));
  const compIdx = kinds.map((k, i) => (k ? i : -1)).filter((i) => i >= 0);
  if (compIdx.length === 0) return timesSec;

  const otherCount = n - compIdx.length;
  // Not enough budget for 60s per essay plus 15s per non-essay question.
  if (compIdx.length * 60 + otherCount * 15 > targetTotal) return normalizeTimePlan(timesSec, targetTotal);

  const specs = compIdx.map((i) => compositionSpec(kinds[i]!, questions[i]));
  const bounds = specs.map((s) => ({
    lo: Math.max(60, Math.round(s.targetTimeSec * 0.72)),
    hi: Math.max(60, Math.round(s.targetTimeSec * 1.4)),
  }));
  const compSumLo = bounds.reduce((a, b) => a + b.lo, 0);
  const compSumHi = bounds.reduce((a, b) => a + b.hi, 0);
  const sumTargets = specs.reduce((a, b) => a + b.targetTimeSec, 0);
  const othersMinTotal = otherCount * 15;
  // Composition time targets the Gaokao benchmark sum, capped by the ceiling
  // and by whatever remains for other questions after their minimum budget.
  const targetCompSum = Math.max(
    compSumLo,
    Math.min(compSumHi, sumTargets, Math.max(compSumLo, targetTotal - othersMinTotal)),
  );

  // Solve for alpha so sum(clamp(lo_j + alpha * (target_j - lo_j), lo_j, hi_j)) = targetCompSum.
  const targetWeightSum = targetCompSum - compSumLo;
  let alpha = sumTargets > 0 ? targetWeightSum / sumTargets : 1;
  // Clamp under the per-item hi ceiling by simple water-filling proportional to (hi - lo) headroom.
  const headroom = bounds.map((b) => b.hi - b.lo);
  const headroomSum = headroom.reduce((a, b) => a + b, 0) || 1;
  let extra = targetWeightSum;
  const compVals = bounds.map((b) => b.lo);
  for (let iter = 0; iter < 64 && extra > 0; iter += 1) {
    let used = 0;
    for (let j = 0; j < compVals.length; j += 1) {
      const room = bounds[j].hi - compVals[j];
      if (room <= 0) continue;
      const add = Math.min(room, (headroom[j] / headroomSum) * extra);
      compVals[j] += add;
      used += add;
    }
    extra -= used;
    if (used < 0.001) break;
  }
  const compValsInt = compVals.map((v) => Math.round(v));
  const out = new Array<number>(n).fill(15);
  for (let j = 0; j < compIdx.length; j += 1) out[compIdx[j]] = compValsInt[j];

  const otherWeights = questions.map((_, i) => (kinds[i] ? 0 : Math.max(0.01, timesSec[i] || 1)));
  const otherBudget = Math.max(0, targetTotal - out.reduce((a, b) => a + b, 0));

  const otherArr = otherWeights.some((w) => w > 0) ? normalizeTimePlan(otherWeights, otherBudget) : [];
  let oi = 0;
  for (let i = 0; i < n; i += 1) if (!kinds[i]) out[i] = otherArr[oi++] ?? 15;

  // Exact second reconciliation: adjust non-composition items first (floor 15s),
  // then compositions within [60, targetCompHi].
  let residual = targetTotal - out.reduce((a, b) => a + b, 0);
  const others = Array.from({ length: n }, (_, i) => i).filter((i) => !kinds[i]);
  let guard = 0;
  while (residual > 0 && guard++ < 1_000_000) {
    let moved = 0;
    for (const i of others) {
      if (residual <= 0) break;
      const add = Math.min(residual, Math.max(1, Math.ceil(residual / Math.max(1, others.length))));
      out[i] += add;
      residual -= add;
      moved += add;
    }
    if (moved === 0) {
      out[others[0] ?? compIdx[0]] += residual;
      residual = 0;
    }
  }
  guard = 0;
  while (residual < 0 && guard++ < 1_000_000) {
    const i = (others.length ? others : compIdx)[guard % (others.length ? others.length : compIdx.length)];
    const floor = kinds[i] ? bounds[compIdx.indexOf(i)].lo : 15;
    if (out[i] > floor) {
      out[i] -= 1;
      residual += 1;
    } else if (others.every((idx) => out[idx] <= 15) && compIdx.every((ci) => out[ci] <= bounds[compIdx.indexOf(ci)].lo)) {
      break;
    }
  }
  return out;
}

/** Map a composition score (0..maxScore) to the app's three-level verdict for backward-compatible stats. */
export function compositionVerdictFromScore(earned: number, maxScore: number): { isCorrect: number; verdict: "correct" | "partial" | "wrong" } {
  const ratio = maxScore > 0 ? earned / maxScore : 0;
  if (ratio >= 0.72) return { isCorrect: 1, verdict: "correct" };
  if (ratio >= 0.45) return { isCorrect: 0, verdict: "partial" };
  return { isCorrect: 0, verdict: "wrong" };
}
