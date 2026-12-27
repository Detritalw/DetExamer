import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { openDb } from "../server/src/db.js";
import type { AppConfig } from "../server/src/config.js";
import { createLocalUser, createSession } from "../server/src/auth.js";
import { registerPaperRoutes } from "../server/src/papers.js";
import {
  runPaperParse,
  type AgentRunFn,
  type ParsedQuestionPayload,
} from "../server/src/import.js";
import { buildDetExamTools } from "../server/src/detexam-tools.js";
import { createOrResumeAttempt, getAttemptSession } from "../server/src/practice-service.js";
import {
  detectExamDurationFromText,
  gaokaoStandardDuration,
  heuristicQuestionWeights,
  normalizeTimePlan,
} from "../server/src/time-plan.js";

const tests: Array<[string, () => unknown | Promise<unknown>]> = [];
function test(name: string, fn: () => unknown | Promise<unknown>) {
  tests.push([name, fn]);
}

test("normalizeTimePlan 严格保证总和等于考试时长且每题大于 0", () => {
  for (const totalMin of [15, 75, 90, 120, 150, 180]) {
    for (const n of [1, 5, 22, 23, 31, 45, 100]) {
      const weights = Array.from({ length: n }, (_, i) => ((i * 17) % 11) + 0.05);
      const out = normalizeTimePlan(weights, totalMin * 60);
      assert.equal(out.length, n);
      assert.equal(out.reduce((a, b) => a + b, 0), totalMin * 60, `${totalMin}min/${n}题总和必须严格相等`);
      assert.ok(out.every((x) => x >= 1), "每题至少 1 秒");
    }
  }
});

test("卷面考试时长与高考各科标准时长识别", () => {
  assert.equal(detectExamDurationFromText("2026年高考模拟\n注意事项：考试时间：120分钟，满分150分。\n1. 单选"), 120);
  assert.equal(detectExamDurationFromText("某试卷 考试用时150分钟\n" + "正文".repeat(10000)), 150);
  assert.equal(detectExamDurationFromText("1. 小说里人物坐了120分钟火车"), null, "不应把正文里的分钟当考试时长");
  assert.equal(gaokaoStandardDuration("语文"), 150);
  assert.equal(gaokaoStandardDuration("数学"), 120);
  assert.equal(gaokaoStandardDuration("英语"), 120);
  for (const s of ["物理", "历史", "化学", "生物", "生物学", "思想政治", "政治", "地理"]) {
    assert.equal(gaokaoStandardDuration(s), 75, `${s} 高考标准应为 75 分钟`);
  }
  assert.equal(gaokaoStandardDuration("信息技术"), null);
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "detexam-time-plan-test-"));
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
const user = createLocalUser(db, "planner", "时间规划测试", null, "member");
const token = createSession(db, user.id);
const auth = { authorization: `Bearer ${token}` };

let timePlanCallCount = 0;
let lastTimePlanPrompt = "";
let failTimePlan = false;

const mockAgentRun: AgentRunFn = async (_uid, prompt, options) => {
  const key = options.sessionKey ?? "";
  if (key.endsWith(":timeplan")) {
    timePlanCallCount += 1;
    lastTimePlanPrompt = prompt;
    if (failTimePlan) throw new Error("模拟时间规划服务超时");
    // Deliberately return an off-by-far sum and wrong ordering to verify backend strict normalization.
    return {
      text: "",
      structured: {
        examDurationMin: 999,
        items: [
          { index: 0, suggestedTimeSec: 120 },
          { index: 1, suggestedTimeSec: 120 },
          { index: 2, suggestedTimeSec: 120 },
          { index: 4, suggestedTimeSec: 1200 },
        ],
      },
    };
  }
  if (key.includes(":q:")) {
    const isEssay = prompt.includes("作文");
    const qs: ParsedQuestionPayload[] = [1, 2, 3, 4, 5].map((n) => ({
      number: String(n),
      type: isEssay || n === 5 ? "essay" : "single",
      stem: `第${n}题 测试题干 ${isEssay ? "作文" : "函数"} ${n === 5 ? "作文" : ""}`,
      material: null,
      materialGroup: null,
      options: n === 5 ? [] : [{ key: "A", text: "甲" }, { key: "B", text: "乙" }],
      answer: n === 5 ? null : ["A"],
      explanation: null,
      knowledgePoints: [],
      difficulty: n === 5 ? 5 : 2,
      score: n === 5 ? 60 : 5,
      suggestedTimeSec: 60,
      confidence: 0.95,
      answerStatus: "confirmed",
      anchors: [],
    }));
    return { text: "", structured: { title: "2026年高考数学模拟卷", subject: "数学", examDurationMin: 45, questions: qs } };
  }
  return { text: "{}", structured: {} };
};

