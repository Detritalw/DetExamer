/**
 * 作文批注锚点定位与正文切片纯函数。
 * 绝不让模型直接给字符偏移：模型给逐字 quote + 上下文，后端精确/消歧/模糊匹配定位。
 */

export const ANNOTATION_KINDS = [
  "typo",
  "grammar",
  "punctuation",
  "wording",
  "content",
  "structure",
  "highlight",
] as const;

export type AnnotationKind = (typeof ANNOTATION_KINDS)[number];

export interface AnchoredAnnotation {
  id: string;
  kind: AnnotationKind;
  paragraphIndex: number | null;
  scope: "span" | "paragraph" | "global";
  quote: string;
  prefix: string;
  suffix: string;
  title: string;
  comment: string;
  replacement: string;
  severity: "major" | "minor" | "praise";
  start: number | null;
  end: number | null;
  placed: boolean;
  matchedBy: "exact" | "context" | "fuzzy" | "unplaced";
  ambiguous?: boolean;
  ignored?: boolean;
}

interface ParagraphSpan {
  index: number;
  start: number;
  end: number;
}

function normalizeKind(v: unknown): AnnotationKind {
  const s = String(v ?? "").trim().toLowerCase();
  if ((ANNOTATION_KINDS as readonly string[]).includes(s)) return s as AnnotationKind;
  // 常见同义说法归一
  if (["spelling", "spell", "错字", "拼写"].includes(s)) return "typo";
  if (["grammar_error", "语病", "语法"].includes(s)) return "grammar";
  if (["punct", "标点"].includes(s)) return "punctuation";
  if (["vocab", "diction", "word", "用词", "词汇"].includes(s)) return "wording";
  if (["idea", "theme", "content_idea", "立意", "内容"].includes(s)) return "content";
  if (["cohesion", "organization", "transition", "结构", "衔接"].includes(s)) return "structure";
  if (["praise", "good", "highlight_sentence", "亮点", "表扬"].includes(s)) return "highlight";
  return "wording";
}

export function splitParagraphSpans(text: string): ParagraphSpan[] {
  const spans: ParagraphSpan[] = [];
  let cursor = 0;
  const lines = text.split("\n");
  for (const line of lines) {
    const lineStart = cursor;
    const lineEnd = cursor + line.length;
    if (line.trim()) {
      const lead = line.length - line.trimStart().length;
      const trail = line.length - line.trimEnd().length;
      spans.push({ index: spans.length, start: lineStart + lead, end: lineEnd - trail });
    }
    cursor = lineEnd + 1;
  }
  return spans;
}

function collectMatches(text: string, needle: string): number[] {
  const out: number[] = [];
  if (!needle) return out;
  let pos = text.indexOf(needle);
  while (pos >= 0) {
    out.push(pos);
    pos = text.indexOf(needle, pos + 1);
  }
  return out;
}

function scoreByContext(text: string, pos: number, quoteLen: number, prefix: string, suffix: string): number {
  let score = 0;
  if (prefix) {
    const p = prefix.replace(/\s+/g, "");
    const before = text.slice(Math.max(0, pos - prefix.length - 6), pos).replace(/\s+/g, "");
    if (p && before.endsWith(p)) score += 3;
    else if (p && before.endsWith(p.slice(-Math.min(4, p.length)))) score += 1.5;
  }
  if (suffix) {
    const s = suffix.replace(/\s+/g, "");
    const after = text.slice(pos + quoteLen, pos + quoteLen + suffix.length + 6).replace(/\s+/g, "");
    if (s && after.startsWith(s)) score += 3;
    else if (s && after.startsWith(s.slice(0, Math.min(4, s.length)))) score += 1.5;
  }
  return score;
}

function normalizeWithMap(text: string, baseStart: number): { norm: string; origIdx: number[] } {
  const chars: string[] = [];
  const origIdx: number[] = [];
  const punctMap: Record<string, string> = {
    "，": ",", "。": ".", "、": ",", "；": ";", "：": ":", "？": "?", "！": "!",
    "“": "\"", "”": "\"", "‘": "'", "’": "'", "（": "(", "）": ")", "《": "<", "》": ">",
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (/\s/.test(ch)) continue;
    chars.push(punctMap[ch] ?? ch);
    origIdx.push(baseStart + i);
  }
  return { norm: chars.join(""), origIdx };
}

function levenshteinSim(a: string, b: string): number {
  const la = a.length;
  const lb = b.length;
  if (!la && !lb) return 1;
  if (!la || !lb) return 0;
  if (Math.abs(la - lb) > Math.max(la, lb) * 0.4) return 0;
  let prev = new Int32Array(lb + 1);
  let curr = new Int32Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    let rowMin = curr[0];
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const v = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      curr[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > Math.max(la, lb) * 0.45) return 0;
    const t = prev; prev = curr; curr = t;
  }
  return 1 - prev[lb] / Math.max(la, lb);
}

