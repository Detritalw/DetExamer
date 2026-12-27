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
import { registerPaperRoutes } from "../server/src/papers.js";
import { registerPracticeRoutes } from "../server/src/practice.js";
import { registerMistakeRoutes } from "../server/src/mistakes.js";
import { registerPracticeSessionRoutes } from "../server/src/practice-session.js";
import { registerPhotoCaptureRoutes } from "../server/src/photo-capture-routes.js";
import {
  buildCaptureResultFromPages,
  buildHandwritingTiles,
  isImageUpload,
  recoverInterruptedPhotoCaptures,
  bboxToNorm1000,
  buildStage1Prompt,
} from "../server/src/photo-capture.js";

const tests: Array<[string, () => unknown | Promise<unknown>]> = [];
function test(name: string, fn: () => unknown | Promise<unknown>) {
  tests.push([name, fn]);
}

const OPTIONS_ABCD = [
  { label: "A", text: "甲" },
  { label: "B", text: "乙" },
  { label: "C", text: "丙" },
  { label: "D", text: "丁" },
];

function rawChoice(over: Record<string, unknown>) {
  return {
    number: "1",
    subLabel: "",
    type: "single",
    stem: "测试题",
    options: OPTIONS_ABCD,
    materialKey: null,
    myAnswer: null,
    myAnswerConfidence: 0.3,
    redLetter: null,
    aiAnswer: "A",
    redTextAnswer: null,
    redCheck: false,
    isCloze: true,
    verdict: "uncertain",
    verdictBasis: "",
    confidence: 0.85,
    redNotes: [],
    evidence: "",
    bbox: [40, 100, 900, 150],
    ...over,
  };
}

test("合并规则：局部复核抓回漏检红字母（12:A），红字母=正确答案判错并入错题", () => {
  const res = buildCaptureResultFromPages([
    {
      pageInfo: { title: "英语完形", subject: "英语", printedTimeLimitMin: 12 },
      materials: [{ key: "m1", text: "完形原文", numbers: ["1", "2"], figures: [] }],
      items: [rawChoice({ number: "1" }), rawChoice({ number: "2", aiAnswer: "C", myAnswer: "C" })],
      tileResults: [
        { id: "p0_i0", redLetter: "A", redLetterConfidence: 0.95, myAnswer: null, myAnswerConfidence: 0.2 },
        { id: "p0_i1", redLetter: null, redLetterConfidence: 0.9, myAnswer: "C", myAnswerConfidence: 0.8 },
      ],
    },
  ]);
  assert.equal(res.printedTimeLimitMin, 12);
  const it1 = res.items[0];
  assert.equal(it1.redLetter, "A");
  assert.equal(it1.referenceAnswer, "A");
  assert.equal(it1.referenceSource, "red_letter");
  assert.equal(it1.verdict, "wrong");
  assert.equal(it1.includeInMistakes, true);
  assert.equal(it1.pendingReview, false);
  // #2 原选 C 与参考解 C 一致且无红字母 -> 判对
  assert.equal(res.items[1].verdict, "correct");
  assert.equal(res.items[1].includeInMistakes, false);
});

test("合并规则：红字母与 AI 盲解冲突、跨块不一致、弧线误读时不硬判，标待确认且默认不入错题", () => {
  const res = buildCaptureResultFromPages([
    {
      pageInfo: { title: "英语完形", subject: "英语" },
      materials: [],
      items: [
        // 6 题：AI 盲解 A.way，局部误把红圈弧线读成 D(0.96)
        rawChoice({ number: "6", aiAnswer: "A" }),
        // 14 题：整页读红字母 B，局部读成 A，AI 解为 B
        rawChoice({ number: "14", redLetter: "B", aiAnswer: "B", options: [{ label: "A", text: "x" }, { label: "B", text: "matured" }] }),
        // 未辨认出红字母且原答为空的完形 -> 推断做对
        rawChoice({ number: "7", aiAnswer: "C" }),
      ],
      tileResults: [
        { id: "p0_i0", redLetter: "D", redLetterConfidence: 0.96 },
        { id: "p0_i1", redLetter: "A", redLetterConfidence: 0.96 },
      ],
    },
  ]);
  const [q6, q14, q7] = res.items;
  assert.equal(q6.verdict, "uncertain");
  assert.equal(q6.pendingReview, true);
  assert.equal(q6.includeInMistakes, false);
  assert.ok(q6.candidates.includes("A") && q6.candidates.includes("D"), "候选项要同时给出红字母与 AI 参考");

  assert.equal(q14.verdict, "uncertain");
  assert.equal(q14.includeInMistakes, false);
  assert.equal(q14.referenceAnswer, "B", "跨块不一致时优先用与 AI 盲解一致的红字母作为暂定候选");

  assert.equal(q7.verdict, "correct");
  assert.equal(q7.includeInMistakes, false);
});

