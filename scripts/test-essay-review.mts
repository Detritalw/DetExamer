import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import { openDb, setSetting } from "../server/src/db.js";
import type { AppConfig } from "../server/src/config.js";
import { createLocalUser, createSession } from "../server/src/auth.js";
import { registerEssayRoutes } from "../server/src/essay-routes.js";
import { registerMistakeRoutes } from "../server/src/mistakes.js";
import { registerPaperRoutes } from "../server/src/papers.js";
import { buildDetExamTools, runDetExamTool } from "../server/src/detexam-tools.js";
import {
  applyReplacements,
  buildSegments,
  resolveAnnotationOffsets,
} from "../server/src/essay-anchors.js";
import { recomputeEssayScore, typoDeductionPoints } from "../server/src/essay-rubric.js";
import { salvageTruncatedJson } from "../server/src/essay-review.js";

const tests: Array<[string, () => unknown | Promise<unknown>]> = [];
function test(name: string, fn: () => unknown | Promise<unknown>) {
  tests.push([name, fn]);
}

// ---------------------------------------------------------------------------
// 1. 纯函数：锚点定位、切片、替换、分数一致性
// ---------------------------------------------------------------------------

test("锚点定位：段落精确匹配 + 重复句按段落序号与前后文消歧", () => {
  const text = "第一段坚持很可贵。\n\n坚持不懈才能成功。坚持不懈就是胜利。";
  const r = resolveAnnotationOffsets(text, [
    { kind: "wording", paragraphIndex: 1, quote: "坚持不懈", comment: "重复用词", replacement: "持之以恒" },
    { kind: "typo", paragraphIndex: 1, quote: "成功。", prefix: "", comment: "精确命中" },
    { kind: "typo", quote: "坚持不懈就是胜利", prefix: "", suffix: "。" },
  ]);
  assert.equal(r.length, 3);
  assert.equal(r[0].placed, true);
  assert.equal(text.slice(r[0].start!, r[0].end!), "坚持不懈");
  // 段内出现两次且无前后文，取第一处并标 ambiguous
  assert.equal(r[0].ambiguous, true);
  assert.equal(text.slice(r[1].start!, r[1].end!), "成功。");
  assert.equal(text.slice(r[2].start!, r[2].end!), "坚持不懈就是胜利");
  assert.equal(r[0].replacement, "持之以恒");
});

test("锚点定位：漏字/多标点用模糊匹配找到原文真实区间；编造句子绝不画到别的句子上", () => {
  const text = "清晨的阳光洒满了安静的校园，同学们在操场上奔跑。\n通过这件事，使我明白了坚持的意义。";
  const r = resolveAnnotationOffsets(text, [
    // 模型少抄了「洒」字（错别字/漏字幻觉）——应模糊定位到原句真实位置
    { kind: "wording", paragraphIndex: 1, quote: "清晨的阳光满安静的校园", comment: "语序" },
    // 编造原文根本不存在的句子
    { kind: "grammar", quote: "这句话完全不在作文原文里面因此绝对不应该被定位", comment: "幻觉句" },
    // 全文性建议不带 quote -> 不画线，scope=global
    { kind: "structure", scope: "global", quote: "", title: "全文结构", comment: "建议分段" },
  ]);
  assert.equal(r[0].placed, true);
  assert.equal(r[0].matchedBy, "fuzzy");
  assert.ok(r[0].start! < r[0].end! && text.slice(r[0].start!, r[0].end!).startsWith("清晨"));
  assert.equal(r[1].placed, false);
  assert.equal(r[1].matchedBy, "unplaced");
  assert.equal(r[1].start, null);
  assert.equal(r[2].placed, false);
  assert.equal(r[2].scope, "global");
});

test("边界切片分段器：重叠批注切成互不重叠片段且并集完整覆盖", () => {
  const text = "0123456789abcdefghij";
  const segs = buildSegments(text, [
    { id: "a", placed: true, start: 2, end: 12 },
    { id: "b", placed: true, start: 8, end: 16 },
    { id: "c", placed: false, start: null, end: null },
  ]);
  assert.equal(segs[0].start, 0);
  assert.equal(segs[segs.length - 1].end, text.length);
  assert.equal(segs.map((s) => s.text).join(""), text);
  for (let i = 1; i < segs.length; i++) assert.equal(segs[i - 1].end, segs[i].start, "相邻片段必须首尾相接不重叠");
  const overlap = segs.find((s) => s.annotationIds.length === 2)!;
  assert.deepEqual(overlap.annotationIds, ["a", "b"]);
  assert.equal(segs.filter((s) => s.annotationIds.includes("a")).map((s) => s.text).join(""), "23456789ab");
});

