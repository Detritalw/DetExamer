import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { DB } from "./db.js";
import type { AppConfig } from "./config.js";
import { extractFile, imageSize, type ExtractResult } from "./extract.js";
import { createNotification } from "./notifications.js";
import { getAgentSettings } from "./agent-settings.js";
import {
  GAOKAO_DURATION_GUIDE,
  detectExamDurationFromText,
  estimateExamDurationMin,
  gaokaoStandardDuration,
  heuristicQuestionWeights,
  isGaokaoLikeTitle,
  normalizeTimePlan,
  type TimePlanQuestionInput,
} from "./time-plan.js";
import { applyCompositionBudgets, compositionSpec, examCompositionKind } from "./composition.js";
import {
  ANSWER_ITEMS_SCHEMA,
  ANSWER_MATCH_SCHEMA,
  ROLE_LABELS,
  answerIsPresent,
  auditQuestions,
  heuristicRole,
  isPaperRole,
  isQuestionRole,
  normalizeNumberKey,
  roleSortRank,
  type PaperRole,
} from "./import-utils.js";

export type QuestionType = "single" | "multiple" | "judge" | "fill" | "essay";

export interface ParsedQuestionPayload {
  number: string | null;
  type: QuestionType;
  stem: string;
  material: string | null;
  materialGroup: string | null;
  options: { key: string; text: string }[];
  answer: unknown;
  explanation: string | null;
  knowledgePoints: string[];
  difficulty: number | null;
  score: number | null;
  suggestedTimeSec?: number | null;
  confidence: number | null;
  answerStatus: "confirmed" | "ai-derived" | "uncertain";
  anchors: unknown[];
}

export interface ParsePayload {
  title: string;
  subject: string | null;
  examDurationMin?: number | null;
  questions: ParsedQuestionPayload[];
}

export const PAPER_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["title", "subject", "examDurationMin", "questions"],
  properties: {
    title: { type: "string" },
    subject: { type: ["string", "null"] },
    examDurationMin: { type: ["integer", "null"] },
    questions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "number",
          "type",
          "stem",
          "material",
          "materialGroup",
          "options",
          "answer",
          "explanation",
          "knowledgePoints",
          "difficulty",
          "score",
          "suggestedTimeSec",
          "confidence",
          "answerStatus",
          "anchors",
        ],
        properties: {
          number: { type: ["string", "null"] },
          type: { type: "string", enum: ["single", "multiple", "judge", "fill", "essay"] },
          stem: { type: "string" },
          material: { type: ["string", "null"] },
          materialGroup: { type: ["string", "null"] },
          options: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["key", "text"],
              properties: { key: { type: "string" }, text: { type: "string" } },
            },
          },
          answer: {},
          explanation: { type: ["string", "null"] },
          knowledgePoints: { type: "array", items: { type: "string" } },
          difficulty: { type: ["number", "null"] },
          score: { type: ["number", "null"] },
          suggestedTimeSec: { type: ["integer", "null"] },
          confidence: { type: ["number", "null"] },
          answerStatus: { type: "string", enum: ["confirmed", "ai-derived", "uncertain"] },
          anchors: { type: "array" },
        },
      },
    },
  },
};

export interface PromptFile {
  name: string;
  extracted: ExtractResult;
}

export function parsePrompt(files: PromptFile[], options?: { hint?: string; examDurationHint?: number | null }): string {
  const multi = files.length > 1;
  const header = multi
    ? `你是一名严谨的试卷解析助手。下面提供了同一份试卷的 ${files.length} 个题目来源片段（例如试卷的不同分块或页面批次）。请把其中的题目合并解析成结构化 JSON。`
    : `你是一名严谨的试卷解析助手。请把下面的试卷内容解析成结构化 JSON。`;
  const multiRules = multi
    ? `9. 同一份试卷的多个文件/片段：按题号与原文顺序合并，不要重复输出同一道题；跨片段衔接处可能有一段重复内容，请按题号去重。
10. 只输出本批次内容中实际出现的题目，不要凭空补写未提供的后续题目。
11. 如果某个文件是题答混合（如教师版），提取每道题的完整题干与选项，并把题目自带的答案与解析填入对应字段。
12. 片段中若没有卷头考试时长信息，examDurationMin 填 null；suggestedTimeSec 按该题在整卷中的相对难度、分值和阅读量估算，后端会按整卷时长统一校准。
`
    : "";
  const durationHint = options?.examDurationHint
    ? `\n已从卷面识别到的考试时长：${options.examDurationHint} 分钟（examDurationMin 请填 ${options.examDurationHint}，除非卷面另有明确说明）。`
    : "";
  const hintBlock = options?.hint || durationHint ? `\n补充说明：${[options?.hint, durationHint.trim()].filter(Boolean).join(" ")}\n` : "";
  const rules = `
要求：
1. 准确切分每一道题，保留题号、题干、选项（key 用 A/B/C/D 或 1/2/3）、答案、解析、知识点、难度（1-5）、分值、建议用时 suggestedTimeSec（整数秒）。
2. type 只能是 single（单选）、multiple（多选）、judge（判断）、fill（填空）、essay（解答/论述）。
3. 材料/阅读文本：试卷中的现代文、文言文、诗歌、语用材料、图表说明等公共背景文本，不要混进题干或遗漏。公共材料填入 material 并填写相同的 materialGroup（如 "现代文阅读Ⅰ"、"完形填空"）。为节省篇幅，同一 materialGroup 只需在其中一道题（通常第一道）的 material 写完整原文，其余同组题的 material 填 null（后端会自动补全相同材料）。没有公共材料的题，material 和 materialGroup 都填 null。stem 只保留该题自己的设问与引导语。
4. 答案：选择题用字母数组（如 ["A"] 或 ["A","C"]），判断题用 true/false，填空题用字符串数组，解答题用完整答案文本。试卷未提供答案时，如果你能确定，给出答案并把 answerStatus 设为 "ai-derived"；不确定时 answer 设为 null，answerStatus 为 "uncertain"。试卷原有答案时 answerStatus 为 "confirmed"。
5. confidence 是 0-1 估计；explanation 简明扼要（每题 1 句，尽量不超过 60 字）；anchors 统一填 []。
6. 按原顺序输出全部题目，不要遗漏、不要合并不同题；共享同一材料的题保持原有相对顺序并连续排列。
7. 考试时长与做题时间规划：examDurationMin 为整卷考试时长（分钟）。优先采用卷面标注（如“考试时间：120分钟”“本卷共150分，考试用时150分钟”）；卷面未标注且是高考/高三模拟卷时，必须严格采用高考该科目标准时长（${GAOKAO_DURATION_GUIDE}）；其它试卷按题量、题型合理推断。suggestedTimeSec 为每题建议用时（整数秒，可灵活如 45/75/120/180/600），必须结合题型、分值、难度、阅读量/材料长度、书写量合理规划，使全卷各题 suggestedTimeSec 之和尽量等于 examDurationMin×60（包括必要的检查时间，整卷时长必须严格守恒）。
8. 顶层 JSON 字段为 title(string), subject(string|null), examDurationMin(integer|null), questions(数组)。每道题字段名固定为：number, type, stem, material, materialGroup, options, answer, explanation, knowledgePoints, difficulty, score, suggestedTimeSec, confidence, answerStatus, anchors。不要臆造其它字段名。
9. 输出紧凑 JSON（不要 markdown 代码围栏、不要缩进排版空行、不要前言后语）。除 structured_output（若存在）外，不要调用任何工具（尤其禁止调用 create_paper、add_question 等业务工具，也不要调用 list_papers 等查询工具）。
${multiRules}`;

  const description: string[] = [];
  const textParts: string[] = [];
  for (const f of files) {
    if (f.extracted.kind === "image") {
      description.push(`- 图片文件：${f.name}（以图片附件形式提供，请使用视觉能力识别其中的内容）`);
    } else {
      description.push(`- 文字文件：${f.name}（共 ${f.extracted.pageCount} 页）`);
      textParts.push(`<<<文件：${f.name} 开始>>>\n${f.extracted.text}\n<<<文件：${f.name} 结束>>>`);
    }
  }
  if (textParts.length === 0) {
    return `${header}\n上传的文件：\n${description.join("\n")}${hintBlock}\n${rules}`;
  }
  // Chunking in runPaperParse keeps each call well below this safety cap so the tail is never dropped.
  const text = textParts.join("\n\n").slice(0, 100_000);
  return `${header}\n上传的文件：\n${description.join("\n")}\n\n以下是提取出的文字内容（公式可能以纯文本/LaTeX 形式出现）：\n\n${text}\n${hintBlock}${rules}`;
}

export function normalizeQuestion(raw: Record<string, unknown>): ParsedQuestionPayload {
  const type = String(raw.type ?? "essay");
  const allowed: QuestionType[] = ["single", "multiple", "judge", "fill", "essay"];
  const options = Array.isArray(raw.options)
    ? (raw.options as Array<Record<string, unknown>>)
        .map((o, i) => ({ key: String(o.key ?? String.fromCharCode(65 + i)), text: String(o.text ?? "") }))
        .filter((o) => o.text || o.key)
    : [];
  return {
    number: raw.number == null ? null : String(raw.number),
    type: (allowed.includes(type as QuestionType) ? type : "essay") as QuestionType,
    stem: String(raw.stem ?? "").trim(),
    material: raw.material == null ? null : String(raw.material).trim() || null,
    materialGroup: raw.materialGroup == null ? null : String(raw.materialGroup).trim() || null,
    options,
    answer: raw.answer ?? null,
    explanation: raw.explanation == null ? null : String(raw.explanation),
    knowledgePoints: Array.isArray(raw.knowledgePoints) ? (raw.knowledgePoints as unknown[]).map(String) : [],
    difficulty: typeof raw.difficulty === "number" ? raw.difficulty : null,
    score: typeof raw.score === "number" ? raw.score : null,
    suggestedTimeSec: typeof raw.suggestedTimeSec === "number" && raw.suggestedTimeSec > 0 ? Math.round(raw.suggestedTimeSec) : null,
    confidence: typeof raw.confidence === "number" ? raw.confidence : null,
    answerStatus: ["confirmed", "ai-derived", "uncertain"].includes(String(raw.answerStatus))
      ? (raw.answerStatus as ParsedQuestionPayload["answerStatus"])
      : "uncertain",
    anchors: Array.isArray(raw.anchors) ? raw.anchors : [],
  };
}

