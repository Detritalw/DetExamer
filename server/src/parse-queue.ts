import crypto from "node:crypto";
import type { DB } from "./db.js";
import type { AppConfig } from "./config.js";
import { runPaperParse, type AgentRunFn, type ParseStage } from "./import.js";

interface JobRow {
  id: string;
  user_id: string;
  paper_id: string;
  batch_id: string | null;
  group_id: string | null;
  status: string;
  stage: string;
  attempts: number;
  max_attempts: number;
  error: string | null;
}

const NON_RETRYABLE_RE = /没有识别到题目文件|找不到源文件|不支持的文件类型/;

export function refreshBatchStatus(db: DB, batchId: string): void {
  const batch = db.prepare("SELECT status FROM import_batches WHERE id = ?").get(batchId) as { status: string } | undefined;
  if (!batch || batch.status === "uploading" || batch.status === "assessing" || batch.status === "cancelled") return;
  const now = new Date().toISOString();
  const activeJobs = (db.prepare("SELECT COUNT(*) AS n FROM import_jobs WHERE batch_id = ? AND status IN ('queued', 'running')").get(batchId) as { n: number }).n;
  let next: string;
  if (activeJobs > 0) {
    next = "importing";
  } else {
    const pendingGroups = (
      db.prepare(
        `SELECT COUNT(*) AS n FROM import_groups g
         WHERE g.batch_id = ? AND g.confirmed = 0 AND g.status NOT IN ('skipped', 'cancelled')
         AND EXISTS (SELECT 1 FROM import_files f WHERE f.group_id = g.id AND f.excluded = 0 AND f.status IN ('ready', 'staged'))`,
      ).get(batchId) as { n: number }
    ).n;
    const unassignedReady = (
      db.prepare(
        "SELECT COUNT(*) AS n FROM import_files WHERE batch_id = ? AND group_id IS NULL AND status = 'ready' AND excluded = 0",
      ).get(batchId) as { n: number }
    ).n;
    if (pendingGroups > 0 || unassignedReady > 0) next = "review";
    else {
      const failedGroups = (db.prepare("SELECT COUNT(*) AS n FROM import_groups WHERE batch_id = ? AND status = 'failed'").get(batchId) as { n: number }).n;
      next = failedGroups > 0 ? "partial" : "completed";
    }
  }
  db.prepare("UPDATE import_batches SET status = ?, updated_at = ? WHERE id = ?").run(next, now, batchId);
}

export class ParseQueue {
  private active = new Map<string, Promise<void>>();
  private retryTimers = new Set<ReturnType<typeof setTimeout>>();
  private stopped = false;
  readonly concurrency: number;

  constructor(
    private db: DB,
    private config: AppConfig,
    private agentRun: AgentRunFn,
  ) {
    const raw = Number(process.env.DETEXAM_PARSE_CONCURRENCY || 2);
    this.concurrency = Number.isFinite(raw) ? Math.min(8, Math.max(1, Math.floor(raw))) : 2;
  }

