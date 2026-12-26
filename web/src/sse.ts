import { authHeaders, withBasePath } from "./api";

export interface SseEventMap {
  delta: { text?: string; replace?: boolean };
  done: { text?: string; canUndo?: boolean };
  error: { message?: string };
  annotations: { annotations?: unknown[] };
  "ui.streaming": { uiId: string; source: string; blockIndex: number };
  "ui.presented": { uiId: string; source: string; fallbackText?: string };
  tool: { name: string; label: string };
  refresh: { scopes: string[] };
  approval: { approvalId: string; name: string; label: string; summary: string };
  "approval.done": { approvalId: string; approved: boolean };
  annotation: {
    action?: "add" | "update" | "delete";
    id?: string;
    annotation?: { id: string; kind: string; data?: Record<string, unknown>; createdAt?: string };
  };
}

const EVENT_HANDLER_KEYS: Record<string, string> = {
  delta: "onDelta",
  done: "onDone",
  error: "onError",
  annotations: "onAnnotations",
  "ui.streaming": "onUiStreaming",
  "ui.presented": "onUiPresented",
  tool: "onTool",
  refresh: "onRefresh",
  approval: "onApproval",
  "approval.done": "onApprovalDone",
  annotation: "onAnnotation",
};

export interface SseCallbackMap {
  onDelta: (payload: SseEventMap["delta"]) => void;
  onDone: (payload: SseEventMap["done"]) => void;
  onError: (message: string) => void;
  onAnnotations: (payload: SseEventMap["annotations"]) => void;
  onUiStreaming: (payload: SseEventMap["ui.streaming"]) => void;
  onUiPresented: (payload: SseEventMap["ui.presented"]) => void;
  onTool: (payload: SseEventMap["tool"]) => void;
  onRefresh: (payload: SseEventMap["refresh"]) => void;
  onApproval: (payload: SseEventMap["approval"]) => void;
  onApprovalDone: (payload: SseEventMap["approval.done"]) => void;
  onAnnotation: (payload: SseEventMap["annotation"]) => void;
}

/** Shared SSE client for Blora streaming endpoints. */
export async function streamSSE(
  url: string,
  body: unknown,
  handlers: Partial<SseCallbackMap> & { signal?: AbortSignal },
): Promise<void> {
  let res: Response;
  try {
    res = await fetch(withBasePath(url), {
      method: "POST",
      credentials: "same-origin",
      headers: { ...authHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: handlers.signal,
    });
  } catch (e) {
    if (handlers.signal?.aborted) return;
    handlers.onError?.(e instanceof Error ? e.message : "网络连接失败");
    return;
  }
  if (!res.ok || !res.body) {
    let msg = `请求失败（${res.status}）`;
    try {
      const j = await res.json();
      if (j?.error) msg = String(j.error);
    } catch {
      // ignore
    }
    handlers.onError?.(msg);
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const handleBlock = (block: string) => {
    let event = "message";
    let data = "";
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data += (data ? "\n" : "") + line.slice(5).trim();
    }
    if (!data) return;
    try {
      const parsed = JSON.parse(data);
      const fn = (handlers as Record<string, ((p: unknown) => void) | undefined>)[EVENT_HANDLER_KEYS[event] ?? event];
      if (fn) fn(parsed);
    } catch {
      // ignore malformed frames
    }
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let idx: number;
      while ((idx = buffer.indexOf("\n\n")) >= 0) {
        handleBlock(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 2);
      }
    }
    if (buffer.trim()) handleBlock(buffer);
  } catch {
    // aborted or stream closed
  }
}
