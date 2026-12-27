import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import multipart from "@fastify/multipart";
import { openDb } from "../server/src/db.js";
import type { AppConfig } from "../server/src/config.js";
import { createLocalUser, createSession } from "../server/src/auth.js";
import { registerImportBatchRoutes } from "../server/src/import-batch-routes.js";
import { registerPaperRoutes } from "../server/src/papers.js";
import { ParseQueue, initParseQueue } from "../server/src/parse-queue.js";
import { buildDetExamTools } from "../server/src/detexam-tools.js";
import {
  sanitizeRelPath,
  ignoredFileReason,
  heuristicRole,
  normalizeNumberKey,
  auditQuestions,
  heuristicGroupFiles,
} from "../server/src/import-utils.js";
import { canonicalizeSharedMaterials, chunkText, extractAnswerItems, extractJsonFromText, fillListGroupMaterials, mergeQuestionLists, runPaperParse, type ParsedQuestionPayload } from "../server/src/import.js";
import { assessBatch, getBatchDetail, stagingDirFor } from "../server/src/import-batches.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "detexam-import-test-"));
process.env.DETEXAM_PARSE_CONCURRENCY = "1";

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
  devProvider: null,
};
fs.mkdirSync(config.filesDir, { recursive: true });
fs.mkdirSync(config.workspaceDir, { recursive: true });

const db = openDb(tmp);
const user = createLocalUser(db, "tester", "测试用户", null, "member");
const sessionToken = createSession(db, user.id);

let activeLlm = 0;
let maxConcurrentLlm = 0;
let questionParseCalls: string[] = [];

function mkQ(number: string, stem: string, answer: unknown = null, status = "uncertain"): ParsedQuestionPayload {
  return {
    number, type: "single", stem, material: null, materialGroup: null,
    options: [{ key: "A", text: "甲" }, { key: "B", text: "乙" }, { key: "C", text: "丙" }, { key: "D", text: "丁" }],
    answer, explanation: null, knowledgePoints: [], difficulty: 3, score: 5, confidence: 0.95,
    answerStatus: status as ParsedQuestionPayload["answerStatus"], anchors: [],
  };
}

// Mock LLM behavior by sessionKey and prompt contents.
const mockAgentRun = async (
  _uid: string,
  prompt: string,
  options: { sessionKey?: string; schema?: unknown } = {},
): Promise<{ text: string; structured?: unknown }> => {
  activeLlm++;
  maxConcurrentLlm = Math.max(maxConcurrentLlm, activeLlm);
  await new Promise((r) => setTimeout(r, 15));
  activeLlm--;
  const key = options.sessionKey || "";

  if (key.startsWith("import-assess:")) {
    const marker = "输入文件清单（含相对路径与正文样本）：\n";
    const summaries = JSON.parse(prompt.slice(prompt.indexOf(marker) + marker.length)) as Array<{ fileId: string; path: string; sample: string }>;
    const mathQ = summaries.find((f) => f.path.includes("数学") && f.path.includes("试题"));
    const mathA = summaries.find((f) => f.path.includes("数学") && f.path.includes("答案"));
    const phyQ = summaries.find((f) => f.path.includes("物理") && f.path.includes("力学单元"));
    const phyA = summaries.find((f) => f.path.includes("物理") && f.path.includes("参考答案"));
    const groups: any[] = [];
    const used = new Set<string>();
    if (mathQ) {
      const files = [{ fileId: mathQ.fileId, role: "question", confidence: 0.96 }];
      if (mathA) files.push({ fileId: mathA.fileId, role: "answer", confidence: 0.95 });
      used.add(mathQ.fileId);
      if (mathA) used.add(mathA.fileId);
      groups.push({ key: "math", title: "2025届高三一模数学试卷", subject: "数学", confidence: 0.95, reason: "目录与题名对应", files });
    }
    if (phyQ) {
      const files = [{ fileId: phyQ.fileId, role: "question", confidence: 0.94 }];
      if (phyA) files.push({ fileId: phyA.fileId, role: "answer", confidence: 0.94 });
      used.add(phyQ.fileId);
      if (phyA) used.add(phyA.fileId);
      groups.push({ key: "phy", title: "物理力学单元卷", subject: "物理", confidence: 0.92, reason: "目录与题名对应", files });
    }
    const unassigned = summaries.filter((s) => !used.has(s.fileId)).map((s) => s.fileId);
    return { text: "", structured: { groups, unassignedFileIds: unassigned, warnings: [] } };
  }

  if (key.includes(":ans:")) {
    const isMath = prompt.includes("数学");
    return {
      text: "",
      structured: {
        items: isMath
          ? [
              { number: "1", section: null, answer: ["A"], explanation: "第一题解析" },
              { number: "2", section: null, answer: ["B"], explanation: "第二题解析" },
              { number: "3", section: null, answer: ["C"], explanation: null },
              { number: "99", section: null, answer: ["D"], explanation: "多出来的答案不应成为新题" },
            ]
          : [
              { number: "1", section: null, answer: ["C"], explanation: null },
              { number: "2", section: null, answer: ["D"], explanation: null },
            ],
      },
    };
  }

  if (key.includes(":match:")) {
    return { text: "", structured: { matches: [] } };
  }

  if (key.includes(":q:")) {
    questionParseCalls.push(prompt);
    const isMath = prompt.includes("数学测试题1") || prompt.includes("数学试题");
    const qs = isMath
      ? [mkQ("1", "数学测试题1 下列哪个正确"), mkQ("2", "数学测试题2 计算结果"), mkQ("3", "数学测试题3 函数性质")]
      : [mkQ("1", "物理题1 牛顿定律"), mkQ("2", "物理题2 摩擦力")];
    return { text: "", structured: { title: "Mock标题", subject: isMath ? "数学" : "物理", questions: qs } };
  }

  return { text: "{}", structured: {} };
};

