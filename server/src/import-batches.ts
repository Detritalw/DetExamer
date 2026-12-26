import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { once } from "node:events";
import type { DB } from "./db.js";
import type { AppConfig } from "./config.js";
import { extractFile } from "./extract.js";
import { getAgentSettings } from "./agent-settings.js";
import { createNotification } from "./notifications.js";
import type { AgentRunFn } from "./import.js";
import { refreshBatchStatus, type ParseQueue } from "./parse-queue.js";
import {
  IMPORT_PLAN_SCHEMA,
  deriveGroupTitle,
  heuristicGroupFiles,
  heuristicRole,
  ignoredFileReason,
  isPaperRole,
  isQuestionRole,
  naturalCompare,
  roleSortRank,
  sanitizeRelPath,
  computeGroupWarnings,
  ROLE_LABELS,
  type PaperRole,
} from "./import-utils.js";

export const MAX_FILE_BYTES = Number(process.env.DETEXAM_MAX_FILE_BYTES || 20 * 1024 * 1024);
export const MAX_BATCH_FILES = Number(process.env.DETEXAM_MAX_BATCH_FILES || 500);
export const MAX_BATCH_BYTES = Number(process.env.DETEXAM_MAX_BATCH_BYTES || 1024 * 1024 * 1024);

export interface ImportBatchRow {
  id: string;
  user_id: string;
  mode: string;
  status: string;
  assess_error: string | null;
  auto_confirm_threshold: number;
  created_at: string;
  updated_at: string;
}

export interface ImportGroupRow {
  id: string;
  batch_id: string;
  user_id: string;
  temp_key: string;
  title: string;
  subject: string | null;
  confidence: number;
  reason: string | null;
  warnings_json: string;
  source: string;
  confirmed: number;
  status: string;
  paper_id: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface ImportFileRow {
  id: string;
  batch_id: string;
  group_id: string | null;
  user_id: string;
  name: string;
  rel_path: string;
  ext: string;
  mime: string;
  bytes: number;
  sha256: string;
  stored_path: string;
  extracted_path: string | null;
  status: string;
  error: string | null;
  page_count: number | null;
  sample_text: string | null;
  role: PaperRole | null;
  role_source: string | null;
  confidence: number | null;
  sort_order: number;
  excluded: number;
  duplicate_of_file_id: string | null;
  existing_paper_id: string | null;
  created_at: string;
  updated_at: string;
}

const assessingBatches = new Set<string>();

export function stagingDirFor(config: AppConfig, batchId: string): string {
  return path.join(config.dataDir, "import-staging", batchId);
}

function guessMime(name: string, provided: string): string {
  if (provided && provided !== "application/octet-stream") return provided;
  const ext = path.extname(name).toLowerCase();
  const map: Record<string, string> = {
    ".pdf": "application/pdf",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".md": "text/markdown",
    ".markdown": "text/markdown",
    ".txt": "text/plain",
    ".csv": "text/csv",
    ".json": "application/json",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".bmp": "image/bmp",
  };
  return map[ext] || provided || "application/octet-stream";
}

export function createImportBatch(
  db: DB,
  userId: string,
  opts: { mode?: "preview" | "auto"; autoConfirmThreshold?: number } = {},
): ImportBatchRow {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const threshold =
    typeof opts.autoConfirmThreshold === "number" && Number.isFinite(opts.autoConfirmThreshold)
      ? Math.min(0.99, Math.max(0.5, opts.autoConfirmThreshold))
      : 0.85;
  db.prepare(
    `INSERT INTO import_batches (id, user_id, mode, status, auto_confirm_threshold, created_at, updated_at)
     VALUES (?, ?, ?, 'uploading', ?, ?, ?)`,
  ).run(id, userId, opts.mode === "auto" ? "auto" : "preview", threshold, now, now);
  return db.prepare("SELECT * FROM import_batches WHERE id = ?").get(id) as ImportBatchRow;
}

export function ownedBatch(db: DB, userId: string, batchId: string): ImportBatchRow | undefined {
  return db.prepare("SELECT * FROM import_batches WHERE id = ? AND user_id = ?").get(batchId, userId) as
    | ImportBatchRow
    | undefined;
}

export interface UploadedPartLike {
  filename: string;
  mimetype: string;
  file: AsyncIterable<Buffer | Uint8Array> & { resume?: () => void; truncated?: boolean };
}

export async function saveUploadedFileToBatch(
  db: DB,
  config: AppConfig,
  batch: ImportBatchRow,
  part: UploadedPartLike,
  relPathOverride?: string,
): Promise<{ file: ImportFileRow; error: null } | { file: null; error: string }> {
  const countRow = db.prepare("SELECT COUNT(*) AS n FROM import_files WHERE batch_id = ?").get(batch.id) as { n: number };
  if (countRow.n >= MAX_BATCH_FILES) {
    return { file: null, error: `单批最多上传 ${MAX_BATCH_FILES} 个文件，请分批导入` };
  }

  const batchDir = stagingDirFor(config, batch.id);
  fs.mkdirSync(batchDir, { recursive: true });
  const fileId = crypto.randomUUID();
  const relPath = sanitizeRelPath(relPathOverride || part.filename, part.filename || "file");
  const name = path.basename(relPath) || part.filename || "file";
  const rawExt = path.extname(name).slice(0, 12).toLowerCase();
  const ext = rawExt || ".bin";
  const mime = guessMime(name, part.mimetype);
  const tmpPath = path.join(batchDir, `${fileId}.uploading`);
  const finalPath = path.join(batchDir, `${fileId}${ext}`);

  const hash = crypto.createHash("sha256");
  const out = fs.createWriteStream(tmpPath, { flags: "wx" });
  let bytes = 0;
  try {
    for await (const raw of part.file) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      bytes += chunk.length;
      if (bytes > MAX_FILE_BYTES) {
        throw Object.assign(new Error(`文件超过 ${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB 大小限制`), { statusCode: 413 });
      }
      hash.update(chunk);
      if (!out.write(chunk)) await once(out, "drain");
    }
    if (part.file.truncated) {
      throw Object.assign(new Error(`文件超过 ${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB 大小限制`), { statusCode: 413 });
    }
    await new Promise<void>((resolve, reject) => {
      out.end((err?: Error | null) => (err ? reject(err) : resolve()));
    });
  } catch (err) {
    out.destroy();
    fs.rmSync(tmpPath, { force: true });
    const msg = err instanceof Error ? err.message : String(err);
    return { file: null, error: `${name}：${msg}` };
  }

