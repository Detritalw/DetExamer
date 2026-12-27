import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DB } from "./db.js";
import type { AppConfig } from "./config.js";
import { requireUser } from "./auth.js";
import { isImageUpload } from "./photo-capture.js";
import { extractFile } from "./extract.js";
import type { InkAnswer } from "./ink-answer.js";
import { renderInkAnswerPng } from "./ink-answer.js";
import {
  BUILTIN_RUBRICS,
  countEssayLength,
  deleteCustomRubric,
  listCustomRubrics,
  resolveRubricById,
  upsertCustomRubric,
  type EssayRubric,
} from "./essay-rubric.js";
import { buildComparison } from "./essay-anchors.js";
import {
  buildRevisionDraft,
  cleanupSessionMistakeLinks,
  getReviewImages,
  getReviewRow,
  getSessionRow,
  listSessionReviews,
  reviewDir,
  runEssayGrading,
  runEssayTranscription,
  serializeReview,
  serializeSession,
  setEssayInMistakes,
  updateReviewAdjustments,
  type EssayReviewRow,
  type EssaySessionRow,
  type EssayStreamFn,
} from "./essay-review.js";

interface UploadedPart {
  name: string;
  mime: string;
  buffer: Buffer;
}

async function readMultipart(req: FastifyRequest): Promise<{ fields: Record<string, string>; files: UploadedPart[]; fileErrors: string[] }> {
  const fields: Record<string, string> = {};
  const files: UploadedPart[] = [];
  const fileErrors: string[] = [];
  for await (const part of req.parts()) {
    if (part.type === "file") {
      let buffer: Buffer;
      try { buffer = await part.toBuffer(); } catch { fileErrors.push(part.filename || "文件"); continue; }
      if (buffer.length > 0) files.push({ name: part.filename || "upload", mime: part.mimetype || "application/octet-stream", buffer });
    } else if (typeof part.value === "string") {
      fields[part.fieldname] = part.value;
    }
  }
  return { fields, files, fileErrors };
}

function safeParseObj(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || !raw.trim()) return {};
  try { const v = JSON.parse(raw); return v && typeof v === "object" ? (v as Record<string, unknown>) : {}; } catch { return {}; }
}

function strField(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v.trim() : fallback;
}