const tests: Array<[string, () => unknown | Promise<unknown>]> = [];
function test(name: string, fn: () => unknown | Promise<unknown>) {
  tests.push([name, fn]);
}

test("路径清洗阻止目录穿越并兼容 Windows/中文路径", () => {
  assert.equal(sanitizeRelPath("C:\\Users\\me\\高三\\试卷.pdf", "x.pdf"), "Users/me/高三/试卷.pdf");
  assert.equal(sanitizeRelPath("../../etc/passwd.txt", "x.txt"), "etc/passwd.txt");
  assert.equal(sanitizeRelPath("/绝对/路径/a.pdf", "a.pdf"), "绝对/路径/a.pdf");
});

test("系统文件与不支持格式识别", () => {
  assert.ok(ignoredFileReason("__MACOSX/a/._b.pdf"));
  assert.ok(ignoredFileReason(".DS_Store"));
  assert.ok(ignoredFileReason("数学.zip"));
  assert.equal(ignoredFileReason("数学/a.pdf"), null);
});

test("题号归一化与角色启发式", () => {
  assert.equal(normalizeNumberKey("第 12 题"), "12");
  assert.equal(normalizeNumberKey("（01）"), "1");
  assert.equal(normalizeNumberKey("十二"), "12");
  assert.equal(heuristicRole("高三数学/参考答案.txt", "1. A 2. B 3. C 4. D"), "answer");
  assert.equal(heuristicRole("高三数学/答案解析.txt"), "explanation");
  assert.equal(heuristicRole("高三数学/教师版.txt", "1. 题干\n2. 题干"), "mixed");
});

test("长文本分块不丢尾部且重叠去重保留不同题干同题号", () => {
  const long = Array.from({ length: 400 }, (_, i) => `第${i + 1}行内容长度约二十个字符左右用于测试`).join("\n");
  const chunks = chunkText(long, 1000, 80);
  assert.ok(chunks.length > 1);
  assert.equal(chunks[chunks.length - 1].endsWith("用于测试") && chunks[chunks.length - 1].includes("第400行"), true, "最后一个分块必须包含文本末尾");

  const merged = mergeQuestionLists([
    [mkQ("1", "第一道题完整题干描述内容"), mkQ("2", "第二道题完整题干描述内容")],
    [mkQ("2", "第二道题完整题干描述内容（后续页补全）"), mkQ("3", "第三道题完整题干")],
  ]);
  assert.equal(merged.length, 3);
  assert.ok(merged[1].stem.includes("后续页补全"));

  const distinctSameNumber = mergeQuestionLists([
    [mkQ("1", "选择题第一大题第一小题完全独立题干AAAA"), mkQ("1", "阅读理解另一大题第一小题完全不同题干BBBB")],
  ]);
  assert.equal(distinctSameNumber.length, 2, "同题号但题干完全不同不能静默合并");
});