export interface PaperRow {
  id: string;
  user_id: string;
  title: string;
  subject: string | null;
  status: string;
  source_name: string | null;
  source_mime: string | null;
  source_sha256: string | null;
  source_file_id: string | null;
  page_count: number | null;
  parse_status: string;
  parse_error: string | null;
  parse_activity?: string | null;
  exam_duration_min?: number | null;
  exam_duration_source?: string | null;
  time_plan_note?: string | null;
  created_at: string;
  updated_at: string;
  parse_report_json?: string | null;
}

export interface QuestionRow {
  id: string;
  paper_id: string;
  user_id: string;
  sort_order: number;
  number: string | null;
  type: string;
  stem: string;
  material: string | null;
  material_group: string | null;
  options_json: string;
  answer_json: string;
  explanation: string | null;
  knowledge_points_json: string;
  difficulty: number | null;
  score: number | null;
  suggested_time_sec?: number | null;
  confidence: number | null;
  answer_status: string;
  anchors_json: string;
  student_answer?: string | null;
  capture_meta_json?: string | null;
  created_at: string;
  updated_at: string;
}

export function safeParse<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export function serializeQuestionForClient(q: QuestionRow) {
  const captureMeta = safeParse<{ figures?: unknown[] } | null>(q.capture_meta_json || "{}", {});
  const rawFigures = Array.isArray(captureMeta?.figures) ? captureMeta!.figures! : [];
  const figures = rawFigures
    .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === "object"))
    .map((f) => ({
      label: typeof f.label === "string" ? f.label : "配图",
      bbox: Array.isArray(f.bbox) ? (f.bbox as number[]).slice(0, 4) : [],
      sourceUrl: typeof f.sourceUrl === "string" ? f.sourceUrl : "",
    }))
    .filter((f) => f.bbox.length === 4 && Boolean(f.sourceUrl));
  return {
    id: q.id,
    paperId: q.paper_id,
    sortOrder: q.sort_order,
    number: q.number,
    type: q.type,
    stem: q.stem,
    material: q.material ?? null,
    materialGroup: q.material_group ?? null,
    options: safeParse(q.options_json, []),
    answer: safeParse(q.answer_json, null),
    explanation: q.explanation,
    knowledgePoints: safeParse(q.knowledge_points_json, []),
    difficulty: q.difficulty,
    score: q.score,
    suggestedTimeSec: q.suggested_time_sec ?? null,
    confidence: q.confidence,
    answerStatus: q.answer_status,
    anchors: safeParse(q.anchors_json, []),
    studentAnswer: q.student_answer ?? null,
    figures,
  };
}

export interface ImportFileInput {
  name: string;
  mime: string;
  buffer: Buffer;
}

export function createPaperFromUpload(
  db: DB,
  config: AppConfig,
  userId: string,
  inputs: ImportFileInput[],
): PaperRow {
  if (inputs.length === 0) throw new Error("没有收到文件");
  const paperId = crypto.randomUUID();
  const now = new Date().toISOString();
  const hash = crypto.createHash("sha256");
  const dir = path.join(config.filesDir, paperId);
  fs.mkdirSync(dir, { recursive: true });
  const records = inputs.map((input, i) => {
    hash.update(input.buffer);
    const fileId = crypto.randomUUID();
    const ext = path.extname(input.name).slice(0, 12).toLowerCase();
    // Single-file uploads keep the historical name; multi-file uploads are numbered in upload order.
    const storedName = inputs.length === 1 ? `source${ext}` : `source${i}${ext}`;
    fs.writeFileSync(path.join(dir, storedName), input.buffer);
    const sha = crypto.createHash("sha256").update(input.buffer).digest("hex");
    return {
      fileId,
      storedName,
      sha,
      name: input.name,
      mime: input.mime,
      bytes: input.buffer.length,
    };
  });
  const avatar = records[0];
  const title = path.basename(avatar.name).replace(/\.[^.]+$/, "");
  const sha = hash.digest("hex");
  db.transaction(() => {
    const insertFile = db.prepare(
      `INSERT INTO files (id, user_id, paper_id, kind, name, mime, sha256, bytes, width, height, page, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)`,
    );
    for (const r of records) {
      insertFile.run(r.fileId, userId, paperId, `source:${r.storedName}`, r.name, r.mime, r.sha, r.bytes, now);
    }
    db.prepare(
      `INSERT INTO papers (id, user_id, title, subject, status, source_name, source_mime, source_sha256, source_file_id, page_count, parse_status, created_at, updated_at)
       VALUES (?, ?, ?, NULL, 'draft', ?, ?, ?, ?, NULL, 'uploaded', ?, ?)`,
    ).run(
      paperId,
      userId,
      title,
      records.map((r) => r.name).join("、"),
      avatar.mime,
      sha,
      avatar.fileId,
      now,
      now,
    );
  })();
  return db.prepare("SELECT * FROM papers WHERE id = ?").get(paperId) as PaperRow;
}

export type AgentRunFn = (
  userId: string,
  prompt: string,
  options: {
    attachments?: unknown[];
    schema?: unknown;
    model?: string;
    sessionKey?: string;
    workspaceFiles?: { relativePath: string; sourcePath: string }[];
  },
) => Promise<{ text: string; structured?: unknown; finishReason?: string; streamedText?: string }>;

export type ParseStage = "extracting" | "parsing" | "matching" | "auditing";

export interface RunParseHooks {
  onStage?: (stage: ParseStage) => void;
  /** Fine-grained current action shown live on cards (crossfading). */
  onActivity?: (activity: string) => void;
  /** User-supplied exam duration override (minutes), e.g. from import_paper / confirm batch. */
  examDurationMin?: number | null;
}

export const TIME_PLAN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["examDurationMin", "items"],
  properties: {
    examDurationMin: { type: "integer" },
    items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["index", "suggestedTimeSec"],
        properties: {
          index: { type: "integer" },
          suggestedTimeSec: { type: "integer" },
        },
      },
    },
  },
};

/**
 * Ask Blora to allocate the whole paper's exam duration across every question.
 * The model sees the complete question skeleton (including shared reading
 * material and total score), so allocation is consistent across parse chunks.
 */
