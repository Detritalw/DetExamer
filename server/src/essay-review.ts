import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DB } from "./db.js";
import type { AppConfig } from "./config.js";
import { getAgentSettings } from "./agent-settings.js";
import { resolveUpstream } from "./gateway.js";
import { refreshConnection } from "./crewrouter.js";
import { decrypt } from "./crypto.js";
import { renderInkAnswerPng, type InkAnswer } from "./ink-answer.js";
import {
  ANNOTATION_KINDS,
  applyReplacements,
  buildComparison,
  resolveAnnotationOffsets,
  type AnchoredAnnotation,
} from "./essay-anchors.js";
import {
  countEssayLength,
  getAllRubrics,
  recomputeEssayScore,
  resolveRubricById,
  type DeductionItem,
  type DimensionScore,
  type EssayKind,
  type EssayRubric,
  type RubricDimension,
} from "./essay-rubric.js";

/**
 * 作文批改引擎：拍照/手写转写、按高考或自定义细则批改、quote 锚点落库、
 * 改后二次复评对比、手动加入/移出错题本。
 * 模型读取用户配置：转写 visionModel || textModel，批改 textModel。
 */

export type EssayPurpose = "transcribe" | "grade";

export type EssayStreamFn = (req: {
  prompt: string;
  images?: Array<{ path: string; mime: string }>;
  purpose: EssayPurpose;
}) => Promise<Record<string, unknown>>;

export interface EssaySessionRow {
  id: string;
  user_id: string;
  title: string;
  subject: string | null;
  essay_kind: string;
  max_score: number;
  rubric_text: string;
  custom_target_word_count: number | null;
  prompt_material: string | null;
  prompt_requirements: string | null;
  question_id: string | null;
  paper_id: string | null;
  archived: number;
  created_at: string;
  updated_at: string;
}

export interface EssayReviewRow {
  id: string;
  session_id: string;
  user_id: string;
  version_no: number;
  parent_review_id: string | null;
  essay_text: string;
  source_type: string;
  source_meta_json: string;
  status: string;
  activity: string | null;
  word_count: number;
  total_score: number | null;
  max_score: number | null;
  band: string | null;
  dimensions_json: string;
  deductions_json: string;
  theme_analysis_json: string;
  summary: string | null;
  top_suggestions_json: string;
  annotations_json: string;
  polish_examples_json: string;
  english_checks_json: string;
  comparison_json: string | null;
  error: string | null;
  in_mistakes: number;
  model: string | null;
  created_at: string;
  updated_at: string;
}

export function reviewDir(config: AppConfig, reviewId: string): string {
  return path.join(config.filesDir, "essays", reviewId);
}

export function getSessionRow(db: DB, sessionId: string, userId?: string): EssaySessionRow | undefined {
  return (userId
    ? db.prepare("SELECT * FROM essay_sessions WHERE id = ? AND user_id = ?").get(sessionId, userId)
    : db.prepare("SELECT * FROM essay_sessions WHERE id = ?").get(sessionId)) as EssaySessionRow | undefined;
}

export function getReviewRow(db: DB, reviewId: string, userId?: string): EssayReviewRow | undefined {
  return (userId
    ? db.prepare("SELECT * FROM essay_reviews WHERE id = ? AND user_id = ?").get(reviewId, userId)
    : db.prepare("SELECT * FROM essay_reviews WHERE id = ?").get(reviewId)) as EssayReviewRow | undefined;
}

export function listSessionReviews(db: DB, sessionId: string): EssayReviewRow[] {
  return db.prepare("SELECT * FROM essay_reviews WHERE session_id = ? ORDER BY version_no ASC").all(sessionId) as EssayReviewRow[];
}

function safeJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

function nowIso(): string {
  return new Date().toISOString();
}

// ---------------------------------------------------------------------------
// 模型解析与原生流式多模态 / 纯文本调用（严格只用用户配置模型）
// ---------------------------------------------------------------------------

export function resolveEssayModel(db: DB, purpose: EssayPurpose): string {
  const settings = getAgentSettings(db);
  const model = purpose === "transcribe" ? (settings.visionModel || settings.textModel) : settings.textModel;
  if (!model) {
    throw new Error(purpose === "transcribe"
      ? "尚未配置视觉/文本模型：请在「设置」中选择模型后再使用作文拍照转写。"
      : "尚未配置文本模型：请在「设置」中选择文本模型后再使用作文批改。");
  }
  return model;
}

/**
 * 对可能因 max_tokens 截断而残缺的模型 JSON 做括号栈修复：
 * 退回到最近一个完整的数组元素/子对象闭合位置，补齐未闭合的 ] 与 }。
 */