test("extractJsonFromText 与 extractAnswerItems 支持顶层数组及包裹对象", () => {
  const bare = JSON.stringify([
    { number: "1", section: "听力", answer: ["C"], explanation: null },
    { number: "2", section: "听力", answer: ["B"], explanation: null },
  ]);
  const fromBare = extractAnswerItems({ text: bare });
  assert.equal(fromBare.length, 2, "顶层 JSON 数组不能被丢弃");
  assert.deepEqual(fromBare[0].answer, ["C"]);

  const wrapped = extractAnswerItems({ text: "下面是结果：\n```json\n{\"items\":[{\"number\":\"3\",\"section\":null,\"answer\":[\"A\"],\"explanation\":null}]}\n```" });
  assert.equal(wrapped.length, 1);
  assert.equal(wrapped[0].number, "3");

  assert.equal(extractAnswerItems({ text: "", structured: JSON.parse(bare) }).length, 2);
  assert.equal(extractAnswerItems({ text: "", structured: { items: JSON.parse(bare) } }).length, 2);
  assert.equal(extractAnswerItems({ text: "", structured: bare }).length, 2);

  assert.deepEqual(extractJsonFromText('说明文字 { "a": "含}括号" } 尾部'), { a: "含}括号" });
  assert.deepEqual(extractJsonFromText(bare), JSON.parse(bare));
});

test("共享材料跨分块标签漂移与同组 null 材料补全", () => {
  const passage = "Museums, once quiet places filled with history...".repeat(30);
  // Simulate q:1 where model writes material only on first item of group as instructed by prompt.
  const list1 = [
    mkQ("36", "____36____"), mkQ("37", "____37____"), mkQ("38", "____38____"), mkQ("39", "____39____"),
  ].map((q) => ({ ...q, materialGroup: "七选五·AI与博物馆", material: null }));
  list1[0].material = passage;
  fillListGroupMaterials(list1);
  assert.equal(list1[1].material, passage, "同一列表内同组题必须先补全材料再参与跨块合并");

  const list0 = [mkQ("36", "____36____"), mkQ("37", "____37____"), mkQ("38", "____38____")].map((q) => ({
    ...q, materialGroup: "七选五", material: q.number === "36" ? passage.slice(0, 200) : null,
  }));
  const merged = mergeQuestionLists([list0, list1]);
  canonicalizeSharedMaterials(merged);
  const g36 = merged.find((q) => q.number === "36");
  assert.ok(g36?.material && g36.material.length >= 200);
  for (const n of ["37", "38", "39"]) {
    const row = merged.find((q) => q.number === n);
    assert.equal(row?.materialGroup, g36?.materialGroup, `第${n}题 materialGroup 应与同组一致`);
    assert.ok(row?.material && row.material.length > 1000, `第${n}题必须补全材料`);
  }

  // Neighbor bridge for null-material items with null materialGroup inside same-group neighbors.
  const bridge = [
    { ...mkQ("10", "____10____"), materialGroup: "完形填空", material: "完整短文材料".repeat(100) },
    { ...mkQ("11", "____11____"), materialGroup: null, material: null },
    { ...mkQ("12", "____12____"), materialGroup: "完形填空", material: null },
  ];
  canonicalizeSharedMaterials(bridge);
  assert.equal(bridge[1].materialGroup, "完形填空");
  assert.ok(bridge[1].material && bridge[1].material.startsWith("完整短文材料"));
});

test("规则兜底分组与质检报告", () => {
  const g = heuristicGroupFiles([
    { id: "q", name: "数学试卷.txt", relPath: "数学/数学试卷.txt", role: "question" },
    { id: "a", name: "数学答案.txt", relPath: "数学/数学答案.txt", role: "answer" },
  ]);
  assert.equal(g.length, 1);
  assert.equal(g[0].files.length, 2);

  const report = auditQuestions(
    [mkQ("1", "题干", ["A"], "confirmed"), mkQ("1", "另一个完全不同的题干内容超过十四字", null, "uncertain")],
    { unmatchedAnswerCount: 2 },
  );
  assert.ok(report.warnings.length >= 2);
  assert.equal(report.unmatchedAnswerCount, 2);
});

