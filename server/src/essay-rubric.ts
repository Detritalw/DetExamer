import type { DB } from "./db.js";
import { getSetting, setSetting } from "./db.js";

/**
 * 高考语文 / 英语作文内置评分细则与一致性重算纯函数。
 * 铁律：模型只给维度分、扣分项与评语；总分与档位始终由后端按公式重算。
 */

export type EssayKind = "chinese_gaokao" | "english_practical" | "english_continuation" | "custom";

export interface RubricDimension {
  key: string;
  label: string;
  maxScore: number;
}

export interface RubricBand {
  name: string;
  min: number;
  max: number;
  description: string;
}

export interface EssayRubric {
  id: string;
  kind: EssayKind;
  label: string;
  subject: string;
  defaultMaxScore: number;
  defaultTargetWordCount: number;
  wordUnit: "字" | "词";
  dimensions: RubricDimension[];
  bands: RubricBand[];
  promptText: string;
  isCustom?: boolean;
}

export const BUILTIN_RUBRICS: EssayRubric[] = [
  {
    id: "chinese_gaokao",
    kind: "chinese_gaokao",
    label: "高考语文作文（60分）",
    subject: "语文",
    defaultMaxScore: 60,
    defaultTargetWordCount: 800,
    wordUnit: "字",
    dimensions: [
      { key: "content", label: "内容（基础）", maxScore: 20 },
      { key: "expression", label: "表达（基础）", maxScore: 20 },
      { key: "development", label: "发展等级", maxScore: 20 },
    ],
    bands: [
      { name: "一类卷·上", min: 56, max: 60, description: "紧扣材料核心、立意深刻新颖、内容充实典型、结构精巧、语言有文采或极具思辨性" },
      { name: "一类卷·下", min: 51, max: 55.5, description: "切题准确、中心鲜明、论证/叙述较充实、结构清晰、语言通畅有亮点" },
      { name: "二类卷·上", min: 47, max: 50.5, description: "符合题意、中心明确、内容较充实、结构完整、语言通顺" },
      { name: "二类卷·下", min: 42, max: 46.5, description: "基本符合题意、中心较明确、内容尚充实、结构完整、语言较通顺" },
      { name: "三类卷", min: 33, max: 41.5, description: "基本切题但中心不够鲜明或内容单薄、结构基本完整、语言有少量语病或文体特征模糊" },
      { name: "四类卷", min: 0, max: 32.5, description: "偏离题意或跑题、中心不明、内容空泛、结构残缺混乱、语言不通顺" },
    ],
    promptText: [
      "【高考语文作文评分细则（满分60分，默认不少于800字）】",
      "一、评分维度（基础等级40分 + 发展等级20分）：",
      "1. 内容（0-20分）：符合题意（抓住材料核心立意）、中心明确、内容充实、思想健康、感情真挚。一等16-20，二等11-15，三等6-10，四等0-5。",
      "2. 表达（0-20分）：符合文体要求（议论文/记叙文特征鲜明）、结构严谨、语言流畅、卷面工整（线上文本按结构与语言评）。一等16-20，二等11-15，三等6-10，四等0-5。",
      "3. 发展等级（0-20分）：深刻（透过现象看本质、思辨深入）、丰富（材料充实、论据典型）、有文采（用词贴切、句式灵活、善用修辞）、有创意（见解新颖、构思独特）。以某一项突出即可按等给分，不平均苛求。一等16-20，二等11-15，三等6-10，四等0-5。",
      "二、档位参考（后端会按总分区间自动校准档位）：一类卷·上56-60、一类卷·下51-55.5、二类卷·上47-50.5、二类卷·下42-46.5、三类卷33-41.5、四类卷0-32.5。",
      "三、硬性扣分项（单独列入 deductions）：",
      "- 缺标题（missing_title）：若题目要求自拟标题而无标题，扣2分。",
      "- 字数不足（short_length）：每少50字扣1分（不足50字按1分计），累计最多扣5分。字数不足400字需在评语中提示整体不宜超过三类上限，不足200字提示不超过15分。",
      "- 错别字（typo_deduction）：每满3个不同的错别字扣1分（不足3个不扣、重复出现只计1次），最多扣5分。必须列出全部错别字 typoItems: [{wrong, right, count}]，供用户核对转写误认。",
      "四、审题立意与降档：必须分析材料核心话题/寓意、最佳立意、学生实际立意与切题度。偏题（只抓材料片面词而偏离核心关系）整体建议落入三类；完全跑题落入四类。套作/宿构或大面积照搬试卷阅读材料时在 themeAnalysis.advice 中明确指出并建议降档（正常引用名言或自身素材不算套作）。按题目要求核查文体（议论文三要素或记叙文六要素）。",
      "五、修改原则：只给具体可操作的改进思路与重点片段（5-8处）的升格示范，绝不整篇代写范文。",
    ].join("\n"),
  },
  {
    id: "english_practical",
    kind: "english_practical",
    label: "英语应用文（15分）",
    subject: "英语",
    defaultMaxScore: 15,
    defaultTargetWordCount: 80,
    wordUnit: "词",
    dimensions: [
      { key: "content", label: "内容要点覆盖", maxScore: 5 },
      { key: "accuracy", label: "语言准确性", maxScore: 4 },
      { key: "richness", label: "词汇句式丰富", maxScore: 3 },
      { key: "cohesion", label: "语篇连贯衔接", maxScore: 2 },
      { key: "format", label: "文体格式得体", maxScore: 1 },
    ],
    bands: [
      { name: "第五档", min: 13, max: 15, description: "完全覆盖所有内容要点，语法词汇较多且准确得当，有效使用衔接手段，文体格式与语气得体，完全达到交际目的" },
      { name: "第四档", min: 10, max: 12.5, description: "覆盖主要内容要点，语法和词汇基本准确（少量错误不影响理解），格式语气较得体，达到预期交际目的" },
      { name: "第三档", min: 7, max: 9.5, description: "覆盖主要内容要点（漏1-2个次要要点），语法词汇满足基本任务，有些错误不影响大意，基本连贯" },
      { name: "第二档", min: 4, max: 6.5, description: "漏掉或未清楚描述某些主要内容，语法单调、词汇有限且错误较多影响理解，缺乏连贯，格式不当" },
      { name: "第一档", min: 1, max: 3.5, description: "明显遗漏主要内容或写了一些无关内容，语法词汇错误很多妨碍理解，缺乏组织" },
      { name: "0分卷", min: 0, max: 0, description: "白卷、内容太少无法评判或完全无关" },
    ],
    promptText: [
      "【高考英语应用文评分细则（满分15分，默认不少于80词）】",
      "整体定档标准：第五档13-15分（完全覆盖所有内容要点，较多语法结构和词汇准确得当，有效衔接，结构紧凑，格式与语气得体）；第四档10-12分（覆盖主要要点，语法词汇基本准确，少量错误不影响理解，格式语气较得体）；第三档7-9分（覆盖主要要点但漏少量次要要点，语法词汇满足基本任务，基本连贯）；第二档4-6分（漏主要内容，语法单调错误较多，缺乏连贯与格式）；第一档1-3分（明显遗漏主要内容或无关内容多，错误多妨碍理解）；0分（白卷或完全无关）。",
      "请按五档尺度定档，同时给出五个参考维度小分：内容要点覆盖(满分5)、语言准确性(满分4)、词汇句式丰富(满分3)、语篇连贯衔接(满分2)、文体格式得体(满分1)。五个小分之和减去扣分应大体落在你所选档位区间内。",
      "必做专项检查（放入 englishChecks）：1) requiredPoints: 列出题目要求的每个内容要点 [{point, covered(true/false), note}]，漏写要点必须在批注中标出；2) wordCountNote: 词数评价（后端已给出实际英文词数）。若词数明显少于要求，给出 short_length 扣分（建议2分）。",
      "标点与拼写错误用 kind='typo'，语法错误用 'grammar'，用词可优化用 'wording'，要点或内容问题用 'content'，衔接逻辑用 'structure'，亮点句用 'highlight'。批改 comment 用中文写给学生看，replacement 写可直接替换的英文片段。绝不整篇代写范文。",
    ].join("\n"),
  },
  {
    id: "english_continuation",
    kind: "english_continuation",
    label: "英语读后续写（25分）",
    subject: "英语",
    defaultMaxScore: 25,
    defaultTargetWordCount: 150,
    wordUnit: "词",
    dimensions: [
      { key: "harmony", label: "原文融洽与段首衔接", maxScore: 5 },
      { key: "plot", label: "情节合理与丰富", maxScore: 7 },
      { key: "language", label: "词汇语法准确多样", maxScore: 7 },
      { key: "coherence", label: "语篇连贯与风格", maxScore: 6 },
    ],
    bands: [
      { name: "第五档", min: 21, max: 25, description: "与原文融洽度高、与段落开头语衔接合理；内容丰富；语法词汇丰富准确（个别小错不影响表达）；衔接有效，结构清晰紧凑" },
      { name: "第四档", min: 16, max: 20.5, description: "与原文较融洽、与开头语衔接较合理；内容较丰富；语法词汇较丰富准确，些许错误不影响意义表达；全文较连贯" },
      { name: "第三档", min: 11, max: 15.5, description: "与原文关系密切、与开头语有一定关联；写出若干相关内容但不够丰富；语法词汇满足任务；全文内容连贯" },
      { name: "第二档", min: 6, max: 10.5, description: "与原文有一定关系但内容连贯性/逻辑性不足；语法单调、词汇有限错误较多；衔接成分少，缺乏连贯" },
      { name: "第一档", min: 1, max: 5.5, description: "产出内容太少或偏离原文主题；错误很多严重妨碍理解；缺乏组织" },
      { name: "0分卷", min: 0, max: 0, description: "白卷、内容太少无法评判或完全无关" },
    ],
    promptText: [
      "【高考英语读后续写评分细则（满分25分，默认不少于150词，两段续写）】",
      "五档标准：第五档21-25分（与原文融洽度高，与段落开头语衔接合理，内容丰富，语法结构和词汇丰富准确、些许小错完全不影响意义表达，有效使用衔接成分，结构清晰紧凑）；第四档16-20分（较融洽、衔接较合理、内容较丰富、些许错误不影响表达、较有效衔接）；第三档11-15分（与原文关系较密切、与开头语有一定关联，若干相关内容不够丰富但合逻辑，有些错误不影响主旨，简单衔接连贯）；第二档6-10分（内容缺乏连贯或逻辑性，语法单调词汇有限错误较多影响理解，较少衔接）；第一档1-5分（内容太少或偏离原文主题，错误很多严重妨碍理解）；0分（白卷或完全无关）。",
      "维度参考小分：与原文融洽及段落衔接(满分5)、情节合理性与丰富度(满分7)、词汇语法准确与多样性(满分7)、语篇连贯与风格一致(满分6)。四个小分之和减去扣分应大体落在你所选档位区间内。",
      "必做专项检查（放入 englishChecks）：1) openingContinuity: [{paragraph(1或2), openingSentence(该段首句), linked(true/false), comment}] 核查两段首句与所给段落开头语是否自然衔接；2) 在 themeAnalysis.studentAngle 或 summary 中评价情节是否呼应原文伏笔与核心冲突，以及人称时态是否与原文一致。若词数明显不足默认目标，给出 short_length 扣分（建议2分）。",
      "批注 quote 必须逐字摘自学生英文原文，comment 用中文解释，replacement 写英文替换片段。只做5-8处重点句升格示范，绝不整篇代写范文。",
    ].join("\n"),
  },
];

