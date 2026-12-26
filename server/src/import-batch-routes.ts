import type { FastifyInstance } from "fastify";
import type { DB } from "./db.js";
import type { AppConfig } from "./config.js";
import type { AgentManager } from "./agent.js";
import { requireUser } from "./auth.js";
import type { ParseQueue } from "./parse-queue.js";
import {
  applyPlanEdits,
  assessBatch,
  confirmBatchGroups,
  createImportBatch,
  deleteImportBatch,
  getBatchDetail,
  listBatchSummaries,
  ownedBatch,
  saveUploadedFileToBatch,
  type PlanGroupInput,
  type UploadedPartLike,
} from "./import-batches.js";

interface Ctx {
  db: DB;
  config: AppConfig;
  agents: AgentManager;
  parseQueue: ParseQueue;
}

export function registerImportBatchRoutes(app: FastifyInstance, ctx: Ctx): void {
  const { db, config, agents, parseQueue } = ctx;
  const user = (req: Parameters<typeof requireUser>[1]) => requireUser(db, req);
  const agentRun = (uid: string, prompt: string, options: Parameters<AgentManager["run"]>[2]) =>
    agents.run(uid, prompt, options);

  app.get("/api/import-batches", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const limit = Number((req.query as { limit?: string }).limit || 8);
    return { batches: listBatchSummaries(db, u.id, limit) };
  });

  app.post("/api/import-batches", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const body = (req.body ?? {}) as { mode?: string; autoConfirmThreshold?: number };
    const batch = createImportBatch(db, u.id, {
      mode: body.mode === "auto" ? "auto" : "preview",
      autoConfirmThreshold: body.autoConfirmThreshold,
    });
    return { batch: { id: batch.id, mode: batch.mode, status: batch.status, autoConfirmThreshold: batch.auto_confirm_threshold } };
  });

  app.post("/api/import-batches/:id/files", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const batch = ownedBatch(db, u.id, id);
    if (!batch) return reply.code(404).send({ error: "导入批次不存在" });
    if (!["uploading", "review"].includes(batch.status)) {
      return reply.code(409).send({ error: "当前批次状态不允许继续追加文件，请新建批次上传" });
    }
    if (!req.isMultipart()) return reply.code(400).send({ error: "请使用 multipart/form-data 上传" });
    const q = (req.query ?? {}) as { relPath?: string };
    const saved: unknown[] = [];
    const errors: string[] = [];

    try {
      for await (const part of req.parts()) {
        if (part.type !== "file") continue;
        const r = await saveUploadedFileToBatch(db, config, batch, part as unknown as UploadedPartLike, q.relPath);
        if (r.file) {
          saved.push({
            id: r.file.id,
            name: r.file.name,
            relPath: r.file.rel_path,
            bytes: r.file.bytes,
            role: r.file.role,
            status: r.file.status,
            error: r.file.error,
            existingPaperId: r.file.existing_paper_id,
            excluded: Boolean(r.file.excluded),
          });
          if (r.file.status === "error" && r.file.error) errors.push(`${r.file.name}：${r.file.error}`);
        } else if (r.error) {
          errors.push(r.error);
        }
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }

    return { files: saved, errors };
  });

  app.get("/api/import-batches/:id", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    if (!ownedBatch(db, u.id, id)) return reply.code(404).send({ error: "导入批次不存在" });
    return { batch: getBatchDetail(db, id) };
  });

  app.post("/api/import-batches/:id/assess", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const batch = ownedBatch(db, u.id, id);
    if (!batch) return reply.code(404).send({ error: "导入批次不存在" });
    void assessBatch(db, config, agentRun, parseQueue, id).catch((err) => console.error("[assess]", err));
    return { ok: true, status: "assessing" };
  });

  app.patch("/api/import-batches/:id/plan", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    if (!ownedBatch(db, u.id, id)) return reply.code(404).send({ error: "导入批次不存在" });
    const body = (req.body ?? {}) as { groups?: PlanGroupInput[]; includeFileIds?: string[] };
    if (!Array.isArray(body.groups) && !Array.isArray(body.includeFileIds)) {
      return reply.code(400).send({ error: "请提供 groups 或 includeFileIds" });
    }
    if (Array.isArray(body.groups)) applyPlanEdits(db, id, u.id, body.groups);
    if (Array.isArray(body.includeFileIds) && body.includeFileIds.length > 0) {
      const now = new Date().toISOString();
      const stmt = db.prepare("UPDATE import_files SET excluded = 0, group_id = NULL, updated_at = ? WHERE id = ? AND batch_id = ? AND status = 'ready'");
      for (const fid of body.includeFileIds.slice(0, 500)) stmt.run(now, String(fid), id);
    }
    return { batch: getBatchDetail(db, id) };
  });

  app.post("/api/import-batches/:id/confirm", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    if (!ownedBatch(db, u.id, id)) return reply.code(404).send({ error: "导入批次不存在" });
    const body = (req.body ?? {}) as { groups?: PlanGroupInput[]; groupIds?: string[]; mode?: string };
    if (Array.isArray(body.groups)) applyPlanEdits(db, id, u.id, body.groups);
    const mode: "all" | "ids" | "auto" =
      body.mode === "auto" || body.mode === "ids" || body.mode === "all"
        ? body.mode
        : body.groupIds
          ? "ids"
          : "all";
    const r = confirmBatchGroups(db, config, parseQueue, id, { mode, groupIds: body.groupIds });
    return { ...r, batch: getBatchDetail(db, id) };
  });

  app.post("/api/import-batches/:id/retry", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    if (!ownedBatch(db, u.id, id)) return reply.code(404).send({ error: "导入批次不存在" });
    const requeued = parseQueue.retryFailedForBatch(id);
    return { ok: true, requeued };
  });

  app.delete("/api/import-batches/:id", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const batch = ownedBatch(db, u.id, id);
    if (!batch) return reply.code(404).send({ error: "导入批次不存在" });
    deleteImportBatch(db, config, batch);
    return { ok: true };
  });
}
