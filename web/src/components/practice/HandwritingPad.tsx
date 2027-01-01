import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  IconAdd,
  IconClose,
  IconEraser,
  IconFullscreen,
  IconKeyboard,
  IconPen,
  IconRedo,
  IconTrash,
  IconUndo,
} from "../../icons";
import { isInkAnswer, type InkAnswer, type InkStroke } from "./types";

const BASE_WIDTH = 1000;
const LINE_SPACING = 40;
const MIN_HEIGHT = 140;
const MAX_HEIGHT = 3000;
const HEIGHT_STEP = 180;
const INK_COLORS = [
  { value: "#1f2328", label: "黑色" },
  { value: "#1d4ed8", label: "蓝色" },
  { value: "#dc2626", label: "红色" },
];
const DEFAULT_COLOR = INK_COLORS[0].value;

function defaultHeight(variant: "fill" | "essay"): number {
  return variant === "fill" ? 200 : 360;
}

function normalizeInkValue(v: unknown, variant: "fill" | "essay"): InkAnswer {
  if (isInkAnswer(v)) {
    return {
      format: "ink",
      version: 1,
      baseWidth: v.baseWidth > 0 ? v.baseWidth : BASE_WIDTH,
      height: v.height >= MIN_HEIGHT ? v.height : defaultHeight(variant),
      strokes: Array.isArray(v.strokes) ? v.strokes : [],
      ...(typeof v.text === "string" ? { text: v.text } : {}),
    };
  }
  const text = typeof v === "string" ? v : "";
  return {
    format: "ink",
    version: 1,
    baseWidth: BASE_WIDTH,
    height: defaultHeight(variant),
    strokes: [],
    ...(text ? { text } : {}),
  };
}

/** Midpoint quadratic smoothing for natural handwriting curves. */
function buildSmoothPath(points: Array<[number, number]>): string {
  const n = points.length;
  if (n === 0) return "";
  const f = (v: number) => v.toFixed(1);
  if (n === 1) return `M ${f(points[0][0])} ${f(points[0][1])} L ${f(points[0][0] + 0.1)} ${f(points[0][1])}`;
  if (n === 2) return `M ${f(points[0][0])} ${f(points[0][1])} L ${f(points[1][0])} ${f(points[1][1])}`;
  let d = `M ${f(points[0][0])} ${f(points[0][1])}`;
  for (let i = 1; i < n - 1; i++) {
    const mx = (points[i][0] + points[i + 1][0]) / 2;
    const my = (points[i][1] + points[i + 1][1]) / 2;
    d += ` Q ${f(points[i][0])} ${f(points[i][1])} ${f(mx)} ${f(my)}`;
  }
  const last = points[n - 1];
  d += ` L ${f(last[0])} ${f(last[1])}`;
  return d;
}

function distSqToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = 0;
  if (len2 > 0) t = Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / len2));
  const qx = ax + t * dx - px;
  const qy = ay + t * dy - py;
  return qx * qx + qy * qy;
}

function strokeHitByEraser(s: InkStroke, x: number, y: number): boolean {
  const pts = s.points;
  if (!pts.length) return false;
  const r = 14 + s.width / 2;
  const r2 = r * r;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of pts) {
    if (p[0] < minX) minX = p[0];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[1] > maxY) maxY = p[1];
  }
  if (x < minX - r || x > maxX + r || y < minY - r || y > maxY + r) return false;
  if (pts.length === 1) return distSqToSegment(x, y, pts[0][0], pts[0][1], pts[0][0], pts[0][1]) <= r2;
  for (let i = 1; i < pts.length; i++) {
    if (distSqToSegment(x, y, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]) <= r2) return true;
  }
  return false;
}

function findScrollParent(el: Element): HTMLElement | null {
  let cur = el.parentElement;
  while (cur) {
    const st = window.getComputedStyle(cur);
    if (/(auto|scroll)/.test(st.overflowY) && cur.scrollHeight > cur.clientHeight + 4) return cur;
    cur = cur.parentElement;
  }
  return null;
}

function GuideLines({ height }: { height: number }) {
  const lines: React.ReactElement[] = [];
  for (let y = LINE_SPACING; y < height - 6; y += LINE_SPACING) {
    lines.push(<line key={y} x1={0} x2={BASE_WIDTH} y1={y} y2={y} className="ink-pad-line" strokeWidth={1.1} />);
  }
  return (
    <>
      <line x1={44} x2={44} y1={0} y2={height} className="ink-pad-margin-line" strokeWidth={1.1} />
      {lines}
    </>
  );
}