  start(): void {
    const now = new Date().toISOString();
    this.db.transaction(() => {
      this.db
        .prepare("UPDATE import_jobs SET status = 'queued', stage = 'queued', started_at = NULL, updated_at = ? WHERE status = 'running'")
        .run(now);
      this.db
        .prepare(
          `UPDATE papers SET parse_status = 'uploaded', parse_activity = '排队等待 Blora 解析…', updated_at = ?
           WHERE parse_status IN ('extracting', 'parsing') AND id IN (SELECT paper_id FROM import_jobs WHERE status = 'queued')`,
        )
        .run(now);
      this.db
        .prepare(
          `UPDATE import_groups SET status = 'queued', updated_at = ?
           WHERE confirmed = 1 AND status IN ('extracting', 'parsing') AND paper_id IN (SELECT paper_id FROM import_jobs WHERE status = 'queued')`,
        )
        .run(now);
    })();
    this.pump();
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.retryTimers) clearTimeout(t);
    this.retryTimers.clear();
  }

  hasActiveJob(paperId: string): boolean {
    return Boolean(
      this.db.prepare("SELECT id FROM import_jobs WHERE paper_id = ? AND status IN ('queued', 'running') LIMIT 1").get(paperId),
    );
  }

  isPaperBusy(paperId: string): boolean {
    if (this.hasActiveJob(paperId)) return true;
    const p = this.db.prepare("SELECT parse_status FROM papers WHERE id = ?").get(paperId) as { parse_status: string } | undefined;
    return Boolean(p && (p.parse_status === "extracting" || p.parse_status === "parsing"));
  }

  enqueue(
    paperId: string,
    opts: { batchId?: string | null; groupId?: string | null; maxAttempts?: number } = {},
  ): string {
    const existing = this.db
      .prepare("SELECT id FROM import_jobs WHERE paper_id = ? AND status IN ('queued', 'running') ORDER BY created_at DESC LIMIT 1")
      .get(paperId) as { id: string } | undefined;
    if (existing) return existing.id;

    const paper = this.db.prepare("SELECT id, user_id FROM papers WHERE id = ?").get(paperId) as
      | { id: string; user_id: string }
      | undefined;
    if (!paper) throw new Error("试卷不存在");
    const now = new Date().toISOString();
    const jobId = crypto.randomUUID();
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO import_jobs (id, user_id, paper_id, batch_id, group_id, status, stage, attempts, max_attempts, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'queued', 'queued', 0, ?, ?, ?)`,
        )
        .run(jobId, paper.user_id, paperId, opts.batchId ?? null, opts.groupId ?? null, opts.maxAttempts ?? 2, now, now);
      this.db
        .prepare("UPDATE papers SET parse_status = 'uploaded', parse_error = NULL, parse_activity = '排队等待 Blora 解析…', updated_at = ? WHERE id = ?")
        .run(now, paperId);
      if (opts.groupId) {
        this.db
          .prepare("UPDATE import_groups SET status = 'queued', paper_id = ?, updated_at = ? WHERE id = ?")
          .run(paperId, now, opts.groupId);
      }
    })();
    setImmediate(() => this.pump());
    return jobId;
  }

  retryPaper(paperId: string, opts: { batchId?: string | null; groupId?: string | null } = {}): string {
    const groupId =
      opts.groupId ??
      (this.db.prepare("SELECT id FROM import_groups WHERE paper_id = ? ORDER BY updated_at DESC LIMIT 1").get(paperId) as
        | { id: string }
        | undefined)?.id ??
      null;
    return this.enqueue(paperId, { batchId: opts.batchId ?? null, groupId });
  }

  retryFailedForBatch(batchId: string): number {
    const failedGroups = this.db
      .prepare("SELECT id, paper_id FROM import_groups WHERE batch_id = ? AND status = 'failed' AND paper_id IS NOT NULL")
      .all(batchId) as Array<{ id: string; paper_id: string }>;
    let n = 0;
    for (const g of failedGroups) {
      if (this.hasActiveJob(g.paper_id)) continue;
      this.enqueue(g.paper_id, { batchId, groupId: g.id });
      n++;
    }
    refreshBatchStatus(this.db, batchId);
    this.pump();
    return n;
  }

  pump(): void {
    if (this.stopped) return;
    while (this.active.size < this.concurrency) {
      const job = this.db
        .prepare("SELECT * FROM import_jobs WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1")
        .get() as JobRow | undefined;
      if (!job) break;
      const now = new Date().toISOString();
      const res = this.db
        .prepare("UPDATE import_jobs SET status = 'running', stage = 'queued', attempts = attempts + 1, started_at = ?, updated_at = ? WHERE id = ? AND status = 'queued'")
        .run(now, now, job.id);
      if (res.changes === 0) continue;
      const runningJob = { ...job, attempts: job.attempts + 1 };
      const p = this.execute(runningJob)
        .catch((err) => console.error("[parse-queue] unexpected worker error", err))
        .finally(() => {
          this.active.delete(job.id);
          this.pump();
        });
      this.active.set(job.id, p);
    }
  }

  private async execute(job: JobRow): Promise<void> {
    const nowIso = () => new Date().toISOString();
    try {
      await runPaperParse(this.db, this.config, this.agentRun, job.paper_id, {
        onStage: (stage: ParseStage) => {
          this.db.prepare("UPDATE import_jobs SET stage = ?, updated_at = ? WHERE id = ?").run(stage, nowIso(), job.id);
          if (job.group_id) {
            const groupStatus = stage === "extracting" ? "extracting" : "parsing";
            this.db.prepare("UPDATE import_groups SET status = ?, updated_at = ? WHERE id = ?").run(groupStatus, nowIso(), job.group_id);
          }
        },
      });
    } catch (err) {
      // runPaperParse normally catches internally; guard against unexpected throws.
      const msg = err instanceof Error ? err.message : String(err);
      this.db.prepare("UPDATE papers SET parse_status = 'failed', parse_error = ?, parse_activity = NULL, updated_at = ? WHERE id = ?").run(
        msg.slice(0, 1000),
        nowIso(),
        job.paper_id,
      );
    }

    const paper = this.db.prepare("SELECT parse_status, parse_error FROM papers WHERE id = ?").get(job.paper_id) as
      | { parse_status: string; parse_error: string | null }
      | undefined;
    const ok = paper?.parse_status === "ready";
    const error = paper?.parse_error || "解析未完成";
    const now = nowIso();

    if (ok) {
      this.db
        .prepare("UPDATE import_jobs SET status = 'succeeded', stage = 'done', error = NULL, finished_at = ?, updated_at = ? WHERE id = ?")
        .run(now, now, job.id);
      this.db
        .prepare("UPDATE import_groups SET status = 'ready', updated_at = ? WHERE confirmed = 1 AND paper_id = ?")
        .run(now, job.paper_id);
    } else {
      const canRetry = job.attempts < job.max_attempts && !NON_RETRYABLE_RE.test(error);
      if (canRetry) {
        const delay = Math.min(15_000, 3_000 * job.attempts);
        this.db
          .prepare("UPDATE import_jobs SET status = 'queued', stage = 'queued', error = ?, updated_at = ? WHERE id = ?")
          .run(`第 ${job.attempts} 次解析未成功，${Math.round(delay / 1000)} 秒后重试：${error.slice(0, 400)}`, now, job.id);
        this.db
          .prepare("UPDATE papers SET parse_status = 'uploaded', parse_activity = '上次解析未成功，等待自动重试…', updated_at = ? WHERE id = ?")
          .run(now, job.paper_id);
        if (job.group_id) {
          this.db.prepare("UPDATE import_groups SET status = 'queued', updated_at = ? WHERE id = ?").run(now, job.group_id);
        }
        const timer = setTimeout(() => {
          this.retryTimers.delete(timer);
          this.pump();
        }, delay);
        timer.unref?.();
        this.retryTimers.add(timer);
      } else {
        this.db
          .prepare("UPDATE import_jobs SET status = 'failed', error = ?, finished_at = ?, updated_at = ? WHERE id = ?")
          .run(error, now, now, job.id);
        if (job.group_id) {
          this.db.prepare("UPDATE import_groups SET status = 'failed', updated_at = ? WHERE id = ?").run(now, job.group_id);
        }
        // Sync any other groups referencing the same paper.
        this.db
          .prepare("UPDATE import_groups SET status = 'failed', updated_at = ? WHERE paper_id = ? AND confirmed = 1")
          .run(now, job.paper_id);
      }
    }
    if (job.batch_id) refreshBatchStatus(this.db, job.batch_id);
  }
}

let singleton: ParseQueue | null = null;

export function initParseQueue(db: DB, config: AppConfig, agentRun: AgentRunFn): ParseQueue {
  singleton = new ParseQueue(db, config, agentRun);
  return singleton;
}

export function getParseQueue(): ParseQueue | null {
  return singleton;
}