export async function planQuestionTimes(
  agentRun: AgentRunFn,
  paper: PaperRow,
  questions: ParsedQuestionPayload[],
  effectiveSubject: string | null,
  effectiveTitle: string,
  durationInfo: { minutes: number; source: string; allowChange: boolean },
  runNonce: string,
  model?: string,
): Promise<{ examDurationMin: number; timesSec: number[]; source: string; note: string | null }> {
  const weights = heuristicQuestionWeights(questions.map((q) => ({ ...q })), effectiveSubject);
  const applyEssayBudgets = (ts: number[], minutes: number) =>
    applyCompositionBudgets(questions, ts, minutes * 60, effectiveSubject);
  const fallback = (note: string | null = null) => ({
    examDurationMin: durationInfo.minutes,
    timesSec: applyEssayBudgets(normalizeTimePlan(weights, durationInfo.minutes * 60), durationInfo.minutes),
    source: durationInfo.source,
    note,
  });
  const compact = questions.map((q, index) => {
    const cKind = examCompositionKind(q, effectiveSubject);
    const cSpec = cKind ? compositionSpec(cKind, q) : null;
    return {
      index,
      number: q.number,
      type: q.type,
      role: cSpec ? `考场作文·${cSpec.label}` : q.type === "essay" ? "解答/简答" : null,
      score: q.score,
      fullScore: cSpec?.maxScore ?? q.score ?? null,
      targetWordCount: cSpec ? `${cSpec.targetWordCount}${cSpec.wordUnit}` : null,
      benchmarkTimeSec: cSpec?.targetTimeSec ?? null,
      difficulty: q.difficulty,
      materialGroup: q.materialGroup,
      materialChars: q.material?.length ?? 0,
      stemPreview: q.stem.trim().replace(/\s+/g, " ").slice(0, 100),
      suggestedTimeSec: q.suggestedTimeSec ?? null,
    };
  });
  const prompt = `你是严谨的考试时间规划助手。请为下面这份试卷的每一道题规划建议做题时间（秒），必须严格以整卷考试时长为约束。

【考试时长】
${durationInfo.allowChange
    ? `卷面未标注明确时长${isGaokaoLikeTitle(effectiveTitle) ? "；检测到这是高考/高三模拟卷，必须采用对应科目的高考标准考试时长" : ""}。请根据标题、科目和题量确定 examDurationMin（分钟）。`
    : `已确定为 ${durationInfo.minutes} 分钟（来源：${durationInfo.source}），必须严格按这个时长规划，不得更改。`}
${isGaokaoLikeTitle(effectiveTitle) || gaokaoStandardDuration(effectiveSubject)
    ? `高考各科标准考试时长：${GAOKAO_DURATION_GUIDE}。`
    : ""}
试卷标题：${effectiveTitle}
科目：${effectiveSubject || "未设置"}
题目数量：${questions.length}

【题目清单（index 为数组下标，必须完整覆盖 0..${questions.length - 1}，不得遗漏）】
${JSON.stringify(compact)}

【规划要求】
1. 先为每道题给出合理的 suggestedTimeSec（整数秒），综合考虑：题型、分值、难度、题干与材料阅读量（同一 materialGroup 共享材料阅读时间，应分摊到组内各题）、书写/计算量。
2. 必须预留整卷检查/涂卡时间（通常占总时长 5%–10%），并分摊到各题的建议用时中；全卷各题 suggestedTimeSec 之和必须严格等于 examDurationMin × 60 秒。
3. 单题最短不少于 15 秒，最长不超过整卷时长的 40%。
4. 区分度：小题快、大题慢；客观题通常 30–180 秒，主观解答/简答题按分值与书写量可达数分钟到十几分钟。role 标为「考场作文」的题目是正式考试写作大题（benchmarkTimeSec 为高考参考用时：语文作文约 50 分钟、英语应用文约 15 分钟、读后续写约 30 分钟），必须给足写作、审题与构思时间，不能把作文用时压到十几分钟以内，也不要给普通简答题分配作文级时长。
5. 只输出 JSON：{"examDurationMin": 整数分钟, "items": [{"index": 0, "suggestedTimeSec": 整数秒}, ...]}，不要输出其它字段或解释。`;

  try {
    const result = await agentRun(paper.user_id, prompt, {
      schema: TIME_PLAN_SCHEMA,
      model,
      sessionKey: `import:${paper.id}:${runNonce}:timeplan`,
    });
    const structured = (result.structured && typeof result.structured === "object"
      ? result.structured
      : extractJsonFromText(result.text)) as
      | { examDurationMin?: unknown; items?: Array<{ index?: unknown; suggestedTimeSec?: unknown }> }
      | null;
    const modelDuration =
      typeof structured?.examDurationMin === "number" && Number.isFinite(structured.examDurationMin)
        ? Math.round(structured.examDurationMin)
        : null;
    let examDurationMin = durationInfo.minutes;
    let source = durationInfo.source;
    if (durationInfo.allowChange && modelDuration != null && modelDuration >= 10 && modelDuration <= 600) {
      examDurationMin = modelDuration;
      source = "ai";
    }
    const items = Array.isArray(structured?.items) ? structured!.items! : [];
    const byIndex = new Map<number, number>();
    for (const it of items) {
      const idx = typeof it.index === "number" ? Math.round(it.index) : NaN;
      const sec = typeof it.suggestedTimeSec === "number" ? it.suggestedTimeSec : NaN;
      if (Number.isInteger(idx) && idx >= 0 && idx < questions.length && Number.isFinite(sec) && sec > 0) {
        byIndex.set(idx, sec);
      }
    }
    if (byIndex.size === 0) {
      return fallback("Blora 时间规划结果缺失，已按题型/分值/难度自动分配每题用时");
    }
    // Present entries use the model's relative allocation; missing ones fall back to heuristic weights.
    const modelWeights = questions.map((_, i) => {
      const suggested = byIndex.get(i);
      return suggested != null ? Math.max(0.05, suggested / 60) : null;
    });
    const blendScale = (() => {
      const known = modelWeights.filter((w): w is number => w != null);
      const knownAvg = known.reduce((a, b) => a + b, 0) / known.length;
      const heurKnown = weights.filter((_, i) => modelWeights[i] != null);
      const heurAvg = heurKnown.reduce((a, b) => a + b, 0) / heurKnown.length;
      return heurAvg > 0 ? knownAvg / heurAvg : 1;
    })();
    const blended = questions.map((_, i) => {
      const modelW = modelWeights[i];
      // Blend model suggestion with deterministic weight to soften extreme outliers.
      return modelW != null ? modelW * 0.75 + weights[i] * blendScale * 0.25 : weights[i] * blendScale;
    });
    const timesSec = applyEssayBudgets(normalizeTimePlan(blended, examDurationMin * 60), examDurationMin);
    const coverage = byIndex.size === questions.length ? null : `Blora 时间规划仅覆盖 ${byIndex.size}/${questions.length} 题，其余题按题型/分值自动补齐`;
    return { examDurationMin, timesSec, source, note: coverage };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return fallback(`Blora 时间规划暂不可用（${msg.slice(0, 80)}），已按题型/分值/难度自动分配每题用时`);
  }
}

/**
 * Re-run Blora's per-question time planning on an already parsed paper (e.g.
 * after the user edits the exam duration or adds/removes questions) without
 * reparsing stems. Strictly keeps sum(suggested_time_sec) == exam duration.
 */
export async function replanPaperTimes(
  db: DB,
  config: AppConfig,
  agentRun: AgentRunFn,
  paperId: string,
  options: { examDurationMin?: number | null } = {},
): Promise<{ examDurationMin: number; source: string; note: string | null; timesSec: number[] }> {
  const paper = db.prepare("SELECT * FROM papers WHERE id = ?").get(paperId) as PaperRow | undefined;
  if (!paper) throw new Error("试卷不存在");
  const rows = db.prepare("SELECT * FROM questions WHERE paper_id = ? ORDER BY sort_order").all(paperId) as QuestionRow[];
  if (rows.length === 0) throw new Error("试卷还没有题目，无法规划做题时间");
  const settings = getAgentSettings(db);
  const questions: ParsedQuestionPayload[] = rows.map((r) => ({
    number: r.number,
    type: r.type as QuestionType,
    stem: r.stem,
    material: r.material,
    materialGroup: r.material_group,
    options: safeParse(r.options_json, []),
    answer: safeParse(r.answer_json, null),
    explanation: r.explanation,
    knowledgePoints: safeParse(r.knowledge_points_json, []),
    difficulty: r.difficulty,
    score: r.score,
    suggestedTimeSec: r.suggested_time_sec ?? null,
    confidence: r.confidence,
    answerStatus: (r.answer_status as ParsedQuestionPayload["answerStatus"]) ?? "uncertain",
    anchors: safeParse(r.anchors_json, []),
  }));
  const override = typeof options.examDurationMin === "number" && options.examDurationMin >= 10 && options.examDurationMin <= 600
    ? Math.round(options.examDurationMin)
    : null;
  let examDurationMin: number;
  let durationSource: string;
  let allowChange = false;
  if (override != null) {
    examDurationMin = override;
    durationSource = "user";
  } else if (paper.exam_duration_source === "user" && typeof paper.exam_duration_min === "number" && paper.exam_duration_min >= 10) {
    examDurationMin = paper.exam_duration_min;
    durationSource = "user";
  } else if (
    typeof paper.exam_duration_min === "number" &&
    paper.exam_duration_min >= 10 &&
    paper.exam_duration_source &&
    paper.exam_duration_source !== "estimated"
  ) {
    examDurationMin = paper.exam_duration_min;
    durationSource = paper.exam_duration_source;
  } else {
    const printed = (() => {
      try {
        const text = fs.readFileSync(path.join(config.filesDir, paperId, "extracted.txt"), "utf8");
        return detectExamDurationFromText(text);
      } catch {
        return null;
      }
    })();
    if (printed != null) {
      examDurationMin = printed;
      durationSource = "paper";
    } else {
      const gaokaoStandard = isGaokaoLikeTitle(paper.title) ? gaokaoStandardDuration(paper.subject) : null;
      if (gaokaoStandard != null) {
        examDurationMin = gaokaoStandard;
        durationSource = "gaokao";
      } else {
        allowChange = true;
        durationSource = "estimated";
        examDurationMin = estimateExamDurationMin(questions, paper.subject, paper.title);
      }
    }
  }
  const plan = await planQuestionTimes(
    agentRun,
    paper,
    questions,
    paper.subject,
    paper.title,
    { minutes: examDurationMin, source: durationSource, allowChange },
    crypto.randomBytes(4).toString("hex"),
    settings.textModel || undefined,
  );
  const now = new Date().toISOString();
  const update = db.prepare("UPDATE questions SET suggested_time_sec = ?, updated_at = ? WHERE id = ?");
  db.transaction(() => {
    rows.forEach((r, i) => update.run(plan.timesSec[i] ?? null, now, r.id));
    db.prepare(
      "UPDATE papers SET exam_duration_min = ?, exam_duration_source = ?, time_plan_note = ?, updated_at = ? WHERE id = ?",
    ).run(plan.examDurationMin, plan.source, plan.note, now, paperId);
  })();
  return plan;
}

/** Split long text on paragraph/line boundaries with small overlap so no tail is silently truncated. */
export function chunkText(text: string, maxChars = 26_000, overlapChars = 500): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];
  const out: string[] = [];
  let start = 0;
  while (start < clean.length) {
    let end = Math.min(clean.length, start + maxChars);
    if (end < clean.length) {
      const windowStart = start + Math.floor(maxChars * 0.6);
      const para = clean.lastIndexOf("\n\n", end);
      const line = para >= windowStart ? para : clean.lastIndexOf("\n", end);
      if (line >= windowStart) end = line;
    }
    out.push(clean.slice(start, end));
    if (end >= clean.length) break;
    start = Math.max(start + 1, end - overlapChars);
  }
  return out;
}

interface TextUnit {
  name: string;
  text: string;
  partLabel: string | null;
}

