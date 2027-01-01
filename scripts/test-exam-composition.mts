import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "../server/src/db.js";
import type { AppConfig } from "../server/src/config.js";
import { createLocalUser } from "../server/src/auth.js";
import {
  applyCompositionBudgets,
  compositionSpec,
  compositionVerdictFromScore,
  examCompositionKind,
} from "../server/src/composition.js";
import { runPaperParse, type AgentRunFn } from "../server/src/import.js";
import { normalizeTimePlan } from "../server/src/time-plan.js";
import {
  createOrResumeAttempt,
  getAttemptSession,
  gradeQuestion,
  submitAttempt,
} from "../server/src/practice-service.js";

const tests: Array<[string, () => unknown | Promise<unknown>]> = [];
function test(name: string, fn: () => unknown | Promise<unknown>) {
  tests.push([name, fn]);
}

// ---------- 1. 识别与标准 ----------
test("考场作文识别：真作文 vs 普通简答题", () => {
  assert.equal(examCompositionKind({ type: "essay", stem: "阅读下面的材料，根据要求写作。（60分）", score: 60 }, "语文"), "chinese");
  assert.equal(examCompositionKind({ type: "essay", stem: "根据要求写作，不少于800字", score: 50 }, "语文"), "chinese");
  assert.equal(examCompositionKind({ type: "essay", stem: "把文中画横线的句子翻译成现代汉语。", score: 4 }, "语文"), null);
  assert.equal(examCompositionKind({ type: "essay", stem: "结合文本，分析人物表现及其根源。", score: 6 }, "语文"), null);
  assert.equal(examCompositionKind({ type: "fill", stem: "阅读下面的材料，根据要求写作。", score: 60 }, "语文"), null);
  assert.equal(
    examCompositionKind({ type: "essay", stem: "你校英文报 Opinion 栏目正在征稿，请写一篇短文，词数 80 左右。", score: 15 }, "英语"),
    "english_practical",
  );
  assert.equal(
    examCompositionKind({ type: "essay", stem: "阅读下面材料，根据其内容和所给段落开头语续写两段，词数150左右。", score: 25 }, "英语"),
    "english_continuation",
  );
  assert.equal(examCompositionKind({ type: "essay", stem: "用适当的词填空，每空一词。", score: 10 }, "英语"), null);

  const cn = compositionSpec("chinese", { type: "essay", score: 60 });
  assert.equal(cn.maxScore, 60);
  assert.equal(cn.targetWordCount, 800);
  assert.equal(cn.wordUnit, "字");
  assert.equal(cn.targetTimeSec, 50 * 60);

  const practical = compositionSpec("english_practical", { type: "essay", score: 15 });
  assert.equal(practical.targetWordCount, 80);
  assert.equal(practical.wordUnit, "词");
  assert.equal(practical.targetTimeSec, 15 * 60);

  const cont = compositionSpec("english_continuation", { type: "essay", score: 25 });
  assert.equal(cont.targetWordCount, 150);
  assert.equal(cont.targetTimeSec, 30 * 60);
});

// ---------- 2. 时长预算：对齐高考作文时长且严格守恒 ----------
test("作文时间预算：语文作文约 50 分钟、英语应用文 15 + 续写 30，整卷总和严格守恒", () => {
  const chineseQs = [
    ...Array.from({ length: 15 }, (_, i) => ({ type: "single", stem: `选择题 ${i}`, score: 4 })),
    { type: "essay", stem: "阅读下面的材料，根据要求写作。不少于800字", score: 60 },
  ];
  for (const totalMin of [90, 120, 150]) {
    const times = applyCompositionBudgets(chineseQs, chineseQs.map(() => 100), totalMin * 60, "语文");
    assert.equal(times.reduce((a, b) => a + b, 0), totalMin * 60, `语文 ${totalMin} 分钟总和必须守恒`);
    assert.equal(times[15], 50 * 60, "语文 60 分大作文应为 50 分钟");
    assert.ok(times.slice(0, 15).every((t) => t >= 15));
  }

  const englishQs = [
    { type: "essay", stem: "你校英文报征稿，写一篇不少于80词的应用文", score: 15 },
    { type: "essay", stem: "阅读下面材料，根据其内容和所给段落开头语续写两段，不少于150词", score: 25 },
    ...Array.from({ length: 20 }, (_, i) => ({ type: "single", stem: `阅读题 ${i}`, score: 2.5 })),
  ];
  const times = applyCompositionBudgets(englishQs, englishQs.map(() => 100), 120 * 60, "英语");
  assert.equal(times.reduce((a, b) => a + b, 0), 120 * 60);
  assert.equal(times[0], 15 * 60, "英语应用文应为 15 分钟");
  assert.equal(times[1], 30 * 60, "读后续写应为 30 分钟");

  // 无作文的卷子不受影响
  const mathQs = Array.from({ length: 10 }, (_, i) => ({ type: "essay", stem: `解答题 ${i}`, score: 12 }));
  const mathBase = normalizeTimePlan(mathQs.map(() => 1), 120 * 60);
  const mathTimes = applyCompositionBudgets(mathQs, mathBase, 120 * 60, "数学");
  assert.equal(mathTimes.reduce((a, b) => a + b, 0), 120 * 60);
  assert.deepEqual(mathTimes, mathBase, "非作文题的分配结果保持原样");
});

