import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { AppConfig } from "./config.js";
import type { DB } from "./db.js";
import { requireUser, type UserRow } from "./auth.js";
import type { AgentManager, AgentToolEvent } from "./agent.js";

interface Ctx {
  db: DB;
  config: AppConfig;
  agents: AgentManager;
}

interface PendingApproval {
  id: string;
  userId: string;
  sessionKey: string;
  label: string;
  summary: string;
  resolve: (approved: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface SnapshotEntry {
  label: string;
  createdAt: string;
  rows: Array<{ table: "papers" | "questions"; row: Record<string, unknown> }>;
  addedQuestionIds: string[];
}

const DANGEROUS_TOOLS = new Set(["delete_paper", "delete_question"]);

const TOOL_LABELS: Record<string, string> = {
  get_profile: "读取个人信息",
  get_dashboard: "查看今日概览",
  get_learning_stats: "分析学情统计",
  list_papers: "查看试卷列表",
  get_paper: "读取试卷与题目",
  create_paper: "新建试卷",
  update_paper: "修改试卷信息",
  plan_paper_time: "规划做题时间",
  delete_paper: "删除试卷",
  get_paper_text: "读取原卷文本",
  list_paper_sources: "查看原卷文件",
  reparse_paper: "重新解析试卷",
  import_paper: "导入试卷",
  get_pending_question: "读取解析提问",
  answer_pending_question: "回答解析提问",
  get_question: "读取题目详情",
  add_question: "新增题目",
  update_question: "修改题目内容",
  delete_question: "删除题目",
  start_practice: "创建练习卷",
  submit_answer: "提交作答",
  finish_attempt: "结束练习",
  list_attempts: "查看练习记录",
  get_attempt: "读取答题详情",
  list_recent_responses: "查看近期作答",
  list_annotations: "查看题目批注",
  add_annotation: "添加批注",
  update_annotation: "修改批注",
  delete_annotation: "删除批注",
  get_question_threads: "读取题目对话",
  get_due_reviews: "查看到期复习",
  grade_review: "记录复习评分",
  get_plan_today: "查看今日计划",
  get_latest_plan: "查看最近计划",
  generate_plan: "生成学习计划",
  toggle_plan_item: "更新计划状态",
  list_mistakes: "查看错题本",
  sync_mistakes: "同步错题本",
  organize_mistakes: "整理错题",
  analyze_mistake: "分析错题",
  set_mistake_mastered: "更新错题掌握状态",
  get_analysis: "查看学情报告",
  evaluate_analysis: "评估学情报告",
  list_notifications: "查看通知",
  mark_notifications_read: "标记通知已读",
  review_essay: "精细批改作文",
  get_essay_review: "查看作文批改报告",
};

export function toolLabel(name: string): string {
  return TOOL_LABELS[name] || name;
}

export function registerAgentPanelRoutes(app: FastifyInstance, ctx: Ctx): void {
  const { db, agents } = ctx;
  const user = (req: Parameters<typeof requireUser>[1]) => requireUser(db, req);

  const pendingApprovals = new Map<string, PendingApproval>();
  const undoStacks = new Map<string, SnapshotEntry[]>();
  const activePanelRuns = new Map<string, Set<string>>();

  const sessionKeyFor = (userId: string, scope: string, paperId?: string) =>
    `panel:${userId}:${scope}:${paperId || "all"}`;

  function snapshotBefore(gateUserId: string, entry: SnapshotEntry, tool: string, args: Record<string, unknown>): void {
    const already = new Set(entry.rows.map((r) => `${r.table}:${String(r.row.id)}`));
    const pushPaper = (id: string) => {
      if (!id || already.has(`papers:${id}`)) return;
      const row = db.prepare("SELECT * FROM papers WHERE id = ? AND user_id = ?").get(id, gateUserId) as
        | Record<string, unknown>
        | undefined;
      if (row) {
        entry.rows.push({ table: "papers", row: { ...row } });
        already.add(`papers:${id}`);
      }
    };
    const pushQuestion = (id: string) => {
      if (!id || already.has(`questions:${id}`)) return;
      const row = db.prepare("SELECT * FROM questions WHERE id = ? AND user_id = ?").get(id, gateUserId) as
        | Record<string, unknown>
        | undefined;
      if (row) {
        entry.rows.push({ table: "questions", row: { ...row } });
        already.add(`questions:${id}`);
      }
    };

    if (tool === "update_paper" || tool === "delete_paper") {
      const pid = String(args.paperId ?? "");
      pushPaper(pid);
      if (tool === "delete_paper") {
        for (const q of db.prepare("SELECT * FROM questions WHERE paper_id = ?").all(pid) as Record<string, unknown>[]) {
          pushQuestion(String(q.id));
        }
      }
    } else if (tool === "add_question") {
      const pid = String(args.paperId ?? "");
      pushPaper(pid);
      const before = db
        .prepare("SELECT id FROM questions WHERE paper_id = ?")
        .all(pid) as Array<{ id: string }>;
      const beforeSet = new Set(before.map((r) => r.id));
      // Track question ids that exist now and will be compared on undo (only remove those added by this run).
      entry.addedQuestionIds.push(`__snapshot_base__:${pid}:${Array.from(beforeSet).join(",")}`);
    } else if (tool === "update_question" || tool === "delete_question") {
      pushQuestion(String(args.questionId ?? ""));
    } else if (tool === "start_practice") {
      // Attempt creation doesn't need row rollback.
    }
  }

  function restoreSnapshot(userId: string, entry: SnapshotEntry): number {
    let restored = 0;
    db.transaction(() => {
      // Compute newly added questions from the __snapshot_base__ markers.
      const toDelete = new Set<string>();
      for (const marker of entry.addedQuestionIds) {
        if (marker.startsWith("__snapshot_base__:")) {
          const rest = marker.slice("__snapshot_base__:".length);
          const sep = rest.indexOf(":");
          const pid = rest.slice(0, sep);
          const baseIds = new Set(rest.slice(sep + 1).split(",").filter(Boolean));
          const current = db.prepare("SELECT id FROM questions WHERE paper_id = ? AND user_id = ?").all(pid, userId) as Array<{
            id: string;
          }>;
          for (const c of current) if (!baseIds.has(c.id)) toDelete.add(c.id);
        } else {
          toDelete.add(marker);
        }
      }
      for (const qid of toDelete) {
        db.prepare("DELETE FROM questions WHERE id = ? AND user_id = ?").run(qid, userId);
        restored += 1;
      }
      // Restore saved rows. Never use INSERT OR REPLACE here: replacing a parent row
      // (papers) deletes the old row first and fires ON DELETE CASCADE on its questions.
      // Restore parent papers before child questions, and update in place when present.
      const ordered = [...entry.rows].sort((a, b) =>
        a.table === b.table ? 0 : a.table === "papers" ? -1 : 1,
      );
      for (const item of ordered) {
        const cols = Object.keys(item.row).filter((k) => /^[a-z_]+$/.test(k) && k !== "id");
        const id = String(item.row.id);
        const exists = db.prepare(`SELECT 1 FROM ${item.table} WHERE id = ?`).get(id);
        if (exists) {
          const assignments = cols.map((c) => `${c} = ?`).join(", ");
          const vals = cols.map((c) => item.row[c] as string | number | null);
          db.prepare(`UPDATE ${item.table} SET ${assignments} WHERE id = ?`).run(...vals, id);
        } else {
          const allCols = [...cols, "id"];
          const vals = [...cols.map((c) => item.row[c] as string | number | null), id];
          const placeholders = allCols.map(() => "?").join(", ");
          db.prepare(`INSERT INTO ${item.table} (${allCols.join(", ")}) VALUES (${placeholders})`).run(...vals);
        }
        restored += 1;
      }
    })();
    return restored;
  }

  function buildContextPrompt(u: UserRow, body: { scope?: string; paperId?: string; questionIds?: string[] }): string {
    const scope = body.scope || "library";
    const lines: string[] = [];
    lines.push("你是 DetExam 的 Blora 学习助手，正在右侧栏协助用户管理试卷、题目和学习数据。你可以自由调用提供的 DetExam 工具读取或修改数据。");
    lines.push("");
    if (scope === "library") {
      lines.push("当前页面：试卷库（资产中心），用户正在浏览/筛选试卷。");
      const recent = db
        .prepare("SELECT title, subject, status, parse_status FROM papers WHERE user_id = ? ORDER BY updated_at DESC LIMIT 15")
        .all(u.id) as Array<{ title: string; subject: string | null; status: string; parse_status: string }>;
      if (recent.length) {
        lines.push("最近的试卷概览：\n" + recent.map((p) => `- 《${p.title}》（${p.subject || "未分科"} / ${p.status} / ${p.parse_status}）`).join("\n"));
      }
    } else if (scope === "paper" && body.paperId) {
      const paper = db
        .prepare("SELECT title, subject, status, parse_status FROM papers WHERE id = ? AND user_id = ?")
        .get(body.paperId, u.id) as { title: string; subject: string | null; status: string; parse_status: string } | undefined;
      lines.push(`当前页面：试卷详情/校对页《${paper?.title ?? "未知试卷"}》（paperId=${body.paperId}，科目=${paper?.subject || "未设置"}，状态=${paper?.status}，解析状态=${paper?.parse_status}）。`);
      lines.push("需要具体题目内容时请用 get_paper 或 get_question 按需读取，不要凭空编造题干或题号。");
    } else {
      lines.push("当前页面：做题页学习中枢。你可以帮用户组卷（start_practice）、查学情、查错题或管理试卷。创建好练习后把返回的 link（如 /practice?attempt=...）告诉用户，方便一键跳转。");
    }
    if (body.questionIds?.length) {
      lines.push(`用户当前选中了 ${body.questionIds.length} 道题目（questionId 列表：${body.questionIds.join(", ")}）。`);
    }
    lines.push("");
    lines.push("工作规则：");
    lines.push("1. 普通写操作（改标题、补解析、改答案状态、发布试卷等）直接调用工具执行，完成后用简洁中文说明你改了什么。");
    lines.push("2. 涉及删除试卷（delete_paper）或删除题目（delete_question）时，直接调用对应工具即可，系统会自动向用户弹出确认框；不要用纯文字反复询问用户是否删除。若返回 cancelled=true，说明用户拒绝了，请停止删除并告知。");
    lines.push("3. 修改答案状态时 answerStatus 取值只能是 confirmed（已确认）、ai-derived（AI 推导）、uncertain（存疑）。题目类型 type 取值 single / multiple / judge / fill / essay。");
    lines.push("4. 导入试卷与考试时间规划：导入或批量导入确认后会自动规划整卷考试时长 examDurationMin（分钟）与每题建议用时 suggestedTimeSec（秒），并保证所有题建议用时之和严格等于考试时长。时长优先级：用户显式指定（import_paper.examDurationMin 或分组 examDurationMin）> 试卷卷面标注 > 高考科目标准（语文150、数学120、英语/外语120、物理/历史/化学/生物/政治/地理75、文综/理综150 分钟）> AI 估算。若用户指定了考试时长或改了单题建议用时，调用 plan_paper_time（或 update_paper 带 examDurationMin）让 Blora 重新规划，不要只手工改几道题导致总时长超支。");
    lines.push("5. 作文精细批改：当用户要求批改作文（语文作文、英语应用文、读后续写或自定义评分标准）时，调用 review_essay（传 essayText、essayKind：chinese_gaokao / english_practical / english_continuation / custom，以及题目材料 promptMaterial、写作要求 promptRequirements、可选满分 maxScore 与自定义细则 rubricText）。批改严格按高考/指定细则给分档、维度分、圈画批注与升格对照，不整篇代写范文。批改完成后告诉用户分数与档位，并引导用户到「作文」页（/essays）查看原文逐句圈画批注和提交改后复评。查看历史批改与复评涨跌用 get_essay_review。");
    lines.push("6. 回答保持简洁实用，适当使用 Markdown 列表或小标题，全部用中文。");
    return lines.join("\n");
  }

  app.post("/api/agent/panel/stream", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const body = (req.body ?? {}) as { scope?: string; paperId?: string; questionIds?: string[]; message?: string };
    const message = (body.message ?? "").trim();
    if (!message) return reply.code(400).send({ error: "消息不能为空" });
    const scope = body.scope === "paper" || body.scope === "practice" ? body.scope : "library";
    const sessionKey = sessionKeyFor(u.id, scope, body.paperId);

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    let closed = false;
    const send = (event: string, data: unknown) => {
      if (closed || raw.writableEnded) return;
      try {
        raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch {
        closed = true;
      }
    };
    raw.on("close", () => {
      closed = true;
    });

    const approvalIdsForThisStream = new Set<string>();
    const rejectApprovals = () => {
      for (const id of approvalIdsForThisStream) {
        const p = pendingApprovals.get(id);
        if (p) {
          clearTimeout(p.timer);
          pendingApprovals.delete(id);
          p.resolve(false);
        }
      }
    };

    const entry: SnapshotEntry = { label: message.slice(0, 60), createdAt: new Date().toISOString(), rows: [], addedQuestionIds: [] };
    let writeHappened = false;
    let hadError = false;

    // Track active panel run so tools events can be attributed even if run overlaps.
    let userRuns = activePanelRuns.get(u.id);
    if (!userRuns) {
      userRuns = new Set();
      activePanelRuns.set(u.id, userRuns);
    }
    userRuns.add(sessionKey);

    const removeGuard = agents.addSessionToolGuard(sessionKey, async ({ sessionKey: evKey, tool, readOnly, args }) => {
      if (evKey !== sessionKey || readOnly) return true;
      if (closed) return false;
      if (tool === "start_practice" || tool === "toggle_plan_item" || tool === "mark_notifications_read") {
        writeHappened = true;
        return true;
      }
      snapshotBefore(u.id, entry, tool, args);
      writeHappened = true;

      if (!DANGEROUS_TOOLS.has(tool)) return true;

      const approvalId = crypto.randomUUID();
      approvalIdsForThisStream.add(approvalId);
      let label = toolLabel(tool);
      let summary = "";
      if (tool === "delete_question") {
        const q = db.prepare("SELECT stem, number FROM questions WHERE id = ? AND user_id = ?").get(String(args.questionId), u.id) as
          | { stem: string; number: string | null }
          | undefined;
        summary = q ? `第 ${q.number || "?"} 题：${q.stem.slice(0, 60)}` : `题目 ${String(args.questionId).slice(0, 8)}`;
      } else {
        const p = db.prepare("SELECT title FROM papers WHERE id = ? AND user_id = ?").get(String(args.paperId), u.id) as
          | { title: string }
          | undefined;
        summary = p ? `《${p.title}》及其全部题目、作答记录` : "该试卷及其全部数据";
      }
      const approved = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          pendingApprovals.delete(approvalId);
          send("approval.done", { approvalId, approved: false });
          resolve(false);
        }, 120_000);
        timer.unref?.();
        pendingApprovals.set(approvalId, { id: approvalId, userId: u.id, sessionKey, label, summary, resolve, timer });
        send("approval", { approvalId, name: tool, label, summary });
      });
      approvalIdsForThisStream.delete(approvalId);
      return approved;
    });