export function salvageTruncatedJson(text: string): Record<string, unknown> | null {
  const clean = (text || "").replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
  const start = clean.indexOf("{");
  if (start < 0) return null;
  const stack: string[] = [];
  let inStr = false;
  let escaped = false;
  let bestPos = -1;
  let bestClosers: string[] = [];
  for (let i = start; i < clean.length; i++) {
    const ch = clean[i];
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === "{") stack.push("}");
    else if (ch === "[") stack.push("]");
    else if (ch === "}" || ch === "]") {
      if (stack[stack.length - 1] === ch) stack.pop();
      else return null;
      // 子对象/子数组闭合后，若外层只剩根对象或根对象+一层数组，就是安全截断点
      if (stack.length === 1 || stack.length === 2) {
        bestPos = i + 1;
        bestClosers = [...stack].reverse();
      }
    }
  }
  if (bestPos < 0 || bestClosers.length > 8) return null;
  const candidate = clean.slice(start, bestPos) + bestClosers.join("");
  try {
    return JSON.parse(candidate) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function parseModelJsonContent(content: string): Record<string, unknown> {
  const clean = (content || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
  const a = clean.indexOf("{");
  const b = clean.lastIndexOf("}");
  if (a >= 0 && b > a) {
    try { return JSON.parse(clean.slice(a, b + 1)) as Record<string, unknown>; } catch { /* fallthrough to salvage */ }
  }
  const salvaged = salvageTruncatedJson(clean);
  if (salvaged) return salvaged;
  throw new Error(`模型未返回可解析的 JSON（前 120 字：${clean.slice(0, 120) || "空"}）`);
}

async function fetchChatStreamOnce(
  target: string,
  token: string,
  body: Record<string, unknown>,
): Promise<{ ok: boolean; status: number; content: string; model: string; errorText?: string }> {
  const res = await fetch(target, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(300_000),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    return { ok: false, status: res.status, content: "", model: "", errorText: txt.slice(0, 400) };
  }
  const ct = res.headers.get("content-type") || "";
  if (!ct.includes("text/event-stream")) {
    const txt = await res.text();
    try {
      const j = JSON.parse(txt);
      return { ok: true, status: 200, content: j.choices?.[0]?.message?.content ?? txt, model: j.model || String(body.model) };
    } catch {
      return { ok: true, status: 200, content: txt, model: String(body.model) };
    }
  }
  let content = "";
  let model = String(body.model);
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
        if (typeof j.model === "string" && j.model) model = j.model;
        const delta = j.choices?.[0]?.delta?.content;
        if (typeof delta === "string") content += delta;
        else if (typeof j.choices?.[0]?.message?.content === "string") content += j.choices[0].message.content;
      } catch { /* keepalive */ }
    }
  }
  return { ok: true, status: 200, content, model };
}

export function makeDefaultEssayStreamFn(db: DB, config: AppConfig, userId: string): EssayStreamFn {
  return async ({ prompt, images, purpose }) => {
    // 每次调用实时读取用户当前模型设置，绝不写死或换用其他模型
    const model = resolveEssayModel(db, purpose);
    const upstream = await resolveUpstream(db, config, userId);
    if (!upstream) throw new Error("尚未连接 CrewRouter 账号，无法调用作文模型");
    const contentParts: Array<Record<string, unknown>> = [
      { type: "text", text: prompt },
      ...(images ?? []).map((img) => ({
        type: "image_url",
        image_url: { url: `data:${img.mime};base64,${fs.readFileSync(img.path).toString("base64")}` },
      })),
    ];
    const body = {
      model,
      temperature: purpose === "transcribe" ? 0.1 : 0.3,
      max_tokens: 16000,
      stream: true,
      messages: [{ role: "user", content: images?.length ? contentParts : prompt }],
    };
    const target = `${upstream.url}/v1/chat/completions`;
    let r = await fetchChatStreamOnce(target, upstream.token, body);
    if (!r.ok && r.status === 401 && upstream.connectionId) {
      const fresh = await refreshConnection(db, config, upstream.connectionId);
      const newToken = decrypt(fresh.access_token_enc, config.masterKey);
      r = await fetchChatStreamOnce(target, newToken, body);
    }
    if (!r.ok) {
      throw new Error(`作文模型请求失败（HTTP ${r.status}）：${r.errorText || "无响应内容"}`);
    }
    if (!r.content.trim()) throw new Error("作文模型返回了空内容");
    return parseModelJsonContent(r.content);
  };
}

// ---------------------------------------------------------------------------
// Prompt 构建
// ---------------------------------------------------------------------------

export function buildTranscriptionPrompt(essayKind: EssayKind | string): string {
  const english = essayKind === "english_practical" || essayKind === "english_continuation";
  return [
    `你是作文纸文字转写助手。请把照片中学生亲笔写的${english ? "英语" : "语文"}作文逐字转写成文本。`,
    "规则：",
    "1. 只抄学生用黑笔/蓝笔写的正文（标题若有则单独放入 title 字段，不要混进第一段正文；正文也不要重复写标题，除非标题就是正文第一句的一部分）。",
    "2. 严格忽略：老师或他人用红笔写的评语、批改符号、修改建议、分数；方格纸/横线纸的格子线与印刷提示；页眉的姓名、班级、考号、学校名；纸张背面透印的字迹。",
    "3. 保留学生原文的分段（每一段放入 paragraphs 数组的一项，段内不要加换行）。保留学生原文的错别字、语病与涂改后最终保留的字迹——不要替学生改错！涂掉删除线划掉的字不要抄。",
    "4. 如果照片里同时拍到了作文题目材料或写作要求，把题目材料放进 promptMaterial，写作要求（如文体、不少于多少字、标题要求）放进 promptRequirements；没拍到就填空字符串。",
    english
      ? "5. 英文按自然拼写逐词照抄（即使语法有错也照抄），段落之间分段，段内保留正常空格。"
      : "5. 中文按原字照抄，句末标点一并抄入。",
    "6. 只输出一个 JSON 对象，不要 markdown 围栏或多余解释：",
    '{"title": "作文标题或空字符串", "promptMaterial": "题目材料或空字符串", "promptRequirements": "写作要求或空字符串", "paragraphs": ["第一段正文", "第二段正文"], "uncertain": ["不太确定认对的一个字或词"]}',
  ].join("\n");
}

interface GradePromptInput {
  session: EssaySessionRow;
  review: EssayReviewRow;
  rubric: EssayRubric | null;
  dimensions: RubricDimension[];
  targetWordCount: number;
  unit: "字" | "词";
  wordCount: number;
  prevReview?: EssayReviewRow | null;
  prevAnnotations?: AnchoredAnnotation[];
  retryError?: string;
}

