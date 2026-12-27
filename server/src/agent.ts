import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { IntelligentBloraAgent } from "./blora-sdk.js";
import { localServerBaseUrl, type AppConfig } from "./config.js";
import type { DB } from "./db.js";
import { getActiveConnection } from "./crewrouter.js";
import { getAgentSettings } from "./agent-settings.js";
export { getAgentSettings, type AgentSettings } from "./agent-settings.js";
import type { GatewayKeyRegistry } from "./gateway.js";
import { createNotification } from "./notifications.js";
import { buildDetExamTools } from "./detexam-tools.js";

const QUESTION_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_CONTINUE_ANSWER =
  "请不要再等待确认，根据你的最佳判断继续完成当前任务；不确定的内容标记为 uncertain，并在解析中说明。";

export interface BloraUiStreamEvent {
  type: "ui.streaming" | "ui.presented";
  uiId: string;
  source: string;
  blockIndex: number;
  streaming: boolean;
  fallbackText?: string;
}

export interface PendingQuestion {
  id: string;
  text: string;
  options: string[];
  createdAt: string;
}

interface PendingQuestionEntry extends PendingQuestion {
  userId: string;
  paperId: string;
  sessionId: string;
  resolve: (answer: string | null) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

function questionTextFrom(params: Record<string, unknown>): { text: string; options: string[] } {
  const options: string[] = [];
  const pushOptions = (v: unknown) => {
    if (!Array.isArray(v)) return;
    for (const item of v) {
      if (typeof item === "string") options.push(item);
      else if (item && typeof item === "object") {
        const o = item as Record<string, unknown>;
        const label = o.label ?? o.text ?? o.title ?? o.value ?? o.name;
        if (typeof label === "string") options.push(label);
      }
    }
  };
  const stringsOf = (o: Record<string, unknown>, keys: string[]) => {
    for (const k of keys) {
      const v = o[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return "";
  };
  const lines: string[] = [];
  pushOptions(params.options);
  pushOptions(params.choices);
  const direct = stringsOf(params, ["question", "prompt", "text", "message", "title", "body", "description"]);
  if (direct) lines.push(direct);
  if (Array.isArray(params.questions)) {
    for (const q of params.questions) {
      if (typeof q === "string") {
        lines.push(q);
        continue;
      }
      if (!q || typeof q !== "object") continue;
      const item = q as Record<string, unknown>;
      const header = stringsOf(item, ["header", "title", "label"]);
      const body = stringsOf(item, ["question", "prompt", "text", "message"]);
      const merged = [header, body].filter((s) => s && s !== body).join("：") || body || header;
      if (merged) lines.push(merged);
      pushOptions(item.options);
      pushOptions(item.choices);
    }
  }
  let text = lines.join("\n").trim();
  if (!text) {
    try {
      text = JSON.stringify(params, null, 2).slice(0, 2000);
    } catch {
      text = "（Agent 提出了一个问题，但内容无法解析）";
    }
  }
  if (options.length > 0) {
    const unique = Array.from(new Set(options));
    text += `\n\n可选：${unique.map((o) => `\n- ${o}`).join("")}`;
    options.splice(0, options.length, ...unique);
  }
  return { text, options };
}

interface AgentHandle {
  agent: IntelligentBloraAgent;
  sessionId: string | null;
  workspace: string;
  sessions: Map<string, string>;
}

export interface AgentToolEvent {
  name: string;
  args: Record<string, unknown>;
  result: unknown;
  sessionKey?: string;
}

export type ToolGuard = (ctx: {
  sessionKey: string | undefined;
  tool: string;
  readOnly: boolean;
  args: Record<string, unknown>;
}) => Promise<boolean> | boolean;

function buildHostTools(
  db: DB,
  config: AppConfig,
  agents: AgentManager,
  userId: string,
  hooks?: {
    onTool?: (name: string, args: Record<string, unknown>, result: unknown, sessionKey?: string) => void;
    resolveSessionKey?: () => string | undefined;
    guard?: ToolGuard;
  },
) {
  const tools = buildDetExamTools({ db, config, agents, userId });
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    readOnly: tool.readOnly,
    // DetExam tools are host-mediated and scoped to the signed-in user; they
    // should run without extra approval so the agent can also act on data.
    requiresApproval: false,
    handler: async (args: Record<string, unknown>) => {
      try {
        const input = args ?? {};
        const sessionKey = hooks?.resolveSessionKey?.();
        if (hooks?.guard) {
          const allowed = await hooks.guard({ sessionKey, tool: tool.name, readOnly: tool.readOnly, args: input });
          if (!allowed) {
            return JSON.stringify({ error: "用户拒绝执行此操作，请不要重试或换方式删除。", cancelled: true });
          }
        }
        const value = await tool.handler(input, { sessionKey });
        hooks?.onTool?.(tool.name, input, value, sessionKey);
        return typeof value === "string" ? value : JSON.stringify(value ?? null);
      } catch (e) {
        return JSON.stringify({ error: e instanceof Error ? e.message : String(e) });
      }
    },
  }));
}

