import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { DB } from "./db.js";
import type { AppConfig } from "./config.js";
import { getAgentSettings } from "./agent-settings.js";
import { refreshConnection } from "./crewrouter.js";
import { decrypt } from "./crypto.js";
import { imageSize } from "./extract.js";
import { resolveUpstream } from "./gateway.js";
import { normalizeTimePlan } from "./time-plan.js";
import { applyCompositionBudgets, compositionSpec, examCompositionKind } from "./composition.js";

/**
 * 拍照作业 / 导学案 / 试卷（含手写答案与红笔批改）识别引擎。
 *
 * 调用方式：直接请求 CrewRouter 原生多模态 `/v1/chat/completions` 流式接口（`image_url` 原图），
 * 不走 Blora Agent 会话附件（实测后者压缩图导致小红字母漏检且耗时 3~4 倍）。
 * 模型严格只读取用户设置的 `visionModel || textModel`，绝不使用其他模型。
 */

export type CaptureMode = "mistake" | "library";
export type CaptureStatus = "queued" | "recognizing" | "review" | "committed" | "failed";
export type CaptureVerdict = "correct" | "wrong" | "partial" | "uncertain";
export type CaptureReferenceSource = "red_letter" | "red_text" | "ai_solved" | "manual";

export interface CaptureOption {
  label: string;
  text: string;
}

export interface CaptureFigure {
  label: string;
  bbox: number[];
  sourceIndex: number;
  /** Persisted after commit so practice/mistakes render directly via URL. */
  sourceUrl?: string | null;
}

export interface CaptureItemDraft {
  id: string;
  sourceIndex: number;
  number: string;
  subLabel: string;
  type: "single" | "multiple" | "judge" | "fill" | "essay";
  stem: string;
  options: CaptureOption[];
  materialKey: string | null;
  myAnswer: string | null;
  myAnswerConfidence: number;
  redLetter: string | null;
  redLetterConfidence: number;
  aiAnswer: string | null;
  referenceAnswer: string | null;
  referenceSource: CaptureReferenceSource;
  redCheck: boolean;
  rule: "english_cloze" | "standard";
  verdict: CaptureVerdict;
  verdictBasis: string;
  confidence: number;
  pendingReview: boolean;
  candidates: string[];
  redNotes: string[];
  evidence: string;
  bbox: number[];
  includeInMistakes: boolean;
}

export interface CaptureMaterialDraft {
  key: string;
  text: string;
  numbers: string[];
  figures: CaptureFigure[];
}

export interface CaptureResultPayload {
  title: string;
  subject: string | null;
  printedTimeLimitMin: number | null;
  materials: CaptureMaterialDraft[];
  items: CaptureItemDraft[];
}

export interface CaptureStoredFile {
  fileId: string;
  storedName: string;
  name: string;
  mime: string;
  width: number | null;
  height: number | null;
  bytes: number;
}

export const MAX_CAPTURE_FILES = 20;
export const MAX_CAPTURE_FILE_BYTES = 20 * 1024 * 1024;

const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".heic", ".heif", ".gif", ".bmp"]);

export function isImageUpload(name: string, mime?: string | null): boolean {
  if (mime && mime.toLowerCase().startsWith("image/")) return true;
  return IMAGE_EXTS.has(path.extname(name || "").toLowerCase());
}

export function captureDir(config: AppConfig, captureId: string): string {
  return path.join(config.filesDir, "photo-captures", captureId);
}

/**
 * 模型原生输出像素坐标最准（直接给像素，不让模型做除法），服务端按图片真实宽高换算成 0–1000 归一化坐标存储。
 * 不传 dims 时保持对已是 0–1000 输入的兼容（供纯函数单测使用）。
 */
export function bboxToNorm1000(raw: unknown, dims?: { w: number; h: number } | null): number[] {
  if (!Array.isArray(raw) || raw.length < 4) return [];
  const vals = raw.slice(0, 4).map((n) => Number(n));
  if (vals.some((n) => !Number.isFinite(n))) return [];
  if (dims && dims.w > 0 && dims.h > 0) {
    const x0 = Math.max(0, Math.min(dims.w, vals[0]));
    const y0 = Math.max(0, Math.min(dims.h, vals[1]));
    const x1 = Math.max(0, Math.min(dims.w, vals[2]));
    const y1 = Math.max(0, Math.min(dims.h, vals[3]));
    return sanitizeBBox([x0 / dims.w * 1000, y0 / dims.h * 1000, x1 / dims.w * 1000, y1 / dims.h * 1000]);
  }
  return sanitizeBBox(vals);
}

export function sanitizeBBox(raw: unknown): number[] {
  if (!Array.isArray(raw) || raw.length < 4) return [];
  const nums = raw.slice(0, 4).map((n) => Math.max(0, Math.min(1000, Math.round(Number(n) || 0))));
  if (nums[2] <= nums[0] || nums[3] <= nums[1]) return [];
  return nums;
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : v == null ? "" : String(v).trim();
}