function fuzzyLocateInRange(text: string, rangeStart: number, rangeEnd: number, quote: string): { start: number; end: number; score: number } | null {
  const target = normalizeWithMap(quote, 0).norm;
  if (target.length < 4) return null;
  const region = text.slice(rangeStart, rangeEnd);
  const { norm, origIdx } = normalizeWithMap(region, rangeStart);
  if (norm.length < Math.max(4, Math.floor(target.length * 0.6))) return null;
  const minLen = Math.max(3, Math.floor(target.length * 0.75));
  const maxLen = Math.ceil(target.length * 1.25);
  let best: { start: number; end: number; score: number } | null = null;
  for (let i = 0; i < norm.length; i++) {
    const upper = Math.min(norm.length - i, maxLen);
    if (upper < minLen) continue;
    for (let len = minLen; len <= upper; len++) {
      // 先快速跳过长度悬殊或相似度上限不足的窗口
      const window = norm.slice(i, i + len);
      const sim = levenshteinSim(target, window);
      if (sim < 0.8) continue;
      if (!best || sim > best.score + 1e-6) {
        const sOrig = origIdx[i];
        const eOrig = origIdx[i + len - 1] + 1;
        best = { start: sOrig, end: eOrig, score: sim };
      }
    }
  }
  if (!best) return null;
  // 收缩两端空白，避免下划线画到空格上
  while (best.start < best.end && /\s/.test(text[best.start])) best.start++;
  while (best.end > best.start && /\s/.test(text[best.end - 1])) best.end--;
  return best.end > best.start ? best : null;
}

export function resolveAnnotationOffsets(text: string, rawItems: unknown): AnchoredAnnotation[] {
  const source: unknown[] = Array.isArray(rawItems) ? rawItems : [];
  const paras = splitParagraphSpans(text);
  const results: AnchoredAnnotation[] = [];

  source.slice(0, 120).forEach((raw, idx) => {
    const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const kind = normalizeKind(o.kind);
    const quote = String(o.quote ?? "").trim().slice(0, 200);
    const prefix = String(o.prefix ?? "").trim().slice(0, 60);
    const suffix = String(o.suffix ?? "").trim().slice(0, 60);
    const replacement = String(o.replacement ?? "").trim().slice(0, 300);
    const comment = String(o.comment ?? o.note ?? o.feedback ?? "").trim().slice(0, 1500);
    const defaultTitle: Record<AnnotationKind, string> = {
      typo: "错别字/拼写", grammar: "语法/语病", punctuation: "标点", wording: "用词优化",
      content: "内容/立意建议", structure: "结构/衔接建议", highlight: "亮点好句",
    };
    let paragraphIndex: number | null = null;
    const rawP = Number(o.paragraphIndex);
    if (Number.isInteger(rawP) && rawP >= 0) {
      // 支持 0 起或 1 起：优先按 0 起索引有效则用，否则按 1 起转换
      if (rawP < paras.length) paragraphIndex = rawP;
      else if (rawP - 1 < paras.length) paragraphIndex = rawP - 1;
    }
    const hasExplicitScope = typeof o.scope === "string" && ["span", "paragraph", "global"].includes(o.scope);
    const scope: AnchoredAnnotation["scope"] = quote && (!hasExplicitScope || o.scope === "span")
      ? "span"
      : (o.scope === "global" ? "global" : (quote ? "span" : "paragraph"));
    const title = String(o.title || defaultTitle[kind]).trim().slice(0, 80);
    const sevRaw = String(o.severity ?? "").toLowerCase();
    const severity: AnchoredAnnotation["severity"] = kind === "highlight" ? "praise" : (sevRaw === "major" || sevRaw === "major_issue" ? "major" : "minor");

    const base: AnchoredAnnotation = {
      id: String(o.id || `ann-${idx + 1}`),
      kind,
      paragraphIndex,
      scope,
      quote,
      prefix,
      suffix,
      title,
      comment,
      replacement,
      severity,
      start: null,
      end: null,
      placed: false,
      matchedBy: "unplaced",
    };

    if (!quote || scope !== "span") {
      results.push(base);
      return;
    }

    // 1. 指定段落内精确匹配
    const para = paragraphIndex !== null ? paras[paragraphIndex] : null;
    if (para) {
      const matches = collectMatches(text.slice(para.start, para.end), quote).map((m) => m + para.start);
      if (matches.length) {
        let chosen = matches[0];
        let matchedBy: AnchoredAnnotation["matchedBy"] = "exact";
        if (matches.length > 1) {
          const scored = matches.map((p) => ({ p, s: scoreByContext(text, p, quote.length, prefix, suffix) })).sort((a, b) => b.s - a.s);
          if (scored[0].s > scored[1].s || scored[0].s >= 3) {
            chosen = scored[0].p;
            matchedBy = "context";
          }
        }
        results.push({ ...base, start: chosen, end: chosen + quote.length, placed: true, matchedBy, ...(matches.length > 1 && matchedBy === "exact" ? { ambiguous: true } : {}) });
        return;
      }
    }

    // 2. 全文精确匹配（带前后文消歧）
    const all = collectMatches(text, quote);
    if (all.length) {
      const scored = all.map((p) => ({ p, s: scoreByContext(text, p, quote.length, prefix, suffix) })).sort((a, b) => b.s - a.s);
      const hasContext = Boolean(prefix || suffix);
      if (all.length === 1 || (hasContext && scored[0].s > scored[1].s)) {
        const chosen = scored[0].p;
        results.push({ ...base, start: chosen, end: chosen + quote.length, placed: true, matchedBy: hasContext && all.length > 1 ? "context" : "exact" });
        return;
      }
      results.push({ ...base, start: all[0], end: all[0] + quote.length, placed: true, matchedBy: "exact", ambiguous: all.length > 1 });
      return;
    }

    // 3. 模糊匹配（先指定段落后全文），相似度阈值 0.8
    const ranges: Array<[number, number]> = [];
    if (para) ranges.push([para.start, para.end]);
    if (quote.length >= 4) {
      let best: { start: number; end: number; score: number } | null = null;
      for (const [s, e] of ranges) {
        const r = fuzzyLocateInRange(text, s, e, quote);
        if (r && (!best || r.score > best.score)) best = r;
        if (best && best.score >= 0.96) break;
      }
      if (!best || best.score < 0.86) {
        const whole = fuzzyLocateInRange(text, 0, text.length, quote);
        if (whole && (!best || whole.score > best.score)) best = whole;
      }
      if (best && best.score >= 0.8) {
        results.push({ ...base, start: best.start, end: best.end, placed: true, matchedBy: "fuzzy" });
        return;
      }
    }

    // 4. 未定位：不画线，归入侧栏建议
    results.push(base);
  });

  return results;
}