test("作文得分 → 三档判定（用于统计/错题过滤）", () => {
  assert.deepEqual(compositionVerdictFromScore(48, 60), { isCorrect: 1, verdict: "correct" });
  assert.deepEqual(compositionVerdictFromScore(40, 60), { isCorrect: 0, verdict: "partial" });
  assert.deepEqual(compositionVerdictFromScore(20, 60), { isCorrect: 0, verdict: "wrong" });
  assert.deepEqual(compositionVerdictFromScore(11, 15), { isCorrect: 1, verdict: "correct" });
});

// ---------- 3. 导入解析：考场作文获得正确时长 ----------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "detexam-composition-test-"));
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
const db = openDb(tmp);
const user = createLocalUser(db, "comp", "考场作文测试", null, "member");

let lastTimePrompt = "";

const mockAgentRun: AgentRunFn = async (_uid, prompt, options) => {
  const key = options?.sessionKey ?? "";
  if (key.endsWith(":timeplan")) {
    lastTimePrompt = prompt;
    // Return deliberately skewed times (essay 1200s) — the backend must still give it 50 minutes.
    return {
      text: "",
      structured: {
        examDurationMin: 150,
        items: Array.from({ length: 16 }, (_, i) => ({ index: i, suggestedTimeSec: i === 15 ? 1200 : 300 })),
      },
    };
  }
  if (key.includes(":q:")) {
    const questions = [
      ...Array.from({ length: 15 }, (_, i) => ({
        number: String(i + 1),
        type: "single",
        stem: `第${i + 1}题 阅读理解选择题`,
        material: null,
        materialGroup: null,
        options: [{ key: "A", text: "甲" }, { key: "B", text: "乙" }],
        answer: ["A"],
        explanation: "解析",
        knowledgePoints: [],
        difficulty: 2,
        score: 4,
        suggestedTimeSec: 60,
        confidence: 0.95,
        answerStatus: "confirmed",
        anchors: [],
      })),
      {
        number: "22",
        type: "essay",
        stem: "阅读下面的材料，根据要求写作。（60分）",
        material: "阅读下面的材料，根据要求写作。不少于800字。",
        materialGroup: null,
        options: [],
        answer: null,
        explanation: null,
        knowledgePoints: [],
        difficulty: 5,
        score: 60,
        suggestedTimeSec: 1200,
        confidence: 0.9,
        answerStatus: "confirmed",
        anchors: [],
      },
    ];
    return { text: "", structured: { title: "2026年高考语文模拟卷", subject: "语文", examDurationMin: 150, questions } };
  }
  return { text: "{}", structured: {} };
};

test("解析高考语文卷：考场作文标注 role 且分配 50 分钟，全卷总和 = 150 分钟", async () => {
  const paperId = crypto.randomUUID();
  const now = new Date().toISOString();
  const dir = path.join(config.filesDir, paperId);
  fs.mkdirSync(dir, { recursive: true });
  const content = "2026年高考语文模拟卷\n考试时间：150分钟\n1. 阅读选择题（4分）……\n22. 阅读下面的材料，根据要求写作。（60分）不少于800字。";
  fs.writeFileSync(path.join(dir, "source0.txt"), content, "utf8");
  db.prepare(
    `INSERT INTO papers (id, user_id, title, status, parse_status, source_name, source_mime, created_at, updated_at)
     VALUES (?, ?, ?, 'draft', 'uploaded', 'source.txt', 'text/plain', ?, ?)`,
  ).run(paperId, user.id, "2026年高考语文模拟卷", now, now);
  db.prepare(
    `INSERT INTO files (id, user_id, paper_id, kind, name, mime, sha256, bytes, created_at, role)
     VALUES (?, ?, ?, 'source:source0.txt', 'source.txt', 'text/plain', ?, ?, ?, 'question')`,
  ).run(crypto.randomUUID(), user.id, paperId, crypto.randomBytes(8).toString("hex"), Buffer.byteLength(content), now);

  await runPaperParse(db, config, mockAgentRun, paperId);
  const paper = db.prepare("SELECT exam_duration_min FROM papers WHERE id = ?").get(paperId) as { exam_duration_min: number };
  assert.equal(paper.exam_duration_min, 150);
  const rows = db.prepare("SELECT id, type, score, suggested_time_sec FROM questions WHERE paper_id = ? ORDER BY sort_order").all(paperId) as Array<{
    id: string; type: string; score: number; suggested_time_sec: number;
  }>;
  assert.equal(rows.length, 16);
  const essay = rows.find((r) => r.type === "essay")!;
  assert.equal(essay.score, 60);
  assert.equal(essay.suggested_time_sec, 50 * 60, "语文高考大作文应分到 50 分钟");
  assert.equal(rows.reduce((s, r) => s + r.suggested_time_sec, 0), 150 * 60);
  assert.ok(lastTimePrompt.includes("考场作文"), "时间规划提示词应标明考场作文");
  assert.ok(lastTimePrompt.includes("50"), "时间规划提示词应包含作文参考时长");
});