function num(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

export function normalizeOptionLabel(v: unknown): string {
  const s = str(v).toUpperCase().replace(/[选项\s.．、:：()（）]/g, "");
  return /^[A-Z]$/.test(s) ? s : "";
}

export function normalizeCaptureAnswer(
  type: string,
  raw: unknown,
  options: CaptureOption[] = [],
): string | null {
  if (raw == null) return null;
  if (Array.isArray(raw)) {
    const arr = raw.map((x) => str(x)).filter(Boolean);
    return arr.length ? arr.join(",") : null;
  }
  let s = str(raw);
  if (!s || /^(无法确定|不确定|未知|null|unknown|none)$/i.test(s)) return null;
  if (type === "single" || type === "multiple") {
    s = s.replace(/选项/g, "").trim();
    const labels = options.map((o) => o.label.toUpperCase()).filter(Boolean);
    // Strip trailing option text like "D. training" -> "D"
    const m = s.match(/^([A-Da-d])\s*[.．、:：,，(（]?/);
    if (m) {
      const letter = m[1].toUpperCase();
      if (!labels.length || labels.includes(letter)) return letter;
    }
    if (/^[A-D]{1,4}$/i.test(s) && s.length === 1) return s.toUpperCase();
  }
  return s || null;
}

function normalizeMyAnswerCompare(raw: string | null): string {
  return (raw ?? "").replace(/\s+/g, "").replace(/[。．.，,；;]/g, "").toLowerCase();
}

export function compareAnswerValues(type: string, a: string | null, b: string | null, options: CaptureOption[] = []): boolean | null {
  const na = normalizeCaptureAnswer(type, a, options);
  const nb = normalizeCaptureAnswer(type, b, options);
  if (na == null || nb == null) return null;
  if (type === "single" || type === "multiple") {
    const sa = normalizeOptionLabel(na);
    const sb = normalizeOptionLabel(nb);
    if (sa && sb) return sa === sb;
  }
  return normalizeMyAnswerCompare(na) === normalizeMyAnswerCompare(nb);
}

// ---------------------------------------------------------------------------
// Prompts (confirmed user grammar rules)
// ---------------------------------------------------------------------------

const COMMON_RULES = [
  "你是精细批阅学生手写试卷/作业的视觉助手。请把照片中所有题目拆解为结构化小题 JSON（直接输出纯 JSON 对象，不要 Markdown 代码块，不要解释前言，不要调用任何工具）。",
  "【三层笔迹分离】",
  "- 印刷体：题干、选项、材料、提示（如「建议用时:12min」「积极的，主动的」）。只把印刷体写进 stem / options / materials.text。",
  "- 学生黑/蓝黑笔：学生作答字母或手写字，写入 myAnswer（涂改只取最后保留/重写的，划掉的旧答案不算；确实看不清就填 null，不要猜）。",
  "- 红笔：含义多样——",
  "  * 红笔中文词义注释（如「训练」「成熟」）写入 redNotes 数组，它是笔记，绝不是答案；文中被红笔圈出的生词也可写进 redNotes。",
  "  * 页码旁的勾/「阅」不算某题对错（忽略）。页面最上方无题号的上一页残留半截选项不要单独成题（但若它是紧接着第一道完整题的 D 选项，要归入该题 options）。",
  "  * 忽略纸张背面透印的模糊镜像灰字、桌面背景杂物、页眉手写姓名班级。",
  "【aiAnswer 与参考来源字段的区分（很重要）】",
  "- aiAnswer：你自己独立解题认为的正确答案（选择题填选项字母如 C，填空题填标准答案文本）。不受红笔影响，每题都要认真解答填写。",
  "- redLetter：仅填你在该题旁亲眼看到的红色单个选项字母 A/B/C/D，没有就填 null。",
  "- redTextAnswer：旁边成句的红笔参考答案原文（没有则填 null）。",
  "- redCheck：该题是否有明确独立的大红勾（true/false），页级大勾不算。",
  "- isCloze：该小题是否属于英语完形填空（1–15 这种）小题（true/false），其他科目或词汇填空填 false。",
  "【输出 JSON 结构（严格使用这些字段名）】",
  '{"title":"页面标题","subject":"科目","printedTimeLimitMin":12或null,',
  '"materials":[{"key":"m1","text":"完整材料正文","numbers":["共用题号"],"figures":[{"label":"图1","bbox":[x0,y0,x1,y1]}]}],',
  '"items":[{"number":"原印刷题号","subLabel":"多空题的小空标识如第2空，否则空字符串","type":"single|multiple|judge|fill|essay",',
  '"stem":"题干文字","options":[{"label":"A","text":"..."}],"materialKey":"m1或null",',
  '"myAnswer":"学生原答或null","myAnswerConfidence":0.9,"redLetter":"红字母或null","aiAnswer":"你独立解出的正确答案",',
  '"redTextAnswer":null,"redCheck":false,"isCloze":false,"verdict":"correct|wrong|uncertain","verdictBasis":"一句中文判定理由",',
  '"confidence":0.85,"redNotes":[],"evidence":"笔迹位置简述","bbox":[x0,y0,x1,y1]}]}',
].join("\n");

const GEO_RULES = [
  "【地理/试卷选择题规则】",
  "- 页边大黑字母是学生第一次做题的原答 myAnswer。注意字母垂直漂移（可能写在下方材料旁）和红箭头指向来判定归属；叠写涂改取最后写的。",
  "- 选项里的红圈词、穿过选项的红斜线、圈字母红圈主要是排除干扰项或讲评环节标注：不要写进 redLetter，也不要单凭它判对判错。",
  "- 明确的大红勾设 redCheck=true，它是判对的强证据。",
  "- 共用材料文字放 materials.text（不要含手写批注），配图框进 figures，item 用 materialKey 关联。若某题必需的图表不在照片内，aiAnswer 填 null 并在 verdictBasis 说明缺少原图。",
].join("\n");

const ENG_RULES = [
  "【英语完形与词汇规则】",
  "1. 英语完形（isCloze=true，按小题拆，每空一条 item，materialKey 指向整篇完形 materials.key）：",
  "   - 题号旁、竖虚线两侧、选项行附近标的红色大写字母（A/B/C/D）是正确答案，一般只标在错题旁，填入 redLetter（没有则 null）。",
  "   - 选项版式：每题两行两列（左列 A 上 C 下，右列 B 上 D 下），核对字母与英文单词一一对应，不要串行。",
  "   - myAnswer 只在能明确辨认黑笔最终所选单个字母时填，涂画重叠认不出就 null；选项上的黑斜线是排除/涂改混合用法，不单凭斜线填 myAnswer。",
  "2. 词汇派生/合成填空（如「高考词汇站」，isCloze=false，type=fill）：",
  "   - number 必须保留栏目里的原印刷编号（如 1–6，千万不要接着完形往下编成 16–21）；同一行多空的用 subLabel 区分（第1空/第2空）。",
  "   - 手写字常压在印刷中文提示上，只取手写字（如 motivated、demotivated），不要把印刷中文当学生答案；涂改取上方重写词；中文作答（如「向上地」）也是 myAnswer。",
  "   - aiAnswer 填标准答案；由你判断学生填的词形/同义表达是否正确（同义中文或正确词形算对），verdict 填 correct/wrong，拿不准 uncertain，verdictBasis 写一句中文理由。stem 写词根与原词性提示。",
].join("\n");

export function buildStage1Prompt(width?: number | null, height?: number | null): string {
  const w = width && width > 0 ? Math.round(width) : null;
  const h = height && height > 0 ? Math.round(height) : null;
  const coordRule = w && h
    ? `【坐标】直接输出像素坐标（整数），不要除以1000、不要做任何归一化！本图精确像素尺寸为宽 ${w} 像素、高 ${h} 像素：x 在 0~${w} 范围内，y 在 0~${h} 范围内（例如页面下方题目的 y 超过1000达到1500、1800都是正常的像素值）。bbox=[x0,y0,x1,y1]，x0,y0 左上角像素，x1,y1 右下角像素（必须 x0<x1 且 y0<y1）。题目框横向要覆盖从题号/页边手写答案到最右侧选项 D 末尾的整行宽度，纵向覆盖题干行加全部选项行（相邻上下排列的小题之间边界分清，不要把下一题题干包进来）。材料配图 bbox 也用像素坐标：左右并列的几幅小图必须拆成各自独立的 figure（如「甲」「乙」「丙」「丁」各一项），紧贴每幅图含图题标注，不要漏掉最右侧的图，也不要把多幅图糊成一个大框。`
    : "【坐标】直接输出像素坐标（整数，x 为像素横坐标、y 为像素纵坐标，范围按图片实际像素宽高，不要除以1000或归一化）；bbox=[x0,y0,x1,y1] 左上角到右下角。材料配图 bbox 紧贴每幅独立图形。";
  return [coordRule, COMMON_RULES, GEO_RULES, ENG_RULES].join("\n");
}

interface RawStage1Item {
  number?: unknown;
  subLabel?: unknown;
  type?: unknown;
  stem?: unknown;
  options?: unknown;
  materialKey?: unknown;
  myAnswer?: unknown;
  myAnswerConfidence?: unknown;
  redLetter?: unknown;
  aiAnswer?: unknown;
  redTextAnswer?: unknown;
  redCheck?: unknown;
  isCloze?: unknown;
  verdict?: unknown;
  verdictBasis?: unknown;
  confidence?: unknown;
  redNotes?: unknown;
  evidence?: unknown;
  bbox?: unknown;
}

interface RawStage1Page {
  title?: unknown;
  subject?: unknown;
  printedTimeLimitMin?: unknown;
  materials?: unknown;
  items?: unknown;
}

export interface Stage2TileResult {
  id?: unknown;
  number?: unknown;
  myAnswer?: unknown;
  myAnswerConfidence?: unknown;
  redLetter?: unknown;
  redLetterConfidence?: unknown;
  redCheck?: unknown;
  redNotes?: unknown;
  note?: unknown;
}

function buildStage2Prompt(
  entries: Array<{ id: string; number: string }>,
  hasCloze: boolean,
): string {
  const idList = entries.map((e) => `${e.id}(原题号 ${e.number})`).join("、");
  return [
    "下面是从学生作业/试卷照片按 1:1 原始像素裁剪的高清局部图。请只做「笔迹与批改符号复核」，不要抄题干和选项全文。",
    `本块需要复核的题目（返回 JSON 时必须原样带回 id）：${idList}`,
    hasCloze
      ? [
          "【英语完形复核规则】",
          "- 红字母：仔细检查每个题号数字附近（竖虚线边、数字左右、选项字母上方或之间）是否有红色的单个字母 A/B/C/D。",
          "- 严格区分：①有明确 A/B/C/D 字形结构的红色字母 → redLetter 填该字母并给 0–1 的 redLetterConfidence；②红色斜线/长线/交叉弧线只是线条，不要硬猜成字母 → redLetter 填 null；③红笔中文词（训练/成熟等）放 redNotes。",
          "- 若红色笔画与红线交叉导致字形歧义，redLetterConfidence 要如实降低（如 0.6–0.8），不要假装确定。",
          "- 黑笔大圈、斜线、涂画多为排除或改错，myAnswer 只有在明确圈住/最后写着单个字母时才填，否则填 null（myAnswerConfidence 0.2 左右）。",
        ].join("\n")
      : "",
    "【地理/普通题复核规则】",
    "- 页边大黑字母是学生第一次写的原答 myAnswer（注意垂直归属哪一题、涂改取最后）；明确大红勾设 redCheck=true；红圈词/讲评斜线只是排除标注（redLetter 必须填 null，可在 redNotes 简述红圈了哪一项）。",
    "直接输出纯 JSON（不要代码块、不解释）：",
    '{"items":[{"id":"返回上面给的id","myAnswer":null,"myAnswerConfidence":0.2,"redLetter":"A或null","redLetterConfidence":0.9,"redCheck":false,"redNotes":[],"note":"一句证据简述"}]}',
  ]
    .filter(Boolean)
    .join("\n\n");
}

// ---------------------------------------------------------------------------
// Rule-based merge (deterministic, unit-testable)
// ---------------------------------------------------------------------------

interface InternalRawItem {
  draft: CaptureItemDraft;
  redTextAnswer: string | null;
  s1Verdict: string;
}

function parseOptions(raw: unknown): CaptureOption[] {
  if (!Array.isArray(raw)) return [];
  const out: CaptureOption[] = [];
  for (const o of raw) {
    if (o && typeof o === "object") {
      const r = o as Record<string, unknown>;
      const label = str(r.label ?? r.key).toUpperCase().replace(/[.\s]/g, "");
      const text = str(r.text ?? r.content);
      if (label) out.push({ label, text });
    }
  }
  return out;
}

function baseDraftFromRaw(raw: RawStage1Item, id: string, sourceIndex: number, materialKeys: Map<string, string>, dims?: { w: number; h: number } | null): InternalRawItem {
  const typeRaw = str(raw.type) || "single";
  const type = (["single", "multiple", "judge", "fill", "essay"].includes(typeRaw) ? typeRaw : "fill") as CaptureItemDraft["type"];
  const options = parseOptions(raw.options);
  const isCloze = raw.isCloze === true;
  const redLetter = normalizeOptionLabel(raw.redLetter) || null;
  const aiAnswer = normalizeCaptureAnswer(type, raw.aiAnswer, options);
  const redTextAnswer = raw.redTextAnswer == null ? null : str(raw.redTextAnswer) || null;
  const mkRaw = raw.materialKey == null ? null : str(raw.materialKey) || null;
  const materialKey = mkRaw && materialKeys.has(mkRaw) ? materialKeys.get(mkRaw)! : null;
  return {
    redTextAnswer,
    s1Verdict: str(raw.verdict),
    draft: {
      id,
      sourceIndex,
      number: str(raw.number) || "?",
      subLabel: str(raw.subLabel),
      type,
      stem: str(raw.stem),
      options,
      materialKey,
      myAnswer: raw.myAnswer == null || str(raw.myAnswer) === "" ? null : str(raw.myAnswer),
      myAnswerConfidence: clamp01(num(raw.myAnswerConfidence, 0.5)),
      redLetter,
      redLetterConfidence: redLetter ? 0.8 : 0,
      aiAnswer,
      referenceAnswer: null,
      referenceSource: "ai_solved",
      redCheck: raw.redCheck === true,
      rule: isCloze ? "english_cloze" : "standard",
      verdict: "uncertain",
      verdictBasis: str(raw.verdictBasis),
      confidence: clamp01(num(raw.confidence, 0.75)),
      pendingReview: false,
      candidates: [],
      redNotes: Array.isArray(raw.redNotes) ? raw.redNotes.map(str).filter(Boolean) : [],
      evidence: str(raw.evidence),
      bbox: (() => {
        const b = bboxToNorm1000(raw.bbox, dims);
        return b.length === 4 ? sanitizeBBox([b[0] - 4, b[1] - 6, b[2] + 4, b[3]]) : b;
      })(),
      includeInMistakes: false,
    },
  };
}

function evaluateItem(
  internal: InternalRawItem,
  tile: Partial<Stage2TileResult> | undefined,
): CaptureItemDraft {
  const d = internal.draft;
  const notes = new Set(d.redNotes);

  // --- myAnswer merge: prefer clear close-up reading, else stage-1 reading ---
  const s2My = tile && tile.myAnswer != null ? str(tile.myAnswer) || null : null;
  const s2MyConf = clamp01(num(tile?.myAnswerConfidence, 0));
  let myAnswer = d.myAnswer;
  let myConf = d.myAnswerConfidence;
  if (s2My && s2MyConf >= 0.5) {
    myAnswer = s2My;
    myConf = s2MyConf;
  } else if (!s2My && d.myAnswer && myConf < 0.65 && d.rule === "english_cloze") {
    // Close-up could not confirm a letter -> do not assert a fuzzy cloze guess as certain.
    myConf = Math.min(myConf, 0.5);
  }

  // --- redLetter merge with cross-checks ---
  const s1L = d.redLetter;
  const s2LRaw = tile ? normalizeOptionLabel(tile.redLetter) || null : null;
  const s2LConf = clamp01(num(tile?.redLetterConfidence, 0));
  const s2L = s2LConf >= 0.7 ? s2LRaw : null;

  let chosenRed: string | null = null;
  let redConf = 0;
  let conflict = false;
  const candidates: string[] = [];
  const addCand = (v: string | null) => { if (v && !candidates.includes(v)) candidates.push(v); };

  if (s1L && s2L && s1L !== s2L) {
    // Disagreement across passes: if one matches AI independent solve use it tentatively, but always ask user.
    conflict = true;
    addCand(s1L);
    addCand(s2L);
    if (d.aiAnswer && candidates.includes(d.aiAnswer)) {
      chosenRed = d.aiAnswer;
    } else {
      chosenRed = s2LConf >= 0.85 ? s2L : s1L;
    }
    redConf = 0.5;
    notes.add(`两次识别红字母分别为 ${s1L} / ${s2L}，请核对`);
  } else {
    chosenRed = s1L || s2L;
    if (s1L && !s2L) {
      redConf = d.redLetterConfidence;
      // If close-up explicitly says "definitely no letter here" with high confidence, flag disagreement.
      if (tile && s2LConf >= 0.9) {
        conflict = true;
        addCand(s1L);
      }
    } else if (!s1L && s2L) {
      redConf = s2LConf;
      if (s2LConf < 0.85) conflict = true;
    } else if (s1L && s2L) {
      redConf = Math.max(redConf, s2LConf, 0.85);
    }
  }

  const aiComparable = normalizeCaptureAnswer(d.type, d.aiAnswer, d.options);
  const redAsAnswer = chosenRed ? normalizeCaptureAnswer(d.type, chosenRed, d.options) : null;
  if (chosenRed && aiComparable && redAsAnswer !== aiComparable && (d.type === "single" || d.type === "multiple")) {
    // Cross-validation between red letter and independent blind solve.
    conflict = true;
  }
  if (aiComparable) addCand(aiComparable);
  addCand(chosenRed);

  let verdict: CaptureVerdict = "uncertain";
  let basis = d.verdictBasis;
  let referenceAnswer: string | null = null;
  let referenceSource: CaptureReferenceSource = "ai_solved";

  if (redAsAnswer || (internal.redTextAnswer && d.type !== "single" && d.type !== "multiple")) {
    if (internal.redTextAnswer && !chosenRed) {
      referenceAnswer = internal.redTextAnswer;
      referenceSource = "red_text";
    } else {
      referenceAnswer = redAsAnswer || chosenRed;
      referenceSource = "red_letter";
    }
  } else {
    referenceAnswer = aiComparable ?? normalizeCaptureAnswer(d.type, d.aiAnswer, d.options);
    referenceSource = "ai_solved";
  }

  const answerEq = compareAnswerValues(d.type, myAnswer, referenceAnswer, d.options);
  const aiEq = compareAnswerValues(d.type, aiComparable, referenceAnswer, d.options);

  if (conflict) {
    verdict = "uncertain";
    const conflictMsg = chosenRed && aiComparable && redAsAnswer !== aiComparable
      ? `疑似红字母 ${chosenRed} 与 AI 独立参考解 ${aiComparable} 不一致（可能是红线交叉干扰），请对照原图确认正确答案。`
      : `两次笔迹识别对红字母判断不一致，请对照原图确认。`;
    basis = basis ? `${conflictMsg}（原备注：${basis}）` : conflictMsg;
  } else if (referenceSource === "red_letter" || referenceSource === "red_text") {
    if (referenceSource === "red_letter") {
      // 用户规则：红字母一般只标在错题旁
      if (d.redCheck && answerEq === true) verdict = "correct";
      else verdict = "wrong";
      basis = basis || `旁边标有红字母 ${referenceAnswer}（正确答案），判为错题。`;
    } else {
      // 旁边红字参考答案（填空/大题常见）
      if (answerEq === null) verdict = "uncertain";
      else verdict = answerEq ? "correct" : "wrong";
      basis = basis || `参考答案来自红笔书写（${referenceAnswer}）。`;
    }
  } else {
    // No red-letter answer -> AI reference solution comparison
    if (d.rule === "english_cloze") {
      if (d.redCheck) verdict = "correct";
      else if (answerEq === null) {
        // 没找到红字母的完形一般做对了（用户确认规则）
        verdict = "correct";
        basis = basis || "旁边未标红字母（一般表示做对），参考答案由 AI 语境解答给出。";
      } else if (answerEq) {
        verdict = "correct";
      } else {
        // 黑字识别与解答不同：只有黑字识别本身较可信时才判错，否则待确认避免误抓
        if (myConf >= 0.65) verdict = "wrong";
        else {
          verdict = "uncertain";
          conflict = true;
        }
      }
    } else {
      // 地理/普通科目标准规则
      if (myAnswer == null) {
        verdict = "uncertain";
        conflict = true;
        if (!basis) basis = "未能确认学生原答，参考答案由 AI 解答给出，请核对。";
      } else if (answerEq === true) {
        verdict = "correct";
      } else if (answerEq === false) {
        verdict = "wrong";
      } else {
        verdict = "uncertain";
        conflict = true;
      }
      if (d.redCheck && verdict === "wrong") {
        // 有大红勾却比对不一致 -> 不盲判
        verdict = "uncertain";
        conflict = true;
        basis = `题旁有红勾但识别原答 ${myAnswer} 与参考解 ${referenceAnswer} 不一致，请确认原答或答案。`;
      }
    }
    // Unmarked fill (e.g. 词汇站): user asked Blora 判对错并说明理由（语义等价如「向上地」算对）
    if (d.type === "fill" && referenceSource === "ai_solved") {
      if (myAnswer == null) {
        verdict = "uncertain";
        conflict = true;
      } else if (internal.s1Verdict === "correct" || internal.s1Verdict === "wrong" || internal.s1Verdict === "uncertain") {
        verdict = internal.s1Verdict;
      }
    }
  }
  void aiEq;

  const pendingReview = conflict || verdict === "uncertain";
  const includeInMistakes = verdict === "wrong" ? true : verdict === "correct" ? false : false;

  return {
    ...d,
    myAnswer,
    myAnswerConfidence: myConf,
    redLetter: chosenRed,
    redLetterConfidence: redConf || (chosenRed ? 0.8 : 0),
    referenceAnswer,
    referenceSource,
    verdict,
    verdictBasis: basis || (verdict === "correct" ? "作答与参考答案一致。" : verdict === "wrong" ? "作答与参考答案不一致。" : "需要人工核对。"),
    confidence: pendingReview ? Math.min(d.confidence, 0.7) : d.confidence,
    pendingReview,
    candidates,
    redNotes: Array.from(notes),
    includeInMistakes,
  };
}

/** Pure Stage-1 + optional Stage-2 merge used by engine and unit tests. */
export function buildCaptureResultFromPages(
  pages: Array<{
    pageInfo?: { title?: string; subject?: string; printedTimeLimitMin?: number | null };
    dims?: { w: number; h: number } | null;
    materials: unknown;
    items: RawStage1Item[];
    tileResults?: Stage2TileResult[];
  }>,
): CaptureResultPayload {
  const materials: CaptureMaterialDraft[] = [];
  const items: CaptureItemDraft[] = [];
  let title = "";
  let subject: string | null = null;
  let printedTimeLimitMin: number | null = null;

  pages.forEach((page, pageIdx) => {
    if (!title && page.pageInfo?.title) title = str(page.pageInfo.title);
    if (!subject && page.pageInfo?.subject) subject = str(page.pageInfo.subject) || null;
    if (printedTimeLimitMin == null && typeof page.pageInfo?.printedTimeLimitMin === "number" && page.pageInfo.printedTimeLimitMin > 0) {
      printedTimeLimitMin = Math.round(page.pageInfo.printedTimeLimitMin);
    }

    const materialKeys = new Map<string, string>();
    const rawMats = Array.isArray(page.materials) ? (page.materials as Array<Record<string, unknown>>) : [];
    rawMats.forEach((m, mi) => {
      const origKey = str(m.key) || `m${mi + 1}`;
      const mappedKey = `p${pageIdx}_${origKey}`;
      materialKeys.set(origKey, mappedKey);
      const rawFigs = Array.isArray(m.figures) ? (m.figures as Array<Record<string, unknown>>) : [];
      materials.push({
        key: mappedKey,
        text: str(m.text),
        numbers: Array.isArray(m.numbers) ? m.numbers.map(str).filter(Boolean) : [],
        figures: rawFigs
          .map((f) => ({
            label: str(f.label) || "配图",
            bbox: bboxToNorm1000(f.bbox, page.dims),
            sourceIndex: pageIdx,
          }))
          .filter((f) => f.bbox.length === 4),
      });
    });

    const tileMap = new Map<string, Stage2TileResult>();
    for (const t of page.tileResults ?? []) {
      const id = str(t.id);
      if (id) tileMap.set(id, t);
    }

    (page.items || []).forEach((raw, ii) => {
      const id = `p${pageIdx}_i${ii}`;
      const internal = baseDraftFromRaw(raw, id, pageIdx, materialKeys, page.dims);
      const tile = tileMap.get(id);
      const draft = evaluateItem(internal, tile);
      items.push(draft);
    });
  });

  return { title: title || "拍照识别", subject, printedTimeLimitMin, materials, items };
}

export function buildHandwritingTiles(
  items: CaptureItemDraft[],
  opts: { groupSize?: number; paddingX?: number; paddingY?: number } = {},
): Array<{ sourceIndex: number; itemIds: string[]; bbox: number[]; hasCloze: boolean }> {
  const groupSize = opts.groupSize ?? 4;
  const padX = opts.paddingX ?? 45;
  const padY = opts.paddingY ?? 28;
  const byPage = new Map<number, CaptureItemDraft[]>();
  for (const it of items) {
    if (it.bbox.length !== 4) continue;
    const list = byPage.get(it.sourceIndex) ?? [];
    list.push(it);
    byPage.set(it.sourceIndex, list);
  }
  const tiles: Array<{ sourceIndex: number; itemIds: string[]; bbox: number[]; hasCloze: boolean }> = [];
  for (const [sourceIndex, list] of byPage) {
    const sorted = [...list].sort((a, b) => a.bbox[1] - b.bbox[1]);
    for (let i = 0; i < sorted.length; i += groupSize) {
      const chunk = sorted.slice(i, i + groupSize);
      const x0 = Math.max(0, Math.min(...chunk.map((c) => c.bbox[0])) - padX);
      const y0 = Math.max(0, Math.min(...chunk.map((c) => c.bbox[1])) - padY);
      const x1 = Math.min(1000, Math.max(...chunk.map((c) => c.bbox[2])) + padX);
      const y1 = Math.min(1000, Math.max(...chunk.map((c) => c.bbox[3])) + padY);
      tiles.push({
        sourceIndex,
        itemIds: chunk.map((c) => c.id),
        bbox: [x0, y0, x1, y1],
        hasCloze: chunk.some((c) => c.rule === "english_cloze"),
      });
    }
  }
  return tiles;
}

// ---------------------------------------------------------------------------
// Native streaming multimodal call to CrewRouter (never switches model)
// ---------------------------------------------------------------------------

export function resolveCaptureModel(db: DB): string {
  const settings = getAgentSettings(db);
  const model = settings.visionModel || settings.textModel;
  if (!model) throw new Error("尚未选择模型：请先在「设置 → 模型」选择模型后再使用拍照识别。");
  return model;
}

async function fetchVisionStreamOnce(
  target: string,
  token: string,
  model: string,
  prompt: string,
  images: Array<{ path: string; mime: string }>,
): Promise<{ ok: boolean; status: number; content: string; errorText?: string }> {
  const contentParts: Array<Record<string, unknown>> = [
    { type: "text", text: prompt },
    ...images.map((img) => ({
      type: "image_url",
      image_url: { url: `data:${img.mime};base64,${fs.readFileSync(img.path).toString("base64")}` },
    })),
  ];
  const res = await fetch(target, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify({
      model,
      temperature: 0.1,
      max_tokens: 16000,
      stream: true,
      messages: [{ role: "user", content: contentParts }],
    }),
    signal: AbortSignal.timeout(300_000),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    return { ok: false, status: res.status, content: "", errorText: txt.slice(0, 400) };
  }
  const ct = res.headers.get("content-type") || "";
  if (!ct.includes("text/event-stream")) {
    const txt = await res.text();
    try {
      const j = JSON.parse(txt);
      return { ok: true, status: 200, content: j.choices?.[0]?.message?.content ?? txt };
    } catch {
      return { ok: true, status: 200, content: txt };
    }
  }
  let content = "";
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() || "";
    for (const line of lines) {
      const s = line.trim();
      if (!s.startsWith("data:")) continue;
      const payload = s.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const j = JSON.parse(payload);
        const delta = j.choices?.[0]?.delta?.content;
        if (typeof delta === "string") content += delta;
        else if (typeof j.choices?.[0]?.message?.content === "string") content += j.choices[0].message.content;
      } catch {
        // ignore partial/non-JSON keepalive lines
      }
    }
  }
  return { ok: true, status: 200, content };
}