function strokeProps(s: InkStroke) {
  return {
    d: buildSmoothPath(s.points),
    fill: "none",
    stroke: s.color,
    strokeWidth: s.width,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
  };
}

export function InkAnswerView({ answer }: { answer: InkAnswer }) {
  const h = answer.height || defaultHeight("essay");
  const hasStrokes = answer.strokes.some((s) => s.points?.length > 0);
  const text = typeof answer.text === "string" ? answer.text : "";
  return (
    <div className="ink-answer-view">
      {hasStrokes && (
        <div className="ink-pad-paper ink-answer-view-paper">
          <svg
            className="ink-answer-svg"
            viewBox={`0 0 ${answer.baseWidth || BASE_WIDTH} ${h}`}
            style={{ width: "100%", height: "auto", aspectRatio: `${answer.baseWidth || BASE_WIDTH} / ${h}` }}
          >
            <GuideLines height={h} />
            {answer.strokes.map((s, i) => (
              <path key={i} {...strokeProps(s)} />
            ))}
          </svg>
        </div>
      )}
      {text.trim() && <div className="ink-answer-text">{text}</div>}
      {!hasStrokes && !text.trim() && <span className="muted">（未作答）</span>}
    </div>
  );
}

interface PaperSurfaceProps {
  ink: InkAnswer;
  tool: "pen" | "eraser";
  color: string;
  strokeWidth: number;
  disabled: boolean;
  onStrokesChange: (next: InkStroke[], recordHistory?: boolean) => void;
  onHeightChange: (nextHeight: number) => void;
  variant: "fill" | "essay";
}