// ---------- 4. 整卷考试：作文按满分给分、卷面总分、未作答不排错题/复习 ----------
test("整卷考试作文判分：按满分给分、计入卷面总分、空作文不排复习/错题、人工改分生效", async () => {
  const paperId = crypto.randomUUID();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO papers (id, user_id, title, subject, status, parse_status, exam_duration_min, exam_duration_source, created_at, updated_at)
     VALUES (?, ?, ?, '语文', 'published', 'ready', 150, 'printed', ?, ?)`,
  ).run(paperId, user.id, "语文考场作文测试卷", now, now);
  const mk = (i: number, over: Record<string, unknown> = {}) => {
    const id = `${paperId}-q${i}`;
    const type = (over.type as string) ?? "single";
    const score = (over.score as number) ?? (type === "single" ? 4 : 60);
    db.prepare(
      `INSERT INTO questions (id, paper_id, user_id, sort_order, number, type, stem, material, options_json, answer_json, explanation, knowledge_points_json, difficulty, score, suggested_time_sec, confidence, answer_status, anchors_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id, paperId, user.id, i, String(i + 1),
      type, over.stem ?? `选择题 ${i + 1}`, null,
      JSON.stringify(type === "single" ? [{ key: "A", text: "甲" }, { key: "B", text: "乙" }] : []),
      JSON.stringify(over.answer ?? (type === "single" ? ["A"] : null)),
      "解析", "[]", 2, score, over.time ?? 60, 0.9, "confirmed", "[]", now, now,
    );
    return id;
  };
  const q1 = mk(0);
  const q2 = mk(1);
  const essayId = mk(2, {
    type: "essay",
    stem: "阅读下面的材料，根据要求写作。（60分）",
    material: "阅读下面的材料，根据要求写作。不少于800字。",
    score: 60,
    time: 3000,
  });

  const started = createOrResumeAttempt(db, user.id, { paperId, examMode: true, forceNew: true });
  assert.equal(started.status, 200);
  const attemptId = (started.session as { attemptId: string }).attemptId;
  const session0 = getAttemptSession(db, user.id, attemptId)!;
  const essayQ = (session0.questions as Array<Record<string, unknown>>).find((q) => q.id === essayId)!;
  assert.ok(essayQ.composition, "会话应返回作文标准信息");
  assert.equal((essayQ.composition as { maxScore: number }).maxScore, 60);
  assert.equal((essayQ.composition as { targetWordCount: number }).targetWordCount, 800);

  // Save answered drafts: q1 correct, q2 wrong, composition text.
  const { submitResponse } = await import("../server/src/practice-service.js");
  // unfinished exam -> saves draft
  await submitResponse({ db }, user.id, attemptId, q1, { answer: ["A"] });
  await submitResponse({ db }, user.id, attemptId, q2, { answer: ["B"] });
  const essayText = "我在答题纸上写了八百字作文。".repeat(50);
  await submitResponse({ db }, user.id, attemptId, essayId, { answer: essayText });

  // Submit exam; stub agents to score the composition 48/60.
  const fakeAgents = {
    run: async (_uid: string, _prompt: string, options?: { schema?: unknown }) => {
      assert.ok(options?.schema, "应传入作文评分 schema");
      return { text: "", structured: { score: 48, band: "二类上", feedback: "切题，结构完整，语言略平。" } };
    },
  } as never;

  const submitted = await submitAttempt({ db, agents: fakeAgents }, user.id, attemptId);
  assert.equal(submitted.status, 200);
  // wait for background grading pool
  for (let i = 0; i < 100; i += 1) {
    const s = getAttemptSession(db, user.id, attemptId)!;
    const resp = s.responses as Record<string, { gradedBy?: string }>;
    if (resp[essayId]?.gradedBy !== "pending") break;
    await new Promise((r) => setTimeout(r, 30));
  }
  const session = getAttemptSession(db, user.id, attemptId)!;
  const responses = session.responses as Record<string, Record<string, unknown>>;
  assert.equal(responses[essayId].gradedBy, "ai");
  assert.equal(responses[essayId].scoreEarned, 48);
  assert.equal(responses[essayId].scoreMax, 60);
  assert.equal(responses[essayId].isCorrect, 1, "48/60 (80%) 记为正确档");
  assert.ok(String(responses[essayId].aiFeedback).includes("二类上"));
  assert.deepEqual(session.scoreTotals, { max: 68, earned: 4 + 0 + 48 }, "卷面总分 = 客观题得分 + 作文得分");
  // composition kept out of mistake entries and review schedule
  const mistakes = db.prepare("SELECT COUNT(*) AS n FROM mistake_entries WHERE question_id = ?").get(essayId) as { n: number };
  assert.equal(mistakes.n, 0, "考场作文不应进入错题重做队列");
  const review = db.prepare("SELECT COUNT(*) AS n FROM review_state WHERE question_id = ?").get(essayId) as { n: number };
  assert.equal(review.n, 0, "考场作文不应排入间隔复习");

  // Manual score override on the composition -> updates score and total.
  const override = await gradeQuestion({ db }, user.id, attemptId, essayId, { answer: essayText, selfGrade: "self", compositionScore: 51, forceGrade: true });
  assert.equal(override.status, 200);
  assert.equal(override.body.scoreEarned, 51);
  const session2 = getAttemptSession(db, user.id, attemptId)!;
  assert.deepEqual(session2.scoreTotals, { max: 68, earned: 4 + 0 + 51 }, "人工改分后卷面总分同步更新");
});