export interface EssaySegment {
  start: number;
  end: number;
  text: string;
  annotationIds: string[];
}

/**
 * 边界切片分段器：把所有已定位批注的 start/end 切开成互不重叠的原子片段，
 * 每个片段携带覆盖它的 annotationIds（相邻且批注集相同的片段自动合并）。
 */
export function buildSegments(text: string, annotations: Array<Partial<AnchoredAnnotation>>): EssaySegment[] {
  const active = annotations.filter(
    (a) => a && a.placed !== false && !a.ignored && typeof a.start === "number" && typeof a.end === "number"
      && a.start >= 0 && a.end > a.start && a.end <= text.length,
  ) as Array<AnchoredAnnotation & { start: number; end: number }>;
  const bounds = new Set<number>([0, text.length]);
  for (const a of active) {
    bounds.add(a.start);
    bounds.add(a.end);
  }
  const sorted = Array.from(bounds).sort((a, b) => a - b);
  const out: EssaySegment[] = [];
  for (let i = 0; i < sorted.length - 1; i++) {
    const s = sorted[i];
    const e = sorted[i + 1];
    if (e <= s) continue;
    const ids = active
      .filter((a) => a.start <= s && a.end >= e)
      .map((a) => a.id);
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

/** 只给客观可替换类批注生成替换草稿（不自动替换立意/结构建议，避免代写）。 */
export const REPLACEMENT_KINDS = new Set<AnnotationKind>(["typo", "grammar", "punctuation", "wording"]);

export function applyReplacements(
  text: string,
  annotations: Array<Partial<AnchoredAnnotation>>,
  selectedIds?: string[],
): { text: string; appliedIds: string[] } {
  const selected = selectedIds ? new Set(selectedIds) : null;
  const candidates = annotations
    .filter((a): a is AnchoredAnnotation & { start: number; end: number } =>
      Boolean(a && a.id && a.placed !== false && !a.ignored
        && typeof a.start === "number" && typeof a.end === "number"
        && a.start >= 0 && a.end > a.start && a.end <= text.length
        && typeof a.replacement === "string" && a.replacement.trim().length > 0
        && (a.kind ? REPLACEMENT_KINDS.has(a.kind as AnnotationKind) : true)
        && (!selected || selected.has(a.id!))),
    )
    .sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));

  const chosen: Array<AnchoredAnnotation & { start: number; end: number }> = [];
  let cursor = 0;
  for (const c of candidates) {
    if (c.start < cursor) continue; // 跳过区间重叠的替换，保留前一条非重叠项
    chosen.push(c);
    cursor = c.end;
  }
  let out = text;
  for (const c of [...chosen].reverse()) {
    out = out.slice(0, c.start) + c.replacement + out.slice(c.end);
  }
  return { text: out, appliedIds: chosen.map((c) => c.id) };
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

export function buildComparison(input: {
  prevScore: number | null;
  currentScore: number;
  maxScore: number;
  prevDimensions: Array<{ key?: string; label: string; score: number; maxScore: number }>;
  currentDimensions: Array<{ key: string; label: string; score: number; maxScore: number }>;
  prevAnnotations: Array<Partial<AnchoredAnnotation>>;
  currentAnnotations: Array<Partial<AnchoredAnnotation>>;
  currentText: string;
  rawVerdicts: unknown;
}): Record<string, unknown> {
  const rawList = Array.isArray(input.rawVerdicts) ? input.rawVerdicts : [];
  const rawByKey = new Map<number, { status: string; note: string }>();
  for (const v of rawList) {
    if (!v || typeof v !== "object") continue;
    const o = v as Record<string, unknown>;
    const n = Number(o.prevIndex);
    if (!Number.isInteger(n)) continue;
    rawByKey.set(n, { status: String(o.status ?? ""), note: String(o.note ?? o.comment ?? "") });
  }
  const prevAnns = input.prevAnnotations.filter((a) => !a.ignored);
  const totalPrev = prevAnns.length;
  // 若模型给了 prevIndex=0 且没给 prevIndex=N，说明它按 0 起编号，统一 +1 平移；否则严格按 1 起
  const zeroBased = rawByKey.has(0) && !rawByKey.has(totalPrev);

  const prevStatus: PrevAnnotationStatusItem[] = [];
  prevAnns.forEach((a, i) => {
    const v = zeroBased ? rawByKey.get(i) : rawByKey.get(i + 1);
    const s = (v?.status || "").toLowerCase();
    const status: PrevAnnotationStatusItem["status"] = s === "resolved" || s === "fixed" || s === "done"
      ? "resolved"
      : (s === "partial" || s === "partially_resolved") ? "partial" : "persisting";
    const quote = String(a.quote || "").trim();
    const pos = quote && input.currentText ? input.currentText.indexOf(quote) : -1;
    prevStatus.push({
      annotationId: String(a.id || `prev-${i + 1}`),
      index: i + 1,
      kind: String(a.kind || "wording"),
      quote,
      title: String(a.title || "修改建议"),
      comment: String(a.comment || ""),
      status: v ? status : "persisting",
      note: v
        ? (v.note || (status === "resolved" ? "已按建议修改" : "仍需按原建议完善"))
        : (quote && input.currentText.includes(quote) ? "原句在本版中仍保留，建议再核对修改" : "未返回对应核对结果"),
      currentStart: pos >= 0 ? pos : null,
      currentEnd: pos >= 0 ? pos + quote.length : null,
    });
  });

  const dimensionChanges = input.currentDimensions.map((d) => {
    const prev = input.prevDimensions.find((p) => p.key && p.key === d.key)
      ?? input.prevDimensions.find((p) => p.label === d.label);
    const prevScore = prev ? Number(prev.score) : null;
    return {
      key: d.key,
      label: d.label,
      prevScore,
      currentScore: d.score,
      maxScore: d.maxScore,
      delta: prevScore !== null && Number.isFinite(prevScore) ? Math.round((d.score - prevScore) * 2) / 2 : null,
    };
  });

  return {
    prevScore: input.prevScore,
    currentScore: input.currentScore,
    maxScore: input.maxScore,
    delta: input.prevScore !== null ? Math.round((input.currentScore - input.prevScore) * 2) / 2 : null,
    dimensionChanges,
    annotationStats: {
      prevTotal: prevStatus.length,
      resolved: prevStatus.filter((x) => x.status === "resolved").length,
      partial: prevStatus.filter((x) => x.status === "partial").length,
      persisting: prevStatus.filter((x) => x.status === "persisting").length,
      currentTotal: input.currentAnnotations.filter((a) => !a.ignored).length,
      newCount: input.currentAnnotations.filter((a) => !a.ignored && (!a.quote || !prevAnns.some((p) => p.quote && p.quote === a.quote))).length,
    },
    prevAnnotationStatus: prevStatus,
  };
}