function cleanExtractedDocText(text: string): string {
  return text
    .replace(/---\s*第\s*\d+\s*页\s*---/g, "\n")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function registerEssayRoutes(
  app: FastifyInstance,
  deps: { db: DB; config: AppConfig; streamFn?: EssayStreamFn },
): void {
  const { db, config } = deps;

  const startGradingAsync = (reviewId: string) => {
    void runEssayGrading(db, config, reviewId, deps.streamFn).catch((e) => {
      const msg = e instanceof Error ? e.message : String(e);
      db.prepare("UPDATE essay_reviews SET status = 'failed', error = ?, activity = NULL, updated_at = ? WHERE id = ?")
        .run(msg.slice(0, 800), new Date().toISOString(), reviewId);
    });
  };

  const startTranscribeAsync = (reviewId: string) => {
    void runEssayTranscription(db, config, reviewId, deps.streamFn).catch((e) => {
      const msg = e instanceof Error ? e.message : String(e);
      db.prepare("UPDATE essay_reviews SET status = 'failed', error = ?, activity = NULL, updated_at = ? WHERE id = ?")
        .run(msg.slice(0, 800), new Date().toISOString(), reviewId);
    });
  };

  function resolveRubricForBody(body: Record<string, unknown>): EssayRubric {
    const sel = strField(body.rubricId) || strField(body.essayKind);
    return resolveRubricById(db, sel || undefined);
  }

  function dimensionDefsAndSnapshot(rubric: EssayRubric, body: Record<string, unknown>) {
    const maxScore = Number(body.maxScore) > 0 ? Math.min(200, Number(body.maxScore)) : rubric.defaultMaxScore;
    const targetRaw = body.customTargetWordCount ?? body.targetWordCount;
    const targetWordCount = targetRaw !== undefined && targetRaw !== "" && Number(targetRaw) >= 0
      ? Math.min(20000, Number(targetRaw))
      : rubric.defaultTargetWordCount;
    const rubricText = strField(body.rubricText) || rubric.promptText;
    const dims = Array.isArray(body.dimensions) && body.dimensions.length
      ? (body.dimensions as Array<Record<string, unknown>>).filter((d) => d && strField(d.label)).map((d, i) => ({
          key: strField(d.key) || `dim_${i}`, label: strField(d.label), maxScore: Number(d.maxScore) > 0 ? Number(d.maxScore) : 10,
        }))
      : rubric.dimensions;
    const snapshot = {
      dimensions: dims,
      bands: rubric.bands,
      targetWordCount,
      wordUnit: rubric.wordUnit,
      maxScore,
    };
    return { maxScore, targetWordCount, rubricText, dims, snapshot };
  }

  function prefillFromQuestion(body: Record<string, unknown>, userId: string): Record<string, unknown> {
    const qid = strField(body.questionId);
    if (!qid) return body;
    const q = db.prepare("SELECT * FROM questions WHERE id = ? AND user_id = ?").get(qid, userId) as
      | Record<string, unknown>
      | undefined;
    if (!q) throw new Error("关联的作文题目不存在");
    const material = String(q.material ?? "").trim();
    const stem = String(q.stem ?? "").trim();
    const next: Record<string, unknown> = { ...body, questionId: qid };
    if (!strField(next.promptMaterial) && !strField(next.promptRequirements)) {
      if (material) {
        next.promptMaterial = material;
        next.promptRequirements = stem;
      } else {
        next.promptMaterial = stem;
      }
    }
    if (!strField(next.subject) || next.subject === "语文") {
      const p = db.prepare("SELECT subject FROM papers WHERE id = ?").get(String(q.paper_id)) as { subject?: string | null } | undefined;
      if (p?.subject && !strField(body.subject)) next.subject = p.subject;
    }
    return next;
  }

  function insertSessionRecord(userId: string, body: Record<string, unknown>): { session: EssaySessionRow; rubric: EssayRubric; snapshot: ReturnType<typeof dimensionDefsAndSnapshot>["snapshot"]; targetWordCount: number } {
    const rubric = resolveRubricForBody(body);
    const { maxScore, targetWordCount, rubricText, snapshot } = dimensionDefsAndSnapshot(rubric, body);
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const subject = strField(body.subject) || rubric.subject;
    const kind = rubric.kind;
    const title = strField(body.title).slice(0, 120) || "未命名作文";
    db.prepare(
      `INSERT INTO essay_sessions (id, user_id, title, subject, essay_kind, max_score, rubric_text, custom_target_word_count, prompt_material, prompt_requirements, question_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id, userId, title, subject || null, kind, maxScore, rubricText,
      targetWordCount > 0 ? targetWordCount : null,
      strField(body.promptMaterial) || null, strField(body.promptRequirements) || null,
      strField(body.questionId) || null, now, now,
    );
    return { session: getSessionRow(db, id)!, rubric, snapshot, targetWordCount };
  }

  function insertReviewRecord(
    session: EssaySessionRow,
    sourceType: string,
    status: string,
    essayText: string,
    imagesOrFiles: UploadedPart[],
    extraMeta: Record<string, unknown>,
    snapshot: Record<string, unknown>,
    wordUnit: "字" | "词",
    explicitParentId?: string | null,
    extraMetaMerge?: Record<string, unknown>,
  ): EssayReviewRow {
    const rows = listSessionReviews(db, session.id);
    const last = rows[rows.length - 1];
    const versionNo = last ? last.version_no + 1 : 1;
    const parentReviewId = explicitParentId !== undefined
      ? explicitParentId
      : (last && last.status === "ready" ? last.id : last?.id ?? null);
    const reviewId = crypto.randomUUID();
    const dir = reviewDir(config, reviewId);
    const metaFiles: Array<{ fileId: string; name: string; mime: string; storedName: string }> = [];
    for (const f of imagesOrFiles) {
      const fileId = crypto.randomUUID();
      const ext = (path.extname(f.name) || (f.mime.includes("png") ? ".png" : ".jpg")).toLowerCase().replace(/[^.a-z0-9]/g, "") || ".jpg";
      const storedName = `${fileId}${ext}`;
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, storedName), f.buffer);
      metaFiles.push({ fileId, name: f.name, mime: f.mime || "image/jpeg", storedName });
    }
    const now = new Date().toISOString();
    const wc = essayText ? countEssayLength(essayText, session.essay_kind, wordUnit).count : 0;
    const meta = { ...snapshotMeta(extraMeta), ...(extraMetaMerge ?? {}), files: metaFiles, rubricSnapshot: snapshot };
    db.prepare(
      `INSERT INTO essay_reviews (id, session_id, user_id, version_no, parent_review_id, essay_text, source_type, source_meta_json, status, activity, word_count, max_score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      reviewId, session.id, session.user_id, versionNo, parentReviewId, essayText, sourceType, JSON.stringify(meta),
      status, status === "transcribing" ? "Blora 正在准备辨认作文原文…" : status === "reviewing" ? "Blora 正在审阅作文…" : null,
      wc, session.max_score, now, now,
    );
    db.prepare("UPDATE essay_sessions SET updated_at = ? WHERE id = ?").run(now, session.id);
    return getReviewRow(db, reviewId)!;
  }

  // ---------- 细则模板接口 ----------
  app.get("/api/essay-rubrics", async (req, reply) => {
    const u = requireUser(db, req);
    if (!u) return reply.code(401).send({ error: "login required" });
    return { builtins: BUILTIN_RUBRICS, custom: listCustomRubrics(db) };
  });

  app.post("/api/essay-rubrics/custom", async (req, reply) => {
    const u = requireUser(db, req);
    if (!u) return reply.code(401).send({ error: "login required" });
    try {
      const item = upsertCustomRubric(db, (req.body ?? {}) as Partial<EssayRubric> & { label?: string });
      return reply.code(201).send({ rubric: item });
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.put("/api/essay-rubrics/custom/:key", async (req, reply) => {
    const u = requireUser(db, req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { key } = req.params as { key: string };
    try {
      const item = upsertCustomRubric(db, (req.body ?? {}) as Partial<EssayRubric> & { label?: string }, key);
      return { rubric: item };
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.delete("/api/essay-rubrics/custom/:key", async (req, reply) => {
    const u = requireUser(db, req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { key } = req.params as { key: string };
    const ok = deleteCustomRubric(db, key);
    if (!ok) return reply.code(404).send({ error: "自定义细则不存在" });
    return { ok: true };
  });

  // ---------- 作文档案与版本接口 ----------
  app.get("/api/essay-sessions", async (req, reply) => {
    const u = requireUser(db, req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const q = (req.query ?? {}) as { archived?: string };
    const rows = (q.archived === "1"
      ? db.prepare("SELECT * FROM essay_sessions WHERE user_id = ? ORDER BY updated_at DESC LIMIT 200").all(u.id)
      : db.prepare("SELECT * FROM essay_sessions WHERE user_id = ? AND archived = 0 ORDER BY updated_at DESC LIMIT 200").all(u.id)) as EssaySessionRow[];
    const items = rows.map((s) => {
      const versions = listSessionReviews(db, s.id);
      const latest = versions[versions.length - 1];
      const readyVersions = versions.filter((v) => v.status === "ready" && v.total_score !== null);
      const lastReady = readyVersions[readyVersions.length - 1];
      const prevReady = readyVersions[readyVersions.length - 2];
      const busy = latest && ["transcribing", "reviewing"].includes(latest.status);
      return {
        ...serializeSession(s),
        versionCount: versions.length,
        latestReadyScore: lastReady?.total_score ?? null,
        latestReadyMaxScore: lastReady?.max_score ?? s.max_score,
        latestBand: lastReady?.band ?? null,
        latestReadyReviewId: lastReady?.id ?? null,
        latestReviewId: latest?.id ?? null,
        latestVersionNo: latest?.version_no ?? 0,
        activeStatus: busy ? latest.status : (latest?.status === "draft" ? "draft" : null),
        activity: busy ? latest.activity : null,
        delta: lastReady && prevReady ? Math.round((lastReady.total_score! - prevReady.total_score!) * 2) / 2 : null,
      };
    });
    return { sessions: items };
  });

  async function parseCreatePayload(req: FastifyRequest): Promise<{ body: Record<string, unknown>; files: UploadedPart[]; fileErrors: string[] }> {
    if (req.isMultipart()) {
      const { fields, files, fileErrors } = await readMultipart(req);
      const meta = { ...safeParseObj(fields.meta), ...safeParseObj(fields.payload) };
      const merged: Record<string, unknown> = { ...fields, ...meta };
      for (const k of ["title", "subject", "essayKind", "rubricId", "rubricText", "promptMaterial", "promptRequirements", "questionId", "sourceType", "mode"]) {
        if (typeof merged[k] === "string") (merged as Record<string, string>)[k] = (merged[k] as string).trim();
      }
      for (const k of ["maxScore", "customTargetWordCount", "targetWordCount"]) {
        if (merged[k] !== undefined && merged[k] !== "") merged[k] = Number(merged[k]);
      }
      if (!merged.ink) {
        const inkRaw = safeParseObj(fields.ink);
        if (inkRaw.format === "ink") merged.ink = inkRaw;
      }
      return { body: merged, files, fileErrors };
    }
    return { body: (req.body ?? {}) as Record<string, unknown>, files: [], fileErrors: [] };
  }

  /** 处理一次作文内容提交（新建档案的第一版，或在已有档案下新增一版）。 */
  async function handleContentCreate(
    userId: string,
    req: FastifyRequest,
    existingSession?: EssaySessionRow,
  ): Promise<{ status: number; payload: Record<string, unknown> }> {
    const { body: rawBody, files, fileErrors } = await parseCreatePayload(req);
    const body = existingSession ? rawBody : prefillFromQuestion(rawBody, userId);
    const text = strField(body.text);
    const ink = (body.ink && typeof body.ink === "object" ? body.ink : null) as InkAnswer | null;
    const mode = strField(body.mode) || strField(body.sourceType);

    if (existingSession && strField(body.promptMaterial) !== existingSession.prompt_material) {
      // 复评时也允许顺手修正题目材料与要求
      const pm = body.promptMaterial !== undefined ? strField(body.promptMaterial) : existingSession.prompt_material;
      const pr = body.promptRequirements !== undefined ? strField(body.promptRequirements) : existingSession.prompt_requirements;
      db.prepare("UPDATE essay_sessions SET prompt_material = ?, prompt_requirements = ?, updated_at = ? WHERE id = ?")
        .run(pm || null, pr || null, new Date().toISOString(), existingSession.id);
    }

    const imageParts = files.filter((f) => isImageUpload(f.name, f.mime));
    const docParts = files.filter((f) => !isImageUpload(f.name, f.mime));
    const inkText = ink && typeof ink.text === "string" ? ink.text.trim() : "";
    const hasInkStrokes = Boolean(ink?.strokes?.some((st) => Array.isArray(st?.points) && st.points.length > 0));
    // 手写板里只打了键盘补充文字、没有笔画时直接按文本作文批改
    const effectiveInk = ink && (hasInkStrokes || !inkText) ? ink : null;
    const effectiveText = text || (!hasInkStrokes && inkText ? inkText : "");

    // 1. 直接文本（打字/粘贴）→ 立即批改
    if (!imageParts.length && !effectiveInk && !docParts.length) {
      const useText = effectiveText;
      if (useText) {
        if (useText.length > 60000) return { status: 400, payload: { error: "正文过长（上限 60000 字）" } };
        const sessInfo = existingSession
          ? { session: getSessionRow(db, existingSession.id)!, snapshot: rubricSnapshotForSession(existingSession) }
          : (() => { const ins = insertSessionRecord(userId, body); return { session: ins.session, snapshot: ins.snapshot }; })();
        const review = insertReviewRecord(sessInfo.session, existingSession ? "revision" : "text", "reviewing", useText, [], { typedDirectly: true }, sessInfo.snapshot, snapshotWordUnit(sessInfo.session), existingSession ? undefined : null);
        startGradingAsync(review.id);
        return {
          status: 201,
          payload: { sessionId: sessInfo.session.id, reviewId: review.id, session: serializeSession(getSessionRow(db, sessInfo.session.id)!), review: serializeReview(getReviewRow(db, review.id)!), ...(fileErrors.length ? { uploadErrors: fileErrors } : {}) },
        };
      }
      return { status: 400, payload: { error: "请填写作文正文，或上传作文照片 / 手写作答" } };
    }

    // 2. 手写笔迹 InkAnswer → 渲染成 PNG 后走视觉转写
    if (effectiveInk && !imageParts.length) {
      const ink = effectiveInk;
      const rendered = renderInkAnswerPng(ink);
      const part: UploadedPart = { name: "手写笔迹.png", mime: "image/png", buffer: rendered.png };
      const sessInfo = existingSession
        ? { session: getSessionRow(db, existingSession.id)!, snapshot: rubricSnapshotForSession(existingSession), rubricWordUnit: snapshotWordUnit(existingSession) }
        : (() => { const ins = insertSessionRecord(userId, body); return { session: ins.session, snapshot: ins.snapshot, rubricWordUnit: ins.rubric.wordUnit }; })();
      const review = insertReviewRecord(sessInfo.session, "ink", "transcribing", "", [part], { ink }, sessInfo.snapshot, sessInfo.rubricWordUnit, existingSession ? undefined : null, { inkText: hasInkStrokes && inkText ? inkText : undefined });
      startTranscribeAsync(review.id);
      return {
        status: 201,
        payload: { sessionId: sessInfo.session.id, reviewId: review.id, session: serializeSession(getSessionRow(db, sessInfo.session.id)!), review: serializeReview(getReviewRow(db, review.id)!, getReviewImages(config, review)) },
      };
    }

    // 3. 文档导入（docx / txt / md / pdf）→ 提取文字后进入 'draft' 供确认
    if (!imageParts.length && docParts.length) {
      const doc = docParts[0];
      const reviewIdForTmp = crypto.randomUUID();
      const tmpDir = reviewDir(config, reviewIdForTmp);
      fs.mkdirSync(tmpDir, { recursive: true });
      const tmpPath = path.join(tmpDir, "source" + (path.extname(doc.name) || ".txt"));
      fs.writeFileSync(tmpPath, doc.buffer);
      try {
        const extracted = await extractFile(tmpPath, doc.mime, doc.name);
        const extractedText = cleanExtractedDocText(extracted.text);
        fs.rmSync(tmpDir, { recursive: true, force: true });
        if (!extractedText) {
          return { status: 400, payload: { error: "未能从文档中提取到正文文字（扫描版 PDF 无文字层时请改用拍照上传）" } };
        }
        const sessInfo = existingSession
          ? { session: getSessionRow(db, existingSession.id)!, snapshot: rubricSnapshotForSession(existingSession), rubricWordUnit: snapshotWordUnit(existingSession) }
          : (() => {
              const ins = insertSessionRecord(userId, body);
              return { session: ins.session, snapshot: ins.snapshot, rubricWordUnit: ins.rubric.wordUnit };
            })();
        // 文档正文先进 draft 让用户扫一眼确认（文档原文件保留作查看附件）
        const review = insertReviewRecord(sessInfo.session, "doc", "draft", extractedText, [], { docName: doc.name, docMime: doc.mime }, sessInfo.snapshot, sessInfo.rubricWordUnit, existingSession ? undefined : null);
        // 把原始文档也存一份方便下载查看
        const origName = `source${path.extname(doc.name) || ".txt"}`;
        fs.mkdirSync(reviewDir(config, review.id), { recursive: true });
        fs.writeFileSync(path.join(reviewDir(config, review.id), origName), doc.buffer);
        const meta = { ...JSON.parse(review.source_meta_json), docStoredName: origName };
        db.prepare("UPDATE essay_reviews SET source_meta_json = ? WHERE id = ?").run(JSON.stringify(meta), review.id);
        return {
          status: 201,
          payload: { sessionId: sessInfo.session.id, reviewId: review.id, session: serializeSession(getSessionRow(db, sessInfo.session.id)!), review: serializeReview(getReviewRow(db, review.id)!), ...(fileErrors.length ? { uploadErrors: fileErrors } : {}) },
        };
      } catch (e) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        return { status: 400, payload: { error: e instanceof Error ? e.message : String(e) } };
      }
    }

    // 4. 拍照 / 图片上传 → 多模态转写 → draft
    if (!imageParts.length) return { status: 400, payload: { error: "请上传 JPG/PNG/WebP 格式的作文照片" } };
    if (imageParts.length > 10) return { status: 400, payload: { error: "单次最多上传 10 张作文照片" } };
    for (const f of imageParts) {
      if (f.buffer.length > 20 * 1024 * 1024) return { status: 400, payload: { error: `图片 ${f.name} 超过 20MB 限制` } };
    }
    const sessInfo = existingSession
      ? { session: getSessionRow(db, existingSession.id)!, snapshot: rubricSnapshotForSession(existingSession), rubricWordUnit: snapshotWordUnit(existingSession) }
      : (() => {
          const ins = insertSessionRecord(userId, body);
          return { session: ins.session, snapshot: ins.snapshot, rubricWordUnit: ins.rubric.wordUnit };
        })();
    const review = insertReviewRecord(sessInfo.session, "photo", "transcribing", "", imageParts, {}, sessInfo.snapshot, sessInfo.rubricWordUnit, existingSession ? undefined : null);
    startTranscribeAsync(review.id);
    return {
      status: 201,
      payload: {
        sessionId: sessInfo.session.id, reviewId: review.id,
        session: serializeSession(getSessionRow(db, sessInfo.session.id)!),
        review: serializeReview(getReviewRow(db, review.id)!, getReviewImages(config, review)),
        ...(fileErrors.length ? { uploadErrors: fileErrors } : {}),
      },
    };
  }

  function snapshotMeta(extra: Record<string, unknown>): Record<string, unknown> {
    return extra && typeof extra === "object" ? extra : {};
  }

  function rubricSnapshotForSession(session: EssaySessionRow): Record<string, unknown> {
    const reviews = listSessionReviews(db, session.id);
    const meta = reviews.length ? JSON.parse(reviews[reviews.length - 1].source_meta_json || "{}") : {};
    if (meta.rubricSnapshot) return meta.rubricSnapshot;
    const rubric = resolveRubricById(db, session.essay_kind);
    return { dimensions: rubric.dimensions, bands: rubric.bands, targetWordCount: session.custom_target_word_count ?? rubric.defaultTargetWordCount, wordUnit: rubric.wordUnit, maxScore: session.max_score };
  }

  function snapshotWordUnit(session: EssaySessionRow): "字" | "词" {
    const snap = rubricSnapshotForSession(session) as { wordUnit?: string };
    return snap.wordUnit === "词" ? "词" : "字";
  }

  app.post("/api/essay-sessions", async (req, reply) => {
    const u = requireUser(db, req);
    if (!u) return reply.code(401).send({ error: "login required" });
    try {
      const res = await handleContentCreate(u.id, req);
      return reply.code(res.status).send(res.payload);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.get("/api/essay-sessions/:id", async (req, reply) => {
    const u = requireUser(db, req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const session = getSessionRow(db, id, u.id);
    if (!session) return reply.code(404).send({ error: "作文档案不存在" });
    const q = (req.query ?? {}) as { reviewId?: string };
    const versions = listSessionReviews(db, session.id);
    let prevScore: number | null = null;
    const versionSummaries = versions.map((v) => {
      const delta = v.status === "ready" && v.total_score !== null && prevScore !== null
        ? Math.round((v.total_score - prevScore) * 2) / 2
        : null;
      if (v.status === "ready" && v.total_score !== null) prevScore = v.total_score;
      return {
        id: v.id, versionNo: v.version_no, parentReviewId: v.parent_review_id,
        status: v.status, activity: v.activity, sourceType: v.source_type,
        totalScore: v.total_score, maxScore: v.max_score ?? session.max_score, band: v.band,
        wordCount: v.word_count, inMistakes: Boolean(v.in_mistakes), delta, error: v.error,
        createdAt: v.created_at, updatedAt: v.updated_at,
      };
    });
    const targetReview = (q.reviewId ? getReviewRow(db, q.reviewId, u.id) : null) ?? versions[versions.length - 1] ?? null;
    const review = targetReview && targetReview.session_id === session.id
      ? serializeReview(targetReview, getReviewImages(config, targetReview))
      : null;
    return {
      session: serializeSession(getSessionRow(db, id)!),
      rubricInfo: { rubricText: session.rubric_text, targetWordCount: session.custom_target_word_count ?? rubricSnapshotTarget(session) },
      versions: versionSummaries,
      review,
    };
  });

  function rubricSnapshotTarget(session: EssaySessionRow): number {
    const s = rubricSnapshotForSession(session) as { targetWordCount?: number };
    return s.targetWordCount ?? 0;
  }

  app.delete("/api/essay-sessions/:id", async (req, reply) => {
    const u = requireUser(db, req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const session = getSessionRow(db, id, u.id);
    if (!session) return reply.code(404).send({ error: "作文档案不存在" });
    const versions = listSessionReviews(db, session.id);
    cleanupSessionMistakeLinks(db, session.id, u.id);
    db.prepare("DELETE FROM essay_sessions WHERE id = ? AND user_id = ?").run(id, u.id);
    for (const v of versions) {
      try { fs.rmSync(reviewDir(config, v.id), { recursive: true, force: true }); } catch { /* ignore */ }
    }
    return { ok: true };
  });

  app.post("/api/essay-sessions/:id/reviews", async (req, reply) => {
    const u = requireUser(db, req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const session = getSessionRow(db, id, u.id);
    if (!session) return reply.code(404).send({ error: "作文档案不存在" });
    try {
      const res = await handleContentCreate(u.id, req, session);
      return reply.code(res.status).send(res.payload);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post("/api/essay-reviews/:reviewId/start", async (req, reply) => {
    const u = requireUser(db, req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { reviewId } = req.params as { reviewId: string };
    const review = getReviewRow(db, reviewId, u.id);
    if (!review) return reply.code(404).send({ error: "批改版本不存在" });
    if (review.status === "reviewing" || review.status === "transcribing") {
      return reply.code(409).send({ error: "该版本正在处理中，请稍候" });
    }
    const body = (req.body ?? {}) as { text?: string; promptMaterial?: string; promptRequirements?: string; title?: string };
    const text = String(body.text ?? review.essay_text ?? "").trim();
    if (!text) return reply.code(400).send({ error: "请先确认作文正文不为空" });
    const now = new Date().toISOString();
    db.transaction(() => {
      db.prepare("UPDATE essay_reviews SET essay_text = ?, word_count = ?, status = 'reviewing', error = NULL, activity = ?, updated_at = ? WHERE id = ?")
        .run(text, countEssayLength(text, getSessionRow(db, review.session_id)!.essay_kind, snapshotWordUnit(getSessionRow(db, review.session_id)!)).count, "Blora 正在对照评分细则审阅立意与结构…", now, review.id);
      const s = getSessionRow(db, review.session_id)!;
      db.prepare("UPDATE essay_sessions SET title = ?, prompt_material = ?, prompt_requirements = ?, updated_at = ? WHERE id = ?")
        .run(strField(body.title) || s.title, body.promptMaterial !== undefined ? strField(body.promptMaterial) || null : s.prompt_material, body.promptRequirements !== undefined ? strField(body.promptRequirements) || null : s.prompt_requirements, now, s.id);
    })();
    startGradingAsync(review.id);
    const updated = getReviewRow(db, reviewId)!;
    return { review: serializeReview(updated, getReviewImages(config, updated)), session: serializeSession(getSessionRow(db, review.session_id)!) };
  });

  app.post("/api/essay-reviews/:reviewId/retry", async (req, reply) => {
    const u = requireUser(db, req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { reviewId } = req.params as { reviewId: string };
    const review = getReviewRow(db, reviewId, u.id);
    if (!review) return reply.code(404).send({ error: "批改版本不存在" });
    if (["transcribing", "reviewing"].includes(review.status)) return reply.code(409).send({ error: "该版本正在处理中" });
    const images = getReviewImages(config, review);
    if (!review.essay_text.trim() && images.length) {
      startTranscribeAsync(review.id);
    } else if (review.essay_text.trim()) {
      startGradingAsync(review.id);
    } else {
      return reply.code(400).send({ error: "没有可用于重试的作文正文或照片" });
    }
    const updated = getReviewRow(db, reviewId)!;
    return { review: serializeReview(updated, images) };
  });

  const handleAdjustments = async (req: FastifyRequest, reply: import("fastify").FastifyReply) => {
    const u = requireUser(db, req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { reviewId } = req.params as { reviewId: string };
    const updated = updateReviewAdjustments(db, u.id, reviewId, (req.body ?? {}) as Parameters<typeof updateReviewAdjustments>[3]);
    if (!updated) return reply.code(404).send({ error: "批改版本不存在" });
    return { review: serializeReview(updated, getReviewImages(config, updated)) };
  };
  app.put("/api/essay-reviews/:reviewId/typos", handleAdjustments);
  app.put("/api/essay-reviews/:reviewId/deductions", handleAdjustments);

  app.post("/api/essay-reviews/:reviewId/draft-next", async (req, reply) => {
    const u = requireUser(db, req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { reviewId } = req.params as { reviewId: string };
    const body = (req.body ?? {}) as { selectedAnnotationIds?: string[] };
    const res = buildRevisionDraft(db, u.id, reviewId, Array.isArray(body.selectedAnnotationIds) ? body.selectedAnnotationIds : undefined);
    if (!res) return reply.code(404).send({ error: "批改版本不存在" });
    return { suggestedText: res.text, appliedIds: res.appliedIds };
  });

  app.post("/api/essay-reviews/:reviewId/mistakes", async (req, reply) => {
    const u = requireUser(db, req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { reviewId } = req.params as { reviewId: string };
    try {
      const r = setEssayInMistakes(db, u.id, reviewId, true);
      return { ok: true, ...r };
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.delete("/api/essay-reviews/:reviewId/mistakes", async (req, reply) => {
    const u = requireUser(db, req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { reviewId } = req.params as { reviewId: string };
    try {
      const r = setEssayInMistakes(db, u.id, reviewId, false);
      return { ok: true, ...r };
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.get("/api/essay-sessions/:id/compare", async (req, reply) => {
    const u = requireUser(db, req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { id } = req.params as { id: string };
    const session = getSessionRow(db, id, u.id);
    if (!session) return reply.code(404).send({ error: "作文档案不存在" });
    const q = (req.query ?? {}) as { from?: string; to?: string };
    const versions = listSessionReviews(db, session.id);
    const from = (q.from ? versions.find((v) => v.id === q.from || String(v.version_no) === q.from) : null) ?? versions.find((v) => v.status === "ready");
    const to = (q.to ? versions.find((v) => v.id === q.to || String(v.version_no) === q.to) : null) ?? [...versions].reverse().find((v) => v.status === "ready");
    if (!from || !to || from.total_score === null || to.total_score === null) return reply.code(400).send({ error: "请选择两个已完成批改的版本进行对比" });
    const toAnns = JSON.parse(to.annotations_json || "[]");
    const comparison = buildComparison({
      prevScore: from.total_score, currentScore: to.total_score, maxScore: session.max_score,
      prevDimensions: JSON.parse(from.dimensions_json || "[]"), currentDimensions: JSON.parse(to.dimensions_json || "[]"),
      prevAnnotations: JSON.parse(from.annotations_json || "[]"), currentAnnotations: toAnns,
      currentText: to.essay_text, rawVerdicts: [],
    });
    return { comparison: { ...comparison, fromVersion: from.version_no, toVersion: to.version_no, crossVersion: true, summary: "" } };
  });

  app.get("/api/essay-reviews/:reviewId/files/:fileId", async (req, reply) => {
    const u = requireUser(db, req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { reviewId, fileId } = req.params as { reviewId: string; fileId: string };
    const review = getReviewRow(db, reviewId, u.id);
    if (!review) return reply.code(404).send({ error: "批改版本不存在" });
    const files = (JSON.parse(review.source_meta_json || "{}") as { files?: Array<{ fileId: string; storedName: string; mime: string }> }).files ?? [];
    const f = files.find((x) => x.fileId === fileId);
    if (!f) return reply.code(404).send({ error: "文件不存在" });
    const fp = path.join(reviewDir(config, review.id), path.basename(f.storedName));
    if (!fs.existsSync(fp)) return reply.code(404).send({ error: "文件已被清理" });
    reply.header("Content-Type", f.mime || "image/jpeg");
    reply.header("Cache-Control", "private, max-age=3600");
    return reply.send(fs.createReadStream(fp));
  });

  // 题库作文题预填数据（供内嵌「作文精细批改」入口跳转预填题目材料与要求）
  app.get("/api/essay-question-prefill/:questionId", async (req, reply) => {
    const u = requireUser(db, req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { questionId } = req.params as { questionId: string };
    const q = db.prepare("SELECT q.*, p.subject AS paper_subject, p.title AS paper_title FROM questions q JOIN papers p ON p.id = q.paper_id WHERE q.id = ? AND q.user_id = ?")
      .get(questionId, u.id) as Record<string, unknown> | undefined;
    if (!q) return reply.code(404).send({ error: "题目不存在" });
    const material = String(q.material ?? "").trim();
    const stem = String(q.stem ?? "").trim();
    return {
      questionId: String(q.id),
      type: q.type,
      subject: q.paper_subject ?? "语文",
      stem, material,
      promptMaterial: material || stem,
      promptRequirements: material ? stem : "",
    };
  });
}
