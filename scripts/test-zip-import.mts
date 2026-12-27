import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import multipart from "@fastify/multipart";
import JSZip from "jszip";
import { openDb } from "../server/src/db.js";
import type { AppConfig } from "../server/src/config.js";
import { createLocalUser, createSession } from "../server/src/auth.js";
import { registerImportBatchRoutes } from "../server/src/import-batch-routes.js";
import { registerPaperRoutes } from "../server/src/papers.js";
import { initParseQueue } from "../server/src/parse-queue.js";
import { buildDetExamTools } from "../server/src/detexam-tools.js";
import { extractZipEntries, MAX_ZIP_UPLOAD_BYTES } from "../server/src/zip-import.js";
import { MAX_FILE_BYTES } from "../server/src/import-batches.js";
import type { AgentRunFn } from "../server/src/import.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "detexam-zip-test-"));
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
const user = createLocalUser(db, "zipper", "压缩包测试", null, "member");
const token = createSession(db, user.id);
const auth = { authorization: `Bearer ${token}` };

const mockAgentRun: AgentRunFn = async (_uid, _prompt, options) => {
  const key = options.sessionKey ?? "";
  if (key.endsWith(":timeplan")) {
    return { text: "", structured: { examDurationMin: 90, items: [{ index: 0, suggestedTimeSec: 3600 }, { index: 1, suggestedTimeSec: 1800 }] } };
  }
  if (key.includes(":q:")) {
    return {
      text: "",
      structured: {
        title: "压缩包数学卷",
        subject: "数学",
        examDurationMin: 90,
        questions: [
          { number: "1", type: "single", stem: "1+1等于几", material: null, materialGroup: null, options: [{ key: "A", text: "2" }, { key: "B", text: "3" }], answer: ["A"], explanation: null, knowledgePoints: [], difficulty: 1, score: 5, suggestedTimeSec: 60, confidence: 0.9, answerStatus: "confirmed", anchors: [] },
          { number: "2", type: "single", stem: "2+2等于几", material: null, materialGroup: null, options: [{ key: "A", text: "4" }, { key: "B", text: "5" }], answer: ["A"], explanation: null, knowledgePoints: [], difficulty: 1, score: 5, suggestedTimeSec: 60, confidence: 0.9, answerStatus: "confirmed", anchors: [] },
        ],
      },
    };
  }
  return { text: "{}", structured: {} };
};

const queue = initParseQueue(db, config, mockAgentRun);
const app = Fastify();
await app.register(multipart, { limits: { fileSize: MAX_ZIP_UPLOAD_BYTES, files: 500 } });
registerImportBatchRoutes(app, { db, config, agents: { run: mockAgentRun } as any, parseQueue: queue });
registerPaperRoutes(app, { db, config, agents: { getPendingQuestion: () => null } as any });

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Build a legacy ZIP whose entry filename is raw GBK bytes with UTF-8 flag unset (classic Windows Chinese zip). */
function makeGbkZip(fileNameGbk: Buffer, content: Buffer): Buffer {
  const nameLen = fileNameGbk.length;
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6); // no UTF-8 flag
  local.writeUInt16LE(0, 8); // STORE (no compression)
  local.writeUInt32LE(crc32(content), 14);
  local.writeUInt32LE(content.length, 18);
  local.writeUInt32LE(content.length, 22);
  local.writeUInt16LE(nameLen, 26);
  local.writeUInt16LE(0, 28);
  const dataStart = local.length + nameLen;
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0, 8);
  central.writeUInt16LE(0, 10);
  central.writeUInt32LE(crc32(content), 16);
  central.writeUInt32LE(content.length, 20);
  central.writeUInt32LE(content.length, 24);
  central.writeUInt16LE(nameLen, 28);
  central.writeUInt32LE(0, 42); // local header offset 0
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + nameLen, 12);
  end.writeUInt32LE(dataStart + content.length, 16);
  return Buffer.concat([local, fileNameGbk, content, central, fileNameGbk, end]);
}

async function postZipToBatch(batchId: string, zipName: string, buf: Buffer) {
  const boundary = "----DetExamZipBoundary";
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${zipName}"\r\nContent-Type: application/zip\r\n\r\n`),
    buf,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await app.inject({
    method: "POST",
    url: `/api/import-batches/${batchId}/files`,
    headers: { ...auth, "content-type": `multipart/form-data; boundary=${boundary}` },
    payload: body,
  });
  assert.equal(res.statusCode, 200, res.body);
  return res.json() as { files: any[]; errors: string[]; warnings: string[] };
}

const tests: Array<[string, () => Promise<void> | void]> = [];
function test(name: string, fn: () => Promise<void> | void) {
  tests.push([name, fn]);
}