  const now = new Date().toISOString();
  const sha256 = hash.digest("hex");

  const insertRow = (values: {
    storedPath: string;
    status: string;
    error: string | null;
    excluded: number;
    role: PaperRole | null;
    dupOf?: string | null;
    existingPaperId?: string | null;
  }) => {
    const maxOrder = (db.prepare("SELECT COALESCE(MAX(sort_order), -1) AS m FROM import_files WHERE batch_id = ?").get(batch.id) as { m: number }).m;
    db.prepare(
      `INSERT INTO import_files (
        id, batch_id, group_id, user_id, name, rel_path, ext, mime, bytes, sha256, stored_path,
        status, error, role, role_source, sort_order, excluded, duplicate_of_file_id, existing_paper_id, created_at, updated_at
      ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'rule', ?, ?, ?, ?, ?, ?)`,
    ).run(
      fileId,
      batch.id,
      batch.user_id,
      name,
      relPath,
      ext,
      mime,
      bytes,
      sha256,
      values.storedPath,
      values.status,
      values.error,
      values.role,
      maxOrder + 1,
      values.excluded,
      values.dupOf ?? null,
      values.existingPaperId ?? null,
      now,
      now,
    );
    touchBatchUploading(db, batch.id);
    return db.prepare("SELECT * FROM import_files WHERE id = ?").get(fileId) as ImportFileRow;
  };

  const ignored = ignoredFileReason(relPath);
  if (ignored) {
    fs.rmSync(tmpPath, { force: true });
    return { file: insertRow({ storedPath: "", status: "skipped", error: ignored, excluded: 1, role: null }), error: null };
  }

  const dupInBatch = db
    .prepare(
      `SELECT id FROM import_files
       WHERE batch_id = ? AND sha256 = ? AND status IN ('ready', 'committed') AND excluded = 0
       ORDER BY created_at ASC LIMIT 1`,
    )
    .get(batch.id, sha256) as { id: string } | undefined;
  if (dupInBatch) {
    fs.rmSync(tmpPath, { force: true });
    return {
      file: insertRow({
        storedPath: "",
        status: "duplicate",
        error: "与本次上传的另一个文件内容完全相同，已自动去重",
        excluded: 1,
        role: heuristicRole(relPath),
        dupOf: dupInBatch.id,
      }),
      error: null,
    };
  }

  const totalRow = db.prepare("SELECT COALESCE(SUM(bytes), 0) AS s FROM import_files WHERE batch_id = ?").get(batch.id) as { s: number };
  if (totalRow.s + bytes > MAX_BATCH_BYTES) {
    fs.rmSync(tmpPath, { force: true });
    return { file: null, error: `${name}：本批次总大小超过 ${Math.round(MAX_BATCH_BYTES / 1024 / 1024)}MB 上限` };
  }

  const dupInLibrary = db
    .prepare(
      `SELECT f.paper_id FROM files f
       INNER JOIN papers p ON p.id = f.paper_id
       WHERE p.user_id = ? AND f.sha256 = ? AND f.paper_id IS NOT NULL
       LIMIT 1`,
    )
    .get(batch.user_id, sha256) as { paper_id: string } | undefined;

  fs.renameSync(tmpPath, finalPath);
  const role = heuristicRole(relPath);
  if (dupInLibrary) {
    return {
      file: insertRow({
        storedPath: finalPath,
        status: "ready",
        error: null,
        excluded: 1,
        role,
        existingPaperId: dupInLibrary.paper_id,
      }),
      error: null,
    };
  }

  return { file: insertRow({ storedPath: finalPath, status: "ready", error: null, excluded: 0, role }), error: null };
}

function touchBatchUploading(db: DB, batchId: string): void {
  db.prepare("UPDATE import_batches SET status = 'uploading', updated_at = ? WHERE id = ? AND status IN ('uploading', 'review')").run(
    new Date().toISOString(),
    batchId,
  );
}