/** Chunk each file independently, then pack small chunks into prompt bundles under maxChars. */
export function bundleTextFiles(
  files: Array<{ name: string; text: string }>,
  maxChars = 15_000,
  overlapChars = 350,
): TextUnit[][] {
  const units: TextUnit[] = [];
  for (const f of files) {
    if (!f.text.trim()) continue;
    const parts = chunkText(f.text, maxChars, overlapChars);
    parts.forEach((t, i) => {
      units.push({ name: f.name, text: t, partLabel: parts.length > 1 ? `${i + 1}/${parts.length}` : null });
    });
  }
  const bundles: TextUnit[][] = [];
  let cur: TextUnit[] = [];
  let curLen = 0;
  for (const u of units) {
    const cost = u.text.length + u.name.length + 40;
    if (cur.length > 0 && curLen + cost > maxChars) {
      bundles.push(cur);
      cur = [];
      curLen = 0;
    }
    cur.push(u);
    curLen += cost;
  }
  if (cur.length) bundles.push(cur);
  return bundles;
}

function compactStem(s: string): string {
  return s.replace(/\s+/g, "");
}

function commonPrefixLen(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return i;
}

/** Two items are the same question only when number matches AND stems overlap (protects repeated section numbers). */
export function isSameParsedQuestion(a: ParsedQuestionPayload, b: ParsedQuestionPayload): boolean {
  const ka = normalizeNumberKey(a.number);
  const kb = normalizeNumberKey(b.number);
  const sa = compactStem(a.stem);
  const sb = compactStem(b.stem);
  if (ka && kb) {
    if (ka !== kb) return false;
    if (!sa || !sb) return true;
    const minLen = Math.min(sa.length, sb.length);
    if (minLen < 14) return true;
    return sa.startsWith(sb.slice(0, 20)) || sb.startsWith(sa.slice(0, 20)) || commonPrefixLen(sa, sb) >= 16;
  }
  if (!sa || !sb) return false;
  return commonPrefixLen(sa, sb) >= Math.min(20, Math.max(sa.length, sb.length));
}

function mergeTwoQuestions(a: ParsedQuestionPayload, b: ParsedQuestionPayload): ParsedQuestionPayload {
  const statusRank = (s: string) => (s === "confirmed" ? 2 : s === "ai-derived" ? 1 : 0);
  const bAnswerBetter =
    answerIsPresent(b.answer) &&
    (!answerIsPresent(a.answer) || statusRank(b.answerStatus) > statusRank(a.answerStatus));
  const stem = b.stem.length > a.stem.length ? b.stem : a.stem;
  const exp =
    (b.explanation?.length ?? 0) > (a.explanation?.length ?? 0) ? b.explanation : a.explanation;
  const mat = (b.material?.length ?? 0) > (a.material?.length ?? 0) ? b.material : a.material;
  const matOwner = (b.material?.length ?? 0) > (a.material?.length ?? 0) ? b : a;
  const optA = JSON.stringify(a.options || []);
  const optB = JSON.stringify(b.options || []);
  const type = a.type === "essay" && b.type !== "essay" ? b.type : a.type;
  return {
    number: a.number || b.number,
    type,
    stem,
    material: mat,
    materialGroup: matOwner.materialGroup || a.materialGroup || b.materialGroup,
    options: optB.length > optA.length ? b.options : a.options,
    answer: bAnswerBetter ? b.answer : a.answer,
    explanation: exp || null,
    knowledgePoints: Array.from(new Set([...(a.knowledgePoints || []), ...(b.knowledgePoints || [])])),
    difficulty: a.difficulty ?? b.difficulty,
    score: a.score ?? b.score,
    suggestedTimeSec: a.suggestedTimeSec ?? b.suggestedTimeSec ?? null,
    confidence: a.confidence != null || b.confidence != null ? Math.max(a.confidence ?? 0, b.confidence ?? 0) : null,
    answerStatus: bAnswerBetter ? b.answerStatus : a.answerStatus,
    anchors: a.anchors?.length ? a.anchors : b.anchors || [],
  };
}

export function mergeQuestionLists(lists: ParsedQuestionPayload[][]): ParsedQuestionPayload[] {
  const out: ParsedQuestionPayload[] = [];
  for (const list of lists) {
    for (const raw of list) {
      const q = { ...raw, stem: raw.stem.trim() };
      if (!q.stem && q.options.length === 0) continue;
      const idx = out.findIndex((prev) => isSameParsedQuestion(prev, q));
      if (idx >= 0) out[idx] = mergeTwoQuestions(out[idx], q);
      else out.push(q);
    }
  }
  return out;
}

/** Propagate a passage written on one member of a materialGroup to its group-mates in one model list. */
export function fillListGroupMaterials(list: ParsedQuestionPayload[]): void {
  const byLabel = new Map<string, string>();
  for (const q of list) {
    if (!q.materialGroup || !q.material?.trim()) continue;
    const label = q.materialGroup.trim();
    const cur = byLabel.get(label);
    if (!cur || q.material.length > cur.length) byLabel.set(label, q.material);
  }
  for (const q of list) {
    if (!q.materialGroup) continue;
    const label = q.materialGroup.trim();
    const mat = byLabel.get(label);
    if (mat && (!q.material || q.material.length < mat.length)) q.material = mat;
  }
}

/**
 * Unify drifted materialGroup labels across chunks (e.g. "七选五" vs "七选五·AI与博物馆"),
 * backfill each canonical group with its longest material, and bridge null-material gaps
 * that sit between two questions sharing the same group.
 */
export function canonicalizeSharedMaterials(questions: ParsedQuestionPayload[]): void {
  const labelMat = new Map<string, string>();
  const labels: string[] = [];
  for (const q of questions) {
    const l = q.materialGroup?.trim();
    if (!l) continue;
    if (!labels.includes(l)) labels.push(l);
    if (q.material?.trim()) {
      const cur = labelMat.get(l);
      if (!cur || q.material.length > cur.length) labelMat.set(l, q.material);
    }
  }
  // Canonical preference: labels that have material first, then more specific (longer) labels.
  const sorted = [...labels].sort((a, b) => Number(labelMat.has(b)) - Number(labelMat.has(a)) || b.length - a.length);
  const canonical = new Map<string, string>();
  for (const l of sorted) {
    if (canonical.has(l)) continue;
    canonical.set(l, l);
    for (const other of labels) {
      if (other === l || canonical.has(other)) continue;
      if (l.startsWith(other) || other.startsWith(l)) canonical.set(other, l);
    }
  }
  for (const q of questions) {
    if (q.materialGroup) q.materialGroup = canonical.get(q.materialGroup.trim()) ?? q.materialGroup.trim();
  }
  // Refresh best material map after canonical relabeling.
  const bestMat = new Map<string, string>();
  for (const q of questions) {
    if (!q.materialGroup || !q.material?.trim()) continue;
    const cur = bestMat.get(q.materialGroup);
    if (!cur || q.material.length > cur.length) bestMat.set(q.materialGroup, q.material);
  }
  for (const q of questions) {
    if (q.materialGroup && bestMat.has(q.materialGroup) && (!q.material || q.material.length < bestMat.get(q.materialGroup)!.length)) {
      q.material = bestMat.get(q.materialGroup)!;
    }
  }
  // Bridge contiguous null-material gaps bounded by identical materialGroup neighbors.
  const sameMaterialGroup = (a?: string | null, b?: string | null) => Boolean(a && b && a === b);
  let i = 0;
  while (i < questions.length) {
    if (questions[i].material?.trim()) { i++; continue; }
    let j = i;
    while (j < questions.length && !questions[j].material?.trim()) j++;
    const prev = i > 0 ? questions[i - 1] : null;
    const next = j < questions.length ? questions[j] : null;
    if (prev?.material && next?.material && sameMaterialGroup(prev.materialGroup, next.materialGroup)) {
      for (let k = i; k < j; k++) {
        const label = questions[k].materialGroup?.trim();
        if (label && prev.materialGroup && !prev.materialGroup.includes(label) && !label.includes(prev.materialGroup)) continue;
        const stemBlank = questions[k].stem.trim().length <= 28 || /_{2,}/.test(questions[k].stem);
        if (!label && !stemBlank) continue;
        questions[k].materialGroup = prev.materialGroup;
        questions[k].material = prev.material;
      }
    }
    i = j;
  }
}

interface AnswerItem {
  number: string | null;
  section: string | null;
  answer: unknown;
  explanation: string | null;
}

export function extractAnswerItems(result: { text: string; structured?: unknown; streamedText?: string }): AnswerItem[] {
  let raw: unknown = result.structured;
  if (typeof raw === "string") {
    raw = extractJsonFromText(raw);
  }
  const pickItems = (val: unknown): unknown[] | null => {
    if (Array.isArray(val)) return val;
    if (val && typeof val === "object") {
      const obj = val as Record<string, unknown>;
      for (const key of ["items", "answers", "data", "results"]) {
        if (Array.isArray(obj[key])) return obj[key] as unknown[];
      }
    }
    return null;
  };
  let list = pickItems(raw);
  if (!list) list = pickItems(extractJsonFromText(result.text));
  if (!list && result.streamedText && result.streamedText !== result.text) {
    list = pickItems(extractJsonFromText(result.streamedText));
  }
  if (!list) return [];
  return list
    .filter((x) => x && typeof x === "object" && !Array.isArray(x))
    .map((x) => {
      const o = x as Record<string, unknown>;
      return {
        number: o.number == null ? null : String(o.number),
        section: o.section == null ? null : String(o.section),
        answer: o.answer ?? null,
        explanation: o.explanation == null ? null : String(o.explanation),
      };
    })
    .filter((it) => it.number != null || answerIsPresent(it.answer) || (it.explanation && it.explanation.trim()));
}