test("采纳替换草稿：从后往前替换不乱序，默认只替换客观可改类，跳过区间重叠项", () => {
  const text = "再接再励努力学习，通过这件事使我明白道理。";
  const anns = resolveAnnotationOffsets(text, [
    { id: "t1", kind: "typo", quote: "再接再励", replacement: "再接再厉" },
    { id: "g1", kind: "grammar", quote: "通过这件事使我明白道理", replacement: "这件事使我明白道理" },
    { id: "c1", kind: "content", quote: "努力学习", replacement: "坚持不懈地努力奋斗" }, // 立意建议默认不自动替换
    { id: "h1", kind: "highlight", quote: "努力", replacement: "拼命" }, // 亮点即使有 replacement 也不替换
  ]);
  const res = applyReplacements(text, anns);
  assert.equal(res.text, "再接再厉努力学习，这件事使我明白道理。");
  assert.deepEqual(res.appliedIds.sort(), ["g1", "t1"].sort());

  // 显式只选一个
  const one = applyReplacements(text, anns, ["g1"]);
  assert.equal(one.text, "再接再励努力学习，这件事使我明白道理。");
});

test("分数一致性：维度-扣分=总分且档位按区间重映射，模型乱报总分无效", () => {
  const rubricBands = [
    { name: "一类卷", min: 51, max: 60, description: "" },
    { name: "二类卷", min: 42, max: 50.5, description: "" },
    { name: "三类卷", min: 33, max: 41.5, description: "" },
  ];
  const r = recomputeEssayScore({
    maxScore: 60,
    essayKind: "chinese_gaokao",
    targetWordCount: 800,
    wordCount: 710, // 少 90 字 -> 扣 2 分（覆盖模型乱给的 5 分）
    dimensions: [
      { key: "content", label: "内容", score: 22, comment: "超上限要被截断" }, // clamp 20
      { key: "expression", label: "表达", score: 16, comment: "" },
      { key: "development", label: "发展", score: 15, comment: "" },
    ],
    dimensionDefs: [
      { key: "content", label: "内容（基础）", maxScore: 20 },
      { key: "expression", label: "表达（基础）", maxScore: 20 },
      { key: "development", label: "发展等级", maxScore: 20 },
    ],
    deductions: [
      { type: "short_length", label: "字数不足", points: 5, detail: "" },
      { type: "typo_deduction", label: "错别字", points: 99, detail: "", typoItems: [
        { wrong: "再接再励", right: "再接再厉", count: 2, active: true },
        { wrong: "再接再励", right: "再接再厉", count: 1, active: true }, // 重复出现只计1次
        { wrong: "按步就班", right: "按部就班", count: 1, active: true },
        { wrong: "迫不急待", right: "迫不及待", count: 1, active: true },
      ] }, // 3 个不同错字 -> ceil(3/3)=1 分
    ],
    bands: rubricBands,
    fallbackBand: "一类卷", // 模型报一类卷，但重算 20+16+15-2-1=48 -> 二类卷
  });
  assert.deepEqual(r.dimensions.map((d) => d.score), [20, 16, 15]);
  assert.equal(r.deductionTotal, 3);
  assert.equal(r.totalScore, 48);
  assert.equal(r.band, "二类卷");
  const short = r.deductions.find((d) => d.type === "short_length")!;
  assert.equal(short.points, 2);
});

test("错别字勾选剔除：每3个不同错字1分、上限5分，剔除误认字后分数与档位即时重算", () => {
  assert.equal(typoDeductionPoints([{ wrong: "a" }, { wrong: "b" }, { wrong: "c" }, { wrong: "a" }]), 1);
  assert.equal(typoDeductionPoints(Array.from({ length: 20 }, (_, i) => ({ wrong: `w${i}` }))), 5);
  assert.equal(typoDeductionPoints([{ wrong: "a", active: false }, { wrong: "b", active: false }]), 0);

  const make = (actives: boolean[]) => recomputeEssayScore({
    maxScore: 60, essayKind: "chinese_gaokao", targetWordCount: 800, wordCount: 820,
    dimensions: [{ key: "content", score: 18 }, { key: "expression", score: 18 }, { key: "development", score: 15 }], // 51 一类下
    dimensionDefs: [
      { key: "content", label: "内容", maxScore: 20 },
      { key: "expression", label: "表达", maxScore: 20 },
      { key: "development", label: "发展", maxScore: 20 },
    ],
    deductions: [{
      type: "typo_deduction", label: "错别字", points: 0,
      typoItems: ["错1", "错2", "错3"].map((w, i) => ({ wrong: w, right: "正", count: 1, active: actives[i] })),
    }],
    bands: [{ name: "一类卷·下", min: 51, max: 55.5, description: "" }, { name: "二类卷·上", min: 47, max: 50.5, description: "" }],
  });
  assert.equal(make([true, true, true]).totalScore, 50); // -1 分 -> 50
  assert.equal(make([true, true, true]).band, "二类卷·上");
  assert.equal(make([true, true, false]).totalScore, 51); // 剔除1个剩2个 -> 0扣分 -> 51 一类下
  assert.equal(make([true, true, false]).band, "一类卷·下");
});