test("合并规则：地理页边黑字 vs 参考解、红勾强证据、讲评红圈不当答案、词汇保留原印刷题号与同义判定", () => {
  const res = buildCaptureResultFromPages([
    {
      pageInfo: { title: "地理", subject: "地理" },
      materials: [],
      items: [
        rawChoice({ number: "19", myAnswer: "B", myAnswerConfidence: 0.95, isCloze: false, aiAnswer: null, verdict: "uncertain" }),
        rawChoice({ number: "20", myAnswer: "D", myAnswerConfidence: 0.95, isCloze: false, redCheck: true, aiAnswer: "D" }),
        rawChoice({ number: "23", myAnswer: "B", myAnswerConfidence: 0.95, isCloze: false, aiAnswer: "C" }),
        {
          number: "1", subLabel: "第2空", type: "fill", stem: "motivate 失去动力的", options: [], materialKey: null,
          myAnswer: "demotivated", myAnswerConfidence: 0.95, redLetter: null, aiAnswer: "demotivated",
          redTextAnswer: null, redCheck: false, isCloze: false, verdict: "correct", verdictBasis: "派生词正确",
          confidence: 0.96, redNotes: [], evidence: "", bbox: [30, 700, 600, 730],
        },
        {
          number: "6", subLabel: "", type: "fill", stem: "uphill adv.", options: [], materialKey: null,
          myAnswer: "向上地", myAnswerConfidence: 0.97, redLetter: null, aiAnswer: "向上坡地",
          redTextAnswer: null, redCheck: false, isCloze: false, verdict: "correct", verdictBasis: "中文同义表达",
          confidence: 0.97, redNotes: [], evidence: "", bbox: [30, 810, 400, 840],
        },
      ],
    },
  ]);
  assert.equal(res.items[0].verdict, "uncertain", "地理缺图无黑字比对且 uncertain 时不乱判");
  assert.equal(res.items[0].includeInMistakes, false);
  assert.equal(res.items[1].verdict, "correct");
  assert.equal(res.items[2].verdict, "wrong");
  assert.equal(res.items[2].includeInMistakes, true);
  assert.equal(res.items[3].number, "1");
  assert.equal(res.items[3].verdict, "correct");
  assert.equal(res.items[4].number, "6");
  assert.equal(res.items[4].verdict, "correct", "「向上地」同义作答应判对");
});

test("Stage1 prompt 拼接正常且像素坐标指令清晰（无数组逗号乱串）", () => {
  const p = buildStage1Prompt(1440, 1920);
  assert.ok(p.includes("宽 1440 像素") && p.includes("高 1920 像素"));
  assert.ok(p.includes("不要除以1000"));
  assert.ok(!p.includes("是,精,细") && !p.startsWith("你,"));
  assert.ok(p.startsWith("【坐标】") && p.includes("你是精细批阅"));
  assert.ok(p.length > 2000 && p.length < 6000);
});

test("像素坐标转 0-1000 归一化：按图片真实宽高换算，>1000 像素纵坐标不再被截断或丢弃", () => {
  const dims = { w: 1440, h: 1920 };
  // 第22题在像素 [70,1370,1235,1478]（若误当 0-1000 会全被压扁或丢弃）
  const q22 = bboxToNorm1000([70, 1370, 1235, 1478], dims);
  assert.deepEqual(q22, [49, 714, 858, 770]);
  // 紧凑 21/22 之间不重叠交叉错位：22 顶部 714 > 21 底部
  const q21 = bboxToNorm1000([120, 838, 1230, 930], dims);
  assert.ok(q22[1] > q21[3] - 80);
  // 配图 丁 最右一幅像素坐标不会被压到右边缘
  const ding = bboxToNorm1000([1135, 558, 1300, 730], dims);
  assert.ok(ding[2] < 920 && ding[0] > 750);
  // 不传 dims 时兼容已是 0-1000 的纯函数输入
  assert.deepEqual(bboxToNorm1000([100, 200, 300, 400]), [100, 200, 300, 400]);
  assert.deepEqual(bboxToNorm1000([10, 10, 5, 50], dims), []);
});