async function createPaperWithSource(title: string, content: string, activities?: string[]): Promise<string> {
  const paperId = crypto.randomUUID();
  const now = new Date().toISOString();
  const dir = path.join(config.filesDir, paperId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "source0.txt"), content, "utf8");
  db.prepare(
    `INSERT INTO papers (id, user_id, title, status, parse_status, source_name, source_mime, created_at, updated_at)
     VALUES (?, ?, ?, 'draft', 'uploaded', 'source.txt', 'text/plain', ?, ?)`,
  ).run(paperId, user.id, title, now, now);
  db.prepare(
    `INSERT INTO files (id, user_id, paper_id, kind, name, mime, sha256, bytes, created_at, role)
     VALUES (?, ?, ?, 'source:source0.txt', 'source.txt', 'text/plain', ?, ?, ?, 'question')`,
  ).run(crypto.randomUUID(), user.id, paperId, crypto.randomBytes(8).toString("hex"), Buffer.byteLength(content), now);
  await runPaperParse(db, config, mockAgentRun, paperId, activities ? { onActivity: (a) => activities.push(a) } : undefined);
  const row = db.prepare("SELECT parse_status, parse_error, parse_activity FROM papers WHERE id = ?").get(paperId) as { parse_status: string; parse_error: string | null; parse_activity: string | null };
  assert.equal(row.parse_activity, null, "解析完成后当前动作字段应清空");
  assert.equal(row.parse_status, "ready", row.parse_error ?? "");
  return paperId;
}

test("高考模拟卷无卷面标注时严格采用高考科目标准（数学120分钟）且 Blora 规划总和守恒", async () => {
  const activities: string[] = [];
  const paperId = await createPaperWithSource("2026年高考数学模拟卷", "2026年高考数学模拟卷（全国新课标卷）\n科目：数学\n满分150分\n1. 选择题 2. 填空 3. 解答", activities);
  assert.ok(activities.length >= 4, `解析过程应推送多个当前动作，实际 ${activities.length} 条`);
  assert.ok(activities.some((a) => a.includes("切分题干")), "应包含题目切分动作");
  assert.ok(activities.some((a) => a.includes("考试时长规划") || a.includes("规划每题")), "应包含按考试时长规划的动作");
  const midDb = db.prepare("SELECT parse_status, parse_activity FROM papers WHERE id = ?").get(paperId) as { parse_status: string; parse_activity: string | null };
  assert.equal(midDb.parse_status, "ready");
  const p = db.prepare("SELECT exam_duration_min, exam_duration_source FROM papers WHERE id = ?").get(paperId) as { exam_duration_min: number; exam_duration_source: string };
  assert.equal(p.exam_duration_min, 120, "模型片段返回45分钟不能覆盖高考数学标准120分钟");
  assert.equal(p.exam_duration_source, "gaokao");
  const qs = db.prepare("SELECT suggested_time_sec, sort_order FROM questions WHERE paper_id = ? ORDER BY sort_order").all(paperId) as Array<{ suggested_time_sec: number }>;
  assert.equal(qs.reduce((s, q) => s + q.suggested_time_sec, 0), 120 * 60);
  assert.ok(qs.every((q) => q.suggested_time_sec > 0));
  assert.ok(lastTimePlanPrompt.includes("120"), "规划提示词应包含高考标准时长约束");
});

test("卷面明确标注考试时长优先于高考默认时长", async () => {
  const paperId = await createPaperWithSource("高三语文测试", "2026届高三语文试卷\n考试时间：150分钟，满分150分\n1. 阅读题");
  const p = db.prepare("SELECT exam_duration_min, exam_duration_source FROM papers WHERE id = ?").get(paperId) as { exam_duration_min: number; exam_duration_source: string };
  // Our mock chunk returns title/subject 数学 but explicit paper text says 150分钟 -> paper text wins.
  assert.equal(p.exam_duration_min, 150);
  assert.equal(p.exam_duration_source, "paper");
});