test("JSON 截断抢救：max_tokens 截断在批注数组中间时保留已完整输出的批注", () => {
  const broken = '{"title":"测试","dimensions":[{"key":"content","score":18,"maxScore":20}],"annotations":[{"kind":"typo","quote":"再接再励","replacement":"再接再厉"},{"kind":"grammar","quote":"通过这件';
  const s = salvageTruncatedJson(broken);
  assert.ok(s, "截断 JSON 应能抢救");
  assert.equal(s!.title, "测试");
  assert.equal((s!.annotations as unknown[]).length, 1);
  assert.equal((s!.dimensions as unknown[]).length, 1);
});

// ---------------------------------------------------------------------------
// 2. 真实 HTTP + 本地 mock SSE 上游集成测试（严格断言只用配置的模型）
// ---------------------------------------------------------------------------

const CONFIGURED_TEXT_MODEL = "kimi-k3.2-flash";
const CONFIGURED_VISION_MODEL = "vision-config-model-id";
const modelCalls: Array<{ model: string; purpose: string; prompt: string }> = [];
const transcribeQueue: unknown[] = [];
const gradeQueue: unknown[] = [];

function defaultTranscribePayload(essayKind: string) {
  if (essayKind === "english") {
    return {
      title: "An Unforgettable Experience",
      promptMaterial: "",
      promptRequirements: "",
      paragraphs: ["Last week, I took part in a volunteer activity. Through this activity, I learn a lot.", "In a word, helping others brings happiness."],
    };
  }
  return {
    title: "坚持的力量",
    promptMaterial: "",
    promptRequirements: "写一篇不少于800字的议论文，题目自拟。",
    paragraphs: [
      "人生如逆水行舟，唯有坚持才能抵达彼岸。",
      "历史上无数人用亲身经历告诉我们坚持的价值。",
      "通过这件事，使我明白了坚持的意义。",
    ],
  };
}

function buildDefaultGradeFromEssay(prompt: string): Record<string, unknown> {
  // 从 prompt 中提取「学生定稿正文」段落做真实 quote，检验端到端定位
  const m = prompt.match(/【学生定稿正文（V\d+，批注 quote 必须逐字摘自下面这段文本）】\n([\s\S]*?)\n\n【输出要求】/);
  const essay = m ? m[1] : "通过这件事，使我明白了坚持的意义。";
  const anchorQuote = essay.includes("通过这件事") ? "通过这件事，使我明白了坚持的意义" : essay.slice(0, Math.min(20, essay.length));
  const secondLine = essay.includes("坚持不懈") ? "坚持不懈就是胜利" : essay.slice(Math.max(0, essay.length - 12), Math.max(0, essay.length - 4));
  const isRevision = prompt.includes("【本次是改后复评】");
  return {
    title: "坚持的力量",
    band: "一类卷·上", // 故意给一个偏高的建议档位，检验后端按总分重算
    dimensions: [
      { key: "content", label: "内容", score: isRevision ? 18 : 16, maxScore: 20, comment: isRevision ? "立意更集中" : "内容较充实但分析略浅" },
      { key: "expression", label: "表达", score: isRevision ? 17 : 16, maxScore: 20, comment: "结构完整，语言有提升空间" },
      { key: "development", label: "发展", score: isRevision ? 14 : 13, maxScore: 20, comment: "例证可以更典型" },
    ],
    deductions: [
      { type: "typo_deduction", label: "错别字", points: 0, detail: "检出3个不同错字", typoItems: [
        { wrong: "再接再励", right: "再接再厉", count: 1 },
        { wrong: "按步就班", right: "按部就班", count: 1 },
        { wrong: "迫不急待", right: "迫不及待", count: 1 },
      ] },
    ],
    themeAnalysis: { materialCore: "坚持与成长", bestAngle: "坚持需要方向与方法", studentAngle: "歌颂坚持的重要性", fitLevel: "切题", advice: "加入反面论证避免单向度" },
    summary: "文章扣题明确，结构清楚；注意减少句式杂糅并补充典型论据。",
    topSuggestions: ["删掉「通过……使」恢复主语", "替换错别字并积累同义替换", "为分论点补充具体分析"],
    annotations: [
      { kind: "grammar", paragraphIndex: 1, quote: anchorQuote, prefix: "", suffix: "。", severity: "major", title: "句式杂糅缺主语", comment: "「通过……使……」连用导致主语残缺，删去其一即可。", replacement: "这件事使我明白了坚持的意义" },
      ...(secondLine && secondLine.length >= 4 ? [{ kind: "highlight", paragraphIndex: 1, quote: secondLine, scope: "span", severity: "minor", title: "亮点表达", comment: "表达有力，值得保留。", replacement: "" }] : []),
      { kind: "structure", scope: "global", quote: "", title: "论证层次建议", comment: "建议按「是什么-为什么-怎么做」推进层次。" },
      { kind: "grammar", quote: "这句话完全不在作文原文里面因此绝对不应该被定位", title: "模型幻觉测试", comment: "这句不存在，后端应标 unplaced 而不是乱画线" },
    ],
    polishExamples: [{ quote: anchorQuote, revised: "这件事让我真正读懂了坚持的分量", reason: "把抽象的「明白意义」换成更具体可感的表达，句式更简洁" }],
    englishChecks: { requiredPoints: [], openingContinuity: [], wordCountNote: "" },
    prevAnnotationVerdicts: isRevision ? [{ prevIndex: 1, status: "resolved", note: "已经删去「通过」，主语恢复" }, { prevIndex: 2, status: "persisting", note: "本段未改动，亮点句仍保留" }, { prevIndex: 3, status: "resolved", note: "结构已调整" }, { prevIndex: 4, status: "persisting", note: "仍未处理" }] : [],
    revisionSummary: isRevision ? "相比上一版语病明显改正，立意更清晰。" : "",
  };
}