export class AgentManager {
  private handles = new Map<string, Promise<AgentHandle>>();
  private activeSessions = new Map<string, Set<string>>();
  private pendingQuestions = new Map<string, PendingQuestionEntry>();
  private toolSubscribers = new Map<string, Set<(event: AgentToolEvent) => void>>();
  private toolGuards = new Map<string, ToolGuard>();
  private toolHooks = new Map<string, Array<(event: AgentToolEvent) => void>>();
  private activeRunKeys = new Map<string, Set<string>>();
  private sessionDefaultQuestions = new Map<string, string>();

  constructor(
    private db: DB,
    private config: AppConfig,
    private keys: GatewayKeyRegistry,
  ) {}

  private async buildProvider(userId: string): Promise<Record<string, unknown> | null> {
    const conn = await getActiveConnection(this.db, userId);
    const settings = getAgentSettings(this.db);
    if (conn || this.config.devProvider) {
      if (conn && conn.status !== "active") return null;
      const key = this.keys.issue(userId);
      const model =
        settings.textModel || this.config.devProvider?.model || settings.visionModel || "default";
      return {
        kind: "openai-compatible",
        baseUrl: `${localServerBaseUrl(this.config)}/gateway/v1`,
        apiKey: key,
        model,
      };
    }
    return null;
  }

  private start(userId: string): Promise<AgentHandle> {
    const existing = this.handles.get(userId);
    if (existing) return existing;
    const promise = (async () => {
      const provider = await this.buildProvider(userId);
      if (!provider) throw new Error("尚未连接 CrewRouter，无法启动 AI 会话");
      const tools = buildHostTools(this.db, this.config, this, userId, {
        resolveSessionKey: () => this.resolveActiveSessionKey(userId),
        guard: async (ctx) => {
          for (const g of this.toolGuards.values()) {
            const ok = await g(ctx);
            if (!ok) return false;
          }
          return true;
        },
        onTool: (name, args, result, sessionKey) => {
          const event: AgentToolEvent = { name, args, result, sessionKey };
          const subs = this.toolSubscribers.get(userId);
          if (subs?.size) {
            for (const fn of Array.from(subs)) {
              try {
                fn(event);
              } catch {
                // ignore subscriber failures
              }
            }
          }
          for (const set of this.toolHooks.values()) {
            for (const fn of Array.from(set)) {
              try {
                fn(event);
              } catch {
                // ignore hook failures
              }
            }
          }
        },
      });
      const agent = await IntelligentBloraAgent.startIntelligent({
        binaryPath: this.config.bloraBin,
        profile: "web",
        persistence: { kind: "file", path: path.join(this.config.workspaceDir, `agent-state-${userId}.json`) },
        provider: provider as never,
        tools,
        callbacks: { approval: "deny", question: "manual" },
        onApproval: async () => "deny",
        onQuestion: (request) => this.handleQuestion(userId, request),
        onError: (err) => console.error("[blora]", err),
      });
      const workspace = `${path.join(this.config.workspaceDir, `agent-state-${userId}.json`)}.workspace`;
      return { agent, sessionId: null, workspace, sessions: new Map() } satisfies AgentHandle;
    })();
    this.handles.set(userId, promise);
    promise.catch(() => this.handles.delete(userId));
    return promise;
  }