test("HTTP 上传暂存、去重、AI 分组评估、确认入队与受控解析全流程", async () => {
  const app = Fastify();
  await app.register(multipart, { limits: { fileSize: 20 * 1024 * 1024, files: 500 } });
  const queue = initParseQueue(db, config, mockAgentRun);
  registerImportBatchRoutes(app, { db, config, agents: { run: mockAgentRun } as any, parseQueue: queue });
  registerPaperRoutes(app, { db, config, agents: { getPendingQuestion: () => null } as any });

  const auth = { authorization: `Bearer ${sessionToken}` };
  // Check bearer works; fallback cookie if not.
  let res = await app.inject({ method: "POST", url: "/api/import-batches", headers: auth, payload: { mode: "preview" } });
  if (res.statusCode === 401) throw new Error("Bearer session not accepted by requireUser");
  const batchId = res.json().batch.id;

  async function uploadOne(relPath: string, content: string) {
    const boundary = "----DetExamTestBoundary";
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${encodeURIComponent(path.basename(relPath))}"\r\nContent-Type: text/plain\r\n\r\n`, "utf8"),
      Buffer.from(content, "utf8"),
      Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"),
    ]);
    return app.inject({
      method: "POST",
      url: `/api/import-batches/${batchId}/files?relPath=${encodeURIComponent(relPath)}`,
      headers: { ...auth, "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: body,
    });
  }

  assert.equal((await uploadOne("数学/2025一模数学试题.txt", "数学测试题1 内容\n数学测试题2 内容\n数学测试题3 内容")).statusCode, 200);
  await uploadOne("数学/2025一模数学答案.txt", "1. A\n2. B\n3. C\n99. D");
  await uploadOne("物理/力学单元卷.txt", "1. 物理题1\n2. 物理题2");
  await uploadOne("物理/力学参考答案.txt", "1. C\n2. D");
  await uploadOne("物理/力学参考答案-重复.txt", "1. C\n2. D"); // exact duplicate of phy answer content
  await uploadOne("__MACOSX/._垃圾.txt", "junk");
  await uploadOne("英语/多余答案.txt", "1. A\n2. B"); // answer-only unassigned

  res = await app.inject({ method: "POST", url: `/api/import-batches/${batchId}/assess`, headers: auth });
  assert.equal(res.statusCode, 200);

  // Poll batch detail until assessment finishes.
  let detail: any = null;
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 40));
    const r = await app.inject({ method: "GET", url: `/api/import-batches/${batchId}`, headers: auth });
    detail = r.json().batch;
    if (detail.status !== "assessing") break;
  }
  assert.equal(detail.status, "review");
  assert.equal(detail.pendingGroups.length, 2, "应分出数学与物理两套试卷");
  assert.equal(detail.unassignedFiles.length, 1, "英语答案无法对应应留在未分组");
  assert.equal(detail.skippedFiles.filter((f: any) => f.status === "duplicate").length, 1, "重复文件应去重");
  assert.ok(detail.skippedFiles.some((f: any) => f.name.includes("._垃圾")), "系统垃圾文件应跳过");

  // Deliberately create an invalid answer-only group via plan API to verify confirm blocks only that group.
  const mathGroup = detail.pendingGroups.find((g: any) => g.subject === "数学");
  const phyGroup = detail.pendingGroups.find((g: any) => g.subject === "物理");
  const extraAnsId = detail.unassignedFiles[0].id;
  const groupsPayload = [
    { id: mathGroup.id, title: "高一定制数学卷", subject: "数学", files: mathGroup.files.map((f: any) => ({ fileId: f.id, role: f.role })) },
    { id: phyGroup.id, title: phyGroup.title, subject: "物理", files: phyGroup.files.map((f: any) => ({ fileId: f.id, role: f.role })) },
    { title: "纯答案错误组", files: [{ fileId: extraAnsId, role: "answer" }] },
  ];
  res = await app.inject({
    method: "POST",
    url: `/api/import-batches/${batchId}/confirm`,
    headers: { ...auth, "content-type": "application/json" },
    payload: { groups: groupsPayload, mode: "all" },
  });
  assert.equal(res.statusCode, 200);
  const confirmed = res.json();
  assert.equal(confirmed.confirmedGroupIds.length, 2);
  assert.equal(confirmed.errors.length, 1, "只有答案的错误分组应被拒绝并保留待修改");

  // Start queue and wait for both papers to become ready.
  maxConcurrentLlm = 0;
  queue.start();
  for (let i = 0; i < 200; i++) {
    await new Promise((r) => setTimeout(r, 40));
    const d = await app.inject({ method: "GET", url: `/api/import-batches/${batchId}`, headers: auth });
    const b = d.json().batch;
    if (b.committedGroups.length === 2 && b.committedGroups.every((g: any) => ["ready", "failed"].includes(g.paper?.parseStatus))) break;
  }

  const after = (await app.inject({ method: "GET", url: `/api/import-batches/${batchId}`, headers: auth })).json().batch;
  assert.ok(after.committedGroups.every((g: any) => g.paper.parseStatus === "ready"), JSON.stringify(after.committedGroups.map((g: any) => g.paper.parseError)));
  assert.ok(maxConcurrentLlm === 1, `解析队列并发应受限制为 1，实测 ${maxConcurrentLlm}`);

  // Title from group preserved, not overwritten by LLM title; math paper keeps custom name.
  const mathPaperGroup = after.committedGroups.find((g: any) => g.title === "高一定制数学卷");
  assert.ok(mathPaperGroup);
  const mathPaperId = mathPaperGroup.paper.id;
  assert.equal(mathPaperGroup.paper.title, "高一定制数学卷");

  const detailPaper = (await app.inject({ method: "GET", url: `/api/papers/${mathPaperId}`, headers: auth })).json();
  assert.equal(detailPaper.questions.length, 3, "多出的 99 号答案不能生成幽灵题");
  assert.deepEqual(detailPaper.questions.map((q: any) => q.answer), [["A"], ["B"], ["C"]]);
  assert.ok(detailPaper.questions.every((q: any) => q.answerStatus === "confirmed"), "来自上传答案文件的答案应标记为 confirmed");
  assert.equal(detailPaper.questions[0].explanation, "第一题解析");
  assert.equal(detailPaper.paper.parseReport.unmatchedAnswerCount, 1, "未匹配的 99 号答案应在报告中体现");
  assert.ok(questionParseCalls.every((p) => !p.includes("1. A\n2. B\n3. C")), "题目解析 prompt 不应混入纯答案文件全文");

  const sources = (await app.inject({ method: "GET", url: `/api/papers/${mathPaperId}/sources`, headers: auth })).json().sources;
  assert.equal(sources[0].roleLabel, "题目");
  assert.equal(sources[1].roleLabel, "答案");

  // Verify re-parse with existing attempts does NOT cascade-delete responses or question IDs.
  const q1Id = detailPaper.questions[0].id;
  const now = new Date().toISOString();
  const attemptId = "attempt-keep-1";
  db.prepare("INSERT INTO attempts (id, user_id, paper_id, mode, started_at) VALUES (?, ?, ?, 'paper', ?)").run(attemptId, user.id, mathPaperId, now);
  db.prepare("INSERT INTO responses (id, attempt_id, question_id, user_id, answer_json, created_at, updated_at) VALUES (?, ?, ?, ?, '[\"A\"]', ?, ?)").run("resp-keep-1", attemptId, q1Id, user.id, now, now);

  await runPaperParse(db, config, mockAgentRun, mathPaperId);
  const respStill = db.prepare("SELECT COUNT(*) AS n FROM responses WHERE id = 'resp-keep-1'").get() as { n: number };
  assert.equal(respStill.n, 1, "有做题记录的试卷重新解析后作答记录不能被级联删除");
  const q1After = db.prepare("SELECT id FROM questions WHERE paper_id = ? ORDER BY sort_order LIMIT 1").get(mathPaperId) as { id: string };
  assert.equal(q1After.id, q1Id, "原有题目 ID 应原地保留");

  // Agent tools registered and working on batch.
  const tools = buildDetExamTools({ db, config, userId: user.id, agents: null });
  for (const name of ["list_import_batches", "get_import_batch", "assess_import_batch", "update_import_plan", "confirm_import_batch", "retry_import_batch"]) {
    assert.ok(tools.find((t) => t.name === name), `缺少工具 ${name}`);
  }
  const getTool = tools.find((t) => t.name === "get_import_batch")!;
  const toolOut = (await getTool.handler({ batchId })) as any;
  assert.equal(toolOut.committedGroups.length, 2);

  // Deleting batch record removes staging files, never created paper files.
  await app.inject({ method: "DELETE", url: `/api/import-batches/${batchId}`, headers: auth });
  assert.equal(fs.existsSync(stagingDirFor(config, batchId)), false, "批次暂存目录应被清理");
  assert.ok(fs.existsSync(path.join(config.filesDir, mathPaperId)), "已生成试卷目录不能受影响");

  queue.stop();
  await app.close();
});