export function buildEssayGradePrompt(input: GradePromptInput): string {
  const { session, review } = input;
  const dims = input.dimensions.length
    ? input.dimensions.map((d) => `${d.label}(key=${d.key}, 满分${d.maxScore})`).join("、")
    : "由你按细则合理划分3-5个维度并给出各维度满分与小分";
  const prevBlock = input.prevReview
    ? [
        "",
        "【本次是改后复评】",
        `学生上一版（V${input.prevReview.version_no}）得分 ${input.prevReview.total_score ?? "?"} / ${input.prevReview.max_score ?? session.max_score}（${input.prevReview.band || "未定档"}）。`,
        "上一版正文：",
        input.prevReview.essay_text.slice(0, 12000),
        "上一版老师给出的批注清单（prevIndex 从 1 开始）：",
        JSON.stringify(
          (input.prevAnnotations ?? []).filter((a) => !a.ignored).map((a, i) => ({
            prevIndex: i + 1, kind: a.kind, quote: a.quote, comment: a.comment, replacement: a.replacement,
          })),
        ).slice(0, 18000),
        "复评额外要求：逐条核对上一版批注，输出 prevAnnotationVerdicts 数组，每项 {prevIndex(数字), status('resolved'=已改到位 / 'partial'=部分改到位 / 'persisting'=仍存在或未改), note(简短说明学生改成了什么、为什么算改到位或仍存在)}，上一版每条非忽略批注都必须有一条对应结果；另输出 revisionSummary（2-4句对比上一版进步与仍存不足的复评总评）。",
      ]
    : [];

  return [
    `你是一位经验丰富的高考阅卷教师，现在批改一名学生的${session.subject || "语文/英语"}作文。请严格依据下方评分细则与要求，给出客观、具体、可直接定位的旁批。`,
    "",
    "【所用评分细则】",
    session.rubric_text || "按高考通用标准评分",
    `本次满分：${session.max_score} 分。`,
    `评分维度骨架（dimensions 请严格按这些 key 返回小分）：${dims}。`,
    input.targetWordCount > 0
      ? `要求字数/词数参考：不少于约 ${input.targetWordCount} ${input.unit}；后端精确统计当前正文长度为 ${input.wordCount} ${input.unit}（以此统计为准）。`
      : `后端统计当前正文长度：${input.wordCount} ${input.unit}。`,
    "",
    session.prompt_material ? `【作文题目材料 / 导语】\n${session.prompt_material}` : "",
    session.prompt_requirements ? `【写作要求】\n${session.prompt_requirements}` : "",
    "",
    `【学生定稿正文（V${review.version_no}，批注 quote 必须逐字摘自下面这段文本）】`,
    review.essay_text,
    "",
    "【输出要求】只输出一个 JSON 对象（不要 markdown 代码围栏、不要多余文字），字段如下：",
    `{
  "title": "作文标题（正文有标题写标题，否则按内容拟一个简明标注，如《论坚持》）",
  "band": "你建议的档位名称（后端会按总分复核）",
  "dimensions": [{ "key": "对应维度key", "label": "维度名", "score": 数字, "maxScore": 数字, "comment": "该维度一句具体点评" }],
  "deductions": [{ "type": "short_length|typo_deduction|missing_title|custom", "label": "扣分项名称", "points": 扣分数值, "detail": "扣分依据说明", "typoItems": [{ "wrong": "错字", "right": "正确字", "count": 出现次数 }] }],
  "themeAnalysis": { "materialCore": "材料核心立意/话题或题目要点", "bestAngle": "最佳立意角度或写作思路", "studentAngle": "学生本文实际立意/情节概括", "fitLevel": "切题|基本切题|偏题|跑题（英语写要点覆盖情况）", "advice": "审题立意或内容方向调整建议" },
  "summary": "全文总评（2-4句，概括最关键的问题与修改优先级；有具体亮点时简要提及，无亮点直接写问题，不使用鼓励套话）",
  "topSuggestions": ["最优先做的改进建议1（具体可操作）", "建议2", "建议3"],
  "annotations": [
    { "kind": "typo|grammar|punctuation|wording|content|structure|highlight", "paragraphIndex": 0, "quote": "逐字摘自正文的片段", "prefix": "紧邻前文（可空）", "suffix": "紧邻后文（可空）", "scope": "span|paragraph|global", "severity": "major|minor", "title": "简短标题（不超过12字）", "comment": "具体指出问题原因或亮点所在，用中文写给同学看（英语语法问题也用中文解释）", "replacement": "有明确改法时给替换后的片段（只替换 quote 范围），立意/结构建议或表扬留空字符串" }
  ],
  "polishExamples": [{ "quote": "原文需要升格的完整句（逐字照抄）", "revised": "升格后的句子", "reason": "改法解析：用了什么手法，好在哪里" }],
  "englishChecks": { "requiredPoints": [{ "point": "题目要点", "covered": true, "note": "对应原文或漏写说明" }], "openingContinuity": [{ "paragraph": 1, "openingSentence": "段首句", "linked": true, "comment": "衔接说明" }], "wordCountNote": "词数说明" },
  "prevAnnotationVerdicts": [{ "prevIndex": 1, "status": "resolved|partial|persisting", "note": "复评核对说明" }],
  "revisionSummary": ""
}`,
    "",
    "【批注与圈画硬性规则】",
    `1. 批注 kind 只能取：${ANNOTATION_KINDS.join(" / ")}。typo=错别字或英文拼写错误（quote 只圈错字本身或错词，replacement 写正确字词）；grammar=语病或语法错误；punctuation=标点错误；wording=用词/句式可优化；content=立意/内容要点/论据问题；structure=段落结构/逻辑衔接问题；highlight=写得精彩值得表扬的句子。`,
    "2. 定位铁律：quote 必须从学生正文中一字不差地复制（不要增删改字、不要加省略号、不要自己拼句），长度控制在 3-60 字；paragraphIndex 是正文按换行分段后的 0 起序号（第一段为 0）。前后文 prefix/suffix 也逐字照抄 quote 紧邻的前后文字。后端会用 quote 自己查找位置，你绝对不要输出 start/end 数字。",
    "3. 具体句子层面的批注 scope 用 'span' 并必须给 quote；针对整段的建议给 quote 为空字符串、scope='paragraph'、paragraphIndex 指向该段；全文整体建议给 scope='global'、quote=''。",
    "4. 批注数量按问题密度决定，一般 8-24 条（作文很短可少些）；highlight 0-3 条，确有亮点才写，不设下限，不硬夸，按原文出现顺序排列。",
    "5. polishExamples 给 5-8 处重点片段升格对照（只挑有提升空间的句子，说明改法，不输出整篇改写范文）。英语作文 revised 写英文句子、reason 用中文解释；语文用中文。",
    "6. deductions 只列确有依据的扣分：short_length 字数不足、missing_title 缺标题、typo_deduction 错别字（列全 typoItems，后端会按每3个错1分规则重算并允许用户核对剔除）、其他明确扣分 custom。没有扣分时返回空数组 []。",
    "7. 所有维度 score 必须在 0 到该维度 maxScore 之间，不要超过细则满分。",
    "8. 评语措辞平实，禁用空泛套话；每条意见必须落到原文词句或具体修改动作。",
    ...(input.retryError ? [`9. 上次输出解析失败：${input.retryError}，请按上述 JSON 结构完整输出并闭合所有括号。`] : []),
    ...prevBlock,
  ].filter((line) => line !== "" || true).join("\n");
}

