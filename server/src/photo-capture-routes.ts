import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import type { DB } from "./db.js";
import type { AppConfig } from "./config.js";
import { requireUser } from "./auth.js";
import {
  commitPhotoCapture,
  createPhotoCapture,
  getCaptureRow,
  makeDefaultVisionStreamFn,
  runPhotoCaptureRecognition,
  serializeCapture,
  MAX_CAPTURE_FILES,
  MAX_CAPTURE_FILE_BYTES,
  captureDir,
  type CaptureMode,
  type VisionStreamFn,
} from "./photo-capture.js";

export function registerPhotoCaptureRoutes(
  app: FastifyInstance,
  deps: { db: DB; config: AppConfig; visionStream?: VisionStreamFn },
) {
  const { db, config } = deps;

  app.post("/api/photo-captures", async (req, reply) => {
    const u = requireUser(db, req);
    if (!u) return reply.code(401).send({ error: "login required" });
    if (!req.isMultipart()) return reply.code(400).send({ error: "请使用 multipart/form-data 上传图片" });

    const q = (req.query ?? {}) as { mode?: string };
    const mode: CaptureMode = q.mode === "library" ? "library" : "mistake";

    const inputs: Array<{ name: string; mime: string; buffer: Buffer }> = [];
    const errors: string[] = [];
    const parts = req.parts();
    for await (const part of parts) {
      if (part.type !== "file") continue;
      let buffer: Buffer;
      try {
        buffer = await part.toBuffer();
      } catch {
        errors.push(`${part.filename || "图片"} 读取失败或超过大小限制`);
        continue;
      }
      if (buffer.length === 0) continue;
      if (buffer.length > MAX_CAPTURE_FILE_BYTES) {
        errors.push(`${part.filename} 超过 20MB 限制`);
        continue;
      }
      inputs.push({ name: part.filename || "photo.jpg", mime: part.mimetype || "image/jpeg", buffer });
    }
    if (inputs.length > MAX_CAPTURE_FILES) {
      return reply.code(400).send({ error: `单次最多上传 ${MAX_CAPTURE_FILES} 张照片，本次收到 ${inputs.length} 张` });
    }
    try {
      const row = await createPhotoCapture(db, config, u.id, mode, inputs, deps.visionStream);
      return reply.code(201).send({
        capture: serializeCapture(db, row),
        uploadErrors: errors,
      });
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.get("/api/photo-captures", async (req, reply) => {
    const u = requireUser(db, req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const q = (req.query ?? {}) as { mode?: string };
    const rows = (q.mode === "mistake" || q.mode === "library"
      ? db.prepare("SELECT * FROM photo_captures WHERE user_id = ? AND mode = ? ORDER BY created_at DESC LIMIT 20").all(u.id, q.mode)
      : db.prepare("SELECT * FROM photo_captures WHERE user_id = ? ORDER BY created_at DESC LIMIT 20").all(u.id)) as Parameters<typeof serializeCapture>[1][];
    return {
      captures: rows.map((r) => {
        const full = serializeCapture(db, r);
        const { result: _omit, ...summary } = full;
        void _omit;
        return summary;
      }),
    };
  });

  app.get("/api/photo-captures/:id", async (req, reply) => {
    const u = requireUser(db, req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const row = getCaptureRow(db, id, u.id);
    if (!row) return reply.code(404).send({ error: "拍照记录不存在" });
    return { capture: serializeCapture(db, row) };
  });

  app.get("/api/photo-captures/:id/files/:fileId", async (req, reply) => {
    const u = requireUser(db, req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id, fileId } = req.params as { id: string; fileId: string };
    const row = getCaptureRow(db, id, u.id);
    if (!row) return reply.code(404).send({ error: "拍照记录不存在" });
    const files = JSON.parse(row.files_json || "[]") as Array<{ fileId: string; storedName: string; mime: string; name: string }>;
    const f = files.find((x) => x.fileId === fileId);
    if (!f) return reply.code(404).send({ error: "照片不存在" });
    const fp = path.join(captureDir(config, id), path.basename(f.storedName));
    if (!fs.existsSync(fp)) return reply.code(404).send({ error: "照片文件已被清理" });
    reply.header("Content-Type", f.mime || "image/jpeg");
    reply.header("Cache-Control", "private, max-age=3600");
    return reply.send(fs.createReadStream(fp));
  });

  app.put("/api/photo-captures/:id/draft", async (req, reply) => {
    const u = requireUser(db, req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const row = getCaptureRow(db, id, u.id);
    if (!row) return reply.code(404).send({ error: "拍照记录不存在" });
    if (row.status !== "review") return reply.code(400).send({ error: "当前状态不能保存草稿（仅核对确认阶段可编辑）" });
    const body = (req.body ?? {}) as { title?: string; subject?: string; result?: Record<string, unknown> };
    const prev = JSON.parse(row.result_json || "{}") as Record<string, unknown>;
    const next = body.result && typeof body.result === "object" ? { ...prev, ...body.result } : prev;
    const title = typeof body.title === "string" ? body.title.slice(0, 200) : row.title;
    const subject = typeof body.subject === "string" ? (body.subject.trim() || null) : row.subject;
    db.prepare("UPDATE photo_captures SET title = ?, subject = ?, result_json = ?, updated_at = ? WHERE id = ?")
      .run(title, subject, JSON.stringify(next), new Date().toISOString(), id);
    return { capture: serializeCapture(db, getCaptureRow(db, id)!) };
  });

  app.post("/api/photo-captures/:id/retry", async (req, reply) => {
    const u = requireUser(db, req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const row = getCaptureRow(db, id, u.id);
    if (!row) return reply.code(404).send({ error: "拍照记录不存在" });
    if (row.status !== "failed") return reply.code(400).send({ error: "只有识别失败的记录可以重试" });
    db.prepare("UPDATE photo_captures SET status = 'queued', error = NULL, activity = '排队重新识别…', updated_at = ? WHERE id = ?")
      .run(new Date().toISOString(), id);
    const streamFn = deps.visionStream ?? makeDefaultVisionStreamFn(db, config, u.id);
    void runPhotoCaptureRecognition(db, config, id, streamFn).catch((err) => {
      db.prepare("UPDATE photo_captures SET status = 'failed', error = ?, activity = NULL, updated_at = ? WHERE id = ?")
        .run(err instanceof Error ? err.message : String(err), new Date().toISOString(), id);
    });
    return { capture: serializeCapture(db, getCaptureRow(db, id)!) };
  });

  app.post("/api/photo-captures/:id/commit", async (req, reply) => {
    const u = requireUser(db, req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    try {
      const res = commitPhotoCapture(
        db,
        config,
        id,
        u.id,
        (req.body ?? {}) as Parameters<typeof commitPhotoCapture>[4],
      );
      return { ok: true, ...res };
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });
}