test("服务重启遗留 running 任务会被恢复为 queued 并继续完成", async () => {
  const paperId = "restart-paper-1";
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO papers (id, user_id, title, status, parse_status, created_at, updated_at)
     VALUES (?, ?, '重启恢复卷', 'draft', 'parsing', ?, ?)`,
  ).run(paperId, user.id, now, now);
  db.prepare(
    `INSERT INTO files (id, user_id, paper_id, kind, name, mime, sha256, bytes, created_at, role)
     VALUES ('restart-file-1', ?, ?, 'source:source0.txt', '重启物理题.txt', 'text/plain', 'abc', 10, ?, 'question')`,
  ).run(user.id, paperId, now);
  fs.mkdirSync(path.join(config.filesDir, paperId), { recursive: true });
  fs.writeFileSync(path.join(config.filesDir, paperId, "source0.txt"), "物理题1 测试内容", "utf8");
  db.prepare(
    `INSERT INTO import_jobs (id, user_id, paper_id, status, stage, attempts, created_at, updated_at)
     VALUES ('job-stuck-1', ?, ?, 'running', 'parsing', 1, ?, ?)`,
  ).run(user.id, paperId, now, now);

  const q2 = new ParseQueue(db, config, mockAgentRun);
  q2.start();
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 30));
    const p = db.prepare("SELECT parse_status FROM papers WHERE id = ?").get(paperId) as { parse_status: string };
    if (p.parse_status === "ready") break;
  }
  assert.equal((db.prepare("SELECT parse_status FROM papers WHERE id = ?").get(paperId) as any).parse_status, "ready");
  q2.stop();
});


test("AI 分组模型不可用时自动回退规则预分组且不阻塞导入", async () => {
  const failingRun = async () => { throw new Error("模拟模型未配置"); };
  const batch = (await import("../server/src/import-batches.js")).createImportBatch(db, user.id, { mode: "preview" });
  const { saveUploadedFileToBatch } = await import("../server/src/import-batches.js");
  const fakePart = (name: string, content: string) => ({
    filename: name,
    mimetype: "text/plain",
    file: (async function* () { yield Buffer.from(content, "utf8"); })() as any,
  });
  await saveUploadedFileToBatch(db, config, batch, fakePart("试题.txt", "1. 题甲\n2. 题乙\n3. 题丙"), "语文/文言专题试题.txt");
  await saveUploadedFileToBatch(db, config, batch, fakePart("答案.txt", "1. A\n2. B\n3. C"), "语文/文言专题答案.txt");
  const q = new ParseQueue(db, config, mockAgentRun);
  const detail: any = await assessBatch(db, config, failingRun, q, batch.id);
  assert.equal(detail.status, "review");
  assert.ok(detail.assessError, "应返回规则回退提示");
  assert.ok(detail.pendingGroups.length >= 1, "回退分组应产出可确认的试卷组");
  const allFiles = detail.pendingGroups.flatMap((g: any) => g.files);
  assert.equal(allFiles.length, 2);
});

test("AI 分组输出为 Markdown 围栏 JSON / 纯文本时仍能容错解析并恢复", async () => {
  const { createImportBatch, saveUploadedFileToBatch } = await import("../server/src/import-batches.js");
  const batch = createImportBatch(db, user.id, { mode: "preview" });
  const fakePart = (name: string, content: string) => ({
    filename: name,
    mimetype: "text/plain",
    file: (async function* () { yield Buffer.from(content, "utf8"); })() as any,
  });
  await saveUploadedFileToBatch(db, config, batch, fakePart("物理试题.txt", "1. 题一\n2. 题二"), "高二物理/物理试题.txt");
  await saveUploadedFileToBatch(db, config, batch, fakePart("物理答案.txt", "1. A\n2. B"), "高二物理/物理答案.txt");
  const rows = db.prepare("SELECT id, name FROM import_files WHERE batch_id = ?").all(batch.id) as Array<{ id: string; name: string }>;
  const qId = rows.find((r) => r.name.includes("试题"))!.id;
  const aId = rows.find((r) => r.name.includes("答案"))!.id;

  let calls = 0;
  const fencedRun = async () => {
    calls++;
    // Model ignores outputSchema and returns Markdown fenced JSON with plain fileId strings in files.
    return {
      text: "```json\n" + JSON.stringify({
        groups: [{ key: "p1", title: "高二物理测试卷", subject: "物理", confidence: 0.94, reason: "目录对应", files: [qId, aId] }],
        unassignedFileIds: [],
        warnings: [],
      }) + "\n```",
    };
  };
  const q = new ParseQueue(db, config, mockAgentRun);
  const detail: any = await assessBatch(db, config, fencedRun, q, batch.id);
  assert.equal(detail.status, "review");
  assert.equal(detail.assessError, null, `围栏 JSON 容错解析成功不应报错：${detail.assessError}`);
  assert.equal(calls, 1, "首次解析成功不应触发额外重试");
  assert.equal(detail.pendingGroups.length, 1);
  assert.equal(detail.pendingGroups[0].title, "高二物理测试卷");
  assert.equal(detail.pendingGroups[0].files.length, 2);
});