function normalizeAnswerForType(type: QuestionType, answer: unknown): unknown {
  if (answer == null) return null;
  if (type === "single" || type === "multiple") {
    if (typeof answer === "string") {
      const s = answer.trim().toUpperCase().replace(/选项/g, "");
      if (/^[A-Z]{1,4}$/.test(s)) return s.split("");
      const parts = s.split(/[,，、\s]+/).map((p) => p.trim()).filter((p) => /^[A-Z]$/.test(p));
      if (parts.length > 0) return Array.from(new Set(parts));
    }
  }
  if (type === "judge" && typeof answer === "string") {
    const s = answer.trim();
    if (/^(true|正确|对|√)$/i.test(s)) return true;
    if (/^(false|错误|错|×)$/i.test(s)) return false;
  }
  return answer;
}

const IMAGE_ROLE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["roles"],
  properties: {
    roles: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["index", "role"],
        properties: {
          index: { type: "integer" },
          role: { type: "string", enum: ["question", "answer", "explanation", "mixed"] },
        },
      },
    },
  },
};

interface SourceFileItem {
  id: string;
  name: string;
  mime: string;
  kind: "pdf" | "docx" | "text" | "image";
  text: string;
  role: PaperRole;
  image?: {
    attachment: Record<string, unknown>;
    workspaceFile: { relativePath: string; sourcePath: string };
  };
}