test("笔迹复核分块：按题分组、坐标合并并扩边且不越界、保留 id 列表", () => {
  const res = buildCaptureResultFromPages([
    {
      pageInfo: { title: "", subject: "" },
      materials: [],
      items: Array.from({ length: 9 }, (_, i) => rawChoice({ number: String(i + 1), bbox: [30, 100 + i * 60, 920, 150 + i * 60] })),
    },
  ]);
  const tiles = buildHandwritingTiles(res.items, { groupSize: 4 });
  assert.equal(tiles.length, 3);
  assert.deepEqual(tiles[0].itemIds.length, 4);
  for (const t of tiles) {
    assert.equal(t.bbox.length, 4);
    assert.ok(t.bbox[0] >= 0 && t.bbox[1] >= 0 && t.bbox[2] <= 1000 && t.bbox[3] <= 1000);
  }
  assert.equal(isImageUpload("a.pdf", "application/pdf"), false);
  assert.equal(isImageUpload("a.HEIC", ""), true);
});

// ---------------------------------------------------------------------------
// Full HTTP + local mock SSE vision server integration
// ---------------------------------------------------------------------------

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "detexam-photo-capture-test-"));
const modelCalls: string[] = [];
const CONFIGURED_MODEL = "user-chosen-model-xyz";

function stage1PayloadFor(imgTag: string) {
  return {
    title: imgTag === "eng" ? "英语同步练习" : "地理试卷",
    subject: imgTag === "eng" ? "英语" : "地理",
    printedTimeLimitMin: 12,
    materials: [
      {
        key: "m1",
        text: imgTag === "eng" ? "完形填空全文……" : "气候材料正文……",
        numbers: imgTag === "eng" ? ["1", "3"] : ["20", "21"],
        figures: [{ label: "图1", bbox: [240, 470, 490, 605] }],
      },
    ],
    items: imgTag === "eng"
      ? [
          rawChoice({ number: "1", stem: "Q1 stem", aiAnswer: "C", materialKey: "m1", options: OPTIONS_ABCD }),
          rawChoice({ number: "3", stem: "Q3 stem", aiAnswer: "D", redLetter: "D", redNotes: ["训练"], materialKey: "m1", options: [{ label: "A", text: "asking" }, { label: "B", text: "looking" }, { label: "C", text: "waiting" }, { label: "D", text: "training" }] }),
        ]
      : [
          rawChoice({ number: "20", stem: "地理20 stem", myAnswer: "D", myAnswerConfidence: 0.95, redCheck: true, aiAnswer: "D", isCloze: false, materialKey: "m1" }),
          rawChoice({ number: "23", stem: "地理23 stem", myAnswer: "B", myAnswerConfidence: 0.95, aiAnswer: "C", isCloze: false, materialKey: "m1" }),
        ],
  };
}

function stage2PayloadFor(prompt: string) {
  const m = prompt.match(/本块需要复核的题目（返回 JSON 时必须原样带回 id）：(.+?)\n/);
  const listPart = m ? m[1] : "";
  const pairs = [...listPart.matchAll(/(\S+)\(原题号\s*([^)]+)\)/g)];
  return {
    items: pairs.map(([, id, num]) => ({
      id,
      myAnswer: null,
      myAnswerConfidence: 0.2,
      // Simulate tile catching red A on question 12 if present, else none
      redLetter: num === "3" ? "D" : null,
      redLetterConfidence: num === "3" ? 0.95 : 0.9,
      redCheck: false,
      redNotes: [],
      note: "局部复核",
    })),
  };
}