test("AI 分组首次格式异常自动格式修复重试成功，且不继承旧会话", async () => {
  const { createImportBatch, saveUploadedFileToBatch } = await import("../server/src/import-batches.js");
  const batch = createImportBatch(db, user.id, { mode: "preview" });
  const fakePart = (name: string, content: string) => ({
    filename: name,
    mimetype: "text/plain",
    file: (async function* () { yield Buffer.from(content, "utf8"); })() as any,
  });
  await saveUploadedFileToBatch(db, config, batch, fakePart("英语试题.txt", "1. Choose A"), "高三英语/英语试题.txt");
  const rows = db.prepare("SELECT id FROM import_files WHERE batch_id = ?").all(batch.id) as Array<{ id: string }>;
  const seenKeys: string[] = [];
  const retryOkRun = async (_uid: string, prompt: string, opts: any = {}) => {
    seenKeys.push(String(opts.sessionKey || ""));
    if (seenKeys.length === 1) {
      assert.ok(prompt.includes("正确输出示例"), "加强后的提示词应包含格式示例");
      return { text: "我觉得应该分一组，但是没有给你 JSON。" };
    }
    assert.ok(prompt.includes("上一次输出未通过结构校验"), "自动重试应携带具体格式错误反馈");
    return {
      text: "",
      structured: {
        groups: [{ key: "e1", title: "高三英语试卷", subject: "英语", confidence: 0.9, reason: "文件名匹配", files: [{ fileId: rows[0].id, role: "question", confidence: 0.9 }] }],
        unassignedFileIds: [],
        warnings: [],
      },
    };
  };
  const q = new ParseQueue(db, config, mockAgentRun);
  const detail: any = await assessBatch(db, config, retryOkRun as any, q, batch.id);
  assert.equal(seenKeys.length, 2, "首次结构无效应自动触发一次格式修复重试");
  assert.notEqual(seenKeys[0], seenKeys[1], "重试必须使用不同的 sessionKey");
  assert.equal(detail.assessError, null);
  assert.equal(detail.pendingGroups[0].title, "高三英语试卷");
});