/** Extract page counts and text samples (concurrency capped at 3) so Agent grouping is evidence-based. */
export async function enrichBatchFiles(db: DB, config: AppConfig, batchId: string): Promise<void> {
  const pending = db
    .prepare(
      `SELECT * FROM import_files
       WHERE batch_id = ? AND status = 'ready' AND excluded = 0 AND page_count IS NULL
       ORDER BY sort_order, rowid`,
    )
    .all(batchId) as ImportFileRow[];
  if (pending.length === 0) return;

  let idx = 0;
  const worker = async () => {
    while (idx < pending.length) {
      const row = pending[idx++];
      try {
        const extracted = await extractFile(row.stored_path, row.mime, row.name);
        const text = extracted.text || "";
        let sample = text.slice(0, 1100);
        if (text.length > 1700) sample += `\n...\n${text.slice(-550)}`;
        const pageCount = extracted.kind === "image" ? 1 : extracted.pageCount;
        let extractedPath: string | null = null;
        if (text) {
          extractedPath = path.join(stagingDirFor(config, batchId), `${row.id}.txt`);
          fs.mkdirSync(path.dirname(extractedPath), { recursive: true });
          fs.writeFileSync(extractedPath, text, "utf8");
        }
        const refinedRole = row.role_source === "user" && isPaperRole(row.role)
          ? row.role
          : extracted.kind === "image"
            ? (row.role ?? heuristicRole(row.rel_path))
            : heuristicRole(row.rel_path, sample);
        db.prepare(
          `UPDATE import_files SET page_count = ?, sample_text = ?, extracted_path = ?, role = ?, role_source = COALESCE(role_source, 'rule'), updated_at = ? WHERE id = ?`,
        ).run(pageCount, sample, extractedPath, refinedRole, new Date().toISOString(), row.id);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        db.prepare("UPDATE import_files SET status = 'error', error = ?, excluded = 1, updated_at = ? WHERE id = ?").run(
          `内容提取失败：${msg.slice(0, 240)}`,
          new Date().toISOString(),
          row.id,
        );
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, pending.length) }, () => worker()));
}

function deriveSubjectFromText(files: ImportFileRow[]): string | null {
  const hay = files.map((f) => `${f.rel_path}\n${(f.sample_text || "").slice(0, 300)}`).join("\n");
  const subjects = ["语文", "数学", "英语", "物理", "化学", "生物", "政治", "历史", "地理", "道德与法治", "科学", "信息技术"];
  for (const s of subjects) if (hay.includes(s)) return s === "道德与法治" ? "政治" : s;
  return null;
}