// ---------------------------------------------------------------------------
// 转写流水线：异步完成转写后进入 'draft' 等待用户核对正文（不直接批改！）
// ---------------------------------------------------------------------------

export function getReviewImages(config: AppConfig, review: EssayReviewRow): Array<{ fileId: string; name: string; mime: string; storedName: string; url: string }> {
  const meta = safeJson<{ files?: Array<{ fileId: string; name: string; mime: string; storedName: string }> }>(review.source_meta_json, {});
  const files = Array.isArray(meta.files) ? meta.files : [];
  return files.map((f) => ({
    fileId: f.fileId,
    name: f.name,
    mime: f.mime || "image/jpeg",
    storedName: f.storedName,
    url: `/api/essay-reviews/${review.id}/files/${f.fileId}`,
  }));
}

export async function runEssayTranscription(
  db: DB,
  config: AppConfig,
  reviewId: string,
  streamFn?: EssayStreamFn,
): Promise<void> {
  const review = getReviewRow(db, reviewId);
  if (!review) return;
  const session = getSessionRow(db, review.session_id)!;
  const now = nowIso();
  db.prepare("UPDATE essay_reviews SET status = 'transcribing', error = NULL, activity = ?, updated_at = ? WHERE id = ?")
    .run("Blora 正在辨认作文纸上的字迹并整理成段落…", now, reviewId);

  try {
    const stream = streamFn ?? makeDefaultEssayStreamFn(db, config, review.user_id);
    const images = getReviewImages(config, review).map((f) => ({
      path: path.join(reviewDir(config, review.id), f.storedName),
      mime: f.mime,
    }));
    const raw = await stream({
      prompt: buildTranscriptionPrompt(session.essay_kind as EssayKind),
      images,
      purpose: "transcribe",
    });
    const paragraphs = Array.isArray(raw.paragraphs)
      ? raw.paragraphs.map((p) => (typeof p === "string" ? p : String((p as Record<string, unknown>)?.text ?? "")).trim()).filter(Boolean)
      : [];
    const text = paragraphs.length
      ? paragraphs.join("\n\n")
      : String(raw.text ?? "").trim();
    const metaRaw = safeJson<{ inkText?: string }>(review.source_meta_json, {});
    const combinedText = metaRaw.inkText && metaRaw.inkText.trim() && !text.includes(metaRaw.inkText.trim())
      ? (text ? `${text}\n\n${metaRaw.inkText.trim()}` : metaRaw.inkText.trim())
      : text;
    if (!combinedText) throw new Error("未能从上传材料中辨认出作文正文，请换更清晰的照片或改用手打输入");

    const tTitle = typeof raw.title === "string" ? raw.title.trim() : "";
    const pMat = typeof raw.promptMaterial === "string" ? raw.promptMaterial.trim() : "";
    const pReq = typeof raw.promptRequirements === "string" ? raw.promptRequirements.trim() : "";
    const isEnglish = session.essay_kind === "english_practical" || session.essay_kind === "english_continuation";
    const genericTitle = session.title === "未命名作文" || session.title.startsWith("作文档案");
    const nextTitle = genericTitle && tTitle ? tTitle.slice(0, 80) : session.title;
    const tEnd = nowIso();
    db.transaction(() => {
      db.prepare(
        `UPDATE essay_reviews SET essay_text = ?, word_count = ?, status = 'draft', activity = NULL, error = NULL, updated_at = ? WHERE id = ?`,
      ).run(combinedText, countEssayLength(combinedText, session.essay_kind, session.essay_kind === "english_practical" || session.essay_kind === "english_continuation" ? "词" : undefined).count, tEnd, reviewId);
      db.prepare(
        `UPDATE essay_sessions SET title = ?, prompt_material = COALESCE(NULLIF(prompt_material, ''), NULLIF(?, '')), prompt_requirements = COALESCE(NULLIF(prompt_requirements, ''), NULLIF(?, '')), subject = COALESCE(NULLIF(subject, ''), ?), updated_at = ? WHERE id = ?`,
      ).run(nextTitle, pMat, pReq, isEnglish ? "英语" : "语文", tEnd, session.id);
    })();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    db.prepare("UPDATE essay_reviews SET status = 'failed', error = ?, activity = NULL, updated_at = ? WHERE id = ?")
      .run(message.slice(0, 800), nowIso(), reviewId);
  }
}

// ---------------------------------------------------------------------------
// 批改流水线：定稿文本 -> 模型批改 -> 后端重算与锚定 -> ready
// ---------------------------------------------------------------------------

export interface NormalizedPolishExample {
  quote: string;
  revised: string;
  reason: string;
  start: number | null;
  end: number | null;
  placed: boolean;
}

