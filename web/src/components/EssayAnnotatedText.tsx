import { useEffect, useMemo, useRef, useState } from "react";
import type { EssayAnnotation } from "./essay-shared";
import { buildSegments, copyTextSafe, kindMeta } from "./essay-shared";
import { IconCheck, IconClose, IconCopy } from "../icons";

interface Props {
  text: string;
  annotations: EssayAnnotation[];
  enabledKinds: Set<string>;
  activeAnnotationId: string | null;
  onActiveAnnotationChange: (id: string | null) => void;
  showNumbers: boolean;
  locateRange: { start: number; end: number; token: number } | null;
}

export function EssayAnnotatedText({
  text,
  annotations,
  enabledKinds,
  activeAnnotationId,
  onActiveAnnotationChange,
  showNumbers,
  locateRange,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [popover, setPopover] = useState<{ ids: string[]; x: number; y: number } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const visibleAnnotations = useMemo(
    () => annotations.filter((a) => a.placed && !a.ignored && enabledKinds.has(a.kind)),
    [annotations, enabledKinds],
  );
  const segments = useMemo(() => buildSegments(text, visibleAnnotations), [text, visibleAnnotations]);

  // 按换行切成段落展示（保留与全文字符下标的精确映射）
  const paragraphs = useMemo(() => {
    const out: Array<{ start: number; end: number; content: string }> = [];
    let cursor = 0;
    for (const line of text.split("\n")) {
      const s = cursor;
      cursor += line.length + 1;
      if (line.length) out.push({ start: s, end: s + line.length, content: line });
      else out.push({ start: s, end: s, content: "" });
    }
    return out.filter((p) => p.content.length > 0);
  }, [text]);

  const numById = useMemo(() => {
    const m = new Map<string, number>();
    annotations.forEach((a, i) => m.set(a.id, i + 1));
    return m;
  }, [annotations]);

  const byId = useMemo(() => new Map(annotations.map((a) => [a.id, a])), [annotations]);

  // 外部点击侧栏卡片时，滚动定位到正文中对应片段并闪烁高亮
  useEffect(() => {
    if (!activeAnnotationId || !containerRef.current) return;
    const selector = `span[data-ann-ids*=",${CSS.escape(activeAnnotationId)},"]`;
    const el = containerRef.current.querySelector<HTMLElement>(selector);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [activeAnnotationId]);

  useEffect(() => {
    if (!locateRange || !containerRef.current) return;
    const selector = `span[data-seg-range="${locateRange.start}"]`;
    const el = containerRef.current.querySelector<HTMLElement>(selector);
    if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [locateRange]);

  useEffect(() => {
    if (!popover) return;
    const onDoc = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (t?.closest(".ea-popover") || t?.closest(".ea-seg")) return;
      setPopover(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setPopover(null); };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [popover]);

  const popItems = popover ? popover.ids.map((id) => byId.get(id)).filter((a): a is EssayAnnotation => Boolean(a)) : [];

  return (
    <div className="ea-annotated-wrap" ref={containerRef}>
      <div className="ea-essay-body">
        {paragraphs.map((p, idx) => {
          const emitted = new Set<string>();
          const pSegs = segments.filter((s) => s.start < p.end && s.end > p.start);
          return (
            <p key={idx} className="ea-para">
              {pSegs.length ? pSegs.map((s, si) => {
                const s0 = Math.max(s.start, p.start);
                const e0 = Math.min(s.end, p.end);
                const content = text.slice(s0, e0);
                if (!s.annotationIds.length) return <span key={si}>{content}</span>;
                const ids = s.annotationIds.filter((id) => enabledKinds.has(byId.get(id)?.kind ?? ""));
                if (!ids.length) return <span key={si}>{content}</span>;
                const classes = Array.from(new Set(ids.map((id) => kindMeta(byId.get(id)?.kind ?? "wording").className)));
                const isActive = activeAnnotationId !== null && ids.includes(activeAnnotationId);
                const inLocate = locateRange !== null && s0 < locateRange.end && e0 > locateRange.start;
                // 只在某条批注的第一个覆盖片段显示编号角标，避免同一长句重复出现多个编号
                let badge: number | null = null;
                for (const id of ids) {
                  if (!emitted.has(id)) {
                    emitted.add(id);
                    badge = numById.get(id) ?? null;
                    break;
                  }
                }
                return (
                  <span
                    key={si}
                    data-seg-range={s.start}
                    data-ann-ids={"," + ids.join(",") + ","}
                    className={[
                      "ea-seg",
                      ...classes,
                      isActive ? "is-active" : "",
                      inLocate ? "is-located" : "",
                    ].filter(Boolean).join(" ")}
                    onClick={(e) => {
                      e.stopPropagation();
                      setPopover({ ids, x: e.clientX, y: e.clientY });
                      if (ids[0]) onActiveAnnotationChange(ids[0]);
                    }}
                  >
                    {content}
                    {(showNumbers || ids.length > 1) && badge !== null && <sup className="ea-badge">{badge}</sup>}
                  </span>
                );
              }) : p.content}
            </p>
          );
        })}
      </div>

      {popover && popItems.length > 0 && (
        <div
          className="ea-popover"
          style={{ left: Math.min(Math.max(12, popover.x - 160), (typeof window !== "undefined" ? window.innerWidth : 1200) - 350), top: Math.min(popover.y + 10, (typeof window !== "undefined" ? window.innerHeight : 900) - 260) }}
          role="dialog"
          aria-label="此处批注"
        >
          <div className="row between ea-pop-head">
            <strong style={{ fontSize: 12.5 }}>此处批注（{popItems.length}）</strong>
            <button className="icon-btn" style={{ width: 26, height: 26 }} onClick={() => setPopover(null)} aria-label="关闭批注浮层">
              <IconClose width={14} height={14} />
            </button>
          </div>
          {popItems.map((a) => {
            const m = kindMeta(a.kind);
            const num = numById.get(a.id);
            return (
              <div key={a.id} className="ea-pop-item">
                <div className="row" style={{ gap: 6, alignItems: "center" }}>
                  <span className="ea-dot" style={{ background: m.color }} />
                  <strong style={{ fontSize: 12.5 }}>{num}. {a.title || m.short}</strong>
                </div>
                <p className="small" style={{ marginTop: 4, lineHeight: 1.55 }}>{a.comment}</p>
                {a.replacement && (
                  <div className="ea-repl-box small">
                    <span>建议改为：{a.replacement}</span>
                    <button
                      className="btn ghost"
                      style={{ height: 24, fontSize: 11, padding: "0 6px" }}
                      onClick={async () => {
                        await copyTextSafe(a.replacement);
                        setCopiedKey(a.id);
                        setTimeout(() => setCopiedKey((k) => (k === a.id ? null : k)), 1500);
                      }}
                    >
                      {copiedKey === a.id ? <><IconCheck width={12} height={12} />已复制</> : <><IconCopy width={12} height={12} />复制</>}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
