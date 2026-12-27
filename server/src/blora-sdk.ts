import { spawn, type ChildProcess } from "node:child_process";
import { Agent, type AgentOptions } from "@bloret-crew/blora-agent-sdk";

/**
 * Subclass of the official Blora Node SDK `Agent` that opts embedded `web`
 * profile sessions into Intelligent UI.
 *
 * Stock SDK sessions force `features.intelligent_ui = false` for the `web`
 * profile. Our build of `blora` supports the `intelligentUi` initialize flag
 * (plus `BLORA_INTELLIGENT_UI=1` in the child environment), which enables the
 * Intelligent UI prompt and emits `ui.streaming` / `ui.presented` events.
 */
export class IntelligentBloraAgent extends Agent {
  async initializeWithUi(): Promise<unknown> {
    const self = this as unknown as {
      options: AgentOptions;
      request(method: string, params?: Record<string, unknown>): Promise<unknown>;
    };
    const o = self.options;
    return self.request("initialize", {
      protocolVersion: "1.0",
      profile: o.profile ?? "web",
      persistence: o.persistence ?? { kind: "memory" },
      provider: o.provider ?? { kind: "mock" },
      workspace: o.workspace,
      callbacks: o.callbacks,
      ...(o.search ? { search: o.search } : {}),
      ...(o.fetch ? { fetch: o.fetch } : {}),
      intelligentUi: true,
      hostTools: (o.tools ?? []).map((tool) => ({
        name: tool.name,
        description: tool.description ?? "",
        parameters: tool.parameters ?? { type: "object", properties: {} },
        readOnly: tool.readOnly ?? false,
        requiresApproval: tool.requiresApproval ?? !(tool.readOnly ?? false),
      })),
    });
  }

  static async startIntelligent(options: AgentOptions): Promise<IntelligentBloraAgent> {
    const binary = options.binaryPath || process.env.BLORA_BIN || "blora";
    const allowTestProvider = Boolean((options as AgentOptions & { allowTestProvider?: boolean }).allowTestProvider)
      || (options.provider as { kind?: string } | undefined)?.kind === "scripted";
    const child: ChildProcess = spawn(binary, allowTestProvider ? ["sdk", "--stdio", "--allow-test-provider"] : ["sdk", "--stdio"], {
      stdio: ["pipe", "pipe", "inherit"],
      env: {
        ...process.env,
        BLORA_INTELLIGENT_UI: "1",
        // Default per-completion budget in Blora is 8192 (which includes reasoning
        // tokens). Raise it so long structured JSON outputs (e.g. full papers) don't truncate.
        BLORA_MAX_OUTPUT_TOKENS: process.env.BLORA_MAX_OUTPUT_TOKENS || "32768",
      },
    });
    const Ctor = IntelligentBloraAgent as unknown as new (
      child: ChildProcess,
      options: AgentOptions,
    ) => IntelligentBloraAgent;
    const agent = new Ctor(child, options);
    // ChildProcess emits an unhandled "error" event on ENOENT unless a listener exists.
    // Race initialization against spawn failure so a missing binary rejects cleanly
    // instead of crashing the whole DetExam server.
    let onSpawnError: ((err: Error) => void) | null = null;
    const spawnError = new Promise<never>((_, reject) => {
      onSpawnError = (err: Error) => reject(new Error(`无法启动 Blora 可执行文件（${binary}）：${err.message}`));
      child.once("error", onSpawnError);
    });
    try {
      await Promise.race([agent.initializeWithUi(), spawnError]);
      child.removeListener("error", onSpawnError!);
      child.on("error", () => {});
      return agent;
    } catch (err) {
      child.removeListener("error", onSpawnError!);
      child.on("error", () => {});
      // Reject and clear pending SDK requests so their 310s timeout timers don't
      // keep a half-initialized process alive (e.g. when the binary is missing).
      const internal = agent as unknown as { pending?: Map<number, { reject?: (e: unknown) => void }>; closed?: boolean };
      for (const entry of internal.pending?.values() ?? []) {
        try { entry.reject?.(err); } catch { /* ignore */ }
      }
      internal.pending?.clear();
      internal.closed = true;
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      throw err;
    }
  }
}