const mockUpstream = http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.from(c));
  if (req.url !== "/v1/chat/completions") { res.writeHead(404).end("{}"); return; }
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  assert.equal(body.stream, true, "必须使用 stream:true 调用以避免网关超时");
  const content = body.messages?.[0]?.content;
  const promptText = Array.isArray(content) ? String(content[0]?.text ?? "") : String(content ?? "");
  const purpose = promptText.includes("作文纸文字转写助手") ? "transcribe" : "grade";
  modelCalls.push({ model: body.model, purpose, prompt: promptText });

  let out: unknown;
  if (purpose === "transcribe") {
    out = transcribeQueue.shift() ?? defaultTranscribePayload("chinese");
  } else {
    out = gradeQueue.shift() ?? buildDefaultGradeFromEssay(promptText);
  }
  const full = JSON.stringify(out);
  const parts = [full.slice(0, 17), full.slice(17, 90), full.slice(90)];
  const sse = parts.map((p) => `data: ${JSON.stringify({ model: body.model, choices: [{ delta: { content: p } }] })}\n\n`).join("") + "data: [DONE]\n\n";
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  res.end(sse);
});
await new Promise<void>((r) => mockUpstream.listen(0, "127.0.0.1", () => r()));
const upstreamPort = (mockUpstream.address() as { port: number }).port;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "detexam-essay-test-"));
const config: AppConfig = {
  port: 0, host: "127.0.0.1", dataDir: tmp,
  filesDir: path.join(tmp, "files"), workspaceDir: path.join(tmp, "workspace"), webDist: null,
  bloraBin: "blora", crewrouterBaseUrl: "http://127.0.0.1", crewrouterClientId: "detexam",
  crewrouterScope: "gateway:invoke", crewrouterRedirectUri: null, localGatewayKey: "test",
  bloraWebPort: 0, bloraWebProxyPort: 0, masterKey: Buffer.alloc(32),
  devProvider: { baseUrl: `http://127.0.0.1:${upstreamPort}/v1`, apiKey: "mock-key", model: "fallback-should-never-be-used" },
};
fs.mkdirSync(config.filesDir, { recursive: true });
const db = openDb(tmp);
setSetting(db, "ai_text_model", CONFIGURED_TEXT_MODEL);
setSetting(db, "ai_vision_model", CONFIGURED_VISION_MODEL);
const user = createLocalUser(db, "essaywriter", "作文测试", null, "member");
const token = createSession(db, user.id);
const auth = { authorization: `Bearer ${token}` };
const user2 = createLocalUser(db, "otheruser", "其他用户", null, "member");
const auth2 = { authorization: `Bearer ${createSession(db, user2.id)}` };

const app = Fastify();
await app.register(cookie);
await app.register(multipart, { limits: { fileSize: 30 * 1024 * 1024, files: 30 } });
registerEssayRoutes(app, { db, config });
registerMistakeRoutes(app, {
  db, config,
  agents: {
    run: async () => ({ text: "{}", structured: { overview: "", focusPoints: [], errorPatterns: [], studyPlan: [], encouragement: "" } }),
  } as never,
});
registerPaperRoutes(app, { db, config, agents: { run: async () => ({ text: "", structured: undefined }), getPendingQuestion: () => null } as never });
await app.ready();

async function pollSessionUntil(sessionId: string, predicate: (review: Record<string, unknown>) => boolean, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const r = await app.inject({ method: "GET", url: `/api/essay-sessions/${sessionId}`, headers: auth });
    assert.equal(r.statusCode, 200, r.body);
    const data = r.json();
    if (data.review && data.review.status === "failed") throw new Error("作文处理失败: " + data.review.error);
    if (data.review && predicate(data.review)) return data;
    await new Promise((r2) => setTimeout(r2, 40));
  }
  throw new Error("等待作文状态超时");
}