function PaperSurface({ ink, tool, color, strokeWidth, disabled, onStrokesChange, onHeightChange, variant }: PaperSurfaceProps) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const livePathRef = useRef<SVGPathElement | null>(null);
  const livePointsRef = useRef<Array<[number, number]> | null>(null);
  const livePointerId = useRef<number | null>(null);
  const drawRafRef = useRef<number | null>(null);
  const [liveActive, setLiveActive] = useState(false);

  const strokesRef = useRef(ink.strokes);
  strokesRef.current = ink.strokes;
  const inkHeightRef = useRef(ink.height);
  inkHeightRef.current = ink.height;

  const activePointers = useRef<Map<number, { x: number; y: number }>>(new Map());
  const multiGesture = useRef(false);
  const panState = useRef<{ lastY: number } | null>(null);
  const erasingRef = useRef(false);
  const resizeRef = useRef<{ pointerId: number; startClientY: number; startHeight: number; scale: number } | null>(null);

  useEffect(() => {
    return () => {
      if (drawRafRef.current != null) window.cancelAnimationFrame(drawRafRef.current);
    };
  }, []);

  function pointFromClient(clientX: number, clientY: number): [number, number] {
    const rect = svgRef.current!.getBoundingClientRect();
    const scale = rect.width > 0 ? rect.width / ink.baseWidth : 1;
    return [(clientX - rect.left) / scale, (clientY - rect.top) / scale];
  }

  function updateLivePathNow() {
    if (livePathRef.current && livePointsRef.current) {
      livePathRef.current.setAttribute("d", buildSmoothPath(livePointsRef.current));
    }
  }

  function scheduleLivePath() {
    if (drawRafRef.current != null) return;
    drawRafRef.current = window.requestAnimationFrame(() => {
      drawRafRef.current = null;
      updateLivePathNow();
    });
  }

  function cancelLiveStroke() {
    if (drawRafRef.current != null) {
      window.cancelAnimationFrame(drawRafRef.current);
      drawRafRef.current = null;
    }
    livePointsRef.current = null;
    livePointerId.current = null;
    setLiveActive(false);
  }

  function averageActiveY(): number {
    const vals = Array.from(activePointers.current.values());
    return vals.reduce((s, p) => s + p.y, 0) / Math.max(1, vals.length);
  }

  function applyEraserAt(clientX: number, clientY: number, recordHistory: boolean) {
    const [x, y] = pointFromClient(clientX, clientY);
    const next = strokesRef.current.filter((s) => !strokeHitByEraser(s, x, y));
    if (next.length !== strokesRef.current.length) onStrokesChange(next, recordHistory);
  }

  function onPointerDown(e: React.PointerEvent<SVGSVGElement>) {
    e.stopPropagation();
    if (disabled) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();

    activePointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (activePointers.current.size >= 2) {
      // Two-finger gesture scrolls the page and cancels any partial first-finger stroke.
      multiGesture.current = true;
      cancelLiveStroke();
      erasingRef.current = false;
      panState.current = { lastY: averageActiveY() };
      return;
    }
    if (multiGesture.current) return;

    if (tool === "pen") {
      livePointsRef.current = [pointFromClient(e.clientX, e.clientY)];
      livePointerId.current = e.pointerId;
      setLiveActive(true);
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch {}
    } else {
      erasingRef.current = true;
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch {}
      applyEraserAt(e.clientX, e.clientY, true);
    }
  }

  function onPointerMove(e: React.PointerEvent<SVGSVGElement>) {
    e.stopPropagation();
    if (activePointers.current.has(e.pointerId)) {
      activePointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (multiGesture.current) {
        if (activePointers.current.size >= 2) {
          const avgY = averageActiveY();
          if (panState.current) {
            const dy = panState.current.lastY - avgY;
            const scroller = svgRef.current ? findScrollParent(svgRef.current) : null;
            if (scroller) scroller.scrollTop += dy;
            else window.scrollBy(0, dy);
          }
          panState.current = { lastY: avgY };
        }
        return;
      }
    }
    if (disabled || multiGesture.current) return;

    if (erasingRef.current && tool === "eraser") {
      if (e.cancelable) e.preventDefault();
      applyEraserAt(e.clientX, e.clientY, false);
      return;
    }

    if (tool === "pen" && livePointerId.current === e.pointerId && livePointsRef.current) {
      if (e.cancelable) e.preventDefault();
      const native = e.nativeEvent as PointerEvent & { getCoalescedEvents?: () => PointerEvent[] };
      const samples = typeof native.getCoalescedEvents === "function" ? native.getCoalescedEvents() : [];
      const list = samples.length ? samples : [native];
      const pts = livePointsRef.current;
      for (const ev of list) {
        const p = pointFromClient(ev.clientX, ev.clientY);
        const last = pts[pts.length - 1];
        if (Math.hypot(p[0] - last[0], p[1] - last[1]) < 1.2) continue;
        pts.push(p);
      }
      scheduleLivePath();
    }
  }

  function endPointer(e: React.PointerEvent<SVGSVGElement>) {
    e.stopPropagation();
    activePointers.current.delete(e.pointerId);
    if (multiGesture.current) {
      if (activePointers.current.size === 0) {
        multiGesture.current = false;
        panState.current = null;
      }
      return;
    }

    if (erasingRef.current) {
      erasingRef.current = false;
      try { e.currentTarget.releasePointerCapture(e.pointerId); } catch {}
      return;
    }

    if (livePointerId.current === e.pointerId && livePointsRef.current) {
      const pts = livePointsRef.current.map((p): [number, number] => [Math.round(p[0] * 10) / 10, Math.round(p[1] * 10) / 10]);
      const newStroke: InkStroke = { color, width: strokeWidth, points: pts };
      cancelLiveStroke();
      onStrokesChange([...strokesRef.current, newStroke], true);
      try { e.currentTarget.releasePointerCapture(e.pointerId); } catch {}
    }
  }

  const minH = variant === "fill" ? MIN_HEIGHT : 200;

  return (
    <div className={`ink-pad-surface${disabled ? " is-disabled" : ""}${tool === "eraser" && !disabled ? " tool-eraser" : ""}`}>
      <div className="ink-pad-paper">
        <svg
          ref={svgRef}
          className="ink-answer-svg"
          viewBox={`0 0 ${ink.baseWidth} ${ink.height}`}
          style={{ width: "100%", height: "auto", aspectRatio: `${ink.baseWidth} / ${ink.height}` }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endPointer}
          onPointerCancel={endPointer}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <GuideLines height={ink.height} />
          {ink.strokes.map((s, i) => (
            <path key={i} {...strokeProps(s)} />
          ))}
          {liveActive && (
            <path
              ref={livePathRef}
              d={livePointsRef.current ? buildSmoothPath(livePointsRef.current) : ""}
              fill="none"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}
        </svg>
      </div>
      {!disabled && (
        <div
          className="ink-pad-resize"
          role="separator"
          aria-orientation="horizontal"
          title="上下拖动扩展答题纸高度，双击恢复默认高度"
          onPointerDown={(e) => {
            e.stopPropagation();
            e.preventDefault();
            if (!svgRef.current) return;
            const scale = svgRef.current.getBoundingClientRect().width / ink.baseWidth || 1;
            resizeRef.current = { pointerId: e.pointerId, startClientY: e.clientY, startHeight: inkHeightRef.current, scale };
            try { e.currentTarget.setPointerCapture(e.pointerId); } catch {}
          }}
          onPointerMove={(e) => {
            const st = resizeRef.current;
            if (!st || st.pointerId !== e.pointerId) return;
            e.stopPropagation();
            const next = Math.round(Math.min(MAX_HEIGHT, Math.max(minH, st.startHeight + (e.clientY - st.startClientY) / st.scale)));
            if (next !== inkHeightRef.current) onHeightChange(next);
          }}
          onPointerUp={(e) => {
            e.stopPropagation();
            resizeRef.current = null;
            try { e.currentTarget.releasePointerCapture(e.pointerId); } catch {}
          }}
          onPointerCancel={() => { resizeRef.current = null; }}
          onDoubleClick={(e) => {
            e.stopPropagation();
            onHeightChange(defaultHeight(variant));
          }}
        >
          <span className="ink-pad-resize-bar" />
        </div>
      )}
    </div>
  );
}