function partitionCandidates(files: ImportFileRow[], maxSize = 100): ImportFileRow[][] {
  const byTop = new Map<string, ImportFileRow[]>();
  for (const f of files) {
    const rel = f.rel_path;
    const top = rel.includes("/") ? rel.slice(0, rel.indexOf("/")) : "\u0000root";
    if (!byTop.has(top)) byTop.set(top, []);
    byTop.get(top)!.push(f);
  }
  const keys = Array.from(byTop.keys()).sort((a, b) => naturalCompare(a, b));
  const chunks: ImportFileRow[][] = [];
  let cur: ImportFileRow[] = [];
  for (const k of keys) {
    const bucket = byTop.get(k)!.slice().sort((a, b) => naturalCompare(a.rel_path, b.rel_path));
    for (let i = 0; i < bucket.length; i += maxSize) {
      const piece = bucket.slice(i, i + maxSize);
      if (cur.length > 0 && cur.length + piece.length > maxSize) {
        chunks.push(cur);
        cur = [];
      }
      cur.push(...piece);
    }
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

function applyPlanGroupsToDb(
  db: DB,
  batchId: string,
  userId: string,
  plan: Array<{
    key?: string;
    title?: string | null;
    subject?: string | null;
    confidence?: number | null;
    reason?: string | null;
    source: string;
    files: Array<{ fileId: string; role: PaperRole; confidence?: number | null }>;
  }>,
): void {
  // Remove prior unconfirmed groups; committed groups & files are untouched.
  const unconfirmed = db.prepare("SELECT id FROM import_groups WHERE batch_id = ? AND confirmed = 0").all(batchId) as Array<{ id: string }>;
  for (const g of unconfirmed) {
    db.prepare("UPDATE import_files SET group_id = NULL WHERE group_id = ? AND status = 'ready'").run(g.id);
    db.prepare("DELETE FROM import_groups WHERE id = ?").run(g.id);
  }

  const candidateStmt = db.prepare(
    "SELECT * FROM import_files WHERE id = ? AND batch_id = ? AND user_id = ? AND status = 'ready'",
  );
  const assigned = new Set<string>();
  const now = new Date().toISOString();
  let sortOrder = 0;
  for (const g of plan) {
    const validFiles: Array<{ row: ImportFileRow; role: PaperRole; confidence: number | null }> = [];
    for (const item of g.files) {
      if (assigned.has(item.fileId)) continue;
      const row = candidateStmt.get(item.fileId, batchId, userId) as ImportFileRow | undefined;
      if (!row) continue;
      assigned.add(item.fileId);
      validFiles.push({ row, role: isPaperRole(item.role) ? item.role : row.role ?? heuristicRole(row.rel_path), confidence: item.confidence ?? null });
    }
    if (validFiles.length === 0) continue;
    validFiles.sort((a, b) => roleSortRank(a.role) - roleSortRank(b.role) || naturalCompare(a.row.rel_path, b.row.rel_path));
    const groupId = crypto.randomUUID();
    const title =
      (g.title || "").trim().slice(0, 200) ||
      deriveGroupTitle(validFiles.map((v) => ({ name: v.row.name, relPath: v.row.rel_path, role: v.role })));
    const subject = g.subject?.trim() || deriveSubjectFromText(validFiles.map((v) => v.row));
    const confidence = Math.min(1, Math.max(0, typeof g.confidence === "number" ? g.confidence : 0.7));
    db.prepare(
      `INSERT INTO import_groups (id, batch_id, user_id, temp_key, title, subject, confidence, reason, warnings_json, source, confirmed, status, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, 0, 'pending', ?, ?, ?)`,
    ).run(groupId, batchId, userId, g.key || `g-${sortOrder}`, title, subject, confidence, g.reason || null, g.source, sortOrder, now, now);
    validFiles.forEach((v, i) => {
      db.prepare(
        "UPDATE import_files SET group_id = ?, role = ?, role_source = ?, confidence = ?, sort_order = ?, updated_at = ? WHERE id = ?",
      ).run(groupId, v.role, g.source === "agent" ? "agent" : "rule", v.confidence ?? confidence, i, now, v.row.id);
    });
    sortOrder++;
  }
}

function heuristicFallbackPlan(candidates: ImportFileRow[]) {
  return heuristicGroupFiles(
    candidates.map((f) => ({ id: f.id, name: f.name, relPath: f.rel_path, role: f.role ?? heuristicRole(f.rel_path, f.sample_text || "") })),
  ).map((g) => ({
    key: g.key,
    title: g.title,
    subject: g.subject,
    confidence: g.confidence,
    reason: g.reason,
    source: "rule",
    files: g.files.map((it) => ({ fileId: it.fileId, role: it.role, confidence: g.confidence })),
  }));
}

export interface PlanFileInput {
  fileId: string;
  role?: string;
  excluded?: boolean;
}

export interface PlanGroupInput {
  id?: string;
  key?: string;
  title?: string;
  subject?: string | null;
  confidence?: number;
  reason?: string | null;
  files: PlanFileInput[];
}

/**
 * Reconcile user-edited pending groups from local UI state (or Agent tool edits) with DB.
 * Omitted existing pending groups are removed and their files released to unassigned.
 */
export function applyPlanEdits(
  db: DB,
  batchId: string,
  userId: string,
  desired: PlanGroupInput[],
): void {
  const existingPending = db
    .prepare("SELECT * FROM import_groups WHERE batch_id = ? AND confirmed = 0 AND paper_id IS NULL")
    .all(batchId) as ImportGroupRow[];
  const existingById = new Map(existingPending.map((g) => [g.id, g]));
  const keepIds = new Set<string>();
  const now = new Date().toISOString();

  db.transaction(() => {
    // First release all pending files so reassignments across groups are clean.
    for (const g of existingPending) {
      db.prepare("UPDATE import_files SET group_id = NULL WHERE group_id = ? AND status IN ('ready', 'staged')").run(g.id);
    }

    desired.forEach((d, idx) => {
      const prior = d.id ? existingById.get(d.id) : undefined;
      const groupId = prior ? prior.id : crypto.randomUUID();

      const cleanedItems: Array<{ row: ImportFileRow; role: PaperRole; excluded: number }> = [];
      const seen = new Set<string>();
      for (const f of d.files || []) {
        if (seen.has(f.fileId)) continue;
        seen.add(f.fileId);
        const row = db
          .prepare("SELECT * FROM import_files WHERE id = ? AND batch_id = ? AND user_id = ?")
          .get(f.fileId, batchId, userId) as ImportFileRow | undefined;
        if (!row || row.status !== "ready") continue;
        // Do not steal files already committed into a paper (their status would be committed anyway).
        const role: PaperRole = isPaperRole(f.role) ? f.role : isPaperRole(row.role) ? row.role : heuristicRole(row.rel_path);
        const excluded = f.excluded ? 1 : 0;
        cleanedItems.push({ row, role, excluded });
      }
      if (cleanedItems.filter((c) => !c.excluded).length === 0) return;
      if (prior) keepIds.add(prior.id);

      const nonExcluded = cleanedItems.filter((c) => !c.excluded);
      const title = (d.title || prior?.title || "").trim().slice(0, 200) ||
        deriveGroupTitle(nonExcluded.map((c) => ({ name: c.row.name, relPath: c.row.rel_path, role: c.role })));
      const subject = d.subject !== undefined ? (d.subject?.trim() || null) : prior ? prior.subject : deriveSubjectFromText(nonExcluded.map((c) => c.row));
      const confidence = typeof d.confidence === "number" ? Math.min(1, Math.max(0, d.confidence)) : prior?.confidence ?? 0.9;

      if (prior) {
        db.prepare(
          `UPDATE import_groups SET title = ?, subject = ?, confidence = ?, reason = COALESCE(?, reason), source = 'user', sort_order = ?, updated_at = ? WHERE id = ?`,
        ).run(title, subject, confidence, d.reason ?? null, idx, now, prior.id);
      } else {
        db.prepare(
          `INSERT INTO import_groups (id, batch_id, user_id, temp_key, title, subject, confidence, reason, warnings_json, source, confirmed, status, sort_order, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', 'user', 0, 'pending', ?, ?, ?)`,
        ).run(groupId, batchId, userId, d.key || `user-${idx}-${groupId.slice(0, 8)}`, title, subject, confidence, d.reason || "用户手动调整分组", idx, now, now);
      }

      cleanedItems.forEach((c, i) => {
        const roleChanged = c.row.role !== c.role;
        db.prepare(
          "UPDATE import_files SET group_id = ?, role = ?, role_source = CASE WHEN ? = 1 THEN 'user' ELSE role_source END, sort_order = ?, excluded = ?, updated_at = ? WHERE id = ?",
        ).run(groupId, c.role, roleChanged ? 1 : 0, i, c.excluded, now, c.row.id);
      });
    });

    for (const g of existingPending) {
      if (!keepIds.has(g.id)) {
        db.prepare("DELETE FROM import_groups WHERE id = ? AND confirmed = 0").run(g.id);
      }
    }
    refreshBatchStatus(db, batchId);
  })();
}

export interface ConfirmError {
  groupId: string;
  title: string;
  error: string;
}

export interface ConfirmResult {
  confirmedGroupIds: string[];
  paperIds: string[];
  errors: ConfirmError[];
}

export function confirmBatchGroups(
  db: DB,
  config: AppConfig,
  queue: ParseQueue,
  batchId: string,
  opts: { mode: "all" | "ids" | "auto"; groupIds?: string[] },
): ConfirmResult {
  const batch = db.prepare("SELECT * FROM import_batches WHERE id = ?").get(batchId) as ImportBatchRow;
  const now = new Date().toISOString();
  if (batch.status === "uploading" || batch.status === "assessing") {
    db.prepare("UPDATE import_batches SET status = 'review', updated_at = ? WHERE id = ?").run(now, batchId);
  }

  const allPending = db
    .prepare("SELECT * FROM import_groups WHERE batch_id = ? AND confirmed = 0 AND paper_id IS NULL ORDER BY sort_order, created_at")
    .all(batchId) as ImportGroupRow[];
  const idFilter = opts.groupIds ? new Set(opts.groupIds) : null;
  const targets = allPending.filter((g) => {
    if (opts.mode === "all") return true;
    if (opts.mode === "ids") return idFilter?.has(g.id) ?? false;
    return g.confidence >= batch.auto_confirm_threshold;
  });

  const result: ConfirmResult = { confirmedGroupIds: [], paperIds: [], errors: [] };
  const insertFileStmt = db.prepare(
    `INSERT INTO files (id, user_id, paper_id, kind, name, mime, sha256, bytes, width, height, page, role, rel_path, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?)`,
  );

  for (const group of targets) {
    const files = (db.prepare("SELECT * FROM import_files WHERE group_id = ? AND excluded = 0 AND status = 'ready'").all(group.id) as ImportFileRow[])
      .sort((a, b) => roleSortRank(a.role) - roleSortRank(b.role) || naturalCompare(a.rel_path, b.rel_path));

    if (files.length === 0) {
      result.errors.push({ groupId: group.id, title: group.title, error: "分组内没有可导入的文件" });
      continue;
    }
    if (!files.some((f) => isQuestionRole(f.role))) {
      result.errors.push({ groupId: group.id, title: group.title, error: "这组只有答案/解析文件，请把对应题目卷拖入该组，或把其中题目文件的角色改为「题目」" });
      continue;
    }
    const missingDisk = files.find((f) => !fs.existsSync(f.stored_path));
    if (missingDisk) {
      result.errors.push({ groupId: group.id, title: group.title, error: `文件 ${missingDisk.name} 的暂存数据已不存在，请重新上传` });
      continue;
    }

    const paperId = crypto.randomUUID();
    const paperDir = path.join(config.filesDir, paperId);
    try {
      fs.mkdirSync(paperDir, { recursive: true });
      const createdFileIds: string[] = [];
      let pageCount = 0;
      const combinedHash = crypto.createHash("sha256");
      db.transaction(() => {
        files.forEach((f, i) => {
          const storedName = `source${i}${f.ext || path.extname(f.name).toLowerCase()}`;
          fs.copyFileSync(f.stored_path, path.join(paperDir, storedName));
          const fileId = crypto.randomUUID();
          createdFileIds.push(fileId);
          combinedHash.update(f.sha256);
          pageCount += f.page_count ?? (f.mime.startsWith("image/") ? 1 : 0);
          insertFileStmt.run(fileId, f.user_id, paperId, `source:${storedName}`, f.name, f.mime, f.sha256, f.bytes, f.role, f.rel_path, now);
        });
        const primary =
          files.find((f) => f.role === "question") ||
          files.find((f) => isQuestionRole(f.role)) ||
          files[0];
        db.prepare(
          `INSERT INTO papers (id, user_id, title, subject, status, source_name, source_mime, source_sha256, source_file_id, page_count, parse_status, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, 'uploaded', ?, ?)`,
        ).run(
          paperId,
          group.user_id,
          group.title.slice(0, 200),
          group.subject,
          files.map((f) => f.name).join("、").slice(0, 500),
          primary.mime,
          combinedHash.digest("hex"),
          createdFileIds[0],
          pageCount || null,
          now,
          now,
        );
        db.prepare("UPDATE import_files SET status = 'committed', excluded = 0, updated_at = ? WHERE group_id = ?").run(now, group.id);
        db.prepare("UPDATE import_groups SET confirmed = 1, status = 'queued', paper_id = ?, updated_at = ? WHERE id = ?").run(paperId, now, group.id);
      })();
    } catch (err) {
      fs.rmSync(paperDir, { recursive: true, force: true });
      result.errors.push({ groupId: group.id, title: group.title, error: err instanceof Error ? err.message : String(err) });
      continue;
    }

    queue.enqueue(paperId, { batchId, groupId: group.id });
    result.confirmedGroupIds.push(group.id);
    result.paperIds.push(paperId);
  }

  // Clean up any leftover empty pending groups so they do not linger in review.
  const pending = db.prepare("SELECT id FROM import_groups WHERE batch_id = ? AND confirmed = 0").all(batchId) as Array<{ id: string }>;
  for (const p of pending) {
    const n = (db.prepare("SELECT COUNT(*) AS n FROM import_files WHERE group_id = ? AND excluded = 0").get(p.id) as { n: number }).n;
    if (n === 0) db.prepare("DELETE FROM import_groups WHERE id = ?").run(p.id);
  }

  refreshBatchStatus(db, batchId);
  queue.pump();
  return result;
}

export async function assessBatch(
  db: DB,
  config: AppConfig,
  agentRun: AgentRunFn,
  queue: ParseQueue,
  batchId: string,
): Promise<Record<string, unknown>> {
  const batch = db.prepare("SELECT * FROM import_batches WHERE id = ?").get(batchId) as ImportBatchRow;
  if (assessingBatches.has(batchId) || batch.status === "assessing") {
    return getBatchDetail(db, batchId)!;
  }
  assessingBatches.add(batchId);
  db.prepare("UPDATE import_batches SET status = 'assessing', assess_error = NULL, updated_at = ? WHERE id = ?").run(
    new Date().toISOString(),
    batchId,
  );

  let usedFallback = false;
  let assessError: string | null = null;
  try {
    await enrichBatchFiles(db, config, batchId);
    const candidates = db
      .prepare("SELECT * FROM import_files WHERE batch_id = ? AND status = 'ready' AND excluded = 0 ORDER BY sort_order, rowid")
      .all(batchId) as ImportFileRow[];

    if (candidates.length === 0) {
      applyPlanGroupsToDb(db, batchId, batch.user_id, []);
      db.prepare("UPDATE import_batches SET status = 'review', assess_error = ?, updated_at = ? WHERE id = ?").run(
        "没有可参与分组的有效文件（文件可能全部为不支持格式或重复内容）",
        new Date().toISOString(),
        batchId,
      );
      return getBatchDetail(db, batchId)!;
    }

    const settings = getAgentSettings(db);
    const chunks = partitionCandidates(candidates, 100);
    const mergedPlan: Array<Parameters<typeof applyPlanGroupsToDb>[3][number]> = [];

    for (let ci = 0; ci < chunks.length; ci++) {
      const chunk = chunks[ci];
      const summaries = chunk.map((f) => ({
        fileId: f.id,
        path: f.rel_path,
        name: f.name,
        ext: f.ext,
        sizeBytes: f.bytes,
        pages: f.page_count,
        guessedRole: f.role,
        sample: (f.sample_text || "").slice(0, 700),
      }));
      try {
        const r = await agentRun(
          batch.user_id,
          `你在帮用户整理一批上传的试卷文件（第 ${ci + 1}/${chunks.length} 部分）。同一批次可能包含多套试卷，每套试卷通常由 1 个题目文件和 0~多个答案/解析文件组成，也可能拆成多个分卷或扫描页文件。

请评估并输出分组方案，严格遵守：
1. 不要把不同考试（不同年份、不同科目、不同考次、不同套卷如 A/B 卷）合并成一组；同一试卷的上下册/分卷若标题或题号范围表明是一套可放同组。
2. 每个文件标记角色：question（纯题目卷/学生版）、answer（纯答案速查/评分标准）、explanation（答案+解析详解）、mixed（题答混排/教师版）、unknown（无法判断）。
3. 「学生版 + 教师版」放同一组（学生版 question，教师版 mixed），不要拆成两套。答案/解析文件只能放进含题目文件的组；实在找不到对应题目的文件放入 unassignedFileIds，绝不硬配。
4. title 提炼试卷正式名称（优先取试卷标题或文件名主体，如“2025届高三一模数学试卷”），不要叫“答案解析”“IMG_001”；subject 填科目（不确定填 null）。
5. confidence 为 0~1 的分组把握：目录/命名/正文标题明确互相对应的给 0.85~0.98，不确定的给 0.4~0.7。
6. 每个输入 fileId 必须且只能出现一次（在 groups 的某个 files 里，或在 unassignedFileIds 里），fileId 必须原样返回。

输入文件清单（含相对路径与正文样本）：
${JSON.stringify(summaries, null, 1)}`,
          {
            schema: IMPORT_PLAN_SCHEMA,
            model: settings.textModel || undefined,
            sessionKey: `import-assess:${batchId}:${ci}`,
          },
        );

        const structured = (r.structured && typeof r.structured === "object" ? r.structured : null) as
          | { groups?: unknown; unassignedFileIds?: unknown }
          | null;
        const rawGroups = Array.isArray(structured?.groups) ? structured.groups : null;
        if (!rawGroups) throw new Error("分组结果不是有效结构");

        const allowed = new Set(chunk.map((f) => f.id));
        const usedInChunk = new Set<string>();
        for (const raw of rawGroups as Array<Record<string, unknown>>) {
          const rawFiles = Array.isArray(raw.files) ? (raw.files as Array<Record<string, unknown>>) : [];
          const files: Array<{ fileId: string; role: PaperRole; confidence: number | null }> = [];
          for (const rf of rawFiles) {
            const fid = String(rf.fileId ?? "");
            if (!allowed.has(fid) || usedInChunk.has(fid)) continue;
            usedInChunk.add(fid);
            const fileRow = chunk.find((f) => f.id === fid)!;
            const role = isPaperRole(rf.role) ? rf.role : fileRow.role ?? heuristicRole(fileRow.rel_path);
            files.push({ fileId: fid, role, confidence: typeof rf.confidence === "number" ? rf.confidence : null });
          }
          if (files.length === 0) continue;
          mergedPlan.push({
            key: `${ci}-${String(raw.key || mergedPlan.length)}`,
            title: String(raw.title || "").trim(),
            subject: raw.subject == null ? null : String(raw.subject),
            confidence: typeof raw.confidence === "number" ? raw.confidence : 0.6,
            reason: raw.reason ? String(raw.reason) : null,
            source: "agent",
            files,
          });
        }
        // Merge leftover unmentioned files into rule fallback groups rather than silently dropping them from grouping.
        const leftover = chunk.filter((f) => !usedInChunk.has(f.id));
        const llmUnassigned = new Set(Array.isArray(structured?.unassignedFileIds) ? (structured.unassignedFileIds as unknown[]).map(String) : []);
        const forgotten = leftover.filter((f) => !llmUnassigned.has(f.id));
        if (forgotten.length > 0) {
          for (const g of heuristicFallbackPlan(forgotten)) mergedPlan.push({ ...g, confidence: Math.min(g.confidence, 0.55) });
        }
      } catch (err) {
        usedFallback = true;
        const msg = err instanceof Error ? err.message : String(err);
        assessError = `AI 分组暂不可用（${msg.slice(0, 120)}），本批已按文件名与目录规则预分组，请确认后导入`;
        // Preserve already assessed groups, fallback for this chunk only.
        const alreadyPlanned = new Set(mergedPlan.flatMap((g) => g.files.map((f) => f.fileId)));
        const rem = chunk.filter((f) => !alreadyPlanned.has(f.id));
        for (const g of heuristicFallbackPlan(rem)) mergedPlan.push(g);
      }
    }

    applyPlanGroupsToDb(db, batchId, batch.user_id, mergedPlan);

    db.prepare("UPDATE import_batches SET status = 'review', assess_error = ?, updated_at = ? WHERE id = ?").run(
      assessError,
      new Date().toISOString(),
      batchId,
    );

    if (batch.mode === "auto" && !usedFallback) {
      const res = confirmBatchGroups(db, config, queue, batchId, { mode: "auto" });
      if (res.confirmedGroupIds.length > 0) {
        createNotification(db, {
          userId: batch.user_id,
          category: "import",
          kind: "import.auto_started",
          title: `已自动开始解析 ${res.confirmedGroupIds.length} 套高置信试卷`,
          body: "其余把握不足的分组保留在批次预览中，可前往试卷库查看。",
          link: "/library",
          dedupeKey: `auto-import:${batchId}`,
        });
      }
    } else {
      refreshBatchStatus(db, batchId);
    }

    return getBatchDetail(db, batchId)!;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[import-batch] assessment failed, applying heuristic fallback", err);
    try {
      const candidates = db
        .prepare("SELECT * FROM import_files WHERE batch_id = ? AND status = 'ready' AND excluded = 0 ORDER BY sort_order, rowid")
        .all(batchId) as ImportFileRow[];
      applyPlanGroupsToDb(db, batchId, batch.user_id, heuristicFallbackPlan(candidates));
    } catch {}
    db.prepare("UPDATE import_batches SET status = 'review', assess_error = ?, updated_at = ? WHERE id = ?").run(
      `智能分组失败（${msg.slice(0, 120)}），已回退为规则预分组，请检查后手动确认导入`,
      new Date().toISOString(),
      batchId,
    );
    return getBatchDetail(db, batchId)!;
  } finally {
    assessingBatches.delete(batchId);
  }
}

/** Called on boot to avoid permanently stuck 'assessing' states after process restart. */
export function recoverImportBatches(db: DB): void {
  const stuck = db.prepare("SELECT id, user_id FROM import_batches WHERE status = 'assessing'").all() as Array<{ id: string; user_id: string }>;
  for (const b of stuck) {
    const groups = (db.prepare("SELECT COUNT(*) AS n FROM import_groups WHERE batch_id = ? AND confirmed = 0").get(b.id) as { n: number }).n;
    if (groups === 0) {
      const candidates = db
        .prepare("SELECT * FROM import_files WHERE batch_id = ? AND status = 'ready' AND excluded = 0 ORDER BY sort_order, rowid")
        .all(b.id) as ImportFileRow[];
      if (candidates.length > 0) applyPlanGroupsToDb(db, b.id, b.user_id, heuristicFallbackPlan(candidates));
    }
    db.prepare("UPDATE import_batches SET status = 'review', assess_error = '上次智能评估因服务重启中断，已恢复分组列表，可点击「重新智能评估」重试', updated_at = ? WHERE id = ?").run(
      new Date().toISOString(),
      b.id,
    );
  }
}

export function deleteImportBatch(db: DB, config: AppConfig, batch: ImportBatchRow): void {
  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare("UPDATE import_jobs SET status = 'cancelled', finished_at = ?, updated_at = ? WHERE batch_id = ? AND status = 'queued'").run(now, now, batch.id);
    // Papers already created stay intact; group/job rows reference paper_id, not the reverse.
    db.prepare("DELETE FROM import_batches WHERE id = ?").run(batch.id);
  })();
  fs.rmSync(stagingDirFor(config, batch.id), { recursive: true, force: true });
}