export async function runEssayGrading(
  db: DB,
  config: AppConfig,
  reviewId: string,
  streamFn?: EssayStreamFn,
): Promise<EssayReviewRow | undefined> {
  const initial = getReviewRow(db, reviewId);
  if (!initial) return undefined;
  const essayText = initial.essay_text.trim();
  if (!essayText) {
    db.prepare("UPDATE essay_reviews SET status = 'failed', error = ?, updated_at = ? WHERE id = ?")
      .run("作文正文为空，无法批改", nowIso(), reviewId);
    return getReviewRow(db, reviewId);
  }

  const setProgress = (activity: string) => {
    db.prepare("UPDATE essay_reviews SET activity = ?, updated_at = ? WHERE id = ?").run(activity, nowIso(), reviewId);
  };

  try {
    const modelUsed = resolveEssayModel(db, "grade"); // 每次实时读取用户当前配置的文本模型
    db.prepare("UPDATE essay_reviews SET status = 'reviewing', error = NULL, activity = ?, model = ?, updated_at = ? WHERE id = ?")
      .run("Blora 正在对照评分细则审阅立意与结构…", modelUsed, nowIso(), reviewId);
    const session = getSessionRow(db, initial.session_id)!;
    const stream = streamFn ?? makeDefaultEssayStreamFn(db, config, session.user_id);
    const rubric = getAllRubrics(db).find((r) => r.kind === session.essay_kind) ?? null;
    const meta = safeJson<{
      dimensionDefs?: RubricDimension[];
      rubricSnapshot?: { dimensions?: RubricDimension[]; bands?: Array<{ name: string; min: number; max: number; description: string }>; targetWordCount?: number; wordUnit?: "字" | "词" };
    }>(initial.source_meta_json, {});
    const snap = meta.rubricSnapshot ?? {};
    const dimensionsDefs: RubricDimension[] = snap.dimensions?.length
      ? snap.dimensions
      : (Array.isArray(meta.dimensionDefs) && meta.dimensionDefs.length ? meta.dimensionDefs : (rubric?.dimensions ?? []));
    const bands = snap.bands?.length ? snap.bands : rubric?.bands;
    const targetWordCount = session.custom_target_word_count != null && session.custom_target_word_count > 0
      ? session.custom_target_word_count
      : (snap.targetWordCount ?? rubric?.defaultTargetWordCount ?? 800);
    const { count: wordCount, unit } = countEssayLength(essayText, session.essay_kind, snap.wordUnit);

    const prevReview = initial.parent_review_id ? getReviewRow(db, initial.parent_review_id) : undefined;
    const prevAnnotations = prevReview
      ? (safeJson<AnchoredAnnotation[]>(prevReview.annotations_json, []) as AnchoredAnnotation[])
      : [];

    const promptInput: GradePromptInput = {
      session, review: { ...initial, essay_text: essayText }, rubric, dimensions: dimensionsDefs,
      targetWordCount, unit, wordCount,
      prevReview: prevReview ?? null, prevAnnotations: prevReview ? prevAnnotations : undefined,
    };

    setProgress("Blora 正在逐句检查语病、用词并撰写旁批…");
    let raw: Record<string, unknown> | null = null;
    let lastErr = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const prompt = attempt === 0 ? buildEssayGradePrompt(promptInput) : buildEssayGradePrompt({ ...promptInput, retryError: lastErr });
        raw = await stream({ prompt, purpose: "grade" });
        if (Array.isArray(raw.dimensions) || Array.isArray(raw.annotations)) break;
        lastErr = "缺少 dimensions 或 annotations 字段";
        raw = null;
      } catch (e) {
        lastErr = e instanceof Error ? e.message : String(e);
      }
    }
    if (!raw) throw new Error(`作文批改模型连续两次未返回有效结果：${lastErr || "未知错误"}`);

    setProgress("正在核对分数一致性、定位批注原文位置并整理报告…");

    // 维度骨架（自定义细则若未指定维度则用模型给出的维度）
    const modelDims = (Array.isArray(raw.dimensions) ? raw.dimensions : []) as Array<Partial<DimensionScore>>;
    const normalizedDims = modelDims.map((d, i) => ({
      key: String(d.key || `dim_${i}`),
      label: String(d.label || d.key || `维度${i + 1}`),
      score: Number(d.score) || 0,
      maxScore: Number(d.maxScore) || Math.round(session.max_score / Math.max(1, modelDims.length)),
      comment: String(d.comment ?? ""),
    }));
    const rawDeductions = (Array.isArray(raw.deductions) ? raw.deductions : []) as Array<Partial<DeductionItem>>;

    const recomputed = recomputeEssayScore({
      maxScore: session.max_score,
      dimensions: normalizedDims.length ? normalizedDims : [],
      dimensionDefs: dimensionsDefs.length ? dimensionsDefs : undefined,
      deductions: rawDeductions,
      bands,
      fallbackBand: typeof raw.band === "string" ? raw.band : "",
      essayKind: session.essay_kind,
      targetWordCount,
      wordCount,
      sourceType: initial.source_type,
    });

    // 若自定义细则未给维度骨架，且模型给了维度，则用小分之和推导维度满分合理性（recompute 内部已按 maxScore 兜底）
    const annotations = resolveAnnotationOffsets(essayText, raw.annotations);

    const polishExamples: NormalizedPolishExample[] = (Array.isArray(raw.polishExamples) ? raw.polishExamples : [])
      .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === "object"))
      .map((p) => ({
        quote: String(p.quote ?? "").trim(),
        revised: String(p.revised ?? "").trim(),
        reason: String(p.reason ?? "").trim(),
      }))
      .filter((p) => p.quote && p.revised)
      .slice(0, 8)
      .map((p) => {
        const pos = essayText.indexOf(p.quote);
        return { ...p, start: pos >= 0 ? pos : null, end: pos >= 0 ? pos + p.quote.length : null, placed: pos >= 0 };
      });

    const themeAnalysis = (raw.themeAnalysis && typeof raw.themeAnalysis === "object" ? raw.themeAnalysis : {}) as Record<string, unknown>;
    const topSuggestions = (Array.isArray(raw.topSuggestions) ? raw.topSuggestions : [])
      .map((s) => String(s ?? "").trim())
      .filter(Boolean)
      .slice(0, 6);
    const englishChecks = raw.englishChecks && typeof raw.englishChecks === "object" ? raw.englishChecks : {};

    let comparison: Record<string, unknown> | null = null;
    if (prevReview) {
      comparison = buildComparison({
        prevScore: prevReview.total_score,
        currentScore: recomputed.totalScore,
        maxScore: session.max_score,
        prevDimensions: safeJson<DimensionScore[]>(prevReview.dimensions_json, []),
        currentDimensions: recomputed.dimensions,
        prevAnnotations,
        currentAnnotations: annotations,
        currentText: essayText,
        rawVerdicts: raw.prevAnnotationVerdicts,
      });
      comparison.summary = typeof raw.revisionSummary === "string" ? raw.revisionSummary.trim() : "";
    }

    const finished = nowIso();
    db.prepare(
      `UPDATE essay_reviews SET
        essay_text = ?, status = 'ready', activity = NULL, word_count = ?, total_score = ?, max_score = ?, band = ?,
        dimensions_json = ?, deductions_json = ?, theme_analysis_json = ?, summary = ?, top_suggestions_json = ?,
        annotations_json = ?, polish_examples_json = ?, english_checks_json = ?, comparison_json = ?, error = NULL,
        model = ?, updated_at = ? WHERE id = ?`,
    ).run(
      essayText, wordCount, recomputed.totalScore, session.max_score, recomputed.band,
      JSON.stringify(recomputed.dimensions), JSON.stringify(recomputed.deductions),
      JSON.stringify(themeAnalysis), String(raw.summary ?? "").trim(), JSON.stringify(topSuggestions),
      JSON.stringify(annotations), JSON.stringify(polishExamples), JSON.stringify(englishChecks),
      comparison ? JSON.stringify(comparison) : null, modelUsed, finished, reviewId,
    );
    const resolvedTitle = session.title === "未命名作文" && typeof raw.title === "string" && raw.title.trim()
      ? raw.title.trim().slice(0, 80)
      : session.title;
    db.prepare("UPDATE essay_sessions SET title = ?, updated_at = ? WHERE id = ?").run(resolvedTitle, finished, session.id);
    // 若该作文已加入错题本且这次是新版本，不自动切换错题本指向（只有手动「加入错题本」才更新，避免悄悄换版本）
    return getReviewRow(db, reviewId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    db.prepare("UPDATE essay_reviews SET status = 'failed', error = ?, activity = NULL, updated_at = ? WHERE id = ?")
      .run(message.slice(0, 800), nowIso(), reviewId);
    return getReviewRow(db, reviewId);
  }
}

