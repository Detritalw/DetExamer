import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { AppConfig } from "./config.js";
import type { DB } from "./db.js";
import { requireUser } from "./auth.js";
import type { AgentManager } from "./agent.js";
import { createPaperFromUpload, replanPaperTimes, runPaperParse, safeParse, serializeQuestionForClient, type PaperRow, type QuestionRow } from "./import.js";
import { getParseQueue } from "./parse-queue.js";
import { MAX_ZIP_UPLOAD_BYTES, expandZipToImportInputs, isZipFilename } from "./zip-import.js";
import { ROLE_LABELS, type PaperRole } from "./import-utils.js";

interface Ctx {
  db: DB;
  config: AppConfig;
  agents: AgentManager;
}

export function registerPaperRoutes(app: FastifyInstance, ctx: Ctx): void {
  const { db, config, agents } = ctx;
  const user = (req: Parameters<typeof requireUser>[1]) => requireUser(db, req);

  const agentRun = (
    userId: string,
    prompt: string,
    options: Parameters<AgentManager["run"]>[2],
  ) => agents.run(userId, prompt, options);

  app.get("/api/papers", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const rows = db
      .prepare(
        `SELECT p.*, (SELECT COUNT(*) FROM questions q WHERE q.paper_id = p.id) AS question_count
         FROM papers p WHERE p.user_id = ? AND COALESCE(p.hide_in_library, 0) = 0 ORDER BY p.created_at DESC`,
      )
      .all(u.id) as Array<PaperRow & { question_count: number }>;
    const attemptsStmt = db.prepare(
      "SELECT COUNT(*) AS n FROM attempts WHERE paper_id = ? AND user_id = ? AND finished_at IS NOT NULL",
    );
    const lastAttemptStmt = db.prepare(
      "SELECT id FROM attempts WHERE paper_id = ? AND user_id = ? AND finished_at IS NOT NULL ORDER BY started_at DESC LIMIT 1",
    );
    const accStmt = db.prepare(
      "SELECT COUNT(*) AS total, SUM(CASE WHEN is_correct = 1 THEN 1 ELSE 0 END) AS correct FROM responses WHERE attempt_id = ? AND COALESCE(graded_by, '') NOT IN ('draft', 'pending')",
    );
    const mistakesStmt = db.prepare(
      "SELECT COUNT(*) AS n FROM mistake_entries WHERE paper_id = ? AND user_id = ? AND mastered = 0",
    );
    const activeStmt = db.prepare(
      "SELECT id, started_at FROM attempts WHERE paper_id = ? AND user_id = ? AND finished_at IS NULL ORDER BY started_at DESC LIMIT 1",
    );
    const answeredStmt = db.prepare(
      "SELECT COUNT(*) AS n FROM responses WHERE attempt_id = ? AND answer_json NOT IN ('', '[]', 'null')",
    );

    return {
      papers: rows.map((p) => {
        const lastAttempt = lastAttemptStmt.get(p.id, u.id) as { id: string } | undefined;
        let lastAccuracy: number | null = null;
        if (lastAttempt) {
          const row = accStmt.get(lastAttempt.id) as { total: number; correct: number | null };
          if (row.total > 0) lastAccuracy = Math.round(((row.correct ?? 0) / row.total) * 100);
        }
        const active = activeStmt.get(p.id, u.id) as { id: string; started_at: string } | undefined;
        let activeAttempt: { id: string; answered: number; questionCount: number; startedAt: string } | null = null;
        if (active) {
          const answered = (answeredStmt.get(active.id) as { n: number }).n;
          if (answered > 0 || Date.now() - new Date(active.started_at).getTime() < 2 * 3600_000) {
            activeAttempt = { id: active.id, answered, questionCount: p.question_count, startedAt: active.started_at };
          }
        }
        return {
          id: p.id,
          title: p.title,
          subject: p.subject,
          status: p.status,
          sourceName: p.source_name,
          sourceMime: p.source_mime,
          pageCount: p.page_count,
          parseStatus: p.parse_status,
          parseError: p.parse_error,
          parseActivity: p.parse_activity ?? null,
          examDurationMin: p.exam_duration_min ?? null,
          examDurationSource: p.exam_duration_source ?? null,
          timePlanNote: p.time_plan_note ?? null,
          parseReport: p.parse_report_json ? safeParse(p.parse_report_json, null) : null,
          questionCount: p.question_count,
          attemptsCount: (attemptsStmt.get(p.id, u.id) as { n: number }).n,
          lastAccuracy,
          unmasteredMistakes: (mistakesStmt.get(p.id, u.id) as { n: number }).n,
          activeAttempt,
          pendingQuestion: agents.getPendingQuestion(u.id, p.id),
          createdAt: p.created_at,
          updatedAt: p.updated_at,
        };
      }),
    };
  });

  app.post("/api/papers", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const body = (req.body ?? {}) as { title?: string; subject?: string; examDurationMin?: number };
    const title = (body.title || "").trim() || "未命名试卷";
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const examDurationMin = typeof body.examDurationMin === "number" && body.examDurationMin >= 10 && body.examDurationMin <= 600
      ? Math.round(body.examDurationMin)
      : null;
    db.prepare(
      `INSERT INTO papers (id, user_id, title, subject, status, parse_status, exam_duration_min, exam_duration_source, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'draft', 'ready', ?, ?, ?, ?)`,
    ).run(
      id,
      u.id,
      title.slice(0, 200),
      body.subject?.trim() || null,
      examDurationMin,
      examDurationMin != null ? "user" : null,
      now,
      now,
    );
    return { paper: { id, title: title.slice(0, 200) } };
  });

  app.post("/api/papers/upload", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    if (!req.isMultipart()) return reply.code(400).send({ error: "请使用 multipart/form-data 上传" });
    const inputs: Array<{ name: string; mime: string; buffer: Buffer }> = [];
    const skippedNotices: string[] = [];
    const parts = req.parts();
    for await (const part of parts) {
      if (part.type !== "file") continue;
      const buffer = await part.toBuffer();
      if (buffer.length === 0) continue;
      if (isZipFilename(part.filename || "")) {
        if (buffer.length > MAX_ZIP_UPLOAD_BYTES) {
          return reply.code(413).send({ error: `ZIP 文件 ${part.filename} 超过 ${Math.round(MAX_ZIP_UPLOAD_BYTES / 1024 / 1024)}MB 限制` });
        }
        try {
          const { inputs: inner, skipped } = await expandZipToImportInputs(buffer, part.filename, 50);
          if (inputs.length + inner.length > 50) {
            return reply.code(400).send({ error: "单个 ZIP 或本次上传合并后的文件数超过 50 个，请改用批次导入" });
          }
          inputs.push(...inner);
          for (const s of skipped) skippedNotices.push(`${part.filename} · ${s}`);
        } catch (e) {
          return reply.code(400).send({ error: `${part.filename}：${e instanceof Error ? e.message : String(e)}` });
        }
        continue;
      }
      if (buffer.length > 20 * 1024 * 1024) {
        return reply.code(413).send({ error: `文件 ${part.filename} 超过 20MB 限制` });
      }
      inputs.push({ name: part.filename, mime: part.mimetype, buffer });
    }
    if (inputs.length === 0) return reply.code(400).send({ error: skippedNotices[0] || "没有收到可导入的文件" });
    // Legacy endpoint: all files in one request form one paper, queued through the bounded parse queue.
    const paper = createPaperFromUpload(db, config, u.id, inputs);
    const queue = getParseQueue();
    if (queue) queue.enqueue(paper.id);
    else runPaperParse(db, config, agentRun, paper.id).catch((err) => console.error("[parse]", err));
    return { papers: [{ id: paper.id, title: paper.title, parseStatus: queue ? "uploaded" : paper.parse_status }] };
  });

  app.post("/api/papers/:id/parse", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const paper = db.prepare("SELECT * FROM papers WHERE id = ? AND user_id = ?").get(id, u.id) as
      | PaperRow
      | undefined;
    if (!paper) return reply.code(404).send({ error: "试卷不存在" });
    const queue = getParseQueue();
    if (queue?.isPaperBusy(id) || paper.parse_status === "extracting" || paper.parse_status === "parsing") {
      return reply.code(409).send({ error: "正在排队或解析中" });
    }
    db.prepare("UPDATE papers SET parse_status = 'uploaded', parse_error = NULL, parse_activity = '排队等待 Blora 解析…', updated_at = ? WHERE id = ?").run(
      new Date().toISOString(),
      id,
    );
    if (queue) queue.retryPaper(id);
    else runPaperParse(db, config, agentRun, id).catch((err) => console.error("[parse]", err));
    return { ok: true, queued: Boolean(queue) };
  });

  app.get("/api/papers/:id", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const paper = db.prepare("SELECT * FROM papers WHERE id = ? AND user_id = ?").get(id, u.id) as
      | PaperRow
      | undefined;
    if (!paper) return reply.code(404).send({ error: "试卷不存在" });
    const questions = db
      .prepare("SELECT * FROM questions WHERE paper_id = ? ORDER BY sort_order")
      .all(id) as QuestionRow[];
    return {
      paper: {
        id: paper.id,
        title: paper.title,
        subject: paper.subject,
        status: paper.status,
        sourceName: paper.source_name,
        sourceMime: paper.source_mime,
        pageCount: paper.page_count,
        parseStatus: paper.parse_status,
        parseError: paper.parse_error,
        parseActivity: paper.parse_activity ?? null,
        examDurationMin: paper.exam_duration_min ?? null,
        examDurationSource: paper.exam_duration_source ?? null,
        timePlanNote: paper.time_plan_note ?? null,
        parseReport: paper.parse_report_json ? safeParse(paper.parse_report_json, null) : null,
        pendingQuestion: agents.getPendingQuestion(u.id, paper.id),
        createdAt: paper.created_at,
        updatedAt: paper.updated_at,
      },
      questions: questions.map(serializeQuestionForClient),
    };
  });

  app.post("/api/papers/:id/answer", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const paper = db.prepare("SELECT id FROM papers WHERE id = ? AND user_id = ?").get(id, u.id);
    if (!paper) return reply.code(404).send({ error: "试卷不存在" });
    const body = (req.body ?? {}) as { answer?: string; requestId?: string; skip?: boolean };
    const answer = typeof body.answer === "string" ? body.answer.trim() : "";
    if (!body.skip && !answer) return reply.code(400).send({ error: "请输入回答" });
    const ok = agents.answerQuestion(u.id, id, body.skip ? null : answer, body.requestId);
    if (!ok) return reply.code(404).send({ error: "没有待回答的问题" });
    return { ok: true };
  });

  app.patch("/api/papers/:id", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const paper = db.prepare("SELECT * FROM papers WHERE id = ? AND user_id = ?").get(id, u.id) as
      | PaperRow
      | undefined;
    if (!paper) return reply.code(404).send({ error: "试卷不存在" });
    const body = (req.body ?? {}) as {
      title?: string;
      subject?: string | null;
      status?: string;
      examDurationMin?: number | null;
    };
    const next = {
      title: typeof body.title === "string" && body.title.trim() ? body.title.trim() : paper.title,
      subject: body.subject === undefined ? paper.subject : body.subject?.trim() || null,
      status: body.status && ["draft", "published"].includes(body.status) ? body.status : paper.status,
    };
    if (next.status === "published") {
      const count = (db.prepare("SELECT COUNT(*) AS n FROM questions WHERE paper_id = ?").get(id) as { n: number }).n;
      if (count === 0) return reply.code(400).send({ error: "试卷还没有题目，无法发布" });
    }
    const durationChanged = "examDurationMin" in body;
    let examDurationMin = paper.exam_duration_min ?? null;
    let examDurationSource = paper.exam_duration_source ?? null;
    if (durationChanged) {
      if (body.examDurationMin == null) {
        examDurationMin = null;
        examDurationSource = null;
      } else if (typeof body.examDurationMin === "number" && Number.isFinite(body.examDurationMin)) {
        const rounded = Math.round(body.examDurationMin);
        if (rounded < 10 || rounded > 600) return reply.code(400).send({ error: "考试时长需在 10–600 分钟之间" });
        examDurationMin = rounded;
        examDurationSource = "user";
      } else {
        return reply.code(400).send({ error: "考试时长格式不正确" });
      }
    }
    const now = new Date().toISOString();
    db.prepare(
      "UPDATE papers SET title = ?, subject = ?, status = ?, exam_duration_min = ?, exam_duration_source = ?, updated_at = ? WHERE id = ?",
    ).run(next.title, next.subject, next.status, examDurationMin, examDurationSource, now, id);
    let timePlanNote = paper.time_plan_note ?? null;
    if (durationChanged) {
      // Redistribute per-question times immediately so the strict total stays in sync.
      try {
        const plan = await replanPaperTimes(db, config, agentRun, id, { examDurationMin });
        examDurationMin = plan.examDurationMin;
        examDurationSource = plan.source;
        timePlanNote = plan.note;
      } catch (e) {
        return reply.code(400).send({ error: e instanceof Error ? e.message : "时间规划失败" });
      }
    }
    return {
      ok: true,
      paper: {
        ...next,
        examDurationMin,
        examDurationSource,
        timePlanNote,
        updatedAt: now,
      },
    };
  });

  app.post("/api/papers/:id/plan-time", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const paper = db.prepare("SELECT * FROM papers WHERE id = ? AND user_id = ?").get(id, u.id) as
      | PaperRow
      | undefined;
    if (!paper) return reply.code(404).send({ error: "试卷不存在" });
    const body = (req.body ?? {}) as { examDurationMin?: number | null };
    const options: { examDurationMin?: number | null } = {};
    if ("examDurationMin" in body) {
      if (body.examDurationMin == null) options.examDurationMin = null;
      else if (typeof body.examDurationMin === "number" && Number.isFinite(body.examDurationMin)) {
        const rounded = Math.round(body.examDurationMin);
        if (rounded < 10 || rounded > 600) return reply.code(400).send({ error: "考试时长需在 10–600 分钟之间" });
        options.examDurationMin = rounded;
      } else {
        return reply.code(400).send({ error: "考试时长格式不正确" });
      }
    }
    try {
      const plan = await replanPaperTimes(db, config, agentRun, id, options);
      const questions = db
        .prepare("SELECT * FROM questions WHERE paper_id = ? ORDER BY sort_order")
        .all(id) as QuestionRow[];
      const updated = db.prepare("SELECT * FROM papers WHERE id = ?").get(id) as PaperRow;
      return {
        ok: true,
        examDurationMin: plan.examDurationMin,
        examDurationSource: plan.source,
        timePlanNote: plan.note,
        paper: {
          id: updated.id,
          title: updated.title,
          subject: updated.subject,
          status: updated.status,
          examDurationMin: updated.exam_duration_min ?? null,
          examDurationSource: updated.exam_duration_source ?? null,
          timePlanNote: updated.time_plan_note ?? null,
        },
        questions: questions.map(serializeQuestionForClient),
      };
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : "时间规划失败" });
    }
  });

  app.delete("/api/papers/:id", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const paper = db.prepare("SELECT * FROM papers WHERE id = ? AND user_id = ?").get(id, u.id);
    if (!paper) return reply.code(404).send({ error: "试卷不存在" });
    db.prepare("DELETE FROM papers WHERE id = ?").run(id);
    fs.rmSync(path.join(config.filesDir, id), { recursive: true, force: true });
    return { ok: true };
  });

  app.get("/api/papers/:id/sources", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const paper = db.prepare("SELECT id FROM papers WHERE id = ? AND user_id = ?").get(id, u.id);
    if (!paper) return reply.code(404).send({ error: "试卷不存在" });
    const rows = db
      .prepare("SELECT name, mime, role FROM files WHERE paper_id = ? AND kind LIKE 'source:%' ORDER BY rowid")
      .all(id) as Array<{ name: string; mime: string; role: PaperRole | null }>;
    return {
      sources: rows.map((r, index) => ({
        index,
        name: r.name,
        mime: r.mime,
        role: r.role ?? null,
        roleLabel: r.role ? ROLE_LABELS[r.role] : null,
        url: `/api/papers/${id}/source?index=${index}`,
      })),
    };
  });

  app.get("/api/papers/:id/source", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const paper = db.prepare("SELECT * FROM papers WHERE id = ? AND user_id = ?").get(id, u.id) as
      | PaperRow
      | undefined;
    if (!paper) return reply.code(404).send({ error: "试卷不存在" });
    const query = (req.query ?? {}) as { index?: string };
    const index = Math.max(0, Number.parseInt(query.index ?? "0", 10) || 0);
    const fileRow = db
      .prepare("SELECT * FROM files WHERE paper_id = ? AND kind LIKE 'source:%' ORDER BY rowid LIMIT 1 OFFSET ?")
      .get(id, index) as { kind: string; mime: string; name: string } | undefined;
    if (!fileRow) return reply.code(404).send({ error: "源文件不存在" });
    const filePath = path.join(config.filesDir, id, fileRow.kind.slice("source:".length));
    if (!fs.existsSync(filePath)) return reply.code(404).send({ error: "源文件不存在" });
    reply.header("Content-Type", fileRow.mime || "application/octet-stream");
    reply.header("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(fileRow.name)}`);
    return reply.send(fs.createReadStream(filePath));
  });

  app.get("/api/papers/:id/extracted", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const paper = db.prepare("SELECT * FROM papers WHERE id = ? AND user_id = ?").get(id, u.id);
    if (!paper) return reply.code(404).send({ error: "试卷不存在" });
    const extractedPath = path.join(config.filesDir, id, "extracted.txt");
    if (!fs.existsSync(extractedPath)) return { text: null };
    return { text: fs.readFileSync(extractedPath, "utf8") };
  });

  app.patch("/api/questions/:id", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const q = db.prepare("SELECT * FROM questions WHERE id = ? AND user_id = ?").get(id, u.id) as
      | QuestionRow
      | undefined;
    if (!q) return reply.code(404).send({ error: "题目不存在" });
    const body = (req.body ?? {}) as Record<string, unknown>;
    const pick = <T>(key: string, fallback: T, parse: (v: unknown) => T): T =>
      key in body ? parse(body[key]) : fallback;
    const next = {
      number: pick("number", q.number, (v) => (v == null ? null : String(v))),
      type: pick("type", q.type, (v) => (typeof v === "string" ? v : q.type)),
      stem: pick("stem", q.stem, (v) => (typeof v === "string" ? v : q.stem)),
      material: pick("material", q.material, (v) => (v == null ? null : String(v).trim() || null)),
      material_group: pick("materialGroup", q.material_group, (v) => (v == null ? null : String(v).trim() || null)),
      options_json: pick("options", q.options_json, (v) => JSON.stringify(v ?? [])),
      answer_json: pick("answer", q.answer_json, (v) => JSON.stringify(v ?? null)),
      explanation: pick("explanation", q.explanation, (v) => (v == null ? null : String(v))),
      knowledge_points_json: pick("knowledgePoints", q.knowledge_points_json, (v) => JSON.stringify(v ?? [])),
      difficulty: pick("difficulty", q.difficulty, (v) => (typeof v === "number" ? v : null)),
      score: pick("score", q.score, (v) => (typeof v === "number" ? v : null)),
      suggested_time_sec: pick("suggestedTimeSec", q.suggested_time_sec ?? null, (v) =>
        typeof v === "number" && v > 0 ? Math.round(v) : null,
      ),
      answer_status: pick("answerStatus", q.answer_status, (v) => (typeof v === "string" ? v : q.answer_status)),
      student_answer: pick("studentAnswer", q.student_answer ?? null, (v) => (v == null ? null : String(v).trim() || null)),
    };
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE questions SET number = ?, type = ?, stem = ?, material = ?, material_group = ?, options_json = ?, answer_json = ?, explanation = ?, knowledge_points_json = ?, difficulty = ?, score = ?, suggested_time_sec = ?, answer_status = ?, student_answer = ?, updated_at = ? WHERE id = ?`,
    ).run(
      next.number,
      next.type,
      next.stem,
      next.material,
      next.material_group,
      next.options_json,
      next.answer_json,
      next.explanation,
      next.knowledge_points_json,
      next.difficulty,
      next.score,
      next.suggested_time_sec,
      next.answer_status,
      next.student_answer,
      now,
      id,
    );
    // Editing a shared material updates every question in the same material group.
    if ("material" in body && next.material_group) {
      db.prepare(
        "UPDATE questions SET material = ?, updated_at = ? WHERE paper_id = ? AND user_id = ? AND material_group = ?",
      ).run(next.material, now, q.paper_id, u.id, next.material_group);
    }
    const updated = db.prepare("SELECT * FROM questions WHERE id = ?").get(id) as QuestionRow;
    return { question: serializeQuestionForClient(updated) };
  });

  app.post("/api/papers/:id/questions", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const paper = db.prepare("SELECT * FROM papers WHERE id = ? AND user_id = ?").get(id, u.id);
    if (!paper) return reply.code(404).send({ error: "试卷不存在" });
    const body = (req.body ?? {}) as Record<string, unknown>;
    const maxRow = db.prepare("SELECT COALESCE(MAX(sort_order), -1) AS m FROM questions WHERE paper_id = ?").get(id) as {
      m: number;
    };
    const qid = crypto.randomUUID();
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO questions (id, paper_id, user_id, sort_order, number, type, stem, material, material_group, options_json, answer_json, explanation, knowledge_points_json, difficulty, score, suggested_time_sec, confidence, answer_status, anchors_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, '[]', ?, ?)`,
    ).run(
      qid,
      id,
      u.id,
      maxRow.m + 1,
      body.number == null ? null : String(body.number),
      typeof body.type === "string" ? body.type : "essay",
      typeof body.stem === "string" ? body.stem : "",
      body.material == null ? null : String(body.material).trim() || null,
      body.materialGroup == null ? null : String(body.materialGroup).trim() || null,
      JSON.stringify(body.options ?? []),
      JSON.stringify(body.answer ?? null),
      body.explanation == null ? null : String(body.explanation),
      JSON.stringify(body.knowledgePoints ?? []),
      typeof body.difficulty === "number" ? body.difficulty : null,
      typeof body.score === "number" ? body.score : null,
      typeof body.suggestedTimeSec === "number" && body.suggestedTimeSec > 0 ? Math.round(body.suggestedTimeSec) : null,
      typeof body.answerStatus === "string" ? body.answerStatus : "uncertain",
      now,
      now,
    );
    const created = db.prepare("SELECT * FROM questions WHERE id = ?").get(qid) as QuestionRow;
    return { question: serializeQuestionForClient(created) };
  });

  app.delete("/api/questions/:id", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const q = db.prepare("SELECT * FROM questions WHERE id = ? AND user_id = ?").get(id, u.id);
    if (!q) return reply.code(404).send({ error: "题目不存在" });
    db.prepare("DELETE FROM questions WHERE id = ?").run(id);
    return { ok: true };
  });

  app.post("/api/papers/:id/questions/parse-check", async (req, reply) => {
    // reserved for re-parse of one question via agent; M3
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    return reply.code(501).send({ error: "尚未实现" });
  });
}