export async function runPaperParse(
  db: DB,
  config: AppConfig,
  agentRun: AgentRunFn,
  paperId: string,
  hooks?: RunParseHooks,
): Promise<void> {
  const paper = db.prepare("SELECT * FROM papers WHERE id = ?").get(paperId) as PaperRow | undefined;
  if (!paper) return;
  const setActivity = (activity: string | null) => {
    // Deliberately do NOT touch updated_at here: cards show updated_at as the
    // paper's last modified time, while parse_activity changes every few seconds.
    db.prepare("UPDATE papers SET parse_activity = ? WHERE id = ?").run(activity, paperId);
    if (activity) hooks?.onActivity?.(activity);
  };
  const DEFAULT_ACTIVITY: Record<string, string> = {
    uploaded: "排队等待 Blora 解析…",
    extracting: "正在读取源文件并提取题目内容…",
    parsing: "Blora 正在识别题目、答案与解析…",
  };
  const setStatus = (status: string, error: string | null = null, activity?: string) => {
    const nextActivity = status === "ready" || status === "failed" ? null : (activity ?? DEFAULT_ACTIVITY[status] ?? null);
    db.prepare("UPDATE papers SET parse_status = ?, parse_error = ?, parse_activity = ?, updated_at = ? WHERE id = ?").run(
      status,
      error,
      nextActivity,
      new Date().toISOString(),
      paperId,
    );
    // Once parsing succeeds, make the paper directly practiceable (no manual publish step).
    if (status === "ready") {
      db.prepare(
        "UPDATE papers SET status = 'published' WHERE id = ? AND EXISTS (SELECT 1 FROM questions q WHERE q.paper_id = ?)",
      ).run(paperId, paperId);
    }
  };
  try {
    setStatus("extracting");
    hooks?.onStage?.("extracting");
    const fileRows = db
      .prepare("SELECT id, kind, mime, name, role FROM files WHERE paper_id = ? AND kind LIKE 'source:%' ORDER BY rowid")
      .all(paperId) as Array<{ id: string; kind: string; mime: string; name: string; role: string | null }>;
    if (fileRows.length === 0) throw new Error("找不到源文件");

    const settings = getAgentSettings(db);
    const sourceFiles: SourceFileItem[] = [];
    let pageCount = 0;

    for (let fileIdx = 0; fileIdx < fileRows.length; fileIdx += 1) {
      const fileRow = fileRows[fileIdx];
      setActivity(
        fileRows.length > 1
          ? `正在提取第 ${fileIdx + 1}/${fileRows.length} 个文件的内容（${fileRow.name.slice(0, 24)}）…`
          : "正在提取试卷文字与页面版式…",
      );
      const storedName = fileRow.kind.slice("source:".length);
      const filePath = path.join(config.filesDir, paperId, storedName);
      const extracted = await extractFile(filePath, fileRow.mime || paper.source_mime || "", fileRow.name);
      pageCount += extracted.kind === "image" ? 1 : extracted.pageCount;
      let role: PaperRole = isPaperRole(fileRow.role)
        ? fileRow.role
        : fileRows.length === 1
          ? "question"
          : heuristicRole(fileRow.name, extracted.text.slice(0, 3000));

      const item: SourceFileItem = {
        id: fileRow.id,
        name: fileRow.name,
        mime: fileRow.mime || paper.source_mime || "",
        kind: extracted.kind,
        text: extracted.text,
        role,
      };
      if (extracted.kind === "image") {
        const buf = fs.readFileSync(filePath);
        const dims = await imageSize(buf);
        if (dims) {
          db.prepare("UPDATE files SET width = ?, height = ?, page = 1 WHERE id = ?").run(dims.width, dims.height, fileRow.id);
        }
        const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
        const relativePath = `imports/${paperId}/${path.basename(filePath)}`;
        item.image = {
          attachment: {
            id: `att_${sha256.slice(0, 16)}`,
            kind: "image",
            mime: item.mime || "image/png",
            name: fileRow.name,
            path: relativePath,
            sha256,
            bytes: buf.length,
            ...(dims ? { width: dims.width, height: dims.height } : {}),
          },
          workspaceFile: { relativePath, sourcePath: filePath },
        };
      } else {
        // Cache per-file text so re-runs/tools can inspect individual sources.
        const dir = path.join(config.filesDir, paperId, "extracted");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `${fileRow.id}.txt`), extracted.text, "utf8");
      }
      sourceFiles.push(item);
    }

    // Resolve ambiguous image roles with one small batched vision classification.
    const ambiguous = sourceFiles.filter((f) => f.image && f.role === "unknown");
    if (ambiguous.length > 0) {
      const model = settings.visionModel || settings.textModel || undefined;
      for (let i = 0; i < ambiguous.length; i += 6) {
        const slice = ambiguous.slice(i, i + 6);
        setActivity(`Blora 正在判断图片页面角色（第 ${i + 1}–${Math.min(i + slice.length, ambiguous.length)}/${ambiguous.length} 张）…`);
        try {
          const listText = slice.map((f, idx) => `${idx}. ${f.name}`).join("\n");
          const r = await agentRun(
            paper.user_id,
            `请判断下面每张图片在试卷中的内容角色：question（题目页）、answer（纯答案/参考答案页）、explanation（答案解析页）、mixed（题目与答案解析在同一页）。\n图片列表：\n${listText}`,
            {
              attachments: slice.map((f) => f.image!.attachment),
              workspaceFiles: slice.map((f) => f.image!.workspaceFile),
              schema: IMAGE_ROLE_SCHEMA,
              model,
              sessionKey: `import:${paperId}:roleimg:${i}`,
            },
          );
          const roles = (r.structured as { roles?: Array<{ index: number; role: string }> } | undefined)?.roles;
          if (Array.isArray(roles)) {
            for (const entry of roles) {
              const target = slice[entry.index];
              if (target && isPaperRole(entry.role) && entry.role !== "unknown") target.role = entry.role;
            }
          }
        } catch (e) {
          console.warn("[parse] image role classification failed", e);
          for (const f of slice) if (f.role === "unknown") f.role = "question";
        }
      }
    }

    // Persist resolved roles for viewer labels and subsequent runs.
    const updateRoleStmt = db.prepare("UPDATE files SET role = ? WHERE id = ?");
    for (const f of sourceFiles) updateRoleStmt.run(f.role, f.id);

    const allTextParts = sourceFiles
      .filter((f) => f.kind !== "image" && f.text)
      .map((f) => `--- 文件：${f.name}（${ROLE_LABELS[f.role]}） ---\n${f.text}`);
    if (allTextParts.length > 0) {
      fs.writeFileSync(path.join(config.filesDir, paperId, "extracted.txt"), allTextParts.join("\n\n"), "utf8");
    }
    db.prepare("UPDATE papers SET page_count = ? WHERE id = ?").run(pageCount, paperId);

    const questionFiles = sourceFiles.filter((f) => isQuestionRole(f.role));
    const answerFiles = sourceFiles
      .filter((f) => f.role === "answer" || f.role === "explanation")
      .sort((a, b) => roleSortRank(a.role) - roleSortRank(b.role));

    if (questionFiles.length === 0) {
      throw new Error("这组文件里没有识别到题目文件（只有答案/解析），请在导入批次中补充题目文件或调整文件角色");
    }

    // Detect an explicitly printed duration (e.g. “考试时间：120分钟”) from the question sources
    // before chunking so every chunk and the planning pass share the same constraint.
    const combinedQuestionText = questionFiles
      .map((f) => f.text)
      .join("\n");
    const printedDurationMin = detectExamDurationFromText(combinedQuestionText);
    const presetUserDuration =
      paper.exam_duration_source === "user" &&
      typeof paper.exam_duration_min === "number" &&
      paper.exam_duration_min >= 10 &&
      paper.exam_duration_min <= 600
        ? Math.round(paper.exam_duration_min)
        : null;

    setStatus("parsing");
    hooks?.onStage?.("parsing");
    const textBundles = bundleTextFiles(
      questionFiles.filter((f) => f.kind !== "image").map((f) => ({ name: f.name, text: f.text })),
      15_000,
      // Generous overlap so shared-passage sections (七选五/完形) aren't split away
      // from either their stems or their trailing A–G option lists.
      2_500,
    );
    const qImages = questionFiles.filter((f) => f.image);

    interface QTask {
      promptFiles: PromptFile[];
      textPrompt: string | null;
      attachments: unknown[];
      workspaceFiles: { relativePath: string; sourcePath: string }[];
      hasImage: boolean;
    }
    const qTasks: QTask[] = [];
    setActivity(`已定位 ${questionFiles.length} 份题目文件，正在准备切题与题目解析…`);
    for (const bundle of textBundles) {
      const text = bundle
        .map((u) => `<<<文件：${u.name}${u.partLabel ? `（第 ${u.partLabel} 部分）` : ""} 开始>>>\n${u.text}\n<<<文件结束：${u.name}>>>`)
        .join("\n\n");
      qTasks.push({
        promptFiles: bundle.map((u) => ({ name: u.name, extracted: { kind: "text", text: u.text, pages: [], pageCount: 1 } })),
        textPrompt: text,
        attachments: [],
        workspaceFiles: [],
        hasImage: false,
      });
    }
    for (let i = 0; i < qImages.length; i += 5) {
      // Stride 5 with window 6 gives 1 overlapping page between batches to keep cross-page questions intact.
      const slice = qImages.slice(i, i + 6);
      qTasks.push({
        promptFiles: slice.map((f) => ({ name: f.name, extracted: { kind: "image", text: "", pages: [], pageCount: 1 } })),
        textPrompt: null,
        attachments: slice.map((f) => f.image!.attachment),
        workspaceFiles: slice.map((f) => f.image!.workspaceFile),
        hasImage: true,
      });
    }

    const lists: ParsedQuestionPayload[][] = [];
    const runNonce = crypto.randomBytes(4).toString("hex");
    // If a single source file mixes questions with a trailing answer-key section,
    // attach that answer-key excerpt as reference context to every question batch
    // so early batches (e.g. listening Q1-20) still get their answers.
    let answerKeyRef = "";
    if (questionFiles.filter((f) => f.kind !== "image").length === 1) {
      const combinedQText = questionFiles.filter((f) => f.kind !== "image").map((f) => f.text).join("\n");
      const re = /^[ \t]*(?:#{1,4}\s*)?(?:参考答案(?:与解析|及评分标准)?|试题参考答案|试题答案(?:与解析)?|答案与解析|答案解析|答案速查|answer\s*key)[ \t]*$/gim;
      let m: RegExpExecArray | null;
      let lastIdx = -1;
      while ((m = re.exec(combinedQText))) {
        if (m.index > combinedQText.length * 0.25) lastIdx = m.index;
      }
      if (lastIdx > 0) answerKeyRef = combinedQText.slice(lastIdx, lastIdx + 10_000);
    }
    let titleFromModel = "";
    let subjectFromModel: string | null = null;
    let durationFromModel: number | null = null;
    const parseDurationHint = hooks?.examDurationMin ?? presetUserDuration ?? printedDurationMin;
    for (let i = 0; i < qTasks.length; i++) {
      const task = qTasks[i];
      const parsedSoFar = lists.reduce((n, l) => n + l.length, 0);
      setActivity(
        qTasks.length > 1
          ? `Blora 正在解析第 ${i + 1}/${qTasks.length} 批题目（已识别 ${parsedSoFar} 题）…`
          : task.hasImage
            ? "Blora 正在通过视觉识别图片中的题目…"
            : "Blora 正在切分题干、选项与公共材料…",
      );
      const hintParts: string[] = [];
      if (qTasks.length > 1) {
        const prevList = lists.flat();
        const tailNums = prevList.slice(-8).map((q) => q.number).filter(Boolean);
        hintParts.push(
          `这是同一试卷的第 ${i + 1}/${qTasks.length} 个题目片段${tailNums.length ? `，前文末尾题号约为 ${tailNums.join("、")}` : ""}。片段衔接处如有重复题请只输出一次；只输出本片段中完整或起始的题目。`,
        );
      }
      const runOnce = async (subText: string | null, tag: string, depth: number): Promise<ParsePayload> => {
        const refBlock = answerKeyRef
          ? `\n\n附：本试卷末尾的参考答案节选（仅用于核对并填写各题的 answer、answerStatus、explanation 字段，请把这些紧凑答案如 "1-5 BABCA" 展开对应到每一道题；严禁把这段答案表本身再当成题目输出一遍）：\n${answerKeyRef}\n`
          : "";
        const prompt = subText !== null
          ? `${parsePrompt([{ name: task.promptFiles.map((p) => p.name).filter((v, idx, arr) => arr.indexOf(v) === idx).join("、"), extracted: { kind: "text", text: subText, pages: [], pageCount: 1 } }], { hint: hintParts.join(" ") || undefined, examDurationHint: parseDurationHint })}${refBlock}`
          : `${parsePrompt(task.promptFiles, { hint: hintParts.join(" ") || undefined, examDurationHint: parseDurationHint })}${refBlock}`;
        const result = await agentRun(paper.user_id, prompt, {
          attachments: subText !== null ? [] : task.attachments,
          schema: PAPER_SCHEMA,
          model: task.hasImage ? settings.visionModel || settings.textModel || undefined : settings.textModel || undefined,
          // Unique session per parse run + sub-batch so re-parsing never inherits a
          // previous truncated/broken transcript in its conversation context.
          sessionKey: `import:${paperId}:${runNonce}:q:${tag}`,
          workspaceFiles: subText !== null ? [] : task.workspaceFiles,
        });
        const payload = parseQuestionPayload({ ...result, streamedText: (result as { streamedText?: string }).streamedText });
        if (payload && Array.isArray(payload.questions) && payload.questions.length > 0) {
          if (result.finishReason === "length") console.warn(`[parse] batch ${tag} finished with length limit (using parsed/salvaged questions)`);
          return payload;
        }
        if (subText !== null && depth < 2 && subText.length > 4000) {
          // Subdivide a batch whose model output kept failing/truncating, then merge results.
          setActivity(`当前片段较长，Blora 正在拆成更小区块精细解析（第 ${tag} 批）…`);
          const halves = chunkText(subText, Math.max(4000, Math.ceil(subText.length / 2)), 250);
          const subPayloads = await Promise.all(halves.map((h, hi) => runOnce(h, `${tag}.${hi}`, depth + 1)));
          return {
            title: subPayloads[0]?.title || "未命名试卷",
            subject: subPayloads.find((p) => p.subject)?.subject ?? null,
            questions: mergeQuestionLists(subPayloads.map((p) => p.questions)),
          };
        }
        throw new Error("解析结果不是有效的结构化 JSON");
      };
      const payload = await runOnce(task.textPrompt, String(i), 0);
      if (i === 0 && payload.title?.trim()) titleFromModel = payload.title.trim();
      if (payload.subject?.trim()) subjectFromModel = payload.subject.trim();
      if (
        durationFromModel == null &&
        typeof payload.examDurationMin === "number" &&
        Number.isFinite(payload.examDurationMin) &&
        payload.examDurationMin >= 10 &&
        payload.examDurationMin <= 600
      ) {
        durationFromModel = Math.round(payload.examDurationMin);
      }
      const normalizedList = payload.questions.map((q) => normalizeQuestion(q as unknown as Record<string, unknown>));
      // Prompt allows writing material on just one question of a materialGroup and null on
      // the rest — propagate within THIS chunk before cross-chunk merging can mix labels.
      fillListGroupMaterials(normalizedList);
      lists.push(normalizedList);
    }

    const questions = mergeQuestionLists(lists);
    if (questions.length === 0) throw new Error("未能从题目文件中识别出任何题目");

    // Extract answers / explanations separately and align them to the question skeleton.
    let unmatchedAnswerCount = 0;
    if (answerFiles.length > 0) {
      hooks?.onStage?.("matching");
      const pool: Array<{ item: AnswerItem; sourceRole: PaperRole; applied: boolean }> = [];

      for (let fi = 0; fi < answerFiles.length; fi++) {
        const af = answerFiles[fi];
        const roleLabel = af.role === "answer" ? "答案/参考答案速查" : "答案解析/详解";
        setActivity(
          answerFiles.length > 1
            ? `Blora 正在提取${roleLabel}（第 ${fi + 1}/${answerFiles.length} 份）…`
            : `Blora 正在提取${roleLabel}…`,
        );
        const promptRules = `请提取这份「${roleLabel}」文件中每一道题的答案与解析。要求：
1. 顶层必须是 JSON 对象且唯一字段名为 items：{"items":[{"number":"1","section":"一、选择题","answer":["A"],"explanation":null}]}。严禁直接输出顶层数组 [...]，不要 markdown 代码围栏。
2. 按原题号输出 number（字符串形式原题号，如 "1"、"12"），section 填所属大题标题（如“一、选择题”，没有则填 null）。
3. 选择题 answer 用字母数组（如 ["A"]），判断题用 true/false，填空题用字符串数组，解答题用完整答案文本；如果只有解析没有明确答案，answer 填 null。
4. explanation 填该题解析原文（纯答案速查表没有解析时填 null）。紧凑答案（如 "1-5 BABCA" 或 "1.C"）必须展开成每题一条 item。只输出上述 JSON 对象，不要输出其他文字。`;
        const fileResults: AnswerItem[] = [];
        if (af.kind !== "image") {
          const chunks = chunkText(af.text, 22_000, 300);
          for (let ci = 0; ci < chunks.length; ci++) {
            const r = await agentRun(
              paper.user_id,
              `文件：${af.name}${chunks.length > 1 ? `（第 ${ci + 1}/${chunks.length} 部分）` : ""}\n\n${chunks[ci]}\n\n${promptRules}`,
              {
                schema: ANSWER_ITEMS_SCHEMA,
                model: settings.textModel || undefined,
                sessionKey: `import:${paperId}:${runNonce}:ans:${fi}:${ci}`,
              },
            );
            fileResults.push(...extractAnswerItems(r));
          }
        } else if (af.image) {
          const r = await agentRun(paper.user_id, `请识别这张「${af.name}」图片中的答案/解析内容。\n\n${promptRules}`, {
            attachments: [af.image.attachment],
            workspaceFiles: [af.image.workspaceFile],
            schema: ANSWER_ITEMS_SCHEMA,
            model: settings.visionModel || settings.textModel || undefined,
            sessionKey: `import:${paperId}:${runNonce}:ansimg:${fi}`,
          });
          fileResults.push(...extractAnswerItems(r));
        }
        for (const item of fileResults) pool.push({ item, sourceRole: af.role, applied: false });
      }

      const applyPoolItem = (q: ParsedQuestionPayload, entry: { item: AnswerItem; sourceRole: PaperRole }) => {
        const ans = normalizeAnswerForType(q.type, entry.item.answer);
        const wasConfirmed = q.answerStatus === "confirmed";
        if (answerIsPresent(ans)) {
          // Do not overwrite an already source-confirmed answer with a conflicting second file.
          if (!answerIsPresent(q.answer) || !wasConfirmed) {
            q.answer = ans;
            q.answerStatus = "confirmed";
          }
        }
        const exp = entry.item.explanation?.trim();
        if (exp && (!q.explanation || q.explanation.trim().length < exp.length)) {
          q.explanation = exp;
        } else if (
          !exp &&
          !wasConfirmed &&
          answerIsPresent(ans) &&
          q.explanation &&
          (!answerIsPresent(q.answer) || /未提供|无法确定|暂无法确定|未给出选项|下一部分/.test(q.explanation))
        ) {
          // Drop stale AI uncertainty notes once a source-confirmed answer is applied.
          q.explanation = null;
        }
      };

      // 1) Deterministic pass for numbers unique in the skeleton.
      const qByKey = new Map<string, number[]>();
      questions.forEach((q, idx) => {
        const k = normalizeNumberKey(q.number);
        if (k) qByKey.set(k, [...(qByKey.get(k) ?? []), idx]);
      });
      const poolByKey = new Map<string, number[]>();
      pool.forEach((entry, idx) => {
        const k = normalizeNumberKey(entry.item.number);
        if (k) poolByKey.set(k, [...(poolByKey.get(k) ?? []), idx]);
      });
      for (const [k, qIndices] of qByKey) {
        if (qIndices.length !== 1) continue;
        for (const pi of poolByKey.get(k) ?? []) {
          applyPoolItem(questions[qIndices[0]], pool[pi]);
          pool[pi].applied = true;
        }
      }

      // 2) Ambiguous / non-digit / restarted numbering goes to a compact LLM alignment pass.
      const remaining = pool
        .map((entry, idx) => ({ entry, idx }))
        .filter(({ entry }) => !entry.applied && (answerIsPresent(entry.item.answer) || Boolean(entry.item.explanation?.trim())));
      if (remaining.length > 0) {
        setActivity("Blora 正在按题号与分区把答案解析对齐到每一道题…");
        const compactQ = questions.map((q, index) => ({
          index,
          number: q.number,
          type: q.type,
          stem: compactStem(q.stem).slice(0, 50),
        }));
        for (let i = 0; i < remaining.length; i += 120) {
          const batch = remaining.slice(i, i + 120).map(({ entry, idx }) => ({
            itemIndex: idx,
            number: entry.item.number,
            section: entry.item.section,
            answerPreview: JSON.stringify(entry.item.answer ?? null).slice(0, 60),
            hasExplanation: Boolean(entry.item.explanation && entry.item.explanation.trim()),
          }));
          try {
            const r = await agentRun(
              paper.user_id,
              `请把「答案/解析条目」匹配到对应的「试卷题目」，只根据题号、大题分区（section）和语义判断高把握的对应关系，不确定的不要匹配。\n\n试卷题目（questionIndex 为数组下标）：\n${JSON.stringify(compactQ)}\n\n答案/解析条目（itemIndex 需原样返回）：\n${JSON.stringify(batch)}\n\n输出 {"matches":[{"questionIndex":数字,"itemIndex":数字}]}。`,
              {
                schema: ANSWER_MATCH_SCHEMA,
                model: settings.textModel || undefined,
                sessionKey: `import:${paperId}:${runNonce}:match:${i}`,
              },
            );
            const structuredObj = (r.structured && typeof r.structured === "object" ? r.structured : extractJsonFromText(r.text)) as
              | { matches?: Array<{ questionIndex: number; itemIndex: number }> }
              | null;
            const matches = structuredObj ?? null;
            if (matches?.matches && Array.isArray(matches.matches)) {
              for (const m of matches.matches) {
                const target = pool[m.itemIndex];
                if (!target || target.applied) continue;
                if (!Number.isInteger(m.questionIndex) || m.questionIndex < 0 || m.questionIndex >= questions.length) continue;
                applyPoolItem(questions[m.questionIndex], target);
                target.applied = true;
              }
            }
          } catch (e) {
            console.warn("[parse] LLM answer alignment failed, keeping deterministic matches", e);
          }
        }
      }
      unmatchedAnswerCount = pool.filter(
        (p) => !p.applied && (answerIsPresent(p.item.answer) || Boolean(p.item.explanation?.trim())),
      ).length;
    }

    // Keep shared materials identical across every question that uses them (and heal label drift).
    canonicalizeSharedMaterials(questions);

    hooks?.onStage?.("auditing");
    setActivity("正在校验答案匹配与题目完整性，准备校对报告…");
    const groupOwned = db
      .prepare("SELECT id FROM import_groups WHERE paper_id = ? AND confirmed = 1 LIMIT 1")
      .get(paperId);
    const finalTitle = groupOwned ? paper.title : (titleFromModel || paper.title);
    const finalSubject = groupOwned ? (paper.subject ?? subjectFromModel) : (subjectFromModel ?? paper.subject);

    // ---- Exam time planning: Blora allocates the whole exam duration across questions ----
    let examDurationMin: number;
    let examDurationSource: string;
    let durationInfoAllowChange = false;
    if (typeof hooks?.examDurationMin === "number" && hooks.examDurationMin >= 10 && hooks.examDurationMin <= 600) {
      examDurationMin = Math.round(hooks.examDurationMin);
      examDurationSource = "user";
    } else if (presetUserDuration != null) {
      examDurationMin = presetUserDuration;
      examDurationSource = "user";
    } else if (printedDurationMin != null) {
      examDurationMin = printedDurationMin;
      examDurationSource = "paper";
    } else {
      const gaokaoStandard = isGaokaoLikeTitle(finalTitle) || /高考/.test(paper.title)
        ? gaokaoStandardDuration(finalSubject)
        : null;
      if (gaokaoStandard != null) {
        examDurationMin = gaokaoStandard;
        examDurationSource = "gaokao";
      } else if (durationFromModel != null) {
        examDurationMin = durationFromModel;
        examDurationSource = "ai";
      } else {
        examDurationSource = "estimated";
        durationInfoAllowChange = true;
        examDurationMin = estimateExamDurationMin(questions, finalSubject, finalTitle);

      }
    }
    setActivity(`Blora 正在按 ${examDurationMin} 分钟考试时长规划每题建议用时…`);
    const timePlan = await planQuestionTimes(
      agentRun,
      paper,
      questions,
      finalSubject,
      finalTitle,
      { minutes: examDurationMin, source: examDurationSource, allowChange: durationInfoAllowChange },
      runNonce,
      settings.textModel || undefined,
    );
    questions.forEach((q, i) => {
      q.suggestedTimeSec = timePlan.timesSec[i] ?? null;
    });
    setActivity("正在校验题目分值、共享材料与解析报告…");

    const report = auditQuestions(questions, {
      unmatchedAnswerCount,
      questionFileCount: questionFiles.length,
      answerFileCount: answerFiles.length,
    });
    if (timePlan.note) report.warnings.push(timePlan.note);
    const plannedSec = questions.reduce((sum, q) => sum + (q.suggestedTimeSec ?? 0), 0);
    if (plannedSec !== timePlan.examDurationMin * 60) {
      // normalizeTimePlan guarantees equality; guard against future regressions in tests.
      report.warnings.push(`时间规划异常：各题用时合计 ${plannedSec} 秒，与考试时长 ${timePlan.examDurationMin} 分钟不一致`);
    }

    const now = new Date().toISOString();

    db.transaction(() => {
      const insert = db.prepare(
        `INSERT INTO questions (id, paper_id, user_id, sort_order, number, type, stem, material, material_group, options_json, answer_json, explanation, knowledge_points_json, difficulty, score, suggested_time_sec, confidence, answer_status, anchors_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const attemptsRow = db.prepare("SELECT COUNT(*) AS n FROM attempts WHERE paper_id = ?").get(paperId) as { n: number };
      if (attemptsRow.n === 0) {
        db.prepare("DELETE FROM questions WHERE paper_id = ?").run(paperId);
        questions.forEach((q, i) => {
          insert.run(
            crypto.randomUUID(),
            paperId,
            paper!.user_id,
            i,
            q.number,
            q.type,
            q.stem,
            q.material,
            q.materialGroup,
            JSON.stringify(q.options),
            JSON.stringify(q.answer),
            q.explanation,
            JSON.stringify(q.knowledgePoints),
            q.difficulty,
            q.score,
            q.suggestedTimeSec ?? null,
            q.confidence,
            q.answerStatus,
            JSON.stringify(q.anchors),
            now,
            now,
          );
        });
      } else {
        // Preserve question IDs that already carry responses so history/attempts are never cascaded away.
        report.warnings.push("该试卷已有做题记录，重新解析已在保留历史作答的前提下更新题目");
        const existing = db.prepare("SELECT * FROM questions WHERE paper_id = ? ORDER BY sort_order").all(paperId) as QuestionRow[];
        const used = new Set<number>();
        const matchOld = (q: ParsedQuestionPayload, fallbackIdx: number): number => {
          const k = normalizeNumberKey(q.number);
          if (k) {
            const idx = existing.findIndex((e, ei) => !used.has(ei) && normalizeNumberKey(e.number) === k);
            if (idx >= 0) return idx;
          }
          if (fallbackIdx < existing.length && !used.has(fallbackIdx)) return fallbackIdx;
          return -1;
        };
        const update = db.prepare(
          `UPDATE questions SET sort_order = ?, number = ?, type = ?, stem = ?, material = ?, material_group = ?, options_json = ?, answer_json = ?, explanation = ?, knowledge_points_json = ?, difficulty = ?, score = ?, suggested_time_sec = ?, confidence = ?, answer_status = ?, updated_at = ? WHERE id = ?`,
        );
        let nextOrder = existing.reduce((m, e) => Math.max(m, e.sort_order + 1), 0);
        questions.forEach((q, i) => {
          const oi = matchOld(q, i);
          if (oi >= 0) {
            used.add(oi);
            update.run(
              i, q.number, q.type, q.stem, q.material, q.materialGroup,
              JSON.stringify(q.options), JSON.stringify(q.answer), q.explanation,
              JSON.stringify(q.knowledgePoints), q.difficulty, q.score, q.suggestedTimeSec ?? null, q.confidence, q.answerStatus, now, existing[oi].id,
            );
          } else {
            insert.run(
              crypto.randomUUID(), paperId, paper!.user_id, nextOrder++, q.number, q.type, q.stem, q.material, q.materialGroup,
              JSON.stringify(q.options), JSON.stringify(q.answer), q.explanation, JSON.stringify(q.knowledgePoints),
              q.difficulty, q.score, q.suggestedTimeSec ?? null, q.confidence, q.answerStatus, JSON.stringify(q.anchors), now, now,
            );
          }
        });
        const hasResp = db.prepare("SELECT COUNT(*) AS n FROM responses WHERE question_id = ?");
        existing.forEach((e, ei) => {
          if (used.has(ei)) return;
          const rc = (hasResp.get(e.id) as { n: number }).n;
          if (rc === 0) db.prepare("DELETE FROM questions WHERE id = ?").run(e.id);
        });
      }
      db.prepare(
        "UPDATE papers SET title = ?, subject = ?, status = 'draft', exam_duration_min = ?, exam_duration_source = ?, time_plan_note = ?, parse_report_json = ?, updated_at = ? WHERE id = ?",
      ).run(
        finalTitle,
        finalSubject,
        timePlan.examDurationMin,
        timePlan.source,
        timePlan.note,
        JSON.stringify(report),
        now,
        paperId,
      );
    })();

    setStatus("ready");
    const reportSummary = report.warnings.length
      ? `识别出 ${questions.length} 道题，可以直接做题（另有 ${report.warnings.length} 处小提示可查看原卷时顺手确认）。`
      : `识别出 ${questions.length} 道题，可以直接开始练习。`;
    createNotification(db, {
      userId: paper.user_id,
      category: "import",
      kind: "import.ready",
      title: "试卷解析完成，可以开始做题",
      body: `《${finalTitle}》${reportSummary}`,
      link: `/practice?paper=${paperId}`,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    setStatus("failed", message.slice(0, 1000));
    createNotification(db, {
      userId: paper.user_id,
      category: "import",
      kind: "import.failed",
      title: "试卷解析失败",
      body: `《${paper.title}》：${message.slice(0, 200)}`,
      link: `/library/${paperId}`,
      priority: "high",
      dedupeKey: `import-failed:${paperId}:${Date.now()}`,
    });
  }
}

function parseQuestionPayload(result: { text: string; structured?: unknown; streamedText?: string }): ParsePayload | null {
  let payload: unknown = result.structured;
  if (!payload || typeof payload !== "object" || !Array.isArray((payload as ParsePayload).questions)) {
    payload = extractJsonFromText(result.text);
  }
  if (!payload || typeof payload !== "object" || !Array.isArray((payload as ParsePayload).questions)) {
    if (result.streamedText && result.streamedText !== result.text) {
      const fromStream = extractJsonFromText(result.streamedText);
      if (fromStream && typeof fromStream === "object" && Array.isArray((fromStream as ParsePayload).questions)) payload = fromStream;
    }
  }
  if (payload && typeof payload === "object" && Array.isArray((payload as ParsePayload).questions)) return payload as ParsePayload;
  return salvageQuestionsFromText(result.text, result.streamedText);
}

/**
 * Recover complete question objects from a JSON document whose tail was cut off by
 * max_output_tokens (even across Blora's internal auto-continue fragments).
 */
export function salvageQuestionsFromText(...texts: Array<string | undefined>): ParsePayload | null {
  const source = texts.filter((t): t is string => Boolean(t && t.length)).sort((a, b) => b.length - a.length)[0];
  if (!source) return null;
  const keyMatch = /"questions"\s*:\s*\[/.exec(source);
  if (!keyMatch) return null;
  const questions: Array<Record<string, unknown>> = [];
  let i = keyMatch.index + keyMatch[0].length;
  let depth = 0;
  let objStart = -1;
  let inStr = false;
  let esc = false;
  for (; i < source.length; i++) {
    const ch = source[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === "{") {
      if (depth === 0) objStart = i;
      depth++;
    } else if (ch === "}") {
      if (depth > 0) depth--;
      if (depth === 0 && objStart >= 0) {
        const slice = source.slice(objStart, i + 1);
        try {
          const obj = JSON.parse(slice) as Record<string, unknown>;
          if (obj && typeof obj === "object" && (obj.stem !== undefined || obj.number !== undefined)) questions.push(obj);
        } catch {
          // skip malformed fragment object
        }
        objStart = -1;
      }
    } else if (ch === "]" && depth === 0) {
      break;
    }
  }
  if (!questions.length) return null;
  const titleMatch = /"title"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(source);
  const subjectMatch = /"subject"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(source);
  let title = "未命名试卷";
  try { if (titleMatch) title = JSON.parse(`"${titleMatch[1]}"`); } catch {}
  let subject: string | null = null;
  try { if (subjectMatch) subject = JSON.parse(`"${subjectMatch[1]}"`); } catch {}
  return { title, subject, questions: questions.map((q) => normalizeQuestion(q)) };
}

/** Find the matching close bracket for the JSON object/array starting at `start`. */
function balancedJsonEnd(s: string, start: number): number {
  const open = s[start];
  if (open !== "{" && open !== "[") return -1;
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

export function extractJsonFromText(text: string): unknown | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fencedMatch ? fencedMatch[1] : trimmed).trim();
  // Fast path: clean JSON object or array with no surrounding prose.
  try {
    const direct = JSON.parse(candidate);
    if (direct && typeof direct === "object") return direct;
  } catch {
    // fall through to balanced scan
  }
  // Scan for the first balanced top-level object or array so both {"items":[...]} and
  // bare top-level arrays [...] work even when wrapped in markdown/prose.
  for (let i = 0; i < candidate.length; i++) {
    const ch = candidate[i];
    if (ch !== "{" && ch !== "[") continue;
    const end = balancedJsonEnd(candidate, i);
    if (end < 0) continue;
    try {
      const parsed = JSON.parse(candidate.slice(i, end));
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      // try next opener
    }
  }
  return null;
}

/**
 * Recover top-level JSON fields from model text even when the overall document
 * is malformed (e.g. interleaved stream deltas). Each value is scanned as a
 * balanced JSON string/array/object/primitive.
 */
export function extractJsonFields(text: string, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const re = new RegExp(`"${key}"\\s*:\\s*`, "g");
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const start = m.index + m[0].length;
      if (start >= text.length) continue;
      const first = text[start];
      if (first === '"') {
        let i = start + 1;
        for (; i < text.length; i++) {
          if (text[i] === "\\") {
            i++;
            continue;
          }
          if (text[i] === '"') break;
        }
        if (i < text.length) {
          try {
            out[key] = JSON.parse(text.slice(start, i + 1));
            break;
          } catch {
            // try next occurrence
          }
        }
      } else if (first === "[" || first === "{") {
        const close = first === "[" ? "]" : "}";
        let depth = 0;
        let inStr = false;
        let i = start;
        for (; i < text.length; i++) {
          const ch = text[i];
          if (inStr) {
            if (ch === "\\") {
              i++;
              continue;
            }
            if (ch === '"') inStr = false;
            continue;
          }
          if (ch === '"') {
            inStr = true;
            continue;
          }
          if (ch === first) depth++;
          else if (ch === close) {
            depth--;
            if (depth === 0) break;
          }
        }
        if (i < text.length) {
          try {
            out[key] = JSON.parse(text.slice(start, i + 1));
            break;
          } catch {
            // try next occurrence
          }
        }
      } else {
        const mm = text.slice(start).match(/^(true|false|null|-?\d+(?:\.\d+)?)/);
        if (mm) {
          try {
            out[key] = JSON.parse(mm[1]);
            break;
          } catch {
            // ignore
          }
        }
      }
    }
  }
  return out;
}