test("AI 分组连续两次结构无效时保留完整错误与模型原始输出供复制诊断", async () => {
  const { createImportBatch, saveUploadedFileToBatch } = await import("../server/src/import-batches.js");
  const batch = createImportBatch(db, user.id, { mode: "preview" });
  const fakePart = (name: string, content: string) => ({
    filename: name,
    mimetype: "text/plain",
    file: (async function* () { yield Buffer.from(content, "utf8"); })() as any,
  });
  await saveUploadedFileToBatch(db, config, batch, fakePart("生物试题.txt", "1. 细胞结构"), "生物/生物试题.txt");
  const longBadOutput = "这不是 JSON，只是模型的一段话。" + "补充解释内容用来验证不会被 120 字截断。".repeat(25);
  let calls = 0;
  const badRun = async () => {
    calls++;
    return { text: longBadOutput, finishReason: "stop" };
  };
  const q = new ParseQueue(db, config, mockAgentRun);
  const detail: any = await assessBatch(db, config, badRun as any, q, batch.id);
  assert.equal(calls, 2, "两次尝试都应执行");
  assert.ok(detail.assessError, "连续失败应写入 assessError");
  assert.ok(detail.assessError.includes(longBadOutput), "完整错误详情必须包含完整原始模型输出（不被 120 字截断）");
  assert.ok(detail.assessError.includes(batch.id) && detail.assessError.includes("finishReason"), "完整详情应包含批次 ID 与 finishReason");
  assert.ok(detail.pendingGroups.length >= 1, "回退预分组依然可用");
});

test("前端显式合并与独立模式分组构造", async () => {
  const { buildDirectGroups, isClientNoise } = await import("../web/src/upload-helpers.js");
  const files = [
    { id: "1", name: "试题.pdf", role: "question", status: "ready", excluded: false },
    { id: "2", name: "答案.pdf", role: "answer", status: "ready", excluded: false },
    { id: "3", name: "dup.pdf", role: "question", status: "ready", excluded: true },
  ];
  const merged = buildDirectGroups("merge", files);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].files.length, 2);
  const sep = buildDirectGroups("separate", files);
  assert.equal(sep.length, 2);
  assert.ok(sep.every((g) => g.files[0].role === "question"));
  assert.equal(isClientNoise("__MACOSX/._a.pdf"), true);
  assert.equal(isClientNoise("高三/数学.pdf"), false);
});