export function serializeFileBrief(f: ImportFileRow) {
  return {
    id: f.id,
    groupId: f.group_id,
    name: f.name,
    relPath: f.rel_path,
    ext: f.ext,
    mime: f.mime,
    bytes: f.bytes,
    pageCount: f.page_count,
    role: f.role,
    roleSource: f.role_source,
    roleLabel: f.role ? ROLE_LABELS[f.role] : "待定",
    confidence: f.confidence,
    status: f.status,
    error: f.error,
    excluded: Boolean(f.excluded),
    duplicateOfFileId: f.duplicate_of_file_id,
    existingPaperId: f.existing_paper_id,
  };
}

function serializeGroupWithFiles(db: DB, g: ImportGroupRow) {
  const files = (db.prepare("SELECT * FROM import_files WHERE group_id = ? ORDER BY sort_order, rowid").all(g.id) as ImportFileRow[])
    .filter((f) => f.status === "ready" || f.status === "committed")
    .sort((a, b) => roleSortRank(a.role) - roleSortRank(b.role) || naturalCompare(a.rel_path, b.rel_path));
  const briefs = files.map(serializeFileBrief);
  const activeRoles = files.filter((f) => !f.excluded).map((f) => ({ role: f.role, existingPaperId: f.existing_paper_id, excluded: Boolean(f.excluded) }));
  const storedWarnings = safeJsonArray(g.warnings_json);
  const warnings = Array.from(new Set([...storedWarnings, ...computeGroupWarnings(activeRoles)]));

  let paper: Record<string, unknown> | null = null;
  if (g.paper_id) {
    const p = db
      .prepare("SELECT id, title, subject, parse_status, parse_error, parse_report_json FROM papers WHERE id = ?")
      .get(g.paper_id) as { id: string; title: string; subject: string | null; parse_status: string; parse_error: string | null; parse_report_json: string | null } | undefined;
    if (p) {
      const qc = (db.prepare("SELECT COUNT(*) AS n FROM questions WHERE paper_id = ?").get(p.id) as { n: number }).n;
      paper = {
        id: p.id,
        title: p.title,
        subject: p.subject,
        parseStatus: p.parse_status,
        parseError: p.parse_error,
        questionCount: qc,
        report: p.parse_report_json ? safeJsonParse(p.parse_report_json, null) : null,
      };
    }
  }

  return {
    id: g.id,
    title: g.title,
    subject: g.subject,
    confidence: g.confidence,
    reason: g.reason,
    source: g.source,
    confirmed: Boolean(g.confirmed),
    status: g.status,
    paperId: g.paper_id,
    warnings,
    files: briefs,
    paper,
  };
}