export function extractJsonObjectFromText(text: string): Record<string, unknown> {
  const clean = (text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
  const a = clean.indexOf("{");
  const b = clean.lastIndexOf("}");
  if (a < 0 || b <= a) throw new Error(`模型未输出 JSON 结构（前 120 字：${clean.slice(0, 120) || "空"}）`);
  return JSON.parse(clean.slice(a, b + 1)) as Record<string, unknown>;
}

export type VisionStreamFn = (
  prompt: string,
  images: Array<{ path: string; mime: string }>,
) => Promise<Record<string, unknown>>;

export function makeDefaultVisionStreamFn(db: DB, config: AppConfig, userId: string): VisionStreamFn {
  return async (prompt, images) => {
    const model = resolveCaptureModel(db); // re-read each call; strictly user-configured model only
    const upstream = await resolveUpstream(db, config, userId);
    if (!upstream) throw new Error("尚未连接 CrewRouter 账号，无法调用拍照识别模型");
    const target = `${upstream.url}/v1/chat/completions`;
    let r = await fetchVisionStreamOnce(target, upstream.token, model, prompt, images);
    if (!r.ok && r.status === 401 && upstream.connectionId) {
      const fresh = await refreshConnection(db, config, upstream.connectionId);
      const newToken = decrypt(fresh.access_token_enc, config.masterKey);
      r = await fetchVisionStreamOnce(target, newToken, model, prompt, images);
    }
    if (!r.ok) {
      throw new Error(`拍照识别模型请求失败（HTTP ${r.status}）：${r.errorText || "无响应内容"}`);
    }
    if (!r.content.trim()) throw new Error("拍照识别模型返回了空内容");
    return extractJsonObjectFromText(r.content);
  };
}

// ---------------------------------------------------------------------------
// Capture persistence & async two-stage pipeline
// ---------------------------------------------------------------------------

export interface PhotoCaptureRow {
  id: string;
  user_id: string;
  mode: string;
  status: string;
  activity: string | null;
  title: string | null;
  subject: string | null;
  files_json: string;
  result_json: string;
  paper_id: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * 服务重启会中断进程内异步识别任务；启动时把卡在 queued/recognizing 的记录标为 failed，
 * 保留已上传原图并允许用户在界面上点击「重新识别」继续，而不是永远显示「识别中」。
 */
export function recoverInterruptedPhotoCaptures(db: DB): number {
  const now = new Date().toISOString();
  const r = db.prepare(
    "UPDATE photo_captures SET status = 'failed', activity = NULL, error = ?, updated_at = ? WHERE status IN ('queued', 'recognizing')",
  ).run("上次识别因服务重启中断（照片已保存，可点击「重新识别」继续）", now);
  return Number(r.changes ?? 0);
}

export function getCaptureRow(db: DB, id: string, userId?: string): PhotoCaptureRow | undefined {
  return (userId
    ? db.prepare("SELECT * FROM photo_captures WHERE id = ? AND user_id = ?").get(id, userId)
    : db.prepare("SELECT * FROM photo_captures WHERE id = ?").get(id)) as PhotoCaptureRow | undefined;
}

export function serializeCapture(db: DB, row: PhotoCaptureRow) {
  void db;
  const files = JSON.parse(row.files_json || "[]") as CaptureStoredFile[];
  const result = JSON.parse(row.result_json || "{}") as Partial<CaptureResultPayload>;
  const items = Array.isArray(result.items) ? result.items : [];
  return {
    id: row.id,
    mode: row.mode as CaptureMode,
    status: row.status as CaptureStatus,
    activity: row.activity,
    title: row.title,
    subject: row.subject,
    paperId: row.paper_id,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    files: files.map((f) => ({
      fileId: f.fileId,
      name: f.name,
      mime: f.mime,
      width: f.width,
      height: f.height,
      url: `/api/photo-captures/${row.id}/files/${f.fileId}`,
    })),
    result: {
      title: result.title || row.title || "",
      subject: result.subject ?? row.subject ?? null,
      printedTimeLimitMin: result.printedTimeLimitMin ?? null,
      materials: Array.isArray(result.materials) ? result.materials : [],
      items,
    },
    stats: {
      itemCount: items.length,
      wrongCount: items.filter((i) => i.verdict === "wrong").length,
      pendingCount: items.filter((i) => i.pendingReview || i.verdict === "uncertain").length,
      includeMistakeCount: items.filter((i) => i.includeInMistakes).length,
    },
  };
}

export async function createPhotoCapture(
  db: DB,
  config: AppConfig,
  userId: string,
  mode: CaptureMode,
  inputs: Array<{ name: string; mime: string; buffer: Buffer }>,
  visionFn?: VisionStreamFn,
): Promise<PhotoCaptureRow> {
  if (!inputs.length) throw new Error("请至少上传一张作业/试卷照片");
  if (inputs.length > MAX_CAPTURE_FILES) throw new Error(`单次最多上传 ${MAX_CAPTURE_FILES} 张照片`);
  for (const input of inputs) {
    if (!isImageUpload(input.name, input.mime)) throw new Error(`「${input.name}」不是图片文件：拍照识别仅支持 JPG/PNG/WebP 等图片`);
    if (input.buffer.length > MAX_CAPTURE_FILE_BYTES) throw new Error(`图片 ${input.name} 超过 20MB 限制`);
  }
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const dir = captureDir(config, id);
  fs.mkdirSync(dir, { recursive: true });

  const stored: CaptureStoredFile[] = [];
  for (const input of inputs) {
    const fileId = crypto.randomUUID();
    const ext = (path.extname(input.name) || ".jpg").toLowerCase().replace(/[^.a-z0-9]/g, "") || ".jpg";
    const storedName = `${fileId}${ext}`;
    fs.writeFileSync(path.join(dir, storedName), input.buffer);
    let dims: { width: number; height: number } | null = null;
    try { dims = await imageSize(input.buffer); } catch { /* non-critical */ }
    const safeMime = input.mime && input.mime.startsWith("image/") ? input.mime : "image/jpeg";
    stored.push({ fileId, storedName, name: input.name, mime: safeMime, width: dims?.width ?? null, height: dims?.height ?? null, bytes: input.buffer.length });
  }

  db.prepare(
    `INSERT INTO photo_captures (id, user_id, mode, status, activity, files_json, result_json, created_at, updated_at)
     VALUES (?, ?, ?, 'queued', ?, ?, '{}', ?, ?)`,
  ).run(id, userId, mode, "排队等待拍照识别…", JSON.stringify(stored), now, now);

  const streamFn = visionFn ?? makeDefaultVisionStreamFn(db, config, userId);
  void runPhotoCaptureRecognition(db, config, id, streamFn).catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    db.prepare("UPDATE photo_captures SET status = 'failed', error = ?, activity = NULL, updated_at = ? WHERE id = ?")
      .run(message, new Date().toISOString(), id);
  });

  return getCaptureRow(db, id)!;
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function runPhotoCaptureRecognition(
  db: DB,
  config: AppConfig,
  captureId: string,
  streamFn: VisionStreamFn,
): Promise<void> {
  const row = getCaptureRow(db, captureId);
  if (!row || row.status === "committed") return;
  const setActivity = (activity: string) => {
    db.prepare("UPDATE photo_captures SET activity = ? WHERE id = ?").run(activity, captureId);
  };
  db.prepare("UPDATE photo_captures SET status = 'recognizing', error = NULL, activity = ? WHERE id = ?")
    .run("Blora 正在通读照片、拆解题干与材料…", captureId);

  const stored = JSON.parse(row.files_json || "[]") as CaptureStoredFile[];
  const dir = captureDir(config, captureId);
  const files = stored.map((s) => ({ ...s, fullPath: path.join(dir, s.storedName) }));

  // Stage 1: whole-page structure extraction (per photo, 2-way parallel)
  const pageResults = await mapWithConcurrency(files, 2, async (f, idx) => {
    try {
      const raw = (await streamFn(buildStage1Prompt(f.width, f.height), [{ path: f.fullPath, mime: f.mime }])) as unknown as RawStage1Page;
      const items = Array.isArray(raw.items) ? raw.items : [];
      if (!items.length) throw new Error(`第 ${idx + 1} 张照片未识别出完整题目`);
      let dims = f.width && f.height ? { w: f.width, h: f.height } : null;
      if (!dims) { try { const sz = await imageSize(fs.readFileSync(f.fullPath)); dims = sz && sz.width && sz.height ? { w: sz.width, h: sz.height } : null; } catch { dims = null; } }
      return { ok: true as const, idx, raw, dims, error: null };
    } catch (err) {
      // One retry for format/timeout transient failures
      try {
        const raw = (await streamFn(`${buildStage1Prompt(f.width, f.height)}\n【重要】上一次输出未通过校验（${err instanceof Error ? err.message : String(err)}），请务必输出完整合法 JSON。`, [{ path: f.fullPath, mime: f.mime }])) as unknown as RawStage1Page;
        let dims = f.width && f.height ? { w: f.width, h: f.height } : null;
        if (!dims) { try { const sz = await imageSize(fs.readFileSync(f.fullPath)); dims = sz && sz.width && sz.height ? { w: sz.width, h: sz.height } : null; } catch { dims = null; } }
        return { ok: true as const, idx, raw, dims, error: null };
      } catch (err2) {
        return { ok: false as const, idx, raw: null, error: err2 instanceof Error ? err2.message : String(err2) };
      }
    }
  });

  const succeeded = pageResults.filter((p) => p.ok);
  if (succeeded.length === 0) {
    const msg = pageResults.map((p) => `第 ${p.idx + 1} 张：${p.error}`).join("；");
    db.prepare("UPDATE photo_captures SET status = 'failed', error = ?, activity = NULL WHERE id = ?")
      .run(`所有照片识别失败：${msg}`, captureId);
    return;
  }

  // Prepare per-page entries (preserve original photo index p.idx in sourceIndex)
  interface PageEntry {
    dims: { w: number; h: number } | null;
    sourceIndex: number;
    materialKeys: Map<string, string>;
    internals: InternalRawItem[];
    rawMaterials: Array<Record<string, unknown>>;
    rawTitle: string;
    rawSubject: string;
    rawTimeLimit: number | null;
  }
  const entries: PageEntry[] = succeeded.map((p, localIdx) => {
    const raw = p.raw!;
    const materialKeys = new Map<string, string>();
    const rawMaterials = (Array.isArray(raw.materials) ? (raw.materials as Array<Record<string, unknown>>) : []);
    rawMaterials.forEach((m, mi) => {
      const origKey = str(m.key) || `m${mi + 1}`;
      materialKeys.set(origKey, `p${p.idx}_${origKey}`);
    });
    const rawItems = Array.isArray(raw.items) ? raw.items : [];
    const dims = p.dims ?? (files[p.idx]?.width && files[p.idx]?.height ? { w: Number(files[p.idx].width), h: Number(files[p.idx].height) } : null);
    return {
      sourceIndex: p.idx,
      materialKeys,
      dims,
      internals: rawItems.map((r, ii) => baseDraftFromRaw(r, `p${localIdx}_i${ii}`, p.idx, materialKeys, dims)),
      rawMaterials,
      rawTitle: str(raw.title),
      rawSubject: str(raw.subject),
      rawTimeLimit: typeof raw.printedTimeLimitMin === "number" ? raw.printedTimeLimitMin : null,
    };
  });

  // Stage 2: 1:1 local handwriting verification tiles (group of up to 4 items per tile)
  const tilePlans: Array<{ sourceIndex: number; bbox: number[]; ids: string[]; numbers: string[]; hasCloze: boolean }> = [];
  for (const e of entries) {
    const drafts = e.internals.map((x) => x.draft);
    for (let i = 0; i < drafts.length; i += 4) {
      const chunk = drafts.slice(i, i + 4);
      const withBox = chunk.filter((c) => c.bbox.length === 4);
      if (!withBox.length) continue;
      const x0 = Math.max(0, Math.min(...withBox.map((c) => c.bbox[0])) - 50);
      const y0 = Math.max(0, Math.min(...withBox.map((c) => c.bbox[1])) - 28);
      const x1 = Math.min(1000, Math.max(...withBox.map((c) => c.bbox[2])) + 50);
      const y1 = Math.min(1000, Math.max(...withBox.map((c) => c.bbox[3])) + 28);
      tilePlans.push({
        sourceIndex: e.sourceIndex,
        bbox: [x0, y0, x1, y1],
        ids: chunk.map((c) => c.id),
        numbers: chunk.map((c) => c.number),
        hasCloze: chunk.some((c) => c.rule === "english_cloze"),
      });
    }
  }

  setActivity(`已拆出 ${entries.reduce((n, e) => n + e.internals.length, 0)} 小题，Blora 正在逐块放大复核笔迹与红字母（共 ${tilePlans.length} 块）…`);

  const stage2ById = new Map<string, Stage2TileResult>();
  let finishedCount = 0;
  await mapWithConcurrency(tilePlans, 3, async (plan) => {
    const f = files[plan.sourceIndex];
    if (f) {
      const prompt = buildStage2Prompt(plan.ids.map((id, idx) => ({ id, number: plan.numbers[idx] || "?" })), plan.hasCloze);
      try {
        const resp = (await streamFn(prompt, [{ path: f.fullPath, mime: f.mime }])) as { items?: Stage2TileResult[] };
        if (Array.isArray(resp.items)) {
          for (const it of resp.items) {
            const id = str(it.id);
            if (plan.ids.includes(id)) stage2ById.set(id, it);
          }
        }
      } catch (err) {
        console.warn(`[photo-capture] tile verification failed (non-fatal):`, err instanceof Error ? err.message : err);
      }
    }
    finishedCount++;
    setActivity(`Blora 正在逐块放大复核笔迹与红字母（已完成 ${finishedCount}/${tilePlans.length} 块）…`);
  });

  // Final merge
  const finalMaterials: CaptureMaterialDraft[] = [];
  const finalItems: CaptureItemDraft[] = [];
  let finalTitle = "";
  let finalSubject: string | null = null;
  let finalTimeLimit: number | null = null;

  for (const e of entries) {
    if (!finalTitle && e.rawTitle) finalTitle = e.rawTitle;
    if (!finalSubject && e.rawSubject) finalSubject = e.rawSubject;
    if (finalTimeLimit == null && e.rawTimeLimit != null && e.rawTimeLimit > 0) finalTimeLimit = Math.round(e.rawTimeLimit);

    for (const m of e.rawMaterials) {
      const key = e.materialKeys.get(str(m.key) || "") || `p${e.sourceIndex}_${finalMaterials.length}`;
      const rawFigs = Array.isArray(m.figures) ? (m.figures as Array<Record<string, unknown>>) : [];
      finalMaterials.push({
        key,
        text: str(m.text),
        numbers: Array.isArray(m.numbers) ? m.numbers.map(str).filter(Boolean) : [],
        figures: rawFigs
          .map((fig) => ({ label: str(fig.label) || "配图", bbox: bboxToNorm1000(fig.bbox, e.dims), sourceIndex: e.sourceIndex }))
          .filter((fig) => fig.bbox.length === 4),
      });
    }
    for (const internal of e.internals) {
      finalItems.push(evaluateItem(internal, stage2ById.get(internal.draft.id)));
    }
  }

  const payload: CaptureResultPayload = {
    title: finalTitle || (finalSubject ? `${finalSubject}拍照作业` : "拍照识别"),
    subject: finalSubject,
    printedTimeLimitMin: finalTimeLimit,
    materials: finalMaterials,
    items: finalItems,
  };
  db.prepare(
    `UPDATE photo_captures SET status = 'review', activity = NULL, title = ?, subject = ?, result_json = ?, updated_at = ? WHERE id = ?`,
  ).run(payload.title, payload.subject, JSON.stringify(payload), new Date().toISOString(), captureId);
}

// ---------------------------------------------------------------------------
// Commit (transactional): creates paper, questions, source files, mistake entries
// ---------------------------------------------------------------------------

export interface CommitCaptureResult {
  paperId: string;
  questionCount: number;
  mistakeCount: number;
}

function cleanType(v: unknown): CaptureItemDraft["type"] {
  const s = String(v || "");
  return (["single", "multiple", "judge", "fill", "essay"].includes(s) ? s : "fill") as CaptureItemDraft["type"];
}

function toAnswerJson(type: string, value: unknown): string {
  if (value == null || value === "") return "null";
  if (type === "single" || type === "multiple") {
    const s = String(value).trim().toUpperCase().replace(/选项/g, "");
    const letters = /^[A-Z]{1,4}$/.test(s) ? s.split("") : s.split(/[,，、\s]+/).map((x) => x.trim()).filter((x) => /^[A-Z]$/.test(x));
    if (letters.length) return JSON.stringify(Array.from(new Set(letters)));
    return JSON.stringify(value);
  }
  return JSON.stringify(typeof value === "string" ? value.trim() : value);
}

export function commitPhotoCapture(
  db: DB,
  config: AppConfig,
  captureId: string,
  userId: string,
  body: { title?: string; subject?: string; items?: CaptureItemDraft[]; materials?: CaptureMaterialDraft[]; printedTimeLimitMin?: number | null },
): CommitCaptureResult {
  const row = getCaptureRow(db, captureId, userId);
  if (!row) throw new Error("拍照记录不存在");
  if (row.status !== "review") throw new Error(row.status === "committed" ? "这批拍照已入库，请勿重复提交" : "识别尚未完成或已失败，暂不能入库");

  const stored = JSON.parse(row.files_json || "[]") as CaptureStoredFile[];
  const prevResult = JSON.parse(row.result_json || "{}") as CaptureResultPayload;
  const mode = (row.mode === "library" ? "library" : "mistake") as CaptureMode;
  const rawItems = Array.isArray(body.items) ? body.items : prevResult.items || [];
  const materials = Array.isArray(body.materials) ? body.materials : prevResult.materials || [];

  // Sanitize submitted items from client
  const items: CaptureItemDraft[] = rawItems.map((it, idx): CaptureItemDraft => {
    const type = cleanType(it.type);
    const options = parseOptions(it.options);
    return {
      id: str(it.id) || `c${idx}`,
      sourceIndex: Math.max(0, Math.min(Math.max(0, stored.length - 1), Number(it.sourceIndex) || 0)),
      number: str(it.number) || String(idx + 1),
      subLabel: str(it.subLabel),
      type,
      stem: str(it.stem),
      options,
      materialKey: it.materialKey == null ? null : str(it.materialKey) || null,
      myAnswer: it.myAnswer == null || str(it.myAnswer) === "" ? null : str(it.myAnswer),
      myAnswerConfidence: clamp01(num(it.myAnswerConfidence, 0.8)),
      redLetter: normalizeOptionLabel(it.redLetter) || null,
      redLetterConfidence: clamp01(num(it.redLetterConfidence, 0)),
      aiAnswer: it.aiAnswer == null ? null : str(it.aiAnswer) || null,
      referenceAnswer: normalizeCaptureAnswer(type, it.referenceAnswer, options),
      referenceSource: (["red_letter", "red_text", "ai_solved", "manual"].includes(it.referenceSource) ? it.referenceSource : "manual") as CaptureReferenceSource,
      redCheck: Boolean(it.redCheck),
      rule: it.rule === "english_cloze" ? "english_cloze" : "standard",
      verdict: (["correct", "wrong", "partial", "uncertain"].includes(it.verdict) ? it.verdict : "uncertain") as CaptureVerdict,
      verdictBasis: str(it.verdictBasis),
      confidence: clamp01(num(it.confidence, 0.8)),
      pendingReview: Boolean(it.pendingReview),
      candidates: Array.isArray(it.candidates) ? it.candidates.map(str).filter(Boolean) : [],
      redNotes: Array.isArray(it.redNotes) ? it.redNotes.map(str).filter(Boolean) : [],
      evidence: str(it.evidence),
      bbox: sanitizeBBox(it.bbox),
      includeInMistakes: Boolean(it.includeInMistakes),
    };
  }).filter((it) => it.stem || it.options.length || it.myAnswer || it.referenceAnswer);

  if (!items.length) throw new Error("没有可入库的题目");

  const mistakeTargets = items.filter((it) => it.includeInMistakes);
  if (mode === "mistake" && mistakeTargets.length === 0) {
    throw new Error("请至少勾选一道要收入错题本的题目（或改判为「错」会自动勾选）");
  }
  const questionsToInsert = mode === "mistake" ? mistakeTargets : items;

  const title = str(body.title) || str(prevResult.title) || (mode === "mistake" ? "拍照错题" : "拍照试卷");
  const subject = body.subject !== undefined ? str(body.subject) || null : (row.subject ?? prevResult.subject ?? null);
  const printedTimeLimit = body.printedTimeLimitMin !== undefined
    ? (typeof body.printedTimeLimitMin === "number" && body.printedTimeLimitMin >= 5 && body.printedTimeLimitMin <= 600 ? Math.round(body.printedTimeLimitMin) : null)
    : (prevResult.printedTimeLimitMin ?? null);

  const now = new Date().toISOString();
  const paperId = crypto.randomUUID();
  const paperDir = path.join(config.filesDir, paperId);
  fs.mkdirSync(paperDir, { recursive: true });

  // Copy original photos into paper's files so /api/papers/:id/sources and /source work natively
  const srcUrlsByIndex: string[] = [];
  const copiedSourceNames: string[] = [];
  stored.forEach((s, index) => {
    const srcPath = path.join(captureDir(config, captureId), s.storedName);
    if (!fs.existsSync(srcPath)) return;
    const ext = path.extname(s.storedName) || ".jpg";
    const storedFileName = `source_${index + 1}${ext}`;
    fs.copyFileSync(srcPath, path.join(paperDir, storedFileName));
    const buf = fs.readFileSync(srcPath);
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    db.prepare(
      `INSERT INTO files (id, user_id, paper_id, kind, name, mime, sha256, bytes, width, height, page, role, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'question', ?)`,
    ).run(crypto.randomUUID(), userId, paperId, `source:${storedFileName}`, s.name, s.mime, sha256, buf.length, s.width, s.height, index + 1, now);
    copiedSourceNames.push(storedFileName);
  });
  for (let i = 0; i < stored.length; i++) {
    srcUrlsByIndex.push(`/api/papers/${paperId}/source?index=${i}`);
  }

  const materialMap = new Map(materials.map((m) => [m.key, m]));

  const runTx = db.transaction(() => {
    db.prepare(
      `INSERT INTO papers (id, user_id, title, subject, status, parse_status, source_name, source_mime, exam_duration_min, exam_duration_source, origin, hide_in_library, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'published', 'ready', ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      paperId,
      userId,
      title.slice(0, 200),
      subject,
      stored[0]?.name ?? null,
      stored[0]?.mime ?? null,
      printedTimeLimit,
      printedTimeLimit != null ? "printed" : null,
      mode === "mistake" ? "photo_capture" : "import",
      mode === "mistake" ? 1 : 0,
      now,
      now,
    );

    const timeWeights = questionsToInsert.map((q) => {
      const kind = examCompositionKind(q, subject);
      if (kind) return compositionSpec(kind, q).targetTimeSec / 60;
      return q.type === "essay" ? 12 : q.type === "fill" ? 6 : 5;
    });
    const plannedSec = printedTimeLimit && printedTimeLimit * 60 >= questionsToInsert.length * 10
      ? applyCompositionBudgets(questionsToInsert, normalizeTimePlan(timeWeights, printedTimeLimit * 60), printedTimeLimit * 60, subject)
      : questionsToInsert.map(() => null);

    questionsToInsert.forEach((it, idx) => {
      const qId = crypto.randomUUID();
      const mat = it.materialKey ? materialMap.get(it.materialKey) : undefined;
      // Attach material figures to item figures; also any figures bbox directly inside this item's bbox are covered by stem/source.
      const figureList: CaptureFigure[] = [];
      if (mat) {
        for (const f of mat.figures) {
          if (!figureList.some((x) => x.label === f.label && x.sourceIndex === f.sourceIndex)) {
            figureList.push({
              label: f.label,
              bbox: f.bbox,
              sourceIndex: f.sourceIndex,
              sourceUrl: srcUrlsByIndex[f.sourceIndex] ?? null,
            });
          }
        }
      }

      const explanationParts: string[] = [];
      if (it.referenceSource === "red_letter" && it.referenceAnswer) explanationParts.push(`红笔标注正确答案：${it.referenceAnswer}。`);
      if (it.verdictBasis) explanationParts.push(it.verdictBasis);
      if (it.redNotes.length) explanationParts.push(`红笔笔记：${it.redNotes.join("；")}。`);
      const explanation = explanationParts.join("\n") || null;

      const captureMeta = {
        sourceIndex: it.sourceIndex,
        bbox: it.bbox,
        redLetter: it.redLetter,
        redCheck: it.redCheck,
        verdict: it.verdict,
        verdictBasis: it.verdictBasis,
        referenceSource: it.referenceSource,
        redNotes: it.redNotes,
        myAnswerConfidence: it.myAnswerConfidence,
        captureId,
        figures: figureList,
      };

      db.prepare(
        `INSERT INTO questions (id, paper_id, user_id, sort_order, number, type, stem, material, material_group, options_json, answer_json, explanation, knowledge_points_json, difficulty, score, suggested_time_sec, confidence, answer_status, anchors_json, student_answer, capture_meta_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        qId,
        paperId,
        userId,
        idx + 1,
        it.subLabel ? `${it.number}(${it.subLabel.replace(/[()]/g, "")})` : it.number,
        it.type,
        it.stem,
        mat?.text || null,
        mat ? mat.key : null,
        JSON.stringify(it.options.map((o) => ({ key: o.label, text: o.text }))),
        toAnswerJson(it.type, it.referenceAnswer),
        explanation,
        plannedSec[idx],
        it.confidence,
        it.verdict === "uncertain" ? "uncertain" : "confirmed",
        JSON.stringify([{ sourceIndex: it.sourceIndex, bbox: it.bbox }]),
        it.myAnswer,
        JSON.stringify(captureMeta),
        now,
        now,
      );

      if (it.includeInMistakes) {
        const analysis = {
          title: `${subject || "错题"} · 第 ${it.number} 题`,
          errorType: "other",
          priority: it.verdict === "wrong" ? "high" : "medium",
          consolidation: "needs_work",
          rootCause: `纸上当时作答：${it.myAnswer ?? "未能辨认/未作答"}。${it.verdictBasis || ""}`.trim(),
          correctApproach: `参考答案：${it.referenceAnswer ?? "（待补充）"}${it.redNotes.length ? `\n红笔笔记：${it.redNotes.join("；")}` : ""}`,
          keyTakeaway: "",
          tags: Array.from(new Set(["拍照收录", ...(mat ? ["含共用材料"] : [])])),
          knowledgePoints: [],
          reviewTips: "重练时先遮住参考答案独立作答，提交后对比「纸上当时作答」。",
        };
        db.prepare(
          `INSERT OR IGNORE INTO mistake_entries (id, user_id, question_id, paper_id, title, analysis_json, status, user_note, analyzed_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'analyzed', ?, ?, ?, ?)`,
        ).run(
          crypto.randomUUID(),
          userId,
          qId,
          paperId,
          analysis.title.slice(0, 80),
          JSON.stringify(analysis),
          it.redNotes.length ? `红笔笔记：${it.redNotes.join("；")}` : null,
          now,
          now,
          now,
        );
      }
    });

    db.prepare("UPDATE photo_captures SET status = 'committed', paper_id = ?, title = ?, subject = ?, activity = NULL, updated_at = ? WHERE id = ?")
      .run(paperId, title.slice(0, 200), subject, now, captureId);
  });
  runTx();

  return { paperId, questionCount: questionsToInsert.length, mistakeCount: mistakeTargets.length };
}