  private async handleQuestion(userId: string, request: unknown): Promise<string | null> {
    const params = (request ?? {}) as Record<string, unknown>;
    const sessionId = String(params.sessionId ?? params.session_id ?? "");
    const requestId = String(params.requestId ?? params.request_id ?? params.id ?? crypto.randomUUID());
    const handle = await this.handles.get(userId);
    let sessionKey = "";
    if (handle) {
      for (const [key, sid] of handle.sessions) {
        if (sid === sessionId) {
          sessionKey = key;
          break;
        }
      }
    }
    // Only surface questions asked while parsing an uploaded paper; other runs keep the old dismiss behavior.
    if (!sessionKey.startsWith("import:")) return null;
    const paperId = sessionKey.slice("import:".length);
    const { text, options } = questionTextFrom(params);
    const createdAt = new Date().toISOString();
    createNotification(this.db, {
      userId,
      category: "import",
      kind: "import.question",
      title: "Blora Agent 有问题需要你确认",
      body: text.slice(0, 200),
      link: `/library/${paperId}`,
      priority: "high",
    });
    return new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => {
        this.settleQuestion(requestId, DEFAULT_CONTINUE_ANSWER);
      }, QUESTION_TIMEOUT_MS);
      timer.unref?.();
      this.pendingQuestions.set(requestId, {
        id: requestId,
        userId,
        paperId,
        sessionId,
        text,
        options,
        createdAt,
        resolve,
        timer,
      });
    });
  }

  private settleQuestion(requestId: string, answer: string | null): void {
    const entry = this.pendingQuestions.get(requestId);
    if (!entry) return;
    this.pendingQuestions.delete(requestId);
    if (entry.timer) clearTimeout(entry.timer);
    entry.resolve(answer);
  }

  private settleSessionQuestions(sessionId: string, answer: string | null): void {
    for (const [id, entry] of Array.from(this.pendingQuestions)) {
      if (entry.sessionId === sessionId) this.settleQuestion(id, answer);
    }
  }

  setSessionDefaultQuestion(sessionKey: string, questionId?: string): void {
    if (questionId) this.sessionDefaultQuestions.set(sessionKey, questionId);
    else this.sessionDefaultQuestions.delete(sessionKey);
  }

  resolveSessionDefaultQuestion(sessionKey?: string): string | undefined {
    return sessionKey ? this.sessionDefaultQuestions.get(sessionKey) : undefined;
  }

  private resolveActiveSessionKey(userId: string): string | undefined {
    const active = this.activeRunKeys.get(userId);
    if (!active || active.size === 0) return undefined;
    if (active.size === 1) return Array.from(active)[0];
    return undefined;
  }

  subscribeTools(userId: string, fn: (event: AgentToolEvent) => void, filterSessionKey?: string): () => void {
    const listener = filterSessionKey
      ? (ev: AgentToolEvent) => {
          if (ev.sessionKey === filterSessionKey) fn(ev);
        }
      : fn;
    let set = this.toolSubscribers.get(userId);
    if (!set) {
      set = new Set();
      this.toolSubscribers.set(userId, set);
    }
    set.add(listener);
    return () => {
      const current = this.toolSubscribers.get(userId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.toolSubscribers.delete(userId);
    };
  }

  /** Register a guard scoped to one panel sessionKey; returns a disposer. */
  addSessionToolGuard(ownerKey: string, guard: ToolGuard): () => void {
    this.toolGuards.set(ownerKey, guard);
    return () => {
      if (this.toolGuards.get(ownerKey) === guard) this.toolGuards.delete(ownerKey);
    };
  }

  getPendingQuestion(userId: string, paperId: string): PendingQuestion | null {
    for (const entry of this.pendingQuestions.values()) {
      if (entry.userId === userId && entry.paperId === paperId) {
        return { id: entry.id, text: entry.text, options: entry.options, createdAt: entry.createdAt };
      }
    }
    return null;
  }

  answerQuestion(userId: string, paperId: string, answer: string | null, requestId?: string): boolean {
    let entry: PendingQuestionEntry | undefined;
    if (requestId) {
      const candidate = this.pendingQuestions.get(requestId);
      if (candidate && candidate.userId === userId && candidate.paperId === paperId) entry = candidate;
    } else {
      for (const candidate of this.pendingQuestions.values()) {
        if (candidate.userId === userId && candidate.paperId === paperId) {
          entry = candidate;
          break;
        }
      }
    }
    if (!entry) return false;
    this.settleQuestion(entry.id, answer ?? DEFAULT_CONTINUE_ANSWER);
    return true;
  }

  async status(userId: string): Promise<{ ok: boolean; error?: string; connected: boolean }> {
    const conn = await getActiveConnection(this.db, userId);
    if (!conn && !this.config.devProvider) {
      return { ok: false, connected: false };
    }
    try {
      await this.start(userId);
      return { ok: true, connected: true };
    } catch (err) {
      return { ok: false, connected: true, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async reset(userId: string): Promise<void> {
    for (const [id, q] of Array.from(this.pendingQuestions)) {
      if (q.userId === userId) this.settleQuestion(id, null);
    }
    const entry = this.handles.get(userId);
    this.handles.delete(userId);
    if (entry) {
      try {
        const h = await entry;
        await h.agent.close();
      } catch {
        // ignore
      }
    }
  }

  async chat(userId: string, message: string): Promise<{ text: string; sessionId: string; runId: string }> {
    const result = await this.run(userId, message, { sessionKey: "default", intelligentUi: true });
    return { text: result.text, sessionId: result.sessionId, runId: result.runId };
  }

  async runStream(
    userId: string,
    prompt: string,
    options: {
      sessionKey?: string;
      model?: string;
      intelligentUi?: boolean;
      onDelta?: (text: string) => void;
      onUiEvent?: (event: BloraUiStreamEvent) => void;
    } = {},
  ): Promise<{ text: string; sessionId: string; runId: string; finishReason?: string; toolCount?: number; streamedText?: string }> {
    return this.run(userId, prompt, options);
  }

  async run(
    userId: string,
    prompt: string,
    options: {
      sessionKey?: string;
      model?: string;
      attachments?: unknown[];
      schema?: unknown;
      workspaceFiles?: { relativePath: string; sourcePath: string }[];
      onDelta?: (text: string) => void;
      intelligentUi?: boolean;
      onUiEvent?: (event: BloraUiStreamEvent) => void;
    } = {},
  ): Promise<{ text: string; structured?: unknown; sessionId: string; runId: string; finishReason?: string; toolCount?: number; streamedText?: string }> {
    const settings = getAgentSettings(this.db);
    const resolvedModel = options.model || settings.textModel || this.config.devProvider?.model || "";
    if (!resolvedModel) {
      throw new Error("尚未选择模型：请到「设置 → 模型」点击“获取可用模型”并选择一个文本模型，然后重试。");
    }
    const handle = await this.start(userId);
    const key = options.sessionKey ?? "default";
    // A run inside this session (e.g. the planner calling generate_plan) must
    // not re-enter the same session: reject with a recoverable error instead.
    let active = this.activeSessions.get(userId);
    if (!active) {
      active = new Set();
      this.activeSessions.set(userId, active);
    }
    if (active.has(key)) {
      throw new Error(`当前会话（${key}）正在处理中，请直接根据已有数据完成任务，不要重复调用。`);
    }
    active.add(key);
    let runKeys = this.activeRunKeys.get(userId);
    if (!runKeys) {
      runKeys = new Set();
      this.activeRunKeys.set(userId, runKeys);
    }
    runKeys.add(key);

    try {
      for (const file of options.workspaceFiles ?? []) {
        const dest = path.join(handle.workspace, file.relativePath);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(file.sourcePath, dest);
      }

      let sessionId = handle.sessions.get(key) ?? (key === "default" ? handle.sessionId : null);
      let session = null;
      if (sessionId) {
        try {
          session = await handle.agent.openSession(sessionId);
        } catch {
          session = null;
        }
      }
      if (!session) {
        session = await handle.agent.createSession({ title: `DetExam ${key}`, mode: "work" });
        sessionId = session.id;
        handle.sessions.set(key, sessionId);
        if (key === "default") handle.sessionId = sessionId;
      }

      const wantUi = Boolean(options.intelligentUi) && !options.schema;
      const runOptions: Record<string, unknown> = { model: resolvedModel };
      if (options.attachments?.length) runOptions.attachments = options.attachments;
      if (options.schema) runOptions.outputSchema = options.schema;

      const run = await session.run(prompt, Object.keys(runOptions).length ? runOptions : undefined);
      let streamed = "";
      let structured: unknown = undefined;
      let finishReason: string | undefined;
      let toolCount = 0;
      let runError: string | undefined;
      const completedTexts: string[] = [];
      try {
        for await (const event of run.events()) {
          const payload = event.payload as Record<string, unknown> | undefined;
          if (event.type === "assistant.delta" && typeof payload?.text === "string" && payload.text) {
            streamed += payload.text;
            options.onDelta?.(payload.text);
          }
          if (event.type === "assistant.message.completed" && typeof payload?.text === "string") {
            completedTexts.push(payload.text);
          }
          if (event.type === "tool.requested") toolCount++;
          if (event.type === "model.response.completed" && typeof payload?.finish_reason === "string") {
            finishReason = payload.finish_reason;
          }
          if (event.type === "run.failed" && typeof payload?.error === "string") {
            runError = payload.error;
          }
          if (event.type === "structured.output" && payload && "value" in payload) structured = payload.value;
          if (wantUi && options.onUiEvent) {
            if (event.type === "ui.streaming" && payload && typeof payload.source === "string") {
              options.onUiEvent({
                type: "ui.streaming",
                uiId: String(payload.ui_id ?? ""),
                source: payload.source,
                blockIndex: typeof payload.block_index === "number" ? payload.block_index : 0,
                streaming: true,
              });
            } else if (event.type === "ui.presented" && payload) {
              const doc = (payload.document ?? {}) as Record<string, unknown>;
              const program = (doc.program ?? null) as { source?: string; fallback_text?: string } | null;
              if (program?.source) {
                options.onUiEvent({
                  type: "ui.presented",
                  uiId: String(doc.ui_id ?? ""),
                  source: program.source,
                  blockIndex: -1,
                  streaming: false,
                  fallbackText: program.fallback_text,
                });
              }
            }
          }
        }
        const outcome = await run.wait();
        // Surface provider/transport failures instead of pretending the model returned empty text.
        if (outcome.status !== "completed") {
          const detail = runError || "无详细错误信息";
          console.error(`[blora] run ${outcome.runId} ended with status=${outcome.status}: ${detail}`);
          throw new Error(`AI 运行未成功完成（status=${outcome.status}，模型 ${resolvedModel}）：${detail}`);
        }
        const text = outcome.finalText || completedTexts.join("\n\n") || streamed;
        return { text, structured, sessionId: session.id, runId: outcome.runId, finishReason, toolCount, streamedText: streamed };
      } finally {
        // If the run ended or failed while a question was still pending, release it.
        this.settleSessionQuestions(session.id, null);
      }
    } finally {
      active.delete(key);
      if (active.size === 0 && this.activeSessions.get(userId) === active) this.activeSessions.delete(userId);
      runKeys.delete(key);
      if (runKeys.size === 0 && this.activeRunKeys.get(userId) === runKeys) this.activeRunKeys.delete(userId);
    }
  }

  async closeAll(): Promise<void> {
    for (const id of Array.from(this.pendingQuestions.keys())) this.settleQuestion(id, null);
    for (const [, entry] of this.handles) {
      try {
        const h = await entry;
        await h.agent.close();
      } catch {
        // ignore
      }
    }
    this.handles.clear();
  }
}