function safeJsonArray(text: string | null): string[] {
  if (!text) return [];
  try {
    const v = JSON.parse(text);
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

function safeJsonParse<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export function getBatchDetail(db: DB, batchId: string): Record<string, unknown> | null {
  const b = db.prepare("SELECT * FROM import_batches WHERE id = ?").get(batchId) as ImportBatchRow | undefined;
  if (!b) return null;
  const groups = (db.prepare("SELECT * FROM import_groups WHERE batch_id = ? ORDER BY sort_order, created_at").all(batchId) as ImportGroupRow[]).map(
    (g) => serializeGroupWithFiles(db, g),
  );
  const pendingGroups = groups.filter((g: any) => !g.confirmed && g.status !== "cancelled");
  const committedGroups = groups.filter((g: any) => g.confirmed);

  const allFiles = db.prepare("SELECT * FROM import_files WHERE batch_id = ? ORDER BY sort_order, rowid").all(batchId) as ImportFileRow[];
  const unassignedFiles = allFiles.filter((f) => !f.group_id && f.status === "ready" && !f.excluded).map(serializeFileBrief);
  const excludedFiles = allFiles.filter((f) => f.status === "ready" && Boolean(f.excluded)).map(serializeFileBrief);
  const skippedFiles = allFiles
    .filter((f) => ["skipped", "error", "duplicate"].includes(f.status))
    .map(serializeFileBrief);

  const activeJobs = (db.prepare("SELECT COUNT(*) AS n FROM import_jobs WHERE batch_id = ? AND status IN ('queued', 'running')").get(batchId) as { n: number }).n;
  return {
    id: b.id,
    mode: b.mode,
    status: b.status,
    assessError: b.assess_error,
    autoConfirmThreshold: b.auto_confirm_threshold,
    createdAt: b.created_at,
    updatedAt: b.updated_at,
    counts: {
      total: allFiles.length,
      pendingGroups: pendingGroups.length,
      committedGroups: committedGroups.length,
      unassigned: unassignedFiles.length,
      excluded: excludedFiles.length,
      skipped: skippedFiles.length,
      activeJobs,
      readyPapers: committedGroups.filter((g: any) => g.paper?.parseStatus === "ready").length,
    },
    pendingGroups,
    committedGroups,
    unassignedFiles,
    excludedFiles,
    skippedFiles,
  };
}

export function listBatchSummaries(db: DB, userId: string, limit = 8) {
  const rows = db
    .prepare("SELECT * FROM import_batches WHERE user_id = ? ORDER BY created_at DESC LIMIT ?")
    .all(userId, Math.min(50, Math.max(1, limit))) as ImportBatchRow[];
  return rows.map((b) => {
    const pendingCount = (
      db.prepare("SELECT COUNT(*) AS n FROM import_groups WHERE batch_id = ? AND confirmed = 0").get(b.id) as { n: number }
    ).n;
    const committedCount = (
      db.prepare("SELECT COUNT(*) AS n FROM import_groups WHERE batch_id = ? AND confirmed = 1").get(b.id) as { n: number }
    ).n;
    const unassignedCount = (
      db.prepare("SELECT COUNT(*) AS n FROM import_files WHERE batch_id = ? AND group_id IS NULL AND status = 'ready' AND excluded = 0").get(b.id) as { n: number }
    ).n;
    const activeJobs = (
      db.prepare("SELECT COUNT(*) AS n FROM import_jobs WHERE batch_id = ? AND status IN ('queued', 'running')").get(b.id) as { n: number }
    ).n;
    return {
      id: b.id,
      mode: b.mode,
      status: b.status,
      assessError: b.assess_error,
      createdAt: b.created_at,
      updatedAt: b.updated_at,
      pendingCount,
      committedCount,
      unassignedCount,
      activeJobs,
    };
  });
}