export function HandwritingPad({
  value,
  onChange,
  disabled = false,
  variant,
  composition,
}: {
  value: unknown;
  onChange: (next: InkAnswer) => void;
  disabled?: boolean;
  variant: "fill" | "essay";
  composition?: { label: string; targetWordCount: number; wordUnit: "字" | "词" } | null;
}) {
  const ink = normalizeInkValue(value, variant);
  const inkRef = useRef(ink);
  inkRef.current = ink;
  const strokesRef = useRef(ink.strokes);
  strokesRef.current = ink.strokes;

  const [tool, setTool] = useState<"pen" | "eraser">("pen");
  const [color, setColor] = useState(DEFAULT_COLOR);
  const [strokeWidth, setStrokeWidth] = useState(2.6);
  const [history, setHistory] = useState<{ past: InkStroke[][]; future: InkStroke[][] }>({ past: [], future: [] });
  const [fullscreen, setFullscreen] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(() =>
    Boolean(composition) || (isInkAnswer(value) ? Boolean(value.text) : typeof value === "string" && value.length > 0),
  );
  const [confirmClear, setConfirmClear] = useState(false);
  const clearTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (clearTimerRef.current) window.clearTimeout(clearTimerRef.current);
    };
  }, []);

  function emitInk(next: Partial<InkAnswer>) {
    onChange({ ...inkRef.current, ...next });
  }

  function handleStrokesChange(next: InkStroke[], recordHistory = true) {
    if (recordHistory) {
      const snapshot = strokesRef.current;
      setHistory((h) => ({ past: [...h.past.slice(-79), snapshot], future: [] }));
    }
    strokesRef.current = next;
    emitInk({ strokes: next });
  }

  function requestClear() {
    if (disabled || !ink.strokes.length) return;
    if (!confirmClear) {
      setConfirmClear(true);
      if (clearTimerRef.current) window.clearTimeout(clearTimerRef.current);
      clearTimerRef.current = window.setTimeout(() => setConfirmClear(false), 3000);
      return;
    }
    setConfirmClear(false);
    if (clearTimerRef.current) window.clearTimeout(clearTimerRef.current);
    handleStrokesChange([], true);
  }

  useEffect(() => {
    if (!fullscreen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setFullscreen(false);
        return;
      }
      const el = e.target as HTMLElement | null;
      const inText = Boolean(el?.closest?.("textarea, input"));
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !inText) {
        e.preventDefault();
        if (e.shiftKey) doRedo(); else doUndo();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y" && !inText) {
        e.preventDefault();
        doRedo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fullscreen, disabled]);

  function doUndo() {
    const cur = strokesRef.current;
    setHistory((h) => {
      if (!h.past.length) return h;
      const prev = h.past[h.past.length - 1];
      strokesRef.current = prev;
      emitInk({ strokes: prev });
      return { past: h.past.slice(0, -1), future: [cur, ...h.future].slice(0, 80) };
    });
  }

  function doRedo() {
    const cur = strokesRef.current;
    setHistory((h) => {
      if (!h.future.length) return h;
      const next = h.future[0];
      strokesRef.current = next;
      emitInk({ strokes: next });
      return { past: [...h.past.slice(-79), cur], future: h.future.slice(1) };
    });
  }

  const toolbar = (inModal: boolean) => (
    <div className={`ink-pad-toolbar${inModal ? " in-modal" : ""}`} onPointerDown={(e) => e.stopPropagation()}>
      {!disabled ? (
        <>
          <div className="ink-pad-group">
            <button type="button" className={`ink-pad-tool${tool === "pen" ? " on" : ""}`} onClick={() => { setTool("pen"); setConfirmClear(false); }} title="画笔（直接书写）">
              <IconPen width={15} height={15} /><span>画笔</span>
            </button>
            <button type="button" className={`ink-pad-tool${tool === "eraser" ? " on" : ""}`} onClick={() => { setTool("eraser"); setConfirmClear(false); }} title="橡皮（擦除整笔）">
              <IconEraser width={15} height={15} /><span>橡皮</span>
            </button>
          </div>
          {tool === "pen" && (
            <>
              <div className="ink-pad-group ink-pad-colors" role="group" aria-label="画笔颜色">
                {INK_COLORS.map((c) => (
                  <button
                    key={c.value}
                    type="button"
                    className={`ink-color-dot${color === c.value ? " on" : ""}`}
                    style={{ background: c.value }}
                    aria-label={c.label}
                    title={c.label}
                    onClick={() => setColor(c.value)}
                  />
                ))}
              </div>
              <div className="ink-pad-group ink-pad-widths" role="group" aria-label="画笔粗细">
                <button type="button" className={`ink-pad-tool${strokeWidth < 3 ? " on" : ""}`} onClick={() => setStrokeWidth(2.4)} title="细笔">细</button>
                <button type="button" className={`ink-pad-tool${strokeWidth >= 3 ? " on" : ""}`} onClick={() => setStrokeWidth(3.8)} title="粗笔">粗</button>
              </div>
            </>
          )}
          <div className="ink-pad-group">
            <button type="button" className="ink-pad-icon-btn" onClick={doUndo} disabled={history.past.length === 0} title="撤销上一笔（Ctrl+Z）" aria-label="撤销">
              <IconUndo width={15} height={15} />
            </button>
            <button type="button" className="ink-pad-icon-btn" onClick={doRedo} disabled={history.future.length === 0} title="重做（Ctrl+Shift+Z）" aria-label="重做">
              <IconRedo width={15} height={15} />
            </button>
            <button
              type="button"
              className={`ink-pad-icon-btn${confirmClear ? " danger" : ""}`}
              onClick={requestClear}
              disabled={ink.strokes.length === 0}
              title={confirmClear ? "再次点击确认清空全部笔迹" : "清空答题纸笔迹"}
            >
              {confirmClear ? <span className="ink-clear-confirm">确认?</span> : <IconTrash width={15} height={15} />}
            </button>
          </div>
          <span className="ink-pad-sep" />
        </>
      ) : null}
      <div className="ink-pad-group ink-pad-group-end">
        {!disabled && (
          <button type="button" className="ink-pad-tool" onClick={() => emitInk({ height: Math.min(MAX_HEIGHT, ink.height + HEIGHT_STEP) })} title="增加答题纸高度">
            <IconAdd width={14} height={14} /><span>加高</span>
          </button>
        )}
        <button
          type="button"
          className={`ink-pad-tool${keyboardOpen ? " on" : ""}`}
          onClick={() => setKeyboardOpen((o) => !o)}
          title={keyboardOpen ? "收起键盘输入" : "键盘输入或补充文字"}
          aria-pressed={keyboardOpen}
        >
          <IconKeyboard width={15} height={15} /><span className="ink-kbd-label">键盘</span>
        </button>
        {inModal ? (
          <button type="button" className="btn primary ink-pad-done-btn" onClick={() => setFullscreen(false)}>完成</button>
        ) : (
          <button type="button" className="ink-pad-tool" onClick={() => setFullscreen(true)} title="展开全屏答题纸专注作答">
            <IconFullscreen width={14} height={14} /><span>全屏答题</span>
          </button>
        )}
      </div>
    </div>
  );

  const keyboardBox = keyboardOpen && (
    <div className="ink-pad-keyboard" onPointerDown={(e) => e.stopPropagation()}>
      <div className="ink-pad-keyboard-label muted small">
        {variant === "fill"
          ? "键盘输入（多个空用 | 分隔；有手写时可作为补充）"
          : composition
            ? `键盘输入作文正文（不少于约 ${composition.targetWordCount} ${composition.wordUnit}；与手写笔迹一起提交）`
            : "键盘输入 / 补充文字（与手写笔迹一起提交）"}
      </div>
      <textarea
        rows={variant === "fill" ? 2 : composition ? 8 : 3}
        disabled={disabled}
        value={ink.text ?? ""}
        placeholder={
          variant === "fill"
            ? "输入或补充填空答案…"
            : composition
              ? `在答题纸上写${composition.label}正文（不少于约 ${composition.targetWordCount} ${composition.wordUnit}）…`
              : "输入或补充解答文字…"
        }
        onChange={(e) => emitInk({ text: e.target.value })}
        onKeyDown={(e) => e.stopPropagation()}
      />
    </div>
  );

  const compositionWordCount = composition
    ? (ink.text ?? "").trim()
      ? composition.wordUnit === "词"
        ? (ink.text ?? "").trim().split(/\s+/).filter(Boolean).length
        : (ink.text ?? "").replace(/\s+/g, "").length
      : 0
    : 0;

  return (
    <div className="ink-answer-pad" onPointerDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      {!fullscreen && (
        <>
          <div className="ink-pad-head">
            <span className="ink-pad-title">
              {disabled
                ? "我的作答"
                : variant === "fill"
                  ? "在答题纸上书写答案"
                  : composition
                    ? `在答题纸上写${composition.label}正文`
                    : "在答题纸上写出解答过程"}
            </span>
            {!disabled && (
              <span className="ink-pad-hint muted small">
                {variant === "fill"
                  ? "多空请按顺序书写"
                  : composition
                    ? `不少于约 ${composition.targetWordCount} ${composition.wordUnit} · 当前已写 ${compositionWordCount} ${composition.wordUnit}`
                    : "可直接写公式与步骤"}
              </span>
            )}
          </div>
          {toolbar(false)}
          <PaperSurface
            ink={ink}
            tool={tool}
            color={color}
            strokeWidth={strokeWidth}
            disabled={disabled}
            variant={variant}
            onStrokesChange={handleStrokesChange}
            onHeightChange={(h) => emitInk({ height: h })}
          />
        </>
      )}

      {!fullscreen && keyboardBox}

      {fullscreen && createPortal(
        <div className="ink-pad-modal-backdrop" role="dialog" aria-modal="true" aria-label="全屏答题纸">
          <div className="ink-pad-modal">
            <div className="ink-pad-modal-head">
              <div>
                <strong>{disabled ? "查看我的作答" : "手写答题纸"}</strong>
                <span className="small muted" style={{ marginLeft: 10 }}>
                  {disabled ? "" : "双指滑动可滚动页面 · 关闭后笔迹自动保留"}
                </span>
              </div>
              <button type="button" className="icon-btn" onClick={() => setFullscreen(false)} aria-label="关闭全屏答题">
                <IconClose width={16} height={16} />
              </button>
            </div>
            {toolbar(true)}
            <div className="ink-pad-modal-body">
              <div className="ink-pad-modal-sheet">
                <PaperSurface
                  ink={ink}
                  tool={tool}
                  color={color}
                  strokeWidth={strokeWidth}
                  disabled={disabled}
                  variant={variant}
                  onStrokesChange={handleStrokesChange}
                  onHeightChange={(h) => emitInk({ height: h })}
                />
                <p className="small muted" style={{ marginTop: 10, textAlign: "center" }}>按 Esc 或右上角「完成」返回题目</p>
              </div>
            </div>
            {keyboardOpen && (
              <div className="ink-pad-modal-kbd">{keyboardBox}</div>
            )}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