const CUSTOM_SETTING_KEY = "essay_custom_rubrics";

export function listCustomRubrics(db: DB): EssayRubric[] {
  const raw = getSetting<unknown[]>(db, CUSTOM_SETTING_KEY, []);
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((r) => r && typeof r === "object" && typeof (r as EssayRubric).id === "string")
    .map((r) => {
      const o = r as EssayRubric;
      return {
        ...o,
        kind: "custom" as const,
        isCustom: true,
        defaultMaxScore: Math.max(1, Math.min(200, Number(o.defaultMaxScore) || 60)),
        defaultTargetWordCount: Math.max(0, Number(o.defaultTargetWordCount) || 0),
        wordUnit: o.wordUnit === "词" ? ("词" as const) : ("字" as const),
        dimensions: Array.isArray(o.dimensions)
          ? o.dimensions.filter((d) => d && d.label).map((d, i) => ({ key: String(d.key || `dim_${i}`), label: String(d.label), maxScore: Math.max(1, Number(d.maxScore) || 10) }))
          : [],
        bands: Array.isArray(o.bands) ? o.bands.filter((b) => b && b.name).map((b) => ({ name: String(b.name), min: Number(b.min) || 0, max: Number(b.max) || 0, description: String(b.description || "") })) : [],
      };
    });
}

