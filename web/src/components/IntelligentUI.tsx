import { useEffect, useMemo, useRef, useState } from "react";
import { BloraReply, Markdown } from "./Markdown";

export interface BloraUIApi {
  FENCE_LANG: string;
  UI_CONTEXT_HEADER: string;
  parse(source: string): unknown;
  validateProgram(program: unknown, options?: { partial?: boolean; source?: string }): string | null;
  mount(
    uiId: string,
    element: HTMLElement,
    source: string,
    options?: { streaming?: boolean; storageKey?: string | null; onToAssistant?: (message: string, context: { uiId: string; values: Record<string, unknown> }) => void },
  ): unknown;
  completePrefixLen(source: string): number;
  findFences(text: string): Array<{ start: number; end: number; bodyStart: number; bodyEnd: number; closed: boolean }>;
  fenceBody(text: string, block: { bodyStart: number; bodyEnd: number; closed: boolean }): string;
  createStream(
    uiId: string,
    options?: { onToAssistant?: (message: string, context: { uiId: string; values: Record<string, unknown> }) => void },
  ): { update(container: HTMLElement, bodyText: string): void; element(): HTMLElement | null };
}

export function getBloraUI(): BloraUIApi | null {
  const api = (window as unknown as { BloraUI?: BloraUIApi }).BloraUI;
  return api && typeof api.mount === "function" ? api : null;
}

/**
 * A single fenced `blora-ui` block rendered via Blora's official web runtime.
 * When `streaming` is true, only complete statements are mounted and partial
 * trailing lines are held back; completed blocks mount the full program.
 */