function assertConfiguredModels() {
  assert.ok(modelCalls.length > 0, "应当发起了模型请求");
  for (const c of modelCalls) {
    const expected = c.purpose === "transcribe" ? CONFIGURED_VISION_MODEL : CONFIGURED_TEXT_MODEL;
    assert.equal(c.model, expected, `${c.purpose} 调用必须使用配置的模型，不能用其他模型`);
    assert.notEqual(c.model, "fallback-should-never-be-used");
  }
}

const ESSAY_V1 = "人生如逆水行舟，唯有坚持才能抵达彼岸。\n\n历史上无数人用坚持书写人生。再接再励，按步就班，迫不急待的心态都要不得。\n\n通过这件事，使我明白了坚持的意义。";

test("纯文本作文直接提交批改：HTTP + SSE 流式、后端重算分数与档位、幻觉批注不画线、模型严格用配置", async () => {
  modelCalls.length = 0;
  const res = await app.inject({
    method: "POST", url: "/api/essay-sessions", headers: auth,
    payload: { title: "坚持的力量", essayKind: "chinese_gaokao", promptMaterial: "材料：水滴石穿，绳锯木断。", promptRequirements: "写一篇不少于800字的议论文，题目自拟。", text: ESSAY_V1 },
  });
  assert.equal(res.statusCode, 201, res.body);
  const { sessionId, reviewId } = res.json();
  const done = await pollSessionUntil(sessionId, (r) => r.id === reviewId && r.status === "ready");
  const rev = done.review;
  // 维度 16+16+13=45，错别字满3个扣1分，字数不足800封顶扣5分 => 45-6=39 -> 三类卷(33-41.5)
  assert.equal(rev.dimensions.reduce((s: number, d: { score: number }) => s + d.score, 0), 45);
  assert.equal(rev.totalScore, 45 - rev.deductions.reduce((s: number, d: { points: number }) => s + d.points, 0));
  assert.equal(rev.totalScore, 39);
  assert.equal(rev.band, "三类卷", "模型报的一类卷要按真实总分区间重映射");
  assert.equal(rev.annotations.filter((a: { placed: boolean }) => a.placed).length, 2);
  const hallucinated = rev.annotations.find((a: { title: string }) => a.title === "模型幻觉测试");
  assert.equal(hallucinated.placed, false);
  assert.equal(hallucinated.start, null);
  assert.equal(rev.polishExamples[0].placed, true);
  assert.ok(rev.comparison === null);
  assert.equal(modelCalls.length, 1);
  assertConfiguredModels();
});

test("错别字勾选剔除 API：剔除 OCR 误认字后分数与档位立即重算，正文不改写", async () => {
  const list = await app.inject({ method: "GET", url: "/api/essay-sessions", headers: auth });
  const s = list.json().sessions[0];
  // 直接构造可控维度场景单测已验；这里验证 HTTP 端点返回更新后的完整报告
  const detail = await app.inject({ method: "GET", url: `/api/essay-sessions/${s.id}`, headers: auth });
  const rev = detail.json().review;
  const typoIdx = rev.deductions.findIndex((d: { type: string }) => d.type === "typo_deduction");
  assert.ok(typoIdx >= 0, "应有错别字扣分项");
  const beforeScore = rev.totalScore;
  const beforeText = rev.essayText;
  const updated = await app.inject({
    method: "PUT", url: `/api/essay-reviews/${rev.id}/typos`, headers: auth,
    payload: { toggles: [{ deductionIndex: typoIdx, itemIndex: 0, active: false }, { deductionIndex: typoIdx, itemIndex: 1, active: false }] },
  });
  assert.equal(updated.statusCode, 200, updated.body);
  const nextRev = updated.json().review;
  assert.equal(nextRev.essayText, beforeText, "剔除错字只改扣分，不改学生原稿文字");
  assert.ok(nextRev.totalScore > beforeScore, "剔除误认错字后总分应回升");
  assert.equal(nextRev.deductions[typoIdx].typoItems[0].active, false);
});