test("ZIP 解压保留共享根目录、过滤系统文件、拦截路径穿越与嵌套 ZIP", async () => {
  const z = new JSZip();
  z.file("高三数学包/数学试题.txt", "1. 题目甲\n2. 题目乙");
  z.file("高三数学包/数学答案.txt", "1. A\n2. B");
  z.file("高三数学包/__MACOSX/._数学试题.txt", "junk");
  z.file("高三数学包/.DS_Store", "junk");
  z.file("../escape.txt", "evil"); // traversal attempt
  z.file("nested.zip", Buffer.from("PKnot-a-real-nested-zip"), { compression: "STORE" });
  const buf = await z.generateAsync({ type: "nodebuffer" });

  const out = await extractZipEntries(buf, "高三数学包.zip", { maxEntryBytes: MAX_FILE_BYTES, maxEntries: 20 });
  const rels = out.entries.map((e) => e.relPath).sort();
  assert.deepEqual(
    rels,
    ["高三数学包/escape.txt", "高三数学包/数学答案.txt", "高三数学包/数学试题.txt"].sort(),
    "同一前缀目录不重复叠加，路径穿越被清理，系统垃圾被跳过",
  );
  assert.ok(out.warnings.some((w) => w.includes("嵌套 ZIP")), "嵌套 zip 应给出跳过警告");
  assert.ok(out.entries.every((e) => !e.relPath.includes("__MACOSX") && !e.relPath.includes("..")));
});

test("非共享根目录自动加上压缩包目录前缀，避免同名根文件混淆", async () => {
  const z = new JSZip();
  z.file("试题A.txt", "A 内容");
  z.file("子目录/答案B.txt", "B 内容");
  const out = await extractZipEntries(await z.generateAsync({ type: "nodebuffer" }), "我的试卷.zip", { maxEntryBytes: MAX_FILE_BYTES });
  assert.ok(out.entries.some((e) => e.relPath === "我的试卷/试题A.txt"));
  assert.ok(out.entries.some((e) => e.relPath === "我的试卷/子目录/答案B.txt"));
});

test("Windows 中文 GBK 文件名（无 UTF-8 标志）正确解码", async () => {
  // “数学试题” 的 GBK 编码 + ASCII 扩展名 .txt
  const gbkName = Buffer.concat([Buffer.from([0xca, 0xfd, 0xd1, 0xa7, 0xca, 0xd4, 0xcc, 0xe2]), Buffer.from(".txt", "ascii")]);
  const zipBuf = makeGbkZip(gbkName, Buffer.from("数学试题内容", "utf8"));
  const out = await extractZipEntries(zipBuf, "gbk测试.zip", { maxEntryBytes: MAX_FILE_BYTES });
  assert.equal(out.entries.length, 1);
  assert.equal(out.entries[0].relPath, "gbk测试/数学试题.txt", `GBK 文件名解码结果不符：${out.entries[0].relPath}`);
  assert.equal(out.entries[0].buffer.toString("utf8"), "数学试题内容");
});

test("压缩包炸弹/超大文件预检拦截与损坏/加密包错误提示", async () => {
  const z = new JSZip();
  z.file("huge.txt", Buffer.alloc(1024 * 1024)); // 1MB uncompressed
  z.file("ok.txt", "正常内容");
  const buf = await z.generateAsync({ type: "nodebuffer" });
  const out = await extractZipEntries(buf, "size.zip", { maxEntryBytes: 64 * 1024 });
  assert.equal(out.entries.length, 1, "超限大文件应在解压前被预检拦截，只留下 ok.txt");
  assert.equal(out.entries[0].name, "ok.txt");
  assert.ok(out.warnings.some((w) => w.includes("超过")));

  await assert.rejects(() => extractZipEntries(Buffer.from("not a zip file"), "bad.zip", { maxEntryBytes: 1024 }), /不是有效的 ZIP/);
});

