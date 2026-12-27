import type { FastifyInstance } from "fastify";
import path from "node:path";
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
  MAX_BATCH_FILES,
  MAX_FILE_BYTES,
  ownedBatch,
  saveBufferToBatch,
  saveUploadedFileToBatch,
  type ImportFileRow,
  type PlanGroupInput,
  type UploadedPartLike,
} from "./import-batches.js";
import { MAX_ZIP_UPLOAD_BYTES, extractZipEntries, isZipFilename, isZipMime } from "./zip-import.js";

async function readStreamToBuffer(stream: AsyncIterable<Buffer | Uint8Array> & { truncated?: boolean }, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const raw of stream) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error(`文件超过 ${Math.round(maxBytes / 1024 / 1024)}MB 大小限制`);
    }
    chunks.push(chunk);
  }
  if (stream.truncated) {
    throw new Error(`文件超过 ${Math.round(maxBytes / 1024 / 1024)}MB 大小限制`);
  }
  return Buffer.concat(chunks);
}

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
    const warnings: string[] = [];
    const collectFile = (f: ImportFileRow) => {
      saved.push({
        id: f.id,
        name: f.name,
        relPath: f.rel_path,
        bytes: f.bytes,
        role: f.role,
        status: f.status,
        error: f.error,
        existingPaperId: f.existing_paper_id,
        excluded: Boolean(f.excluded),
      });
    };

    try {
      for await (const part of req.parts()) {
        if (part.type !== "file") continue;
        const filename = part.filename || "file";
        const relPath = q.relPath || filename;
        if (isZipFilename(relPath) || isZipFilename(filename) || isZipMime(part.mimetype || "")) {
          // ZIP archive: expand on the server and stage each inner file like a normal upload.
          let zipBuffer: Buffer;
          try {
            zipBuffer = await readStreamToBuffer(part.file as unknown as AsyncIterable<Buffer | Uint8Array> & { truncated?: boolean }, MAX_ZIP_UPLOAD_BYTES);
          } catch (e) {
            errors.push(`${filename}：${e instanceof Error ? e.message : String(e)}`);
            continue;
          }
          try {
            const usedCount = (db.prepare("SELECT COUNT(*) AS n FROM import_files WHERE batch_id = ?").get(id) as { n: number }).n;
            const remaining = Math.max(1, MAX_BATCH_FILES - usedCount);
            const zip = await extractZipEntries(zipBuffer, path.basename(relPath || filename), {
              maxEntryBytes: MAX_FILE_BYTES,
              maxEntries: remaining,
            });
            for (const entry of zip.entries) {
              const r = await saveBufferToBatch(db, config, batch, {
                relPath: entry.relPath,
                mime: entry.mime,
                buffer: entry.buffer,
              });
              if (r.file) {
                collectFile(r.file);
                if (r.file.status === "skipped" && r.file.error) {
                  warnings.push(`${r.file.rel_path}：${r.file.error}`);
                } else if (r.file.status === "duplicate" && r.file.error) {
                  warnings.push(`${r.file.rel_path}：${r.file.error}`);
                }
              } else if (r.error) {
                warnings.push(r.error);
              }
            }
            for (const w of zip.warnings) warnings.push(`${filename} · ${w}`);
          } catch (e) {
            errors.push(`${filename}：${e instanceof Error ? e.message : String(e)}`);
          }
          continue;
        }

        const r = await saveUploadedFileToBatch(db, config, batch, part as unknown as UploadedPartLike, q.relPath);
        if (r.file) {
          collectFile(r.file);
          if (r.file.status === "error" && r.file.error) errors.push(`${r.file.name}：${r.file.error}`);
          else if (r.file.status === "skipped" && r.file.error) warnings.push(`${r.file.rel_path}：${r.file.error}`);
          else if (r.file.status === "duplicate" && r.file.error) warnings.push(`${r.file.rel_path}：${r.file.error}`);
        } else if (r.error) {
          errors.push(r.error);
        }
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }

    // If nothing usable came out at all, include the concrete skip reasons so the UI can explain why.
    const usableCount = (saved as Array<{ status?: string; excluded?: boolean }>).filter(
      (f) => f.status === "ready" && !f.excluded,
    ).length;
    if (usableCount === 0 && errors.length === 0 && warnings.length > 0) {
      errors.push(...warnings.slice(0, 4));
    }

    return { files: saved, errors, warnings };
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
    void assessBatch(db, config, agentRun, parseQueue, id).catch((err) => {
      console.error("[assess]", err);
      const msg = err instanceof Error ? err.message : String(err);
      db.prepare("UPDATE import_batches SET status = 'review', assess_error = ?, updated_at = ? WHERE id = ?").run(
        `智能分组任务异常中断：${msg}\n批次 ID：${id}\n发生时间：${new Date().toISOString()}\n${err instanceof Error && err.stack ? err.stack : ""}`,
        new Date().toISOString(),
        id,
      );
    });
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