    const unsubscribeTools = agents.subscribeTools(u.id, (ev: AgentToolEvent) => {
      if (ev.sessionKey && ev.sessionKey !== sessionKey) return;
      const runSet = activePanelRuns.get(u.id);
      if (!ev.sessionKey && (!runSet || runSet.size !== 1)) return;
      if (ev.result && typeof ev.result === "object" && (ev.result as Record<string, unknown>).cancelled) return;
      send("tool", { name: ev.name, label: toolLabel(ev.name), readOnly: !DANGEROUS_TOOLS.has(ev.name) });
    });

    const contextPrompt = buildContextPrompt(u, { scope, paperId: body.paperId, questionIds: body.questionIds });
    const prompt = `${contextPrompt}\n\n---\n用户请求：${message}`;

    try {
      const result = await agents.runStream(u.id, prompt, {
        sessionKey,
        intelligentUi: true,
        onDelta: (text) => send("delta", { text }),
        onUiEvent: (ev) => {
          if (ev.type === "ui.streaming") send("ui.streaming", { uiId: ev.uiId, source: ev.source, blockIndex: ev.blockIndex });
          else send("ui.presented", { uiId: ev.uiId, source: ev.source, fallbackText: ev.fallbackText ?? "" });
        },
      });
      if (entry.rows.length > 0 || entry.addedQuestionIds.length > 0) {
        const stack = undoStacks.get(sessionKey) ?? [];
        stack.push(entry);
        if (stack.length > 10) stack.shift();
        undoStacks.set(sessionKey, stack);
      }
      if (writeHappened) {
        send("refresh", { scopes: scope === "paper" ? ["papers", "paper", "questions"] : ["papers"] });
      }
      send("done", { text: result.text, canUndo: (undoStacks.get(sessionKey)?.length ?? 0) > 0 });
    } catch (err) {
      hadError = true;
      send("error", { message: err instanceof Error ? err.message : String(err) });
    } finally {
      void hadError;
      unsubscribeTools();
      removeGuard();
      rejectApprovals();
      userRuns.delete(sessionKey);
      if (userRuns.size === 0) activePanelRuns.delete(u.id);
      raw.end();
    }
  });

  app.post("/api/agent/panel/approvals/:approvalId", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const { approvalId } = req.params as { approvalId: string };
    const entry = pendingApprovals.get(approvalId);
    if (!entry || entry.userId !== u.id) return reply.code(404).send({ error: "该确认请求已失效" });
    const approved = Boolean((req.body as { approved?: boolean } | null)?.approved);
    clearTimeout(entry.timer);
    pendingApprovals.delete(approvalId);
    entry.resolve(approved);
    return { ok: true, approved };
  });

  app.post("/api/agent/panel/undo", async (req, reply) => {
    const u = user(req);
    if (!u) return reply.code(401).send({ error: "login required" });
    const body = (req.body ?? {}) as { scope?: string; paperId?: string };
    const scope = body.scope === "paper" || body.scope === "practice" ? body.scope : "library";
    const sessionKey = sessionKeyFor(u.id, scope, body.paperId);
    const stack = undoStacks.get(sessionKey) ?? [];
    const last = stack.pop();
    if (!last) return reply.code(404).send({ error: "没有可撤销的修改" });
    const restored = restoreSnapshot(u.id, last);
    return { ok: true, restored, canUndo: stack.length > 0 };
  });
}