const mockUpstream = http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.from(c));
  if (req.url !== "/v1/chat/completions") {
    res.writeHead(404).end("{}");
    return;
  }
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  modelCalls.push(body.model);
  const textPart = body.messages?.[0]?.content?.[0]?.text || "";
  const qPayload = (globalThis as unknown as { __nextStage1Queue: unknown[] }).__nextStage1Queue;
  const out = textPart.includes("笔迹与批改符号复核")
    ? stage2PayloadFor(textPart)
    : qPayload.shift();
  if (!out) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "unexpected stage1 call with empty queue" } }));
    return;
  }
  const full = JSON.stringify(out);
  // Split into two SSE chunks mid-string to verify streaming buffer concatenation.
  const mid = Math.floor(full.length / 2);
  const sse = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: full.slice(0, mid) } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: full.slice(mid) } }] })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  res.end(sse);
});
await new Promise<void>((r) => mockUpstream.listen(0, "127.0.0.1", () => r()));
const upstreamPort = (mockUpstream.address() as { port: number }).port;

const config: AppConfig = {
  port: 0,
  host: "127.0.0.1",
  dataDir: tmp,
  filesDir: path.join(tmp, "files"),
  workspaceDir: path.join(tmp, "workspace"),
  webDist: null,
  bloraBin: "blora",
  crewrouterBaseUrl: "http://127.0.0.1",
  crewrouterClientId: "detexam",
  crewrouterScope: "gateway:invoke",
  crewrouterRedirectUri: null,
  localGatewayKey: "test",
  bloraWebPort: 0,
  bloraWebProxyPort: 0,
  masterKey: Buffer.alloc(32),
  devProvider: { baseUrl: `http://127.0.0.1:${upstreamPort}/v1`, apiKey: "mock-key", model: "fallback-should-not-use" },
};
fs.mkdirSync(config.filesDir, { recursive: true });
const db = openDb(tmp);
setSetting(db, "ai_text_model", CONFIGURED_MODEL);
setSetting(db, "ai_vision_model", "");
const user = createLocalUser(db, "photoer", "拍照测试", null, "member");
const token = createSession(db, user.id);
const auth = { authorization: `Bearer ${token}` };

const app = Fastify();
await app.register(cookie);
await app.register(multipart, { limits: { fileSize: 100 * 1024 * 1024, files: 30 } });
registerPaperRoutes(app, { db, config, agents: { run: async () => ({ text: "", structured: undefined }), getPendingQuestion: () => null } as never });
registerPracticeRoutes(app, { db, config, agents: null as never });
registerPracticeSessionRoutes(app, { db, config, agents: null as never });
registerMistakeRoutes(app, { db, config, agents: { run: async () => ({ text: "{}", structured: { overview: "", focusPoints: [], errorPatterns: [], studyPlan: [], encouragement: "" } }) } } as never);
registerPhotoCaptureRoutes(app, { db, config }); // use real resolveUpstream + SSE HTTP call against local mock
await app.ready();

(globalThis as unknown as { __nextStage1Queue: unknown[] }).__nextStage1Queue = [];

async function uploadCapture(mode: "mistake" | "library", stage1Payloads: unknown[], files: Array<{ name: string; type: string; data: Buffer }>) {
  (globalThis as unknown as { __nextStage1Queue: unknown[] }).__nextStage1Queue.push(...stage1Payloads);
  // Note stage2 consumes from the same upstream endpoint (handled separately), so stage1 queue stays FIFO for stage1 calls only.
  const form = new FormData();
  for (const f of files) form.append("files", new Blob([new Uint8Array(f.data)], { type: f.type }), f.name);
  const res = await app.inject({ method: "POST", url: `/api/photo-captures?mode=${mode}`, headers: { ...auth }, payload: form });
  assert.equal(res.statusCode, 201, res.body);
  return res.json().capture.id as string;
}

async function waitReview(captureId: string) {
  for (let i = 0; i < 60; i++) {
    const r = await app.inject({ method: "GET", url: `/api/photo-captures/${captureId}`, headers: auth });
    const c = r.json().capture;
    if (c.status === "review") return c;
    if (c.status === "failed") throw new Error("capture failed: " + c.error);
    await new Promise((r2) => setTimeout(r2, 50));
  }
  throw new Error("timeout waiting for review");
}

// Tiny JPEG-like bytes (imageSize gracefully handles unknown dims)
const fakeJpg1 = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("photo-one-content-abc".repeat(50)), Buffer.from([0xff, 0xd9])]);
const fakeJpg2 = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("photo-two-content-xyz".repeat(50)), Buffer.from([0xff, 0xd9])]);