test("HTTP 批次上传 ZIP：自动解压、智能分组评估、重复提示与全不支持时的明确报错", async () => {
  const z = new JSZip();
  z.file("数学高三/数学试题.txt", "考试时间：90分钟\n1. 1+1等于几？\n2. 2+2等于几？");
  z.file("数学高三/数学答案.txt", "1. A\n2. B");
  z.file("__MACOSX/._数学试题.txt", "junk");
  z.file("说明.doc", "old binary word"); // unsupported -> skipped with reason
  const zipBuf = await z.generateAsync({ type: "nodebuffer" });

  // Create batch via API
  let res = await app.inject({ method: "POST", url: "/api/import-batches", headers: auth, payload: { mode: "preview" } });
  const batchId = res.json().batch.id;

  const first = await postZipToBatch(batchId, "数学高三卷.zip", zipBuf);
  const ready = first.files.filter((f) => f.status === "ready" && !f.excluded);
  assert.equal(ready.length, 2, `压缩包内 2 个可导入文件应就绪：${JSON.stringify(first)}`);
  assert.ok(ready.some((f) => f.relPath.endsWith("数学高三/数学试题.txt")));
  assert.ok(first.warnings.length >= 1, "包内 .doc 不支持应进入 warnings 说明");
  assert.equal(first.errors.length, 0, "有部分成功时不应产生整体上传异常错误");

  // Re-upload exact same zip -> duplicates, no new ready files, explicit warnings returned.
  const second = await postZipToBatch(batchId, "数学高三卷.zip", zipBuf);
  assert.equal(second.files.filter((f) => f.status === "ready" && !f.excluded).length, 0, "重复压缩包内容不应重复成为可用文件");
  assert.ok(second.warnings.some((w) => w.includes("去重")), "重复文件应返回去重说明 warnings");

  // Zip with ONLY unsupported files -> errors explain why (user no longer sees vague generic message).
  const onlyBad = new JSZip();
  onlyBad.file("virus.exe", "MZ...");
  const badRes = await postZipToBatch(batchId, "只有exe.zip", await onlyBad.generateAsync({ type: "nodebuffer" }));
  assert.equal(badRes.files.filter((f) => f.status === "ready" && !f.excluded).length, 0);
  assert.ok(badRes.errors.some((e) => e.includes("不支持")), `全不支持时应返回具体原因：${JSON.stringify(badRes.errors)}`);

  // Group assessment & confirm -> parse ready
  res = await app.inject({
    method: "PATCH",
    url: `/api/import-batches/${batchId}/plan`,
    headers: auth,
    payload: { groups: [{ title: "压缩包数学卷", subject: "数学", files: ready.map((f) => ({ fileId: f.id, role: f.role })) }] },
  });
  assert.equal(res.statusCode, 200, res.body);
  res = await app.inject({ method: "POST", url: `/api/import-batches/${batchId}/confirm`, headers: auth, payload: { mode: "all" } });
  assert.equal(res.statusCode, 200);
  const paperIds: string[] = res.json().paperIds;
  assert.equal(paperIds.length, 1);
  queue.start();
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 30));
    const p = db.prepare("SELECT parse_status FROM papers WHERE id = ?").get(paperIds[0]) as { parse_status: string };
    if (p.parse_status === "ready" || p.parse_status === "failed") {
      assert.equal(p.parse_status, "ready");
      break;
    }
  }
  queue.stop();
  const pRow = db.prepare("SELECT parse_status, exam_duration_min FROM papers WHERE id = ?").get(paperIds[0]) as { parse_status: string; exam_duration_min: number };
  assert.equal(pRow.parse_status, "ready");
  assert.equal(pRow.exam_duration_min, 90);
});

test("Agent 工具 import_paper 支持直接导入 ZIP 文件并过滤不支持项", async () => {
  const z = new JSZip();
  z.file("试题.txt", "1. 第一题\n2. 第二题");
  z.file("附件.mp4", Buffer.from("fake-video"));
  const zipPath = path.join(config.dataDir, "agent-import.zip");
  fs.writeFileSync(zipPath, await z.generateAsync({ type: "nodebuffer" }));

  const tools = buildDetExamTools({ db, config, userId: user.id, agents: null });
  const tool = tools.find((t) => t.name === "import_paper")!;
  // Avoid parseLater (agents is null -> would throw on direct fallback when queue enqueue is fine; enqueue only queues without pump running).
  const out = (await tool.handler({ paths: ["agent-import.zip"], examDurationMin: 90 })) as any;
  assert.ok(out.paper?.id, JSON.stringify(out));
  assert.equal(out.paper.examDurationMin, 90);
  const fileCount = (db.prepare("SELECT COUNT(*) AS n FROM files WHERE paper_id = ? AND kind LIKE 'source:%'").get(out.paper.id) as { n: number }).n;
  assert.equal(fileCount, 1, "ZIP 中仅支持的试题.txt 被导入成源文件，mp4 被排除");
  assert.ok(out.zipSkippedFiles.some((s: string) => s.includes("附件.mp4")));
  db.prepare("UPDATE papers SET parse_status = 'ready' WHERE id = ?").run(out.paper.id);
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
queue.stop();
await app.close();
db.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} test(s) failed` : `\nAll ${tests.length} test suites passed`);
process.exit(failed ? 1 : 0);