test("未作答的考场作文记 0 分（计入卷面满分），不触发复习与错题", async () => {
  const paperId = crypto.randomUUID();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO papers (id, user_id, title, subject, status, parse_status, created_at, updated_at)
     VALUES (?, ?, ?, '英语', 'published', 'ready', ?, ?)`,
  ).run(paperId, user.id, "英语作文空白测试卷", now, now);
  const mkQ = (i: number, type: string, stem: string, score: number) => {
    db.prepare(
      `INSERT INTO questions (id, paper_id, user_id, sort_order, number, type, stem, material, options_json, answer_json, knowledge_points_json, difficulty, score, suggested_time_sec, confidence, answer_status, anchors_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, '[]', 2, ?, 60, 0.9, 'confirmed', '[]', ?, ?)`,
    ).run(
      `${paperId}-q${i}`, paperId, user.id, i, String(i + 1), type, stem,
      JSON.stringify(type === "single" ? [{ key: "A", text: "甲" }] : []),
      JSON.stringify(type === "single" ? ["A"] : null),
      score, now, now,
    );
  };
  mkQ(0, "single", "阅读选择题", 2.5);
  mkQ(1, "essay", "你校英文报征稿，请写一篇不少于80词的短文。", 15);
  const started = createOrResumeAttempt(db, user.id, { paperId, examMode: true, forceNew: true });
  const attemptId = (started.session as { attemptId: string }).attemptId;
  const essayId = `${paperId}-q1`;
  const submitted = await submitAttempt({ db }, user.id, attemptId);
  assert.equal(submitted.status, 200);
  const session = getAttemptSession(db, user.id, attemptId)!;
  const resp = (session.responses as Record<string, Record<string, unknown>>)[essayId];
  assert.equal(resp.scoreEarned, 0);
  assert.equal(resp.scoreMax, 15);
  assert.deepEqual(session.scoreTotals, { max: 17.5, earned: 0 });
  const mistakes = db.prepare("SELECT COUNT(*) AS n FROM mistake_entries WHERE question_id = ?").get(essayId) as { n: number };
  assert.equal(mistakes.n, 0);
  const review = db.prepare("SELECT COUNT(*) AS n FROM review_state WHERE question_id = ?").get(essayId) as { n: number };
  assert.equal(review.n, 0);
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`  ok  ${name}`);
    } catch (err) {
      failed += 1;
      console.error(`  FAIL ${name}`);
      console.error(err);
    }
  }
  db.close?.();
  if (failed) {
    console.error(`${failed} composition exam test(s) failed`);
    process.exit(1);
  }
  console.log(`All ${tests.length} composition exam tests passed.`);
})();