test("答案文件返回裸数组时答案仍标为 confirmed 并清理存疑说明", async () => {
  const pid = "bare-array-ans-paper";
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO papers (id, user_id, title, subject, status, source_name, source_mime, parse_status, created_at, updated_at)
     VALUES (?, ?, '裸数组答案卷', '英语', 'draft', 'q.txt、a.txt', 'text/plain', 'queued', ?, ?)`,
  ).run(pid, user.id, now, now);
  fs.mkdirSync(path.join(config.filesDir, pid), { recursive: true });
  fs.writeFileSync(path.join(config.filesDir, pid, "source0.txt"), "1. Q1\n2. Q2\n3. Q3");
  fs.writeFileSync(path.join(config.filesDir, pid, "source1.txt"), "1.C\n2.B\n3.A");
  db.prepare("INSERT INTO files (id, user_id, paper_id, kind, name, mime, sha256, bytes, created_at, role) VALUES ('ba-f0', ?, ?, 'source:source0.txt', '试卷.txt', 'text/plain', 's1', 20, ?, 'question')").run(user.id, pid, now);
  db.prepare("INSERT INTO files (id, user_id, paper_id, kind, name, mime, sha256, bytes, created_at, role) VALUES ('ba-f1', ?, ?, 'source:source1.txt', '纯答案版.txt', 'text/plain', 's2', 20, ?, 'answer')").run(user.id, pid, now);

  const bareArrayRun = async (_uid: string, _prompt: string, opts: { sessionKey?: string } = {}): Promise<any> => {
    const key = opts.sessionKey || "";
    if (key.includes(":ans:")) {
      // Reproduce real model output: bare top-level JSON array, no structured.output event.
      return {
        text: JSON.stringify([
          { number: "1", section: "听力", answer: ["C"], explanation: null },
          { number: "2", section: "阅读", answer: ["B"], explanation: null },
          { number: "3", section: "阅读", answer: ["A"], explanation: null },
        ]),
        sessionId: "s",
        runId: "r",
        finishReason: "stop",
      };
    }
    if (key.includes(":q:")) {
      return {
        text: JSON.stringify({
          title: "裸数组答案卷",
          subject: "英语",
          questions: [
            { number: "1", type: "single", stem: "听力第1题题干完整文本", options: ["A. 甲", "B. 乙", "C. 丙"], answer: null, answerStatus: "uncertain", explanation: "听力题，需结合录音内容作答。", confidence: 0.4 },
            { number: "2", type: "single", stem: "阅读第2题题干完整文本", options: ["A. 甲", "B. 乙"], answer: ["C"], answerStatus: "ai-derived", explanation: "AI 猜测为 C", confidence: 0.5 },
            { number: "3", type: "single", stem: "阅读第3题题干完整文本", options: ["A. 甲", "B. 乙"], answer: ["A"], answerStatus: "confirmed", explanation: "卷内自带解析保留", confidence: 0.9 },
          ],
        }),
        sessionId: "s",
        runId: "r",
        finishReason: "stop",
      };
    }
    return { text: "{}", sessionId: "s", runId: "r" };
  };

  await runPaperParse(db, config, bareArrayRun as any, pid);
  const p = db.prepare("SELECT parse_status, parse_error, parse_report_json FROM papers WHERE id = ?").get(pid) as any;
  assert.equal(p.parse_status, "ready", `解析应成功: ${p.parse_error}`);
  const qs = db.prepare("SELECT number, answer_json, answer_status, explanation FROM questions WHERE paper_id = ? ORDER BY sort_order").all(pid) as any[];
  assert.deepEqual(qs.map((q) => [q.number, q.answer_status, JSON.parse(q.answer_json)]), [
    ["1", "confirmed", ["C"]],
    ["2", "confirmed", ["B"]],
    ["3", "confirmed", ["A"]],
  ]);
  assert.equal(qs[0].explanation, "听力题，需结合录音内容作答。", "简短听力提示可保留");
  assert.equal(qs[2].explanation, "卷内自带解析保留", "已确认题目不被纯答案文件覆盖");
});

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL  ${name}`);
    console.error(err);
  }
}
db.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} test(s) failed` : `\nAll ${tests.length} test suites passed`);
process.exit(failed ? 1 : 0);