export function saveCustomRubrics(db: DB, list: EssayRubric[]): void {
  setSetting(db, CUSTOM_SETTING_KEY, list.map((r) => {
    const { isCustom: _isCustom, ...rest } = r;
    return rest;
  }));
}

export function upsertCustomRubric(db: DB, input: Partial<EssayRubric> & { label?: string }, key?: string): EssayRubric {
  const label = String(input.label ?? "").trim();
  if (!label) throw new Error("请填写细则名称");
  const promptText = String(input.promptText ?? "").trim();
  if (!promptText) throw new Error("请填写评分细则正文");
  const list = listCustomRubrics(db);
  const id = key || (input.id && list.some((r) => r.id === input.id) ? input.id : `custom_${cryptoId()}`);
  const prev = list.find((r) => r.id === id);
  const dims: RubricDimension[] = Array.isArray(input.dimensions)
    ? input.dimensions
        .filter((d) => d && String(d.label ?? "").trim())
        .map((d, i) => ({
          key: String(d.key || prev?.dimensions[i]?.key || `dim_${i}`),
          label: String(d.label).trim().slice(0, 40),
          maxScore: Math.max(0.5, Math.min(200, Number(d.maxScore) || 10)),
        }))
    : prev?.dimensions ?? [];
  const maxScore = Math.max(1, Math.min(200, Number(input.defaultMaxScore ?? dims.reduce((s, d) => s + d.maxScore, 0)) || 60));
  const item: EssayRubric = {
    id,
    kind: "custom",
    label: label.slice(0, 80),
    subject: String(input.subject ?? prev?.subject ?? "自定义").slice(0, 20) || "自定义",
    defaultMaxScore: maxScore,
    defaultTargetWordCount: Math.max(0, Math.min(20000, Number(input.defaultTargetWordCount ?? prev?.defaultTargetWordCount ?? 0) || 0)),
    wordUnit: input.wordUnit === "词" || input.wordUnit === "字" ? input.wordUnit : (prev?.wordUnit ?? "字"),
    dimensions: dims,
    bands: Array.isArray(input.bands) && input.bands.length
      ? input.bands.filter((b) => b && b.name).map((b) => ({ name: String(b.name), min: Number(b.min) || 0, max: Number(b.max) || 0, description: String(b.description || "") }))
      : prev?.bands ?? [],
    promptText,
    isCustom: true,
  };
  const next = prev ? list.map((r) => (r.id === id ? item : r)) : [...list, item];
  saveCustomRubrics(db, next);
  return item;
}