test("HTTP 上传非图片返回明确报错；全程模型调用严格只用配置模型（不走其他模型）", async () => {
  modelCalls.length = 0;
  const form = new FormData();
  form.append("files", new Blob(["hello pdf"], { type: "application/pdf" }), "doc.pdf");
  const bad = await app.inject({ method: "POST", url: "/api/photo-captures?mode=mistake", headers: { ...auth }, payload: form });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().error, /不是图片文件/);

  const cid = await uploadCapture("mistake", [stage1PayloadFor("geo")], [{ name: "geo.jpg", type: "image/jpeg", data: fakeJpg1 }]);
  const c = await waitReview(cid);
  assert.ok(modelCalls.length >= 2, "至少跑了第一阶段和第二阶段笔迹复核");
  for (const m of modelCalls) assert.equal(m, CONFIGURED_MODEL, "所有模型请求必须使用配置模型");
  assert.ok(c.activity === null && c.stats.itemCount === 2);
  // 保存了原图活动，可通过原图接口按 Cookie/Bearer 取回
  const fileUrl = c.files[0].url as string;
  const imgRes = await app.inject({ method: "GET", url: fileUrl, headers: auth });
  assert.equal(imgRes.statusCode, 200);
  assert.deepEqual(imgRes.rawPayload, fakeJpg1);

  // 提交部分（默认只判错 23 勾入错题）
  const items = c.result.items;
  const it23 = items.find((i: { number: string }) => i.number === "23");
  assert.equal(it23.verdict, "wrong");
  assert.equal(it23.includeInMistakes, true);
  const it20 = items.find((i: { number: string }) => i.number === "20");
  assert.equal(it20.verdict, "correct");
  assert.equal(it20.includeInMistakes, false);

  // 若全不勾选则拒绝
  const emptyCommit = await app.inject({
    method: "POST",
    url: `/api/photo-captures/${cid}/commit`,
    headers: auth,
    payload: { items: items.map((it: Record<string, unknown>) => ({ ...it, includeInMistakes: false })) },
  });
  assert.equal(emptyCommit.statusCode, 400);

  const commitRes = await app.inject({
    method: "POST",
    url: `/api/photo-captures/${cid}/commit`,
    headers: auth,
    payload: { title: "地理拍照错题", subject: "地理", items },
  });
  assert.equal(commitRes.statusCode, 200, commitRes.body);
  const commit = commitRes.json();
  assert.equal(commit.mistakeCount, 1);
  assert.equal(commit.questionCount, 1);

  // 归档卷不出现在普通试卷库列表和练习中心，但按 ID 可访问原图
  const papersList = (await app.inject({ method: "GET", url: "/api/papers", headers: auth })).json().papers;
  assert.ok(!papersList.some((p: { id: string }) => p.id === commit.paperId), "拍照归档卷不应出现在试卷库列表");
  const pdRes = await app.inject({ method: "GET", url: `/api/papers/${commit.paperId}`, headers: auth });
  assert.equal(pdRes.statusCode, 200, pdRes.body);
  const paperDetail = pdRes.json();
  assert.equal(paperDetail.questions.length, 1);
  assert.equal(paperDetail.questions[0].studentAnswer, "B");
  assert.ok(paperDetail.questions[0].figures.length >= 1, "材料配图应挂在错题上");
  assert.equal(paperDetail.questions[0].suggestedTimeSec != null, true, "印刷限时12分钟应分配到建议用时");

  const sources = (await app.inject({ method: "GET", url: `/api/papers/${commit.paperId}/sources`, headers: auth })).json().sources;
  assert.equal(sources.length, 1);
  const srcBytes = await app.inject({ method: "GET", url: sources[0].url, headers: auth });
  assert.equal(srcBytes.statusCode, 200);

  // 错题本已收录（status='analyzed' 不触发后台 LLM 重评），包含当时原答、参考答案与解析依据
  const mistakes = (await app.inject({ method: "GET", url: "/api/mistakes", headers: auth })).json();
  const me = mistakes.entries.find((e: { paperId: string }) => e.paperId === commit.paperId);
  assert.ok(me, "错题本里应出现刚提交的错题");
  assert.equal(me.studentAnswer, "B");
  assert.ok(Array.isArray(me.answer) ? me.answer.includes("C") : me.answer === "C");
  assert.equal(me.status, "analyzed", "拍题核对完不应自动触发后台 LLM 评估排队");
  assert.equal(me.paperOrigin, "photo_capture");
  assert.equal(me.figures.length >= 1, true);
});