test("拍照转写门禁：先进入 draft 等用户确认原文，绝不自动批改；用户确认文本后才发起批改", async () => {
  modelCalls.length = 0;
  transcribeQueue.push(defaultTranscribePayload("chinese"));
  const form = new FormData();
  form.append("meta", JSON.stringify({ essayKind: "chinese_gaokao", title: "", promptRequirements: "不少于800字" }));
  const fakeJpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from("essay-paper-photo".repeat(30)), Buffer.from([0xff, 0xd9])]);
  form.append("files", new Blob([new Uint8Array(fakeJpg)], { type: "image/jpeg" }), "essay1.jpg");

  const created = await app.inject({ method: "POST", url: "/api/essay-sessions", headers: auth, payload: form });
  assert.equal(created.statusCode, 201, created.body);
  const { sessionId, reviewId } = created.json();
  const draftState = await pollSessionUntil(sessionId, (r) => r.status === "draft");
  assert.equal(draftState.review.id, reviewId);
  assert.ok(draftState.review.essayText.includes("人生如逆水行舟"));
  assert.ok(!draftState.review.essayText.includes("坚持的力量\n"), "标题应分离在 title 而不混入正文");
  assert.equal(draftState.session.promptRequirements, "不少于800字");
  assert.equal(modelCalls.filter((c) => c.purpose === "grade").length, 0, "转写完成未确认时绝不自动批改");
  assert.equal(modelCalls.filter((c) => c.purpose === "transcribe").length, 1);
  assert.equal(modelCalls[0].model, CONFIGURED_VISION_MODEL, "转写应使用 visionModel");

  // 原图可通过受保护接口读取
  const fileUrl = draftState.review.files[0].url;
  const img = await app.inject({ method: "GET", url: fileUrl, headers: auth });
  assert.equal(img.statusCode, 200);
  assert.deepEqual(img.rawPayload, fakeJpg);

  // 用户在核对页改掉 OCR 误字并确认 -> 开始批改（批改请求模型切为 textModel）
  const confirmedText = draftState.review.essayText + "\n\n补充一段经过用户确认的结尾文字，保证原文经过人工核对。";
  const startRes = await app.inject({
    method: "POST", url: `/api/essay-reviews/${reviewId}/start`, headers: auth,
    payload: { text: confirmedText },
  });
  assert.equal(startRes.statusCode, 200, startRes.body);
  const done = await pollSessionUntil(sessionId, (r) => r.status === "ready");
  assert.equal(done.review.essayText, confirmedText, "批改以用户确认后的文本为准");
  assert.equal(modelCalls.filter((c) => c.purpose === "grade").length, 1);
  assertConfiguredModels();
});

test("手写笔 InkAnswer 上传转写为 PNG 后进入转写流程", async () => {
  transcribeQueue.push(defaultTranscribePayload("chinese"));
  const ink = {
    format: "ink", version: 1, baseWidth: 800, height: 300,
    strokes: [{ color: "#1f2328", width: 3, points: [[20, 40], [60, 40], [100, 60]] }],
  };
  const res = await app.inject({
    method: "POST", url: "/api/essay-sessions", headers: auth,
    payload: { essayKind: "chinese_gaokao", sourceType: "ink", ink, title: "手写测试作文" },
  });
  assert.equal(res.statusCode, 201, res.body);
  const { sessionId, reviewId } = res.json();
  const draft = await pollSessionUntil(sessionId, (r) => r.status === "draft");
  assert.equal(draft.review.sourceType, "ink");
  assert.equal(draft.review.files.length, 1);
  const png = await app.inject({ method: "GET", url: draft.review.files[0].url, headers: auth });
  assert.equal(png.statusCode, 200);
  assert.equal(png.rawPayload.readUInt32BE(0), 0x89504e47, "手写笔迹应渲染成合法 PNG 供核对");
  assert.ok(reviewId);
});

test("改后复评：版本链对比维度涨跌与上一版批注核对状态（已改到位/仍存在/新增）", async () => {
  // 找一个 ready 的作文档案（拍照确认那一版）再提交新版文本复评
  const list = await app.inject({ method: "GET", url: "/api/essay-sessions", headers: auth });
  const target = list.json().sessions.find((s: { title: string; versionCount: number }) => s.versionCount >= 1 && s.latestBand);
  // 用拍照那篇（分数稳定便于比较）
  const sessions = list.json().sessions;
  const photoSession = sessions.find((s: { id: string }) => s.id !== target.id && s.latestBand);
  void photoSession;
  // 专门新建一篇文本作文，确定 V1 分数，再复评 V2
  const c1 = await app.inject({
    method: "POST", url: "/api/essay-sessions", headers: auth,
    payload: { title: "复评测试作文", essayKind: "chinese_gaokao", promptRequirements: "不少于800字", text: ESSAY_V1 },
  });
  const { sessionId } = c1.json();
  const v1 = await pollSessionUntil(sessionId, (r) => r.versionNo === 1 && r.status === "ready");

  const revisedText = ESSAY_V1.replace("通过这件事，使我明白了坚持的意义", "这件事使我明白了坚持的意义").replace("坚持不懈就是胜利", "持之以恒方显本色");
  const c2 = await app.inject({
    method: "POST", url: `/api/essay-sessions/${sessionId}/reviews`, headers: auth,
    payload: { text: revisedText },
  });
  assert.equal(c2.statusCode, 201, c2.body);
  const v2Id = c2.json().reviewId;
  const v2State = await pollSessionUntil(sessionId, (r) => r.id === v2Id && r.status === "ready");
  const v2 = v2State.review;
  assert.equal(v2.versionNo, 2);
  assert.equal(v2.comparison.prevScore, v1.review.totalScore);
  assert.equal(v2.comparison.currentScore, v2.totalScore);
  assert.equal(v2.comparison.delta, Math.round((v2.totalScore - v1.review.totalScore) * 2) / 2);
  assert.ok(v2.comparison.delta > 0, "维度分提高时总分应上涨");
  const stats = v2.comparison.annotationStats;
  assert.equal(stats.resolved, 2);
  assert.equal(stats.persisting, 2);
  assert.equal(stats.prevTotal, v1.review.annotations.filter((a: { ignored?: boolean }) => !a.ignored).length);
  const firstPrev = v2.comparison.prevAnnotationStatus[0];
  assert.equal(firstPrev.status, "resolved");
  assert.ok(firstPrev.note.includes("通过"));
  assert.ok(typeof v2.comparison.summary === "string" && v2.comparison.summary.length > 0);
  assert.ok(v2State.versions.length === 2 && v2State.versions[1].delta !== null);

  // draft-next 替换草稿（不篡改 V1 原稿）
  const gn = await app.inject({
    method: "POST", url: `/api/essay-reviews/${v2.id}/draft-next`, headers: auth, payload: {},
  });
  assert.equal(gn.statusCode, 200);
  assert.equal(typeof gn.json().suggestedText, "string");
  const v1Check = await app.inject({ method: "GET", url: `/api/essay-sessions/${sessionId}?reviewId=${v1.review.id}`, headers: auth });
  assert.equal(v1Check.json().review.essayText, ESSAY_V1, "生成修改草稿不能篡改历史版本正文");
  revisionRefs = { sessionId, v1Id: v1.review.id, v2Id: v2.id };
});