export function deleteCustomRubric(db: DB, key: string): boolean {
  const list = listCustomRubrics(db);
  const next = list.filter((r) => r.id !== key);
  if (next.length === list.length) return false;
  saveCustomRubrics(db, next);
  return true;
}

function cryptoId(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

export function getAllRubrics(db: DB): EssayRubric[] {
  return [...BUILTIN_RUBRICS, ...listCustomRubrics(db)];
}

export function resolveRubricById(db: DB, rubricId: string | undefined | null): EssayRubric {
  if (rubricId) {
    const found = getAllRubrics(db).find((r) => r.id === rubricId || r.kind === rubricId);
    if (found) return found;
  }
  return BUILTIN_RUBRICS[0];
}

// ---------------------------------------------------------------------------
// 字数/词数与分数一致性纯函数
// ---------------------------------------------------------------------------

/** 中文字数：CJK 汉字 + 连续英文单词/数字各计 1（贴近 Word 字数统计口径）。 */
export function countChineseChars(text: string): number {
  const cjk = text.match(/[㐀-鿿豈-﫿]/g)?.length ?? 0;
  const words = text.replace(/[㐀-鿿豈-﫿]/g, " ").match(/[A-Za-z0-9]+(?:['’][A-Za-z]+)?/g)?.length ?? 0;
  return cjk + words;
}

/** 英文词数：按连续字母/数字（含撇号词）计数。 */
export function countEnglishWords(text: string): number {
  return text.match(/[A-Za-z0-9]+(?:['’][A-Za-z]+)?/g)?.length ?? 0;
}

export function countEssayLength(text: string, essayKind: EssayKind | string, forceUnit?: "字" | "词"): { count: number; unit: "字" | "词" } {
  const english = forceUnit ? forceUnit === "词" : (essayKind === "english_practical" || essayKind === "english_continuation");
  return english ? { count: countEnglishWords(text), unit: "词" } : { count: countChineseChars(text), unit: "字" };
}

export interface TypoItem {
  wrong: string;
  right: string;
  count: number;
  active: boolean;
}

export interface DeductionItem {
  type: string;
  label: string;
  points: number;
  detail: string;
  typoItems?: TypoItem[];
  needsConfirm?: boolean;
}

export interface DimensionScore {
  key: string;
  label: string;
  score: number;
  maxScore: number;
  comment: string;
}

export function typoDeductionPoints(items: Array<{ wrong?: unknown; active?: unknown }>, maxPoints = 5): number {
  const distinct = new Set<string>();
  for (const t of items || []) {
    if (t.active === false) continue;
    const w = String(t.wrong ?? "").trim();
    if (w) distinct.add(w);
  }
  if (!distinct.size) return 0;
  return Math.min(maxPoints, Math.floor(distinct.size / 3));
}

function roundHalf(n: number): number {
  return Math.round(n * 2) / 2;
}

function clampNum(v: unknown, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

export function matchBandForScore(score: number, bands: RubricBand[], fallbackName?: string): string {
  const sorted = [...bands].sort((a, b) => b.min - a.min);
  for (const b of sorted) {
    if (score >= b.min - 1e-6) return b.name;
  }
  return sorted.length ? sorted[sorted.length - 1].name : (fallbackName ?? "");
}

export function recomputeEssayScore(input: {
  maxScore: number;
  dimensions: Array<Partial<DimensionScore>>;
  dimensionDefs?: RubricDimension[];
  deductions: Array<Partial<DeductionItem>>;
  bands?: RubricBand[];
  fallbackBand?: string;
  essayKind?: string;
  targetWordCount?: number;
  wordCount?: number;
  sourceType?: string;
}): { totalScore: number; band: string; dimensionTotal: number; deductionTotal: number; dimensions: DimensionScore[]; deductions: DeductionItem[] } {
  const maxScore = Math.max(1, Number(input.maxScore) || 60);
  const defs = input.dimensionDefs ?? [];
  const rawDims = Array.isArray(input.dimensions) ? input.dimensions : [];

  let dimensions: DimensionScore[];
  if (defs.length) {
    // 按细则维度骨架对齐模型输出：优先 key 匹配，其次 label 匹配，再按顺序兜底
    const used = new Set<number>();
    dimensions = defs.map((def, di) => {
      let idx = rawDims.findIndex((d, i) => !used.has(i) && String(d.key ?? "") === def.key);
      if (idx < 0) idx = rawDims.findIndex((d, i) => !used.has(i) && String(d.label ?? "").includes(def.label.slice(0, 2)));
      if (idx < 0 && rawDims[di] && !used.has(di) && defs.length === rawDims.length) idx = di;
      if (idx >= 0) used.add(idx);
      const found = idx >= 0 ? rawDims[idx] : {};
      return {
        key: def.key,
        label: def.label,
        score: roundHalf(clampNum(found.score, 0, def.maxScore)),
        maxScore: def.maxScore,
        comment: String(found.comment ?? "").trim(),
      };
    });
  } else {
    dimensions = rawDims
      .filter((d) => d && (d.label || d.key))
      .map((d, i) => ({
        key: String(d.key || `dim_${i}`),
        label: String(d.label || d.key || `维度${i + 1}`),
        score: roundHalf(clampNum(d.score, 0, d.maxScore || maxScore)),
        maxScore: clampNum(d.maxScore, 1, maxScore),
        comment: String(d.comment ?? "").trim(),
      }));
  }

  const needsConfirmDefault = input.sourceType ? !["text", "revision"].includes(input.sourceType) : false;
  const rawDed = (Array.isArray(input.deductions) ? input.deductions : []).map((d) => ({
    type: String(d.type || "custom"),
    label: String(d.label || "扣分"),
    points: roundHalf(clampNum(d.points, 0, maxScore)),
    detail: String(d.detail || ""),
    ...(Array.isArray(d.typoItems)
      ? {
          typoItems: d.typoItems
            .filter((t) => t && String(t.wrong ?? "").trim())
            .map((t) => ({
              wrong: String(t.wrong).trim().slice(0, 40),
              right: String(t.right ?? "").trim().slice(0, 40),
              count: Math.max(1, Math.min(999, Number(t.count) || 1)),
              active: t.active !== false,
            })),
        }
      : {}),
    ...(d.needsConfirm !== undefined ? { needsConfirm: Boolean(d.needsConfirm) } : {}),
  })) as DeductionItem[];

  // 语文硬扣分一致性：错别字按未剔除的不同错字数重算；字数不足按每50字1分（封顶5分）兜底。
  const deductions: DeductionItem[] = [];
  let sawShort = false;
  for (const d of rawDed) {
    if (d.type === "typo_deduction" && d.typoItems?.length) {
      d.points = typoDeductionPoints(d.typoItems, 5);
      if (needsConfirmDefault && d.needsConfirm === undefined) d.needsConfirm = true;
      if (d.points > 0 || d.typoItems.length > 0) deductions.push(d);
      continue;
    }
    if (d.type === "short_length") {
      sawShort = true;
      const missing = Math.max(0, (input.targetWordCount ?? 0) - (input.wordCount ?? 0));
      if (input.essayKind === "chinese_gaokao" && (input.targetWordCount ?? 0) > 0) {
        if (missing <= 0) continue;
        d.points = Math.min(5, Math.ceil(missing / 50));
        d.detail = d.detail || `正文约${input.wordCount ?? 0}字，要求不少于${input.targetWordCount}字，差${missing}字`;
      }
      if (d.points > 0) deductions.push(d);
      continue;
    }
    if (d.points > 0) deductions.push(d);
  }
  if (!sawShort && input.essayKind === "chinese_gaokao" && (input.targetWordCount ?? 0) > 0) {
    const missing = Math.max(0, input.targetWordCount! - (input.wordCount ?? 0));
    if (missing > 0) {
      deductions.push({
        type: "short_length",
        label: "字数不足",
        points: Math.min(5, Math.ceil(missing / 50)),
        detail: `正文约${input.wordCount ?? 0}字，要求不少于${input.targetWordCount}字，差${missing}字`,
      });
    }
  }

  const dimensionTotal = roundHalf(dimensions.reduce((s, d) => s + d.score, 0));
  const deductionTotal = roundHalf(deductions.reduce((s, d) => s + d.points, 0));
  const totalScore = roundHalf(Math.min(maxScore, Math.max(0, dimensionTotal - deductionTotal)));
  const band = input.bands?.length
    ? matchBandForScore(totalScore, input.bands, input.fallbackBand)
    : String(input.fallbackBand ?? "");

  return { totalScore, band, dimensionTotal, deductionTotal, dimensions, deductions };
}