test("导入试卷模式（library）：整卷题目全部入试卷库且进练习中心，仅错题同步错题本，重练后显示「纸上当时作答」对比", async () => {
  modelCalls.length = 0;
  (globalThis as unknown as { __nextStage1Queue: unknown[] }).__nextStage1Queue.push(stage1PayloadFor("eng"));
  const form = new FormData();
  form.append("files", new Blob([new Uint8Array(fakeJpg2)], { type: "image/jpeg" }), "eng.jpg");
  const up = await app.inject({ method: "POST", url: "/api/photo-captures?mode=library", headers: { ...auth }, payload: form });
  assert.equal(up.statusCode, 201);
  const cid = up.json().capture.id;
  const c = await waitReview(cid);
  for (const m of modelCalls) assert.equal(m, CONFIGURED_MODEL);
  const items = c.result.items;
  assert.equal(items.length, 2);
  // #3 有红字母 D -> 判错入错题；#1 无红字母 -> 判对只入试卷
  const q1 = items.find((i: { number: string }) => i.number === "1");
  const q3 = items.find((i: { number: string }) => i.number === "3");
  assert.equal(q1.verdict, "correct");
  assert.equal(q1.includeInMistakes, false);
  assert.equal(q3.verdict, "wrong");
  assert.equal(q3.referenceSource, "red_letter");

  // 草稿编辑接口保存后再入库
  const putRes = await app.inject({
    method: "PUT",
    url: `/api/photo-captures/${cid}/draft`,
    headers: auth,
    payload: { title: "英语 Unit1 拍照作业", subject: "英语", result: { ...c.result, title: "英语 Unit1 拍照作业", items } },
  });
  assert.equal(putRes.statusCode, 200);

  const commitRes = await app.inject({
    method: "POST",
    url: `/api/photo-captures/${cid}/commit`,
    headers: auth,
    payload: { title: "英语 Unit1 拍照作业", subject: "英语", items },
  });
  assert.equal(commitRes.statusCode, 200, commitRes.body);
  const { paperId, questionCount, mistakeCount } = commitRes.json();
  assert.equal(questionCount, 2, "试卷模式收全部小题");
  assert.equal(mistakeCount, 1, "只同步错题进错题本");

  const papersList = (await app.inject({ method: "GET", url: "/api/papers", headers: auth })).json().papers;
  assert.ok(papersList.some((p: { id: string }) => p.id === paperId), "导入试卷模式的试卷应出现在试卷库");
  const hub = (await app.inject({ method: "GET", url: "/api/practice/hub", headers: auth })).json();
  assert.ok(hub.papers.some((p: { id: string }) => p.id === paperId), "导入试卷模式的试卷应出现在练习中心");

  // 开始整卷练习：答题过程中响应不泄露答案与原答；提交后返回 pastStudentAnswer 与 figures
  const start = await app.inject({
    method: "POST",
    url: "/api/practice/start",
    headers: auth,
    payload: { paperId, mode: "paper" },
  });
  assert.equal(start.statusCode, 200, start.body);
  const attemptId = start.json().attemptId ?? start.json().session?.attemptId;
  assert.ok(attemptId, "应返回 attemptId: " + start.body);

  const before = (await app.inject({ method: "GET", url: `/api/attempts/${attemptId}`, headers: auth })).json();
  assert.ok(before.questions[0].figures.length >= 1, "做题会话题目应带配图");

  // find question #3 from detail
  const detail = (await app.inject({ method: "GET", url: `/api/papers/${paperId}`, headers: auth })).json();
  const q3Row = detail.questions.find((q: { number: string }) => q.number === "3");
  const sub = await app.inject({
    method: "POST",
    url: `/api/attempts/${attemptId}/responses/${q3Row.id}`,
    headers: auth,
    payload: { answer: ["A"], confidence: "medium", timeMs: 30000 },
  });
  assert.equal(sub.statusCode, 200, sub.body);
  const subBody = sub.json();
  assert.equal(subBody.pastStudentAnswer, null); // #3 在样例中原答为 null（学生原答未辨认）

  // 更新数据库模拟原答可辨认的场景再验证 pastStudentAnswer 下发
  db.prepare("UPDATE questions SET student_answer = 'C' WHERE id = ?").run(q3Row.id);
  const after = (await app.inject({ method: "GET", url: `/api/attempts/${attemptId}`, headers: auth })).json();
  assert.equal(after.responses[q3Row.id].pastStudentAnswer, "C", "交卷后响应要带上纸上当时作答供对比");
});