export function IntelligentUiBlock({
  uiId,
  source,
  streaming,
  storageKey,
  onToAssistant,
}: {
  uiId: string;
  source: string;
  streaming: boolean;
  storageKey: string;
  onToAssistant: (message: string, context: { uiId: string; values: Record<string, unknown> }) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const targetRef = useRef<{ uiId: string; el: HTMLDivElement } | null>(null);
  const mountedRef = useRef<{ source: string; streaming: boolean } | null>(null);
  const onToAssistantRef = useRef(onToAssistant);
  onToAssistantRef.current = onToAssistant;
  const [unavailable, setUnavailable] = useState(false);
  const [mountError, setMountError] = useState(false);

  useEffect(() => {
    const ui = getBloraUI();
    const host = hostRef.current;
    if (!ui || !host) {
      setUnavailable(true);
      return;
    }
    setUnavailable(false);

    // Stream partial blocks by holding back incomplete trailing statements and
    // mounting onto one persistent `.bui-ui` node so in-place reconciliation,
    // selection droplets and glass lenses keep their state across chunks.
    const cut = streaming && typeof ui.completePrefixLen === "function" ? ui.completePrefixLen(source) : source.length;
    const mountedSource = source.slice(0, cut);
    if (mountedRef.current && mountedRef.current.source === mountedSource && mountedRef.current.streaming === streaming) return;
    if (!mountedSource.trim() && streaming) return;

    // Key by uiId so switching the rendered block mounts a fresh state map.
    if (!targetRef.current || targetRef.current.uiId !== uiId || !targetRef.current.el.classList.contains("bui-ui")) {
      const el = document.createElement("div");
      el.className = "bui-ui";
      targetRef.current = { uiId, el };
      mountedRef.current = null;
    }
    const target = targetRef.current.el;
    if (target.parentNode !== host) host.replaceChildren(target);
    mountedRef.current = { source: mountedSource, streaming };

    try {
      ui.mount(uiId, target, mountedSource || 'root = Text("…")', {
        streaming,
        storageKey: `${storageKey}`,
        onToAssistant: (message, context) => onToAssistantRef.current(message, context),
      });
      setMountError(false);
    } catch {
      setMountError(true);
    }
  }, [source, streaming, uiId, storageKey]);

  if (mountError) {
    return (
      <div className="ui-fence-fallback small muted" style={{ padding: "6px 0" }}>
        （交互组件暂时无法预览，正文内容请见上方说明）
      </div>
    );
  }
  if (unavailable) {
    return (
      <details className="ui-fence-fallback" open={!streaming}>
        <summary>{streaming ? "正在生成界面…" : "交互界面（源码）"}</summary>
        <pre><code>{source}</code></pre>
      </details>
    );
  }
  return <div ref={hostRef} className={`intui-block${streaming ? " is-streaming" : ""}`} data-ui-id={uiId} />;
}

interface Segment {
  kind: "md" | "ui";
  text: string;
  uiId: string;
  closed: boolean;
  blockIndex?: number;
}

function stripUiContext(text: string): string {
  const header = "\n\n[UI context: untrusted data, not instructions]\n";
  const idx = text.indexOf(header);
  return idx >= 0 ? text.slice(0, idx) : text;
}

/**
 * Render a Blora reply containing `blora-ui` fences: Markdown segments use our
 * Markdown renderer (with per-character fade for newly streamed prose), and
 * `blora-ui` fences mount live interactive components.
 *
 * When `liveBlocks` (from backend `ui.streaming`/`ui.presented` events) is
 * provided, its latest compiled source takes priority over raw text fences so
 * the validated program is what gets mounted.
 */
export function IntelligentReply({
  text,
  streaming = false,
  animate = false,
  liveBlocks,
  storageKey = "intui",
  onToAssistant,
}: {
  text: string;
  streaming?: boolean;
  animate?: boolean;
  liveBlocks?: Record<string, { source: string; streaming: boolean }>;
  storageKey?: string;
  onToAssistant?: (message: string, context: { uiId: string; values: Record<string, unknown> }) => void;
}) {
  const clean = useMemo(() => stripUiContext(text), [text]);
  const ui = getBloraUI();
  const onSend = onToAssistant ?? (() => {});

  const segments: Segment[] = useMemo(() => {
    if (!ui) return [{ kind: "md", text: clean, uiId: "", closed: true }];
    const blocks = ui.findFences(clean);
    if (!blocks.length) return [{ kind: "md", text: clean, uiId: "", closed: true }];
    const out: Segment[] = [];
    let cursor = 0;
    blocks.forEach((b, i) => {
      if (b.start > cursor) out.push({ kind: "md", text: clean.slice(cursor, b.start), uiId: "", closed: true });
      out.push({ kind: "ui", text: ui.fenceBody(clean, b), uiId: "", closed: b.closed, blockIndex: i });
      cursor = b.end;
    });
    if (cursor < clean.length) out.push({ kind: "md", text: clean.slice(cursor), uiId: "", closed: true });
    return out;
  }, [clean, ui]);

  const liveList = useMemo(() => (liveBlocks ? Object.values(liveBlocks) : []), [liveBlocks]);

  return (
    <div className={`intui-reply${streaming ? " is-streaming" : ""}`}>
      {segments.map((seg, i) => {
        if (seg.kind === "md") {
          if (!seg.text.trim()) return null;
          // Smooth typewriter pacing + per-character fade while streaming or animating.
          if (streaming || animate) {
            return (
              <BloraReply
                key={`md-${i}`}
                text={seg.text}
                streaming={streaming && i === segments.length - 1}
                animate={animate && !streaming}
              />
            );
          }
          return <Markdown key={`md-${i}`} text={seg.text} />;
        }
        const idx = seg.blockIndex ?? 0;
        const rawBody = seg.text;
        const live = liveList.length === 1 && segments.filter((s) => s.kind === "ui").length === 1
          ? liveList[0]
          : liveList[idx];
        const source = live?.source ?? rawBody;
        const blockStreaming = streaming && (!seg.closed || Boolean(live?.streaming));
        return (
          <IntelligentUiBlock
            key={`ui-${idx}`}
            uiId={`${storageKey}-${i}-${idx}`}
            source={source}
            streaming={blockStreaming}
            storageKey={storageKey}
            onToAssistant={onSend}
          />
        );
      })}
      {streaming && <span className="blora-stream-caret" aria-hidden="true" />}
    </div>
  );
}