// ---------------------------------------------------------------------------
// 序列化、分数重算更新、替换草稿、错题本联动
// ---------------------------------------------------------------------------

export function serializeSession(row: EssaySessionRow) {
  return {
    id: row.id,
    title: row.title,
    subject: row.subject,
    essayKind: row.essay_kind as EssayKind,
    maxScore: row.max_score,
    rubricText: row.rubric_text,
    customTargetWordCount: row.custom_target_word_count,
    promptMaterial: row.prompt_material ?? "",
    promptRequirements: row.prompt_requirements ?? "",
    questionId: row.question_id,
    paperId: row.paper_id,
    archived: Boolean(row.archived),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function serializeReview(row: EssayReviewRow, images?: Array<{ fileId: string; name: string; mime: string; url: string }>) {
  return {
    id: row.id,
    sessionId: row.session_id,
    versionNo: row.version_no,
    parentReviewId: row.parent_review_id,
    essayText: row.essay_text,
    sourceType: row.source_type,
    status: row.status,
    activity: row.activity,
    wordCount: row.word_count,
    totalScore: row.total_score,
    maxScore: row.max_score ?? null,
    band: row.band,
    dimensions: safeJson<DimensionScore[]>(row.dimensions_json, []),
    deductions: safeJson<DeductionItem[]>(row.deductions_json, []),
    themeAnalysis: safeJson<Record<string, unknown>>(row.theme_analysis_json, {}),
    summary: row.summary ?? "",
    topSuggestions: safeJson<string[]>(row.top_suggestions_json, []),
    annotations: safeJson<AnchoredAnnotation[]>(row.annotations_json, []),
    polishExamples: safeJson<NormalizedPolishExample[]>(row.polish_examples_json, []),
    englishChecks: safeJson<Record<string, unknown>>(row.english_checks_json, {}),
    comparison: row.comparison_json ? safeJson<Record<string, unknown> | null>(row.comparison_json, null) : null,
    error: row.error,
    inMistakes: Boolean(row.in_mistakes),
    model: row.model,
    files: images ?? [],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function recomputeSessionDimensions(session: EssaySessionRow, db: DB, review?: EssayReviewRow): RubricDimension[] {
  if (review) {
    const meta = safeJson<{ dimensionDefs?: RubricDimension[]; rubricSnapshot?: { dimensions?: RubricDimension[] } }>(review.source_meta_json, {});
    if (meta.rubricSnapshot?.dimensions?.length) return meta.rubricSnapshot.dimensions;
    if (Array.isArray(meta.dimensionDefs) && meta.dimensionDefs.length) return meta.dimensionDefs;
  }
  const rubric = getAllRubrics(db).find((r) => r.kind === session.essay_kind);
  if (rubric?.dimensions.length) return rubric.dimensions;
  return safeJson<DimensionScore[]>(review?.dimensions_json ?? "[]", []).map((d, i) => ({
    key: d.key || `dim_${i}`, label: d.label, maxScore: d.maxScore,
  }));
}

/** 更新错别字勾选（剔除转写误认字）与批注忽略状态，立即重算扣分、总分和档位，不调模型。 */
export function updateReviewAdjustments(
  db: DB,
  userId: string,
  reviewId: string,
  body: {
    toggles?: Array<{ deductionIndex: number; itemIndex: number; active: boolean }>;
    deductionIndex?: number;
    activeTypoIndices?: number[];
    ignoredAnnotationIds?: string[];
  },
): EssayReviewRow | undefined {
  const row = getReviewRow(db, reviewId, userId);
  if (!row) return undefined;
  const session = getSessionRow(db, row.session_id)!;
  let deductions = safeJson<DeductionItem[]>(row.deductions_json, []);

  const toggleMap = new Map<string, boolean>();
  for (const t of body.toggles ?? []) {
    toggleMap.set(`${t.deductionIndex}:${t.itemIndex}`, Boolean(t.active));
  }
  if (Number.isInteger(body.deductionIndex) && Array.isArray(body.activeTypoIndices)) {
    const keep = new Set(body.activeTypoIndices!);
    deductions.forEach((d, di) => {
      if (di !== body.deductionIndex || !Array.isArray(d.typoItems)) return;
      d.typoItems.forEach((item, ii) => { item.active = keep.has(ii); });
    });
  }
  deductions = deductions.map((d, di) => {
    if (!d.typoItems) return d;
    return {
      ...d,
      typoItems: d.typoItems.map((it, ii) => toggleMap.has(`${di}:${ii}`) ? { ...it, active: Boolean(toggleMap.get(`${di}:${ii}`)) } : it),
    };
  });

  const rubric = getAllRubrics(db).find((r) => r.kind === session.essay_kind);
  const meta = safeJson<{ rubricSnapshot?: { bands?: Array<{ name: string; min: number; max: number; description: string }>; targetWordCount?: number } }>(row.source_meta_json, {});
  const targetWordCount = session.custom_target_word_count != null && session.custom_target_word_count > 0
    ? session.custom_target_word_count
    : (meta.rubricSnapshot?.targetWordCount ?? rubric?.defaultTargetWordCount ?? 0);
  const dims = safeJson<DimensionScore[]>(row.dimensions_json, []);
  const recomputed = recomputeEssayScore({
    maxScore: session.max_score,
    dimensions: dims,
    dimensionDefs: recomputeSessionDimensions(session, db, row),
    deductions,
    bands: meta.rubricSnapshot?.bands?.length ? meta.rubricSnapshot.bands : rubric?.bands,
    fallbackBand: row.band ?? "",
    essayKind: session.essay_kind,
    targetWordCount,
    wordCount: row.word_count,
    sourceType: row.source_type,
  });

  let annotations = safeJson<AnchoredAnnotation[]>(row.annotations_json, []);
  if (Array.isArray(body.ignoredAnnotationIds)) {
    const ignored = new Set(body.ignoredAnnotationIds);
    annotations = annotations.map((a) => ({ ...a, ignored: ignored.has(a.id) }));
    // 若上一版有复评结果，保持 comparison 原样（它记录的是提交复评时刻的状态）
  }

  const now = nowIso();
  db.prepare("UPDATE essay_reviews SET total_score = ?, band = ?, deductions_json = ?, annotations_json = ?, updated_at = ? WHERE id = ?")
    .run(recomputed.totalScore, recomputed.band, JSON.stringify(recomputed.deductions), JSON.stringify(annotations), now, reviewId);
  db.prepare("UPDATE essay_sessions SET updated_at = ? WHERE id = ?").run(now, session.id);

  // 如果这条批改就在错题本里，同步错题本里展示的成绩摘要
  if (row.in_mistakes) syncMistakeQuestionContent(db, session, getReviewRow(db, reviewId)!);
  return getReviewRow(db, reviewId);
}

export function buildRevisionDraft(
  db: DB,
  userId: string,
  reviewId: string,
  selectedIds?: string[],
): { text: string; appliedIds: string[] } | null {
  const row = getReviewRow(db, reviewId, userId);
  if (!row) return null;
  const anns = safeJson<AnchoredAnnotation[]>(row.annotations_json, []);
  return applyReplacements(row.essay_text, anns, selectedIds);
}

function syncMistakeQuestionContent(db: DB, session: EssaySessionRow, review: EssayReviewRow): { questionId: string } | null {
  if (!session.paper_id) return null;
  const q = db
    .prepare("SELECT id FROM questions WHERE paper_id = ? AND user_id = ? ORDER BY sort_order LIMIT 1")
    .get(session.paper_id, session.user_id) as { id: string } | undefined;
  if (!q) return null;
  const now = nowIso();
  const explanation = [
    `作文批改 · 第 ${review.version_no} 版`,
    review.total_score !== null ? `得分：${review.total_score} / ${session.max_score}（${review.band || "未定档"}）` : "",
    review.summary ? `总评：${review.summary}` : "",
    `打开「作文」页查看逐句圈画批注与历次版本对比。`,
  ].filter(Boolean).join("\n");
  db.prepare("UPDATE questions SET student_answer = ?, explanation = ?, capture_meta_json = ?, updated_at = ? WHERE id = ?")
    .run(review.essay_text, explanation, JSON.stringify({ essaySessionId: session.id, essayReviewId: review.id }), now, q.id);
  db.prepare("UPDATE mistake_entries SET user_note = ?, updated_at = ? WHERE question_id = ? AND user_id = ?")
    .run(`作文第 ${review.version_no} 版：${review.total_score ?? "-"} / ${session.max_score} 分（${review.band || "未定档"}）`, now, q.id, session.user_id);
  return { questionId: q.id };
}

/** 手动加入 / 移出错题本：不写 responses，不影响任何正确率统计。 */
export function setEssayInMistakes(
  db: DB,
  userId: string,
  reviewId: string,
  inMistakes: boolean,
): { inMistakes: boolean; mistakeEntryId: string | null } {
  const review = getReviewRow(db, reviewId, userId);
  if (!review) throw new Error("批改记录不存在");
  const session = getSessionRow(db, review.session_id, userId)!;
  const now = nowIso();

  const findLinkedQuestion = (): string | null => {
    if (!session.paper_id) return null;
    const q = db.prepare("SELECT id FROM questions WHERE paper_id = ? AND user_id = ? ORDER BY sort_order LIMIT 1")
      .get(session.paper_id, userId) as { id: string } | undefined;
    return q?.id ?? null;
  };

  if (!inMistakes) {
    const qid = findLinkedQuestion();
    if (qid) db.prepare("DELETE FROM mistake_entries WHERE user_id = ? AND question_id = ?").run(userId, qid);
    db.prepare("UPDATE essay_reviews SET in_mistakes = 0, updated_at = ? WHERE session_id = ? AND user_id = ?").run(now, session.id, userId);
    return { inMistakes: false, mistakeEntryId: null };
  }

  const runTx = db.transaction(() => {
    let paperId = session.paper_id && findLinkedQuestion() ? session.paper_id : null;
    let questionId = paperId ? findLinkedQuestion() : null;

    const stemText = (session.prompt_material ? session.prompt_material.slice(0, 2000) + "\n\n" : "") + (session.prompt_requirements || session.title);
    if (!paperId || !questionId) {
      paperId = crypto.randomUUID();
      questionId = crypto.randomUUID();
      db.prepare(
        `INSERT INTO papers (id, user_id, title, subject, status, parse_status, origin, hide_in_library, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'published', 'ready', 'essay_review', 1, ?, ?)`,
      ).run(paperId, userId, `作文 · ${session.title}`.slice(0, 120), session.subject || "语文", now, now);
      db.prepare(
        `INSERT INTO questions (id, paper_id, user_id, sort_order, number, type, stem, material, explanation, options_json, answer_json, score, answer_status, capture_meta_json, created_at, updated_at)
         VALUES (?, ?, ?, 1, '作文', 'essay', ?, ?, ?, '[]', '""', ?, 'ai-derived', ?, ?, ?)`,
      ).run(
        questionId, paperId, userId, stemText, session.prompt_material || null, session.prompt_requirements || null,
        session.max_score, JSON.stringify({ essaySessionId: session.id, essayReviewId: review.id }), now, now,
      );
      db.prepare("UPDATE essay_sessions SET paper_id = ? WHERE id = ?").run(paperId, session.id);
    }

    const synced = syncMistakeQuestionContent(db, { ...session, paper_id: paperId }, review);
    const targetQid = synced?.questionId ?? questionId!;

    const ta = safeJson<Record<string, string>>(review.theme_analysis_json, {});
    const analysis = {
      title: `作文精批 · ${session.title}`.slice(0, 80),
      errorType: "other",
      priority: "medium",
      consolidation: "needs_work",
      rootCause: `第 ${review.version_no} 版得分 ${review.total_score ?? "-"} / ${session.max_score}（${review.band || "未定档"}）。${review.summary || ""}`.slice(0, 600),
      correctApproach: [ta.bestAngle ? `参考立意/思路：${ta.bestAngle}` : "", ...(Array.isArray(JSON.parse(review.top_suggestions_json || "[]")) ? (JSON.parse(review.top_suggestions_json || "[]") as string[]).map((s) => `建议：${s}`) : [])].filter(Boolean).join("\n").slice(0, 1200),
      keyTakeaway: "在「作文」页对照逐句圈画批注修改后提交新版本复评。",
      tags: ["作文精批"],
      knowledgePoints: [],
      reviewTips: `切题度：${ta.fitLevel || "见总评"}。重练请在「作文」页新建或复评该作文。`,
    };
    const existing = db.prepare("SELECT id FROM mistake_entries WHERE user_id = ? AND question_id = ?").get(userId, targetQid) as { id: string } | undefined;
    const entryId = existing?.id ?? crypto.randomUUID();
    if (existing) {
      db.prepare("UPDATE mistake_entries SET title = ?, error_type = 'other', analysis_json = ?, status = 'analyzed', model = ?, analyzed_at = ?, updated_at = ? WHERE id = ?")
        .run(analysis.title, JSON.stringify(analysis), review.model, now, now, entryId);
    } else {
      db.prepare(
        `INSERT INTO mistake_entries (id, user_id, question_id, paper_id, title, error_type, analysis_json, status, model, analyzed_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'other', ?, 'analyzed', ?, ?, ?, ?)`,
      ).run(entryId, userId, targetQid, paperId, analysis.title, JSON.stringify(analysis), review.model, now, now, now);
    }
    db.prepare("UPDATE essay_reviews SET in_mistakes = CASE WHEN id = ? THEN 1 ELSE 0 END, updated_at = ? WHERE session_id = ?")
      .run(review.id, now, session.id);
    return { entryId };
  });
  const res = runTx();
  return { inMistakes: true, mistakeEntryId: res.entryId };
}

/** 删除作文档案前清理它自动创建的错题条目（若用户在错题本手动删过也安全）。 */
export function cleanupSessionMistakeLinks(db: DB, sessionId: string, userId: string): void {
  const session = getSessionRow(db, sessionId, userId);
  if (session?.paper_id) {
    const q = db.prepare("SELECT id FROM questions WHERE paper_id = ? AND user_id = ?").get(session.paper_id, userId) as { id: string } | undefined;
    if (q) {
      db.prepare("DELETE FROM mistake_entries WHERE user_id = ? AND question_id = ?").run(userId, q.id);
      db.prepare("DELETE FROM questions WHERE id = ? AND user_id = ?").run(q.id, userId);
    }
    db.prepare("DELETE FROM papers WHERE id = ? AND user_id = ? AND origin = 'essay_review'").run(session.paper_id, userId);
  }
}

export function resolveInkToStoredPng(ink: InkAnswer): { buffer: Buffer; name: string; mime: string } {
  const rendered = renderInkAnswerPng(ink);
  return { buffer: rendered.png, name: "手写笔迹.png", mime: "image/png" };
}

