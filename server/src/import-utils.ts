import path from "node:path";

export type PaperRole = "question" | "answer" | "explanation" | "mixed" | "unknown";

export const PAPER_ROLES: PaperRole[] = ["question", "answer", "explanation", "mixed", "unknown"];
export const QUESTION_ROLES: PaperRole[] = ["question", "mixed", "unknown"];

export const ROLE_LABELS: Record<PaperRole, string> = {
  question: "题目",
  answer: "答案",
  explanation: "解析",
  mixed: "题答混合",
  unknown: "待定",
};

export const SUPPORTED_EXTS = new Set([
  ".pdf",
  ".docx",
  ".md",
  ".markdown",
  ".txt",
  ".csv",
  ".json",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".bmp",
]);

export function isPaperRole(v: unknown): v is PaperRole {
  return typeof v === "string" && (PAPER_ROLES as string[]).includes(v);
}

export function isQuestionRole(role: PaperRole | null | undefined): boolean {
  return role === "question" || role === "mixed" || role === "unknown" || role == null;
}

/**
 * Normalize user-supplied relative path from folder picker / drag-drop / archive.
 * Strips drive letters, NUL bytes and '..' segments so it can never escape staging.
 */
export function sanitizeRelPath(raw: unknown, fallbackName: string): string {
  const clean = String(raw ?? "")
    .replace(/\0/g, "")
    .replace(/\\/g, "/")
    .replace(/^[a-zA-Z]:/, "")
    .trim();
  const parts = clean
    .split("/")
    .map((p) => p.trim())
    .filter((p) => p && p !== "." && p !== "..");
  const base = parts.length > 0 ? parts : [path.basename(fallbackName) || "file"];
  const kept = base.slice(-12).join("/");
  return kept.slice(-240) || path.basename(fallbackName) || "file";
}

export function ignoredFileReason(relPath: string): string | null {
  const segs = relPath.replace(/\\/g, "/").split("/").filter(Boolean);
  const name = segs[segs.length - 1] || "";
  if (segs.some((s) => s === "__MACOSX" || s === ".git" || s === "node_modules")) return "系统或隐藏目录文件";
  if (segs.slice(0, -1).some((s) => s.startsWith("."))) return "隐藏目录中的文件";
  if (name.startsWith(".") || name.startsWith("~$") || name.startsWith(".~lock")) return "系统/临时锁文件";
  if ([".ds_store", "thumbs.db", "desktop.ini"].includes(name.toLowerCase())) return "系统元数据文件";
  const ext = path.extname(name).toLowerCase();
  if ([".tmp", ".part", ".crdownload", ".download", ".swp"].includes(ext)) return "未完成的临时文件";
  if (ext === ".zip") return "ZIP 压缩包需作为上传文件直接上传以自动解压";
  if (!SUPPORTED_EXTS.has(ext)) return `暂不支持的文件类型（${ext || "无扩展名"}）`;
  return null;
}

export function naturalCompare(a: string, b: string): number {
  return a.localeCompare(b, "zh-CN", { numeric: true, sensitivity: "base" });
}

