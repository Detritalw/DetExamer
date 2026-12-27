import {
  IconBookmark,
  IconEssay,
  IconHighlight,
  IconUnderline,
  IconWarning,
  IconDocumentText,
  IconPen,
  IconCheck,
} from "../icons";

export type EssayKindName =
  | "typo"
  | "grammar"
  | "punctuation"
  | "wording"
  | "content"
  | "structure"
  | "highlight";

export const ESSAY_KIND_META: Record<
  EssayKindName,
  { label: string; short: string; className: string; color: string; Icon: typeof IconEssay }
> = {
  typo: { label: "错别字 / 拼写", short: "错字", className: "ea-k-typo", color: "#dc3b3b", Icon: IconPen },
  grammar: { label: "语病 / 语法", short: "语病", className: "ea-k-grammar", color: "#e5484d", Icon: IconWarning },
  punctuation: { label: "标点误用", short: "标点", className: "ea-k-punctuation", color: "#d97706", Icon: IconUnderline },
  wording: { label: "用词 / 句式优化", short: "用词", className: "ea-k-wording", color: "#c97b12", Icon: IconUnderline },
  content: { label: "立意 / 内容建议", short: "立意内容", className: "ea-k-content", color: "#4f6ef7", Icon: IconEssay },
  structure: { label: "结构 / 衔接建议", short: "结构", className: "ea-k-structure", color: "#8b5cf6", Icon: IconBookmark },
  highlight: { label: "亮点好句", short: "亮点", className: "ea-k-highlight", color: "#16a34a", Icon: IconHighlight },
};

export function kindMeta(kind: string) {
  return ESSAY_KIND_META[(kind as EssayKindName)] ?? ESSAY_KIND_META.wording;
}

export interface EssayAnnotation {
  id: string;
  kind: string;
  paragraphIndex: number | null;
  scope: "span" | "paragraph" | "global";
  quote: string;
  prefix?: string;
  suffix?: string;
  title: string;
  comment: string;
  replacement: string;
  severity?: string;
  start: number | null;
  end: number | null;
  placed: boolean;
  matchedBy?: string;
  ambiguous?: boolean;
  ignored?: boolean;
}

export interface EssayDimension {
  key: string;
  label: string;
  score: number;
  maxScore: number;
  comment?: string;
}

export interface EssayTypoItem {
  wrong: string;
  right: string;
  count: number;
  active: boolean;
}

export interface EssayDeduction {
  type: string;
  label: string;
  points: number;
  detail?: string;
  typoItems?: EssayTypoItem[];
  needsConfirm?: boolean;
}

export interface EssayPolishExample {
  quote: string;
  revised: string;
  reason: string;
  start: number | null;
  end: number | null;
  placed: boolean;
}

export interface PrevAnnotationStatusItem {
  annotationId: string;
  index: number;
  kind: string;
  quote: string;
  title: string;
  comment: string;
  status: "resolved" | "partial" | "persisting";
  note: string;
  currentStart: number | null;
  currentEnd: number | null;
}

export interface EssayComparison {
  prevScore: number | null;
  currentScore: number;
  maxScore: number;
  delta: number | null;
  summary?: string;
  crossVersion?: boolean;
  fromVersion?: number;
  toVersion?: number;
  dimensionChanges: Array<{
    key: string;
    label: string;
    prevScore: number | null;
    currentScore: number;
    maxScore: number;
    delta: number | null;
  }>;
  annotationStats: {
    prevTotal: number;
    resolved: number;
    partial: number;
    persisting: number;
    currentTotal?: number;
    newCount: number;
  };
  prevAnnotationStatus: PrevAnnotationStatusItem[];
}

export interface EssayReview {
  id: string;
  sessionId: string;
  versionNo: number;
  parentReviewId: string | null;
  essayText: string;
  sourceType: string;
  status: "transcribing" | "draft" | "reviewing" | "ready" | "failed" | string;
  activity: string | null;
  wordCount: number;
  totalScore: number | null;
  maxScore: number | null;
  band: string | null;
  dimensions: EssayDimension[];
  deductions: EssayDeduction[];
  themeAnalysis: Record<string, string>;
  summary: string;
  topSuggestions: string[];
  annotations: EssayAnnotation[];
  polishExamples: EssayPolishExample[];
  englishChecks: {
    requiredPoints?: Array<{ point: string; covered: boolean; note?: string }>;
    openingContinuity?: Array<{ paragraph: number; openingSentence: string; linked: boolean; comment?: string }>;
    wordCountNote?: string;
  };
  comparison: EssayComparison | null;
  error: string | null;
  inMistakes: boolean;
  model: string | null;
  files: Array<{ fileId: string; name: string; mime: string; url: string }>;
  createdAt: string;
  updatedAt: string;
}