test("端到端像素框换算：1440×1920 原图识别入库后题目与配图 bbox 均按真实宽高归一化（含 y>1000 的底部题）", async () => {
  // 构造 imageSize 可读出 1440×1920 的最小 PNG（仅签名校验 + IHDR，mock 上游不读像素内容）
  const png = Buffer.alloc(33, 0);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(13, 8);
  png.write("IHDR", 12, "ascii");
  png.writeUInt32BE(1440, 16);
  png.writeUInt32BE(1920, 20);
  png[24] = 8; png[25] = 6; // bitDepth, colorType

  const payload = {
    title: "地理试卷第3页",
    subject: "地理",
    printedTimeLimitMin: null,
    materials: [
      {
        key: "m1",
        text: "气候材料",
        numbers: ["19", "20", "21"],
        figures: [{ label: "甲", bbox: [210, 525, 465, 735] }],
      },
    ],
    items: [
      rawChoice({ number: "19", bbox: [170, 205, 850, 408], isCloze: false, aiAnswer: "A" }),
      rawChoice({ number: "20", bbox: [125, 755, 1320, 848], isCloze: false, aiAnswer: "D" }),
      rawChoice({ number: "22", bbox: [90, 1365, 1260, 1475], isCloze: false, aiAnswer: "A" }),
      rawChoice({ number: "23", bbox: [100, 1470, 1170, 1620], isCloze: false, aiAnswer: "C" }),
    ],
  };
  const cid = await uploadCapture("mistake", [payload], [{ name: "geo.png", type: "image/png", data: png }]);
  const c = await waitReview(cid);
  assert.equal(c.files[0].width, 1440);
  assert.equal(c.files[0].height, 1920);
  const byNo = new Map<string, number[]>(c.result.items.map((it: { number: string; bbox: number[] }) => [String(it.number), it.bbox]));
  assert.deepEqual(byNo.get("19"), [114, 101, 594, 213]);
  assert.deepEqual(byNo.get("20"), [83, 387, 921, 442]);
  assert.deepEqual(byNo.get("22"), [59, 705, 879, 768]);
  assert.deepEqual(byNo.get("23"), [65, 760, 817, 844]);
  assert.deepEqual(c.result.materials[0].figures[0].bbox, [146, 273, 323, 383]);
});

test("服务重启中断恢复：卡在 queued/recognizing 的任务被标为可重试 failed，已完成记录不受影响", () => {
  const now = new Date().toISOString();
  const stuckId = crypto.randomUUID();
  db.prepare(
    `INSERT INTO photo_captures (id, user_id, mode, status, activity, files_json, result_json, created_at, updated_at)
     VALUES (?, ?, 'mistake', 'recognizing', '识别中', '[]', '{}', ?, ?)`,
  ).run(stuckId, user.id, now, now);
  const changed = recoverInterruptedPhotoCaptures(db);
  assert.ok(changed >= 1);
  const row = db.prepare("SELECT status, activity, error FROM photo_captures WHERE id = ?").get(stuckId) as { status: string; activity: string | null; error: string };
  assert.equal(row.status, "failed");
  assert.equal(row.activity, null);
  assert.match(row.error, /重启/);
  // 第一次测试已提交的记录不能被误标为失败
  const committedCount = (db.prepare("SELECT COUNT(*) AS n FROM photo_captures WHERE status = 'committed'").get() as { n: number }).n;
  assert.ok(committedCount >= 2);
});

test("所有测试完成后清理临时目录与服务", async () => {
  await app.close();
  await new Promise<void>((r) => mockUpstream.close(() => r()));
  fs.rmSync(tmp, { recursive: true, force: true });
});

(async () => {
  let passed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      passed++;
      console.log(`PASS  ${name}`);
    } catch (e) {
      console.error(`FAIL  ${name}`);
      console.error(e);
      process.exitCode = 1;
      try { await app.close(); } catch { /* ignore */ }
      mockUpstream.close();
      break;
    }
  }
  if (!process.exitCode || process.exitCode === 0) {
    console.log(`\nAll ${passed} test suites passed`);
  }
  process.exit(process.exitCode ?? 0);
})();