/** Score-based filename + sample classifier used before and after Agent grouping. */
export function heuristicRole(relPath: string, sampleText = ""): PaperRole {
  const base = path.basename(relPath, path.extname(relPath));
  const dir = path.dirname(relPath);
  const nameText = `${dir}/${base}`;
  const sample = sampleText.slice(0, 2500);
  const has = (re: RegExp, s: string) => re.test(s);

  let answerScore = 0;
  let expScore = 0;
  let mixedScore = 0;
  let questionScore = 0;

  if (has(/答案速查|参考答案|答案及评分|评分标准|评分参考|answer\s*key|answers?\b|答案|答题卡/i, nameText)) answerScore += 4;
  if (has(/答案|参考答案|【答案】/, sample.slice(0, 400))) answerScore += 2;
  if (has(/解析|详解|详细解答|解析版|解题思路|名师点评|explanation/i, nameText)) expScore += 4;
  if (has(/【解析】|【详解】|答案解析|解析[:：]/, sample.slice(0, 1500))) expScore += 2;
  if (has(/教师版|教师用|含答案|教参|详解版|题答|附答案/i, nameText)) mixedScore += 5;
  if (has(/学生版|试题|试卷|原卷|题目|正文|练习|test|exam|paper|question|卷[一二三四1234]/i, nameText)) questionScore += 3;

  // Content evidence: density of question stems vs answer keys.
  const stemMatches = sample.match(/(?:^|\n)\s*\d{1,3}\s*[.、．)）]\s*\S/g) || [];
  const optionMatches = sample.match(/[A-D]\s*[.、．]\s*\S/g) || [];
  const answerKeyMatches = sample.match(/(?:^|\n)\s*(?:\d{1,3}\s*[.、．:]?\s*[A-D](?:\s*[，,、\s]+[A-D]){0,3}\s*(?:\n|$)|【答案】)/g) || [];
  if (stemMatches.length >= 4) questionScore += 4;
  else if (stemMatches.length >= 2) questionScore += 2;
  if (optionMatches.length >= 6) questionScore += 2;
  if (answerKeyMatches.length >= 5 && optionMatches.length < 6) answerScore += 5;

  if (expScore >= 4 && expScore >= answerScore && questionScore < 5) return "explanation";
  if (mixedScore >= 5 && questionScore >= 2) return "mixed";
  if (answerScore >= 5 && answerScore > questionScore + 1 && stemMatches.length < 5) {
    return expScore >= answerScore ? "explanation" : "answer";
  }
  if (questionScore >= 3) return "question";
  if (answerScore >= 4) return expScore >= answerScore ? "explanation" : "answer";
  if (expScore >= 4) return "explanation";
  return "unknown";
}

