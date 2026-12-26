import type { FastifyInstance } from "fastify";
import type { AppConfig } from "./config.js";
import type { DB } from "./db.js";
import { requireUser } from "./auth.js";
import type { AgentManager } from "./agent.js";
import {
  buildPracticeHub,
  createOrResumeAttempt,
  getAttemptRow,
  getAttemptSession,
  listActiveAttempts,
  listAttemptQuestions,
  submitAttempt,
  type CreateOrResumeParams,
  type CustomSource,
} from "./practice-service.js";

interface Ctx {
  db: DB;
  config: AppConfig;
  agents: AgentManager;
}

export function registerPracticeSessionRoutes(app: FastifyInstance, ctx: Ctx): void {
  const { db, agents } = ctx;
  const user = (req: Parameters<typeof requireUser>[1]) => requireUser(db, req);

  app.get("/api/practice/hub", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    return buildPracticeHub(db, u.id);
  });

  app.get("/api/attempts/active", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    return { attempts: listActiveAttempts(db, u.id, 8) };
  });

  app.post("/api/practice/start", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const body = (req.body ?? {}) as CreateOrResumeParams & { knowledgePoint?: string; source?: CustomSource };
    const params: CreateOrResumeParams = {
      paperId: body.paperId ? String(body.paperId) : undefined,
      source: body.source,
      examMode: Boolean(body.examMode),
      kp: body.kp ?? body.knowledgePoint,
      limit: typeof body.limit === "number" ? body.limit : undefined,
      questionIds: Array.isArray(body.questionIds) ? body.questionIds.map(String) : undefined,
      resumeAttemptId: body.resumeAttemptId ? String(body.resumeAttemptId) : undefined,
      forceNew: Boolean(body.forceNew),
      title: body.title,
    };
    const result = createOrResumeAttempt(db, u.id, params);
    if (result.error) return reply.code(result.status).send({ error: result.error });
    return { session: result.session, resumable: result.resumable ?? null };
  });

  app.get("/api/attempts/:attemptId", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { attemptId } = req.params as { attemptId: string };
    const session = getAttemptSession(db, u.id, attemptId);
    if (!session) return reply.code(404).send({ error: "答题记录不存在" });
    return session;
  });

  app.post("/api/attempts/:attemptId/progress", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { attemptId } = req.params as { attemptId: string };
    const attempt = getAttemptRow(db, u.id, attemptId);
    if (!attempt) return reply.code(404).send({ error: "答题记录不存在" });
    if (attempt.finished_at != null) return { ok: true, ignored: true };
    const body = (req.body ?? {}) as { index?: unknown; questionId?: unknown; elapsedSec?: unknown };
    const questions = listAttemptQuestions(db, attempt);
    const total = questions.length;
    if (!total) return { ok: true, ignored: true };

    let index = typeof body.index === "number" && Number.isFinite(body.index) ? Math.round(body.index) : undefined;
    const qid = typeof body.questionId === "string" ? body.questionId : "";
    if (index === undefined && qid) {
      const byId = questions.findIndex((q) => q.id === qid);
      if (byId >= 0) index = byId;
    }
    if (index !== undefined) index = Math.min(total - 1, Math.max(0, index));
    const finalQid = index !== undefined ? questions[index].id : (qid || null);
    const elapsedSec =
      typeof body.elapsedSec === "number" && Number.isFinite(body.elapsedSec)
        ? Math.min(30 * 86400, Math.max(0, Math.round(body.elapsedSec)))
        : 0;
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE attempts SET
         last_question_index = COALESCE(?, last_question_index),
         last_question_id = COALESCE(?, last_question_id),
         active_elapsed_sec = MAX(COALESCE(active_elapsed_sec, 0), ?),
         last_active_at = ?
       WHERE id = ? AND user_id = ? AND finished_at IS NULL`,
    ).run(index ?? null, finalQid, elapsedSec, now, attemptId, u.id);
    return { ok: true };
  });

  app.post("/api/attempts/:attemptId/restart", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { attemptId } = req.params as { attemptId: string };
    const attempt = getAttemptRow(db, u.id, attemptId);
    if (!attempt) return reply.code(404).send({ error: "答题记录不存在" });
    if (attempt.finished_at != null) return reply.code(400).send({ error: "已交卷的答题记录不能直接重置，请重新开始一份练习" });
    const now = new Date().toISOString();
    db.transaction(() => {
      db.prepare("DELETE FROM responses WHERE attempt_id = ? AND user_id = ?").run(attemptId, u.id);
      db.prepare(
        "UPDATE attempts SET started_at = ?, finished_at = NULL, last_question_index = 0, last_question_id = NULL, active_elapsed_sec = 0, last_active_at = ? WHERE id = ? AND user_id = ?",
      ).run(now, now, attemptId, u.id);
    })();
    return { ok: true, session: getAttemptSession(db, u.id, attemptId) };
  });

  app.post("/api/attempts/:attemptId/submit", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { attemptId } = req.params as { attemptId: string };
    const result = await submitAttempt({ db, agents }, u.id, attemptId);
    return reply.code(result.status).send(result.body);
  });
}