export interface EssayVersionSummary {
  id: string;
  versionNo: number;
  parentReviewId: string | null;
  status: string;
  activity: string | null;
  sourceType: string;
  totalScore: number | null;
  maxScore: number | null;
  band: string | null;
  wordCount: number;
  inMistakes: boolean;
  delta: number | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EssaySessionSummary {
  id: string;
  title: string;
  subject: string | null;
  essayKind: string;
  maxScore: number;
  rubricText: string;
  customTargetWordCount: number | null;
  promptMaterial: string;
  promptRequirements: string;
  questionId: string | null;
  versionCount: number;
  latestReadyScore: number | null;
  latestReadyMaxScore: number | null;
  latestBand: string | null;
  latestReadyReviewId: string | null;
  latestReviewId: string | null;
  latestVersionNo: number;
  activeStatus: string | null;
  activity: string | null;
  delta: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface EssaySessionInfo {
  id: string;
  title: string;
  subject: string | null;
  essayKind: string;
  maxScore: number;
  rubricText: string;
  customTargetWordCount: number | null;
  promptMaterial: string;
  promptRequirements: string;
  questionId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RubricDimensionDef {
  key: string;
  label: string;
  maxScore: number;
}

export interface EssayRubric {
  id: string;
  kind: string;
  label: string;
  subject: string;
  defaultMaxScore: number;
  defaultTargetWordCount: number;
  wordUnit: "字" | "词";
  dimensions: RubricDimensionDef[];
  bands: Array<{ name: string; min: number; max: number; description: string }>;
  promptText: string;
  isCustom?: boolean;
}

export const ESSAY_KIND_LABEL: Record<string, string> = {
  chinese_gaokao: "高考语文 60 分",
  english_practical: "英语应用文 15 分",
  english_continuation: "英语读后续写 25 分",
  custom: "自定义评分细则",
};

export const SOURCE_TYPE_LABEL: Record<string, string> = {
  photo: "拍照上传",
  ink: "手写笔作答",
  text: "键盘输入",
  doc: "文档导入",
  revision: "修改复评",
};

export interface EssaySegment {
  start: number;
  end: number;
  text: string;
  annotationIds: string[];
}

/** 与后端一致的边界切片：重叠批注切分成互不重叠的片段，相邻同批注片段合并。 */
export function buildSegments(text: string, annotations: EssayAnnotation[]): EssaySegment[] {
  const active = annotations.filter(
    (a) => a.placed && !a.ignored && a.start !== null && a.end !== null && a.start >= 0 && a.end > a.start && a.end <= text.length,
  );
  const bounds = new Set<number>([0, text.length]);
  for (const a of active) {
    bounds.add(a.start!);
    bounds.add(a.end!);
  }
  const sorted = Array.from(bounds).sort((a, b) => a - b);
  const out: EssaySegment[] = [];
  for (let i = 0; i < sorted.length - 1; i++) {
    const s = sorted[i];
    const e = sorted[i + 1];
    if (e <= s) continue;
    const ids = active.filter((a) => a.start! <= s && a.end! >= e).map((a) => a.id);
    const prev = out[out.length - 1];
    if (prev && prev.end === s && prev.annotationIds.join("|") === ids.join("|")) {
      prev.end = e;
      prev.text = text.slice(prev.start, prev.end);
    } else {
      out.push({ start: s, end: e, text: text.slice(s, e), annotationIds: ids });
    }
  }
  return out;
}

export function essayLengthHint(text: string, isEnglish: boolean): string {
  if (isEnglish) {
    const n = text.match(/[A-Za-z0-9]+(?:['’][A-Za-z]+)?/g)?.length ?? 0;
    return `${n} 词`;
  }
  const cjk = text.match(/[㐀-鿿豈-﫿]/g)?.length ?? 0;
  const w = text.replace(/[㐀-鿿豈-﫿]/g, " ").match(/[A-Za-z0-9]+/g)?.length ?? 0;
  return `${cjk + w} 字`;
}

export async function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fallback below */ }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