const CN_DIGITS: Record<string, number> = {
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

function chineseNumeralToInt(s: string): number | null {
  if (!/^[零一二两三四五六七八九十百]+$/.test(s)) return null;
  if (s === "十") return 10;
  const tenIdx = s.indexOf("十");
  if (tenIdx >= 0) {
    const tens = tenIdx === 0 ? 1 : CN_DIGITS[s.slice(0, tenIdx)] ?? null;
    const ones = tenIdx === s.length - 1 ? 0 : CN_DIGITS[s.slice(tenIdx + 1)] ?? null;
    if (tens != null && ones != null) return tens * 10 + ones;
    return null;
  }
  if (s.length === 1 && CN_DIGITS[s] != null) return CN_DIGITS[s];
  return null;
}

export function normalizeNumberKey(num: string | null | undefined): string | null {
  if (num == null) return null;
  let s = String(num).replace(/[０-９]/g, (c) => String(c.charCodeAt(0) - 0xff10)).trim();
  if (!s) return null;
  s = s.replace(/第|题|小题/g, "").replace(/\s+/g, "");
  const cn = chineseNumeralToInt(s.replace(/[、.．)）(（]/g, ""));
  if (cn != null) return String(cn);
  const m = s.match(/\d+/);
  if (!m) return null;
  const n = Number.parseInt(m[0], 10);
  return Number.isFinite(n) ? String(n) : null;
}

export function answerIsPresent(a: unknown): boolean {
  if (a == null) return false;
  if (Array.isArray(a)) return a.some((v) => answerIsPresent(v));
  if (typeof a === "string") return a.trim().length > 0;
  return true;
}

export interface ParseReport {
  questionCount: number;
  answeredCount: number;
  confirmedAnswerCount: number;
  aiDerivedCount: number;
  uncertainCount: number;
  missingExplanationCount: number;
  lowConfidenceCount: number;
  duplicateNumbers: string[];
  unmatchedAnswerCount: number;
  questionFileCount: number;
  answerFileCount: number;
  warnings: string[];
}

export function auditQuestions(
  questions: Array<{
    number: string | null;
    answer: unknown;
    explanation: string | null;
    answerStatus: string;
    confidence: number | null;
  }>,
  opts: { unmatchedAnswerCount?: number; questionFileCount?: number; answerFileCount?: number } = {},
): ParseReport {
  const answeredCount = questions.filter((q) => answerIsPresent(q.answer)).length;
  const confirmedAnswerCount = questions.filter((q) => q.answerStatus === "confirmed" && answerIsPresent(q.answer)).length;
  const aiDerivedCount = questions.filter((q) => q.answerStatus === "ai-derived").length;
  const uncertainCount = questions.filter((q) => q.answerStatus === "uncertain" || !answerIsPresent(q.answer)).length;
  const missingExplanationCount = questions.filter((q) => !q.explanation || !q.explanation.trim()).length;
  const lowConfidenceCount = questions.filter((q) => q.confidence != null && q.confidence < 0.75).length;

  const counts = new Map<string, number>();
  for (const q of questions) {
    const k = normalizeNumberKey(q.number);
    if (k) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const duplicateNumbers = Array.from(counts.entries()).filter(([, n]) => n > 1).map(([k]) => k);

  const unmatched = opts.unmatchedAnswerCount ?? 0;
  const warnings: string[] = [];
  if (duplicateNumbers.length > 0) {
    warnings.push(`题号 ${duplicateNumbers.slice(0, 10).join("、")} 出现重复，请核对是否漏合并或跨卷混入`);
  }
  if (uncertainCount > 0) {
    warnings.push(`${uncertainCount} 道题答案未确认或缺失，已在校对页标出`);
  }
  if (unmatched > 0) {
    warnings.push(`${unmatched} 条答案/解析未能匹配到题目，未自动插入幽灵题，请核对分组或漏题`);
  }
  if (questions.length === 0) {
    warnings.push("未识别到任何题目");
  }

  return {
    questionCount: questions.length,
    answeredCount,
    confirmedAnswerCount,
    aiDerivedCount,
    uncertainCount,
    missingExplanationCount,
    lowConfidenceCount,
    duplicateNumbers,
    unmatchedAnswerCount: unmatched,
    questionFileCount: opts.questionFileCount ?? 0,
    answerFileCount: opts.answerFileCount ?? 0,
    warnings,
  };
}

const ROLE_STRIP_RE = /(答案解析|参考答案|详细解析|答案详解|试题解析|答案及解析|答案|解析|详解|试题|试卷|原卷|正文|学生版|教师版|含答案|教参|answer\s*key|answers?|explanations?|questions?|exam|test|paper)/gi;

function stripRoleWords(nameWithoutExt: string): string {
  return nameWithoutExt
    .replace(/[【】\[\]（）()]/g, " ")
    .replace(ROLE_STRIP_RE, " ")
    .replace(/[\s\-_—–:：,，.、]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export interface FallbackGroupInput {
  id: string;
  name: string;
  relPath: string;
  role?: PaperRole | null;
}

export function deriveGroupTitle(
  files: Array<{ name: string; relPath?: string; role?: PaperRole | null }>,
  fallbackDir = "",
): string {
  const preferred = files.filter((f) => isQuestionRole(f.role));
  const pool = preferred.length > 0 ? preferred : files;
  const sorted = [...pool].sort((a, b) => naturalCompare(a.relPath || a.name, b.relPath || b.name));
  for (const f of sorted) {
    const stem = path.basename(f.name, path.extname(f.name)).trim();
    const stripped = stripRoleWords(stem).replace(/\s+/g, "").trim();
    if (stripped.length >= 2) return stem.replace(ROLE_STRIP_RE, "").replace(/^[\s\-_—–:：]+|[\s\-_—–:：]+$/g, "").trim() || stem;
  }
  if (sorted[0]) {
    const stem = path.basename(sorted[0].name, path.extname(sorted[0].name)).trim();
    if (stem) return stem;
  }
  return fallbackDir.split("/").filter(Boolean).pop() || "未命名试卷";
}

export function roleSortRank(role: PaperRole | null | undefined): number {
  switch (role) {
    case "question": return 0;
    case "mixed": return 1;
    case "unknown": return 2;
    case "answer": return 3;
    case "explanation": return 4;
    default: return 5;
  }
}

/**
 * Deterministic fallback grouping used when AI grouping is unavailable or fails.
 * Clusters by directory + stem with role words removed, natural-sorted.
 */
export function heuristicGroupFiles(files: FallbackGroupInput[]): Array<{
  key: string;
  title: string;
  subject: null;
  confidence: number;
  reason: string;
  files: Array<{ fileId: string; role: PaperRole }>;
}> {
  const buckets = new Map<string, FallbackGroupInput[]>();
  for (const f of files) {
    const rel = f.relPath || f.name;
    const idx = rel.lastIndexOf("/");
    const dir = idx >= 0 ? rel.slice(0, idx) : "";
    const stem = path.basename(rel, path.extname(rel));
    const core = stripRoleWords(stem).replace(/\s+/g, "");
    const key = `${dir}\u0000${core || "__dir__"}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key)!.push(f);
  }

  // Merge an empty-stem role bucket (e.g. "答案.pdf" -> "__dir__") into a sibling
  // bucket in the same directory when there is exactly one sibling exam cluster.
  const dirs = new Map<string, string[]>();
  for (const key of buckets.keys()) {
    const [dir, core] = key.split("\u0000");
    if (!dirs.has(dir)) dirs.set(dir, []);
    dirs.get(dir)!.push(core);
  }
  for (const [dir, cores] of dirs) {
    const nonEmpty = Array.from(new Set(cores.filter((c) => c !== "__dir__")));
    const dirBucketKey = `${dir}\u0000__dir__`;
    if (cores.includes("__dir__") && nonEmpty.length === 1) {
      const targetKey = `${dir}\u0000${nonEmpty[0]}`;
      const arr = buckets.get(dirBucketKey)!;
      buckets.set(targetKey, [...buckets.get(targetKey)!, ...arr]);
      buckets.delete(dirBucketKey);
    }
  }

  const out = [];
  const sortedKeys = Array.from(buckets.keys()).sort((a, b) => {
    const [da, ca] = a.split("\u0000");
    const [db, cb] = b.split("\u0000");
    return naturalCompare(da || " ", db || " ") || naturalCompare(ca, cb);
  });
  let i = 0;
  for (const key of sortedKeys) {
    const [dir] = key.split("\u0000");
    const list = buckets.get(key)!.sort((a, b) => naturalCompare(a.relPath || a.name, b.relPath || b.name));
    const items = list.map((f) => ({ fileId: f.id, role: f.role ?? heuristicRole(f.relPath || f.name) }));
    const roles = new Set(items.map((it) => it.role));
    const hasQuestion = items.some((it) => isQuestionRole(it.role));
    const hasAnswer = roles.has("answer") || roles.has("explanation");
    const confidence = !hasQuestion ? 0.25 : hasAnswer ? 0.8 : 0.72;
    out.push({
      key: `rule-${++i}`,
      title: deriveGroupTitle(list, dir),
      subject: null,
      confidence,
      reason: "按目录与文件名中的题目/答案关键词预分组",
      files: items.sort((a, b) => roleSortRank(a.role) - roleSortRank(b.role)),
    });
  }
  return out;
}

export function computeGroupWarnings(files: Array<{ role: PaperRole | null | undefined; existingPaperId?: string | null; excluded?: boolean }>): string[] {
  const active = files.filter((f) => !f.excluded);
  const warnings: string[] = [];
  if (active.length > 0 && !active.some((f) => isQuestionRole(f.role))) {
    warnings.push("这组只有答案/解析文件，没有题目文件；请补入题目卷或将其他文件设为题目角色");
  }
  const dupCount = active.filter((f) => f.existingPaperId).length;
  if (dupCount > 0) {
    warnings.push(`${dupCount} 个文件与试卷库中已有源文件内容完全相同，确认后会重复建卷`);
  }
  return warnings;
}

export const IMPORT_PLAN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["groups", "unassignedFileIds", "warnings"],
  properties: {
    groups: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["key", "title", "subject", "confidence", "reason", "files"],
        properties: {
          key: { type: "string" },
          title: { type: "string" },
          subject: { type: ["string", "null"] },
          confidence: { type: "number" },
          reason: { type: "string" },
          files: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["fileId", "role", "confidence"],
              properties: {
                fileId: { type: "string" },
                role: { type: "string", enum: PAPER_ROLES },
                confidence: { type: "number" },
              },
            },
          },
        },
      },
    },
    unassignedFileIds: { type: "array", items: { type: "string" } },
    warnings: { type: "array", items: { type: "string" } },
  },
};

export const ANSWER_ITEMS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["items"],
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["number", "section", "answer", "explanation"],
        properties: {
          number: { type: ["string", "null"] },
          section: { type: ["string", "null"] },
          answer: {},
          explanation: { type: ["string", "null"] },
        },
      },
    },
  },
};

export const ANSWER_MATCH_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["matches"],
  properties: {
    matches: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["questionIndex", "itemIndex"],
        properties: {
          questionIndex: { type: "integer" },
          itemIndex: { type: "integer" },
        },
      },
    },
  },
};