let revisionRefs: { sessionId: string; v1Id: string; v2Id: string } | undefined;

test("错题本联动：默认不进错题本、不写 responses；手动加入后状态 analyzed 不触发后台模型分析；可移出", async () => {
  assert.ok(revisionRefs);
  const m0 = await app.inject({ method: "GET", url: "/api/mistakes", headers: auth });
  assert.equal(m0.statusCode, 200, m0.body);
  const beforeEntries = m0.json().entries.filter((e: { essaySessionId?: string | null }) => e.essaySessionId === revisionRefs.sessionId);
  assert.equal(beforeEntries.length, 0, "默认不自动进错题本");
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM responses WHERE user_id = ?").get(user.id) as { n: number }).n, 0, "绝不写 responses 拉低正确率");

  // 加入 V2 到错题本
  const add = await app.inject({ method: "POST", url: `/api/essay-reviews/${revisionRefs.v2Id}/mistakes`, headers: auth });
  assert.equal(add.statusCode, 200, add.body);
  assert.equal(add.json().inMistakes, true);

  const m1 = await app.inject({ method: "GET", url: "/api/mistakes", headers: auth });
  const linked = m1.json().entries.filter((e: { essaySessionId?: string | null }) => e.essaySessionId === revisionRefs.sessionId);
  assert.equal(linked.length, 1, "错题本应出现该作文条目");
  assert.equal(linked[0].status, "analyzed", "直接状态 analyzed，避免触发后台 Blora 分析");
  assert.equal(linked[0].type, "essay");
  assert.equal(linked[0].paperOrigin, "essay_review");

  // 试卷库列表不显示隐藏归档卷
  const papers = await app.inject({ method: "GET", url: "/api/papers", headers: auth });
  assert.equal(papers.statusCode, 200);
  assert.ok(!papers.json().papers.some((p: { id: string }) => p.id === linked[0].paperId), "作文错题的归档载体不在试卷库刷屏");

  // 错题本加入状态在版本上标记，移出后删除错题条目
  const del = await app.inject({ method: "DELETE", url: `/api/essay-reviews/${revisionRefs.v2Id}/mistakes`, headers: auth });
  assert.equal(del.statusCode, 200);
  const m2 = await app.inject({ method: "GET", url: "/api/mistakes", headers: auth });
  assert.equal(m2.json().entries.filter((e: { essaySessionId?: string | null }) => e.essaySessionId === revisionRefs.sessionId).length, 0);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM responses WHERE user_id = ?").get(user.id) as { n: number }).n, 0);
});