test("用户指定时长优先 + Blora 规划失败时回退仍严格守恒 + 校对页 API 与做题会话", async () => {
  // Pre-seed user override via import_paper tool path behavior (papers.exam_duration_source = 'user').
  failTimePlan = false;
  const paperId = await createPaperWithSource("数学单元测验", "数学单元测验\n1. 单选\n2. 填空\n考试时间：100分钟");
  assert.equal((db.prepare("SELECT exam_duration_min FROM papers WHERE id = ?").get(paperId) as any).exam_duration_min, 100);

  // User override via API replan.
  failTimePlan = true; // Force heuristic fallback; must STILL sum strictly to 60 min.
  const app = Fastify();
  registerPaperRoutes(app, { db, config, agents: { run: mockAgentRun, getPendingQuestion: () => null } as any });
  let res = await app.inject({
    method: "POST",
    url: `/api/papers/${paperId}/plan-time`,
    headers: auth,
    payload: { examDurationMin: 60 },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().examDurationMin, 60);
  failTimePlan = false;
  const qs = (res.json().questions as Array<{ suggestedTimeSec: number }>);
  assert.equal(qs.reduce((s, q) => s + q.suggestedTimeSec, 0), 3600, "Blora 失败回退时也必须严格等于60分钟");

  // Exam-mode attempt session exposes countdown budget and per-question suggested times.
  const started = createOrResumeAttempt(db, user.id, { paperId, examMode: true, forceNew: true });
  assert.equal(started.status, 200);
  const session = getAttemptSession(db, user.id, (started.session as any).attemptId)! as any;
  assert.equal(session.examDurationMin, 60);
  assert.equal(session.examDurationSec, 3600);
  assert.equal(session.plannedBudgetSec, 3600);
  assert.equal(session.questions.reduce((s: number, q: any) => s + q.suggestedTimeSec, 0), 3600);

  // Practice mode for whole paper also exposes the budget (shown as reference, not hard countdown).
  const prac = getAttemptSession(db, user.id, (createOrResumeAttempt(db, user.id, { paperId, examMode: false, forceNew: true }).session as any).attemptId)! as any;
  assert.equal(prac.examDurationSec, 3600);

  // Custom subset must not inherit whole-paper countdown budget.
  const subsetQids = (db.prepare("SELECT id FROM questions WHERE paper_id = ? ORDER BY sort_order LIMIT 2").all(paperId) as Array<{ id: string }>).map((r) => r.id);
  const sub = getAttemptSession(db, user.id, (createOrResumeAttempt(db, user.id, { questionIds: subsetQids, examMode: true, forceNew: true }).session as any).attemptId)! as any;
  assert.equal(sub.examDurationSec, null);
  assert.ok(sub.plannedBudgetSec > 0 && sub.plannedBudgetSec < 3600);

  // Agent tool surface includes plan_paper_time and update_question suggestedTimeSec.
  const tools = buildDetExamTools({ db, config, userId: user.id, agents: { run: mockAgentRun } as any });
  const tool = tools.find((t) => t.name === "plan_paper_time")!;
  assert.ok(tool, "缺少 plan_paper_time 工具");
  const toolOut = (await tool.handler({ paperId, examDurationMin: 75 })) as any;
  assert.equal(toolOut.ok, true);
  assert.equal(toolOut.examDurationMin, 75);
  assert.equal(toolOut.sumSuggestedSec, 75 * 60);

  // Manual single-question edit via PATCH.
  const firstQ = qs[0] as any;
  res = await app.inject({
    method: "PATCH",
    url: `/api/questions/${firstQ.id}`,
    headers: auth,
    payload: { suggestedTimeSec: 180 },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().question.suggestedTimeSec, 180);

  await app.close();
  assert.ok(timePlanCallCount >= 3);
  assert.ok(heuristicQuestionWeights([{ type: "single", score: 5, difficulty: 2, stem: "a", material: null, materialGroup: null }])[0] > 0);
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