test("自定义细则 CRUD + 满分 50 自定义维度批改，历史快照不受删模板影响", async () => {
  const create = await app.inject({
    method: "POST", url: "/api/essay-rubrics/custom", headers: auth,
    payload: {
      label: "学校50分细则", subject: "语文", defaultMaxScore: 50, defaultTargetWordCount: 600,
      dimensions: [{ label: "审题", maxScore: 15 }, { label: "结构", maxScore: 15 }, { label: "语言", maxScore: 20 }],
      promptText: "学校细则：审题15分、结构15分、语言20分，总分50分，重点看逻辑链。",
    },
  });
  assert.equal(create.statusCode, 201, create.body);
  const custom = create.json().rubric;
  assert.equal(custom.defaultMaxScore, 50);

  // 批改这条自定义细则（mock 返回 sum 维度对齐骨架）
  gradeQueue.push({
    dimensions: [{ key: "dim_0", label: "审题", score: 13, maxScore: 15 }, { key: "dim_1", label: "结构", score: 12, maxScore: 15 }, { key: "dim_2", label: "语言", score: 17, maxScore: 20 }],
    deductions: [], annotations: [], polishExamples: [], topSuggestions: [], summary: "自定义细则测试", band: "良好",
  });
  const res = await app.inject({
    method: "POST", url: "/api/essay-sessions", headers: auth,
    payload: { essayKind: "custom", rubricId: custom.id, title: "自定义满分测试", text: ESSAY_V1 },
  });
  assert.equal(res.statusCode, 201, res.body);
  const done = await pollSessionUntil(res.json().sessionId, (r) => r.status === "ready");
  assert.equal(done.review.totalScore, 42);
  assert.equal(done.review.maxScore, 50);
  assert.equal(done.review.dimensions.length, 3);
  assert.equal(done.review.dimensions[0].maxScore, 15);

  // 删掉自定义细则模板，历史报告分数与重算依然保持原有细则快照
  const delR = await app.inject({ method: "DELETE", url: `/api/essay-rubrics/custom/${custom.id}`, headers: auth });
  assert.equal(delR.statusCode, 200);
  const toggle = await app.inject({ method: "PUT", url: `/api/essay-reviews/${done.review.id}/typos`, headers: auth, payload: { ignoredAnnotationIds: [] } });
  assert.equal(toggle.statusCode, 200);
  assert.equal(toggle.json().review.totalScore, 42, "删除模板后历史快照维度满分仍保持 50 分体系");
});

test("文档导入提取文字进入 draft 待确认；跨用户隔离与删除档案清理", async () => {
  const form = new FormData();
  form.append("meta", JSON.stringify({ essayKind: "chinese_gaokao", title: "文档导入作文" }));
  form.append("file", new Blob([Buffer.from("第一段：导入的正文内容测试。\n\n第二段：结尾。", "utf8")], { type: "text/plain" }), "essay.txt");
  const res = await app.inject({ method: "POST", url: "/api/essay-sessions", headers: auth, payload: form });
  assert.equal(res.statusCode, 201, res.body);
  const { sessionId, reviewId } = res.json();
  assert.equal(res.json().review.status, "draft");
  assert.ok(res.json().review.essayText.includes("导入的正文内容"));

  // 其他用户访问被拒绝（404 不泄露存在性）
  const other = await app.inject({ method: "GET", url: `/api/essay-sessions/${sessionId}`, headers: auth2 });
  assert.equal(other.statusCode, 404);
  const otherStart = await app.inject({ method: "POST", url: `/api/essay-reviews/${reviewId}/start`, headers: auth2, payload: { text: "hack" } });
  assert.equal(otherStart.statusCode, 404);

  const del = await app.inject({ method: "DELETE", url: `/api/essay-sessions/${sessionId}`, headers: auth });
  assert.equal(del.statusCode, 200);
  const after = await app.inject({ method: "GET", url: `/api/essay-sessions/${sessionId}`, headers: auth });
  assert.equal(after.statusCode, 404);
});

test("Blora 工具 review_essay / get_essay_review 可直接调用并写入作文档案，使用配置模型", async () => {
  modelCalls.length = 0;
  const tools = buildDetExamTools({ db, config, userId: user.id });
  const r1 = await runDetExamTool(tools, "review_essay", {
    essayText: "Learning English opens a window to the world. Last summer, I went to Beijing with my family and visited the museum.",
    essayKind: "english_practical",
    promptRequirements: "假定你是李华，给笔友写一封邮件介绍旅行经历，不少于80词。",
  });
  assert.equal(r1.isError, false, r1.text);
  const data = JSON.parse(r1.text);
  assert.equal(data.ok, true, JSON.stringify(data).slice(0, 300));
  assert.equal(typeof data.totalScore, "number");
  assert.ok(data.link.includes("/essays/"));
  assert.equal(modelCalls[0].model, CONFIGURED_TEXT_MODEL, "Blora 工具批改也必须用配置的 textModel");

  const r2 = await runDetExamTool(tools, "get_essay_review", { reviewId: data.reviewId });
  const d2 = JSON.parse(r2.text);
  assert.equal(d2.reviewId, data.reviewId);
  assert.ok(Array.isArray(d2.versions));
});

let passed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}`);
    console.error(err);
    process.exit(1);
  }
}
console.log(`All ${passed} essay review tests passed.`);

await app.close();
mockUpstream.close();
db.close();
fs.rmSync(tmp, { recursive: true, force: true });

