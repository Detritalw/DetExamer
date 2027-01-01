import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { flushSync } from "react-dom";
import { api } from "../../api";
import { IconCheck, IconEssay, IconNote, IconPen, IconUndo , IconEraser } from "../../icons";
import { BloraAvatar } from "../BloraAvatar";
import { Markdown } from "../Markdown";
import { QuestionMaterial } from "../QuestionMaterial";
import { QuestionFigures } from "../CroppedFigure";
import { TYPE_LABEL, type Question } from "./types";
import { highlightTextNodes, type HighlightSpec } from "./highlights";
import { computeInkAnchors, remapAnchoredInksBatch, isCharAnchors, type InkAnchors } from "./ink-anchor";
import { computeInkExcerptFromPath, type InkRegion } from "./ink-excerpt";
import { HandwritingPad } from "./HandwritingPad";
type AnswerState = unknown;

interface AnnotationItem {
  id: string;
  localKey?: string;
  kind: string;
  data: { text?: string; quote?: string; excerpt?: string; target?: string; x?: number; y?: number; path?: string; color?: string; author?: string; source?: string; anchors?: InkAnchors | null; fromMaterial?: boolean; material?: { x: number; y: number } };
}

export interface LiveAnnotationEvent {
  seq: number;
  action?: "add" | "update" | "delete";
  id?: string;
  annotation?: { id: string; kind: string; data?: Record<string, unknown> };
}

/** True when any point of an SVG path (viewBox 1000×600) lies inside the given rect. */
function pathTouchesRect(path: string | undefined, rect: { x: number; y: number; w: number; h: number }): boolean {
  if (!path || rect.w <= 0 || rect.h <= 0) return false;
  const nums = path.match(/-?\d+(?:\.\d+)?/g);
  if (!nums || nums.length < 2) return false;
  const tol = 4;
  for (let i = 0; i + 1 < nums.length; i += 2) {
    const x = Number(nums[i]);
    const y = Number(nums[i + 1]);
    if (x >= rect.x - tol && x <= rect.x + rect.w + tol && y >= rect.y - tol && y <= rect.y + rect.h + tol) return true;
  }
  return false;
}


export function QuestionCard({
  q,
  value,
  onChange,
  disabled,
  annotationVersion = 0,
  materialGroupLabel,
  footer,
  liveEvents,
}: {
  q: Question;
  index: number;
  value: AnswerState;
  onChange: (v: AnswerState) => void;
  disabled: boolean;
  annotationVersion?: number;
  liveEvents?: LiveAnnotationEvent[];
  materialGroupLabel?: string | null;
  /** Extra card content (submit controls, result / explanation) rendered inside the annotatable surface. */
  footer?: ReactNode;
}) {
  const [showHint, setShowHint] = useState(true);
  const [notes, setNotes] = useState<AnnotationItem[]>([]);
  const [pins, setPins] = useState<AnnotationItem[]>([]);
  const [inks, setInks] = useState<AnnotationItem[]>([]);
  const [highlights, setHighlights] = useState<HighlightSpec[]>([]);
  const lastLiveSeqRef = useRef(0);
  const enrichedInkRef = useRef<Set<string>>(new Set());
  const [drawingActive, setDrawingActive] = useState(false);
  const [drawingFromMaterial, setDrawingFromMaterial] = useState(false);
  const [materialClip, setMaterialClip] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [materialScrollTop, setMaterialScrollTop] = useState(0);
  const materialClipId = `mclip-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const currentPathElRef = useRef<SVGPathElement | null>(null);
  const drawDRef = useRef("");
  const drawRafRef = useRef<number | null>(null);
  const [draft, setDraft] = useState<{ x: number; y: number; text: string; id?: string; pinId?: string; topPx?: number; material?: { x: number; y: number } } | null>(null);
  const [placingNote, setPlacingNote] = useState(false);
  const [eraseMenuOpen, setEraseMenuOpen] = useState(false);
  const [eraseMenuClosing, setEraseMenuClosing] = useState(false);
  const [eraseMenuPos, setEraseMenuPos] = useState<{ left: number; top: number; below: boolean } | null>(null);
  const eraseMenuRef = useRef<HTMLDivElement | null>(null);
  const eraseMenuCloseTimer = useRef<number | null>(null);
  const undoBtnRef = useRef<HTMLButtonElement | null>(null);
  const lpStateRef = useRef<{ timer: number | null; pointerId: number; sx: number; sy: number; suppressClick: boolean }>({ timer: null, pointerId: -1, sx: 0, sy: 0, suppressClick: false });
  const placeTapRef = useRef<{ id: number; sx: number; sy: number; x: number; y: number } | null>(null);
  const pendingTempRef = useRef<Map<string, boolean>>(new Map());
  const [savedState, setSavedState] = useState<"idle" | "saving" | "saved">("idle");
  const [isCoarsePointer] = useState(() => {
    try {
      return window.matchMedia("(pointer: coarse)").matches;
    } catch {
      return false;
    }
  });
  const areaRef = useRef<HTMLDivElement>(null);
  const draftRef = useRef<HTMLTextAreaElement>(null);
  const savedTimer = useRef<number | null>(null);
  const hintTimer = useRef<number | null>(null);
  const lastTap = useRef<{ t: number; x: number; y: number } | null>(null);
  const suppressClick = useRef(false);
  // Active touch pointers for two-finger scrolling in pen/note modes.
  const activePointers = useRef<Map<number, { x: number; y: number }>>(new Map());
  const multiGesture = useRef(false);
  const panState = useRef<{ lastY: number; materialEl?: HTMLElement | null } | null>(null);
  const drawState = useRef<{
    pointerId: number;
    startClientX: number;
    startClientY: number;
    points: string[];
    moved: boolean;
    pointerType: string;
    fromButton: boolean;
    fromMaterial?: boolean;
    materialEl?: HTMLElement | null;
    lastClientY: number;
  } | null>(null);

  function stopLiveStroke() {
    if (drawRafRef.current != null) {
      window.cancelAnimationFrame(drawRafRef.current);
      drawRafRef.current = null;
    }
    drawDRef.current = "";
    setDrawingActive(false);
    setDrawingFromMaterial(false);
  }

  function scheduleLiveStrokeFrame() {
    if (drawRafRef.current != null) return;
    drawRafRef.current = window.requestAnimationFrame(() => {
      drawRafRef.current = null;
      if (currentPathElRef.current) currentPathElRef.current.setAttribute("d", drawDRef.current);
    });
  }

  const remapScheduledRef = useRef<number | null>(null);
  const lastSizeRef = useRef<{ w: number; h: number } | null>(null);
  const markerTopsRef = useRef<Record<string, number>>({});
  const [markerTops, setMarkerTops] = useState<Record<string, number>>({});
  const positionedMarkersRef = useRef<AnnotationItem[]>([]);
  const legacyMaterialAnchorsRef = useRef<Record<string, { x: number; y: number }>>({});
  // Legacy strokes saved with a material anchor (ch code 999) while actually drawn outside
  // the material body. Classified once from the saved path so scroll remaps never confuse
  // them with real material strokes that merely scrolled out of the clip viewport.
  const misAnchoredMaterialIdsRef = useRef<Set<string>>(new Set());

  function scaleUnanchoredPath(path: string, sx: number, sy: number): string {
    let idx = 0;
    return path.replace(/-?\d+(?:\.\d+)?/g, (m) => {
      const v = Number(m) * (idx++ % 2 === 0 ? sx : sy);
      return String(Number(v.toFixed(2)));
    });
  }

  function computeMaterialClip(): { x: number; y: number; w: number; h: number } | null {
    const area = areaRef.current?.getBoundingClientRect();
    const mEl = areaRef.current?.querySelector<HTMLElement>(".q-material-body");
    if (!area || !area.width || !area.height || !mEl) return null;
    const mr = mEl.getBoundingClientRect();
    if (!mr.width || !mr.height) return null;
    return {
      x: Number((((mr.left - area.left) / area.width) * 1000).toFixed(1)),
      y: Number((((mr.top - area.top) / area.height) * 600).toFixed(1)),
      w: Number(((mr.width / area.width) * 1000).toFixed(1)),
      h: Number(((mr.height / area.height) * 600).toFixed(1)),
    };
  }

  function classifyMisAnchoredMaterial(items: AnnotationItem[]) {
    const clip = computeMaterialClip();
    if (!clip) return;
    for (const a of items) {
      if (a.kind !== "ink" || a.data.fromMaterial === true) continue;
      if (a.data.anchors?.ch?.[0] !== 999) continue;
      if (!pathTouchesRect(a.data.path, clip)) misAnchoredMaterialIdsRef.current.add(a.id);
    }
  }

  function remapAllInksNow(prevSize?: { w: number; h: number } | null, nextSize?: { w: number; h: number }) {
    if (!areaRef.current) return;
    const sx = prevSize && nextSize && nextSize.w ? prevSize.w / nextSize.w : 1;
    const sy = prevSize && nextSize && nextSize.h ? prevSize.h / nextSize.h : 1;
    const nextClip = computeMaterialClip();
    const materialScroll = areaRef.current.querySelector<HTMLElement>(".q-material-body")?.scrollTop ?? 0;
    setMaterialScrollTop((prev) => (prev === materialScroll ? prev : materialScroll));
    setMaterialClip((prev) =>
      (prev === null && nextClip === null) ||
      (prev && nextClip && prev.x === nextClip.x && prev.y === nextClip.y && prev.w === nextClip.w && prev.h === nextClip.h)
        ? prev
        : nextClip,
    );
    setInks((prev) => {
      let changed = false;
      const batchPaths = remapAnchoredInksBatch(
        areaRef.current,
        prev.map((a) => {
          // Legacy strokes mis-anchored to material while drawn outside its body must not
          // move with the material's inner scroll.
          const misAnchoredMaterial = misAnchoredMaterialIdsRef.current.has(a.id);
          return { path: a.data.path || "", anchors: misAnchoredMaterial ? undefined : (a.data.anchors ?? undefined) };
        }),
      );
      const next = prev.map((a, idx) => {
        if (!a.data.path) return a;
        const anchored = a.data.anchors ? batchPaths[idx] : a.data.path;
        // Strokes without a live character anchor (or off-text strokes) are kept at their
        // exact pixel offset from the card top-left when the card height grows (e.g. 加高).
        const finalPath = anchored === a.data.path && (sx !== 1 || sy !== 1)
          ? scaleUnanchoredPath(a.data.path, sx, sy)
          : anchored;
        if (finalPath !== a.data.path) {
          changed = true;
          return { ...a, data: { ...a.data, path: finalPath } };
        }
        return a;
      });
      return changed ? next : prev;
    });
  }

  function scheduleRemapAllInks() {
    if (remapScheduledRef.current != null) return;
    remapScheduledRef.current = window.requestAnimationFrame(() => {
      remapScheduledRef.current = null;
      remapAllInksNow();
    });
  }

  // Keep ink strokes anchored to the characters they circle when card width/height changes
  // (e.g. opening or closing Blora, resizing window). Never save layout-specific re-maps back
  // to the server so canonical anchor offsets never drift.
  useEffect(() => {
    const host = areaRef.current;
    if (!host || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (!width || !height) continue;
        const prev = lastSizeRef.current;
        if (prev && Math.abs(prev.w - width) < 1 && Math.abs(prev.h - height) < 1) continue;
        lastSizeRef.current = { w: width, h: height };
        // Pin note/pin markers and strokes synchronously before paint so resizing the
        // handwriting pad (加高 / 拉伸) never makes annotations jump or drift.
        if (prev) {
          const nextTops: Record<string, number> = { ...markerTopsRef.current };
          for (const m of positionedMarkersRef.current) {
            if (nextTops[m.id] == null) nextTops[m.id] = (m.data.y ?? 0.5) * prev.h;
          }
          markerTopsRef.current = nextTops;
          flushSync(() => {
            setMarkerTops(nextTops);
            remapAllInksNow(prev, { w: width, h: height });
          });
        } else {
          scheduleRemapAllInks();
        }
      }
    });
    lastSizeRef.current = null;
    ro.observe(host);
    return () => {
      ro.disconnect();
      if (remapScheduledRef.current != null) {
        window.cancelAnimationFrame(remapScheduledRef.current);
        remapScheduledRef.current = null;
      }
    };
  }, [q.id]);

  // Material inner scrolling (.q-material-body is its own overflow container) does not
  // resize the card, so listen for scroll events in capture phase to move anchored strokes
  // and the material clip window along with the passage text.
  useEffect(() => {
    const host = areaRef.current;
    if (!host) return;
    const onScroll = (e: Event) => {
      const t = e.target as HTMLElement | null;
      if (t && t !== host && typeof t.classList !== "undefined" && t.classList.contains("q-material-body")) {
        scheduleRemapAllInks();
      }
    };
    host.addEventListener("scroll", onScroll, { capture: true, passive: true });
    scheduleRemapAllInks();
    return () => host.removeEventListener("scroll", onScroll, true);
  }, [q.id]);

  useEffect(() => {
    setDraft(null);
    markerTopsRef.current = {};
    setMarkerTops({});
    legacyMaterialAnchorsRef.current = {};
    misAnchoredMaterialIdsRef.current = new Set();
    setMaterialScrollTop(0);
    setPlacingNote(false);
    placeTapRef.current = null;
    stopLiveStroke();
    drawState.current = null;
    activePointers.current.clear();
    multiGesture.current = false;
    panState.current = null;
    setNotes([]);
    setPins([]);
    setInks([]);
    setHighlights([]);
    lastLiveSeqRef.current = liveEvents && liveEvents.length ? liveEvents[liveEvents.length - 1].seq : 0;
    enrichedInkRef.current.clear();
    setShowHint(true);
    if (hintTimer.current) window.clearTimeout(hintTimer.current);
    hintTimer.current = window.setTimeout(() => setShowHint(false), 6500);
    return () => {
      if (savedTimer.current) window.clearTimeout(savedTimer.current);
      if (hintTimer.current) window.clearTimeout(hintTimer.current);
    };
  }, [q.id]);

  useEffect(() => {
    let alive = true;
    api<{ annotations: AnnotationItem[] }>(`/api/questions/${q.id}/annotations`)
      .then((r) => {
        if (!alive) return;
        const loadedInks = r.annotations.filter((a) => a.kind === "ink" && typeof a.data.path === "string");
        classifyMisAnchoredMaterial(loadedInks);
        setNotes(r.annotations.filter((a) => a.kind === "note"));
        setPins(r.annotations.filter((a) => a.kind === "pin"));
        setInks(loadedInks);
        scheduleRemapAllInks();
        setHighlights(
          r.annotations
            .filter((a) => a.kind === "highlight" && (a.data.quote || a.data.text))
            .map((a) => ({ id: a.id, quote: String(a.data.quote || a.data.text), color: a.data.color, target: a.data.target })),
        );
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [q.id, annotationVersion]);

  // Apply real-time SSE annotation mutations pushed from Blora tool calls.
  useEffect(() => {
    if (!liveEvents?.length) return;
    for (const ev of liveEvents) {
      if (ev.seq <= lastLiveSeqRef.current) continue;
      lastLiveSeqRef.current = ev.seq;
      if (ev.action === "add" && ev.annotation?.id) {
        const item: AnnotationItem = { id: ev.annotation.id, kind: ev.annotation.kind, data: (ev.annotation.data ?? {}) as AnnotationItem["data"] };
        if (item.kind === "ink" && item.data.path) {
          classifyMisAnchoredMaterial([item]);
          setInks((prev) => (prev.some((x) => x.id === item.id) ? prev : [...prev, item]));
        } else if (item.kind === "highlight") {
          const quote = String(item.data.quote || item.data.text || "");
          if (quote) setHighlights((prev) => (prev.some((h) => h.id === item.id) ? prev : [...prev, { id: item.id, quote, color: item.data.color, target: item.data.target }]));
        } else if (item.kind === "note") {
          setNotes((prev) => (prev.some((n) => n.id === item.id) ? prev : [...prev, item]));
        }
      } else if (ev.action === "delete") {
        const id = ev.id || ev.annotation?.id;
        if (!id) continue;
        setNotes((prev) => prev.filter((n) => n.id !== id));
        setPins((prev) => prev.filter((p) => p.id !== id));
        setInks((prev) => prev.filter((a) => a.id !== id));
        setHighlights((prev) => prev.filter((h) => h.id !== id));
      } else if (ev.action === "update" && ev.annotation?.id) {
        const id = ev.annotation.id;
        const data = (ev.annotation.data ?? {}) as AnnotationItem["data"];
        setNotes((prev) => prev.map((n) => (n.id === id ? { ...n, data: { ...n.data, ...data } } : n)));
        setInks((prev) => prev.map((a) => (a.id === id ? { ...a, data: { ...a.data, ...data } } : a)));
        setHighlights((prev) => prev.map((h) => (h.id === id ? { ...h, quote: String(data.quote || data.text || h.quote), color: data.color ?? h.color, target: data.target ?? h.target } : h)));
      }
    }
  }, [liveEvents]);

  // Enrich strokes (both legacy and newly received from Blora) with text-anchoring offsets so
  // resizing or opening Blora never pulls a circle away from the words it surrounds.
  useEffect(() => {
    const pending = inks.filter(
      (a) =>
        a.data.path &&
        !enrichedInkRef.current.has(a.id) &&
        (misAnchoredMaterialIdsRef.current.has(a.id) || !isCharAnchors(a.data.anchors)),
    );
    if (!pending.length) return;
    const timer = window.setTimeout(() => {
      for (const a of pending) {
        if (!a.data.path || !areaRef.current) continue;
        enrichedInkRef.current.add(a.id);
        const misAnchored = misAnchoredMaterialIdsRef.current.has(a.id);
        const isUser = a.data.author !== "blora" && a.data.source !== "blora";
        const { excerpt, regions } = isUser && !a.data.excerpt
          ? computeInkExcerptFromPath(areaRef.current, a.data.path)
          : { excerpt: "", regions: [] };
        const anchors = computeInkAnchors(areaRef.current, a.data.path);
        if (misAnchored) misAnchoredMaterialIdsRef.current.delete(a.id);
        if (!excerpt && !anchors && !misAnchored) continue;
        const nextData: AnnotationItem["data"] = {
          ...a.data,
          ...(excerpt ? { excerpt, regions } : {}),
          ...(misAnchored && !anchors ? { anchors: null } : {}),
          ...(anchors ? { anchors } : {}),
        };
        setInks((prev) => prev.map((x) => (x.id === a.id ? { ...x, data: nextData } : x)));
        void api(`/api/annotations/${a.id}`, { method: "PUT", body: JSON.stringify({ data: nextData }) }).catch(() => {});
      }
    }, 120);
    return () => window.clearTimeout(timer);
  }, [inks]);

  useEffect(() => {
    if (draft) draftRef.current?.focus();
  }, [draft?.id, draft?.x, draft?.y]);

  useEffect(() => {
    if (!placingNote) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setPlacingNote(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [placingNote]);

  function markSaved() {
    setSavedState("saved");
    if (savedTimer.current) window.clearTimeout(savedTimer.current);
    savedTimer.current = window.setTimeout(() => setSavedState("idle"), 1600);
  }

  async function createAnnotation(kind: string, data: Record<string, unknown>): Promise<AnnotationItem | null> {
    try {
      setSavedState("saving");
      const r = await api<AnnotationItem>(`/api/questions/${q.id}/annotations`, {
        method: "POST",
        body: JSON.stringify({ kind, data }),
      });
      markSaved();
      return r;
    } catch {
      setSavedState("idle");
      return null;
    }
  }

  async function saveDraft() {
    if (!draft) return;
    const text = draft.text.trim();
    if (!text) {
      setDraft(null);
      return;
    }
    if (draft.id) {
      const existing = notes.find((n) => n.id === draft.id);
      if (existing && (existing.data.text ?? "") !== text) {
        try {
          setSavedState("saving");
          await api(`/api/annotations/${draft.id}`, {
            method: "PUT",
            body: JSON.stringify({ data: { text } }),
          });
          setNotes((prev) => prev.map((n) => (n.id === draft.id ? { ...n, data: { ...n.data, text } } : n)));
          markSaved();
        } catch {
          setSavedState("idle");
        }
      }
      setDraft(null);
      return;
    }
    if (draft.pinId) {
      await api(`/api/annotations/${draft.pinId}`, { method: "DELETE" }).catch(() => {});
      setPins((prev) => prev.filter((p) => p.id !== draft.pinId));
    }
    const created = await createAnnotation("note", {
      text,
      x: draft.x,
      y: draft.y,
      ...(draft.material ? { fromMaterial: true, material: draft.material } : {}),
    });
    if (created) {
      if (draft.topPx != null) {
        const nextTops = { ...markerTopsRef.current, [created.id]: draft.topPx };
        markerTopsRef.current = nextTops;
        setMarkerTops(nextTops);
      }
      setNotes((prev) => [...prev, created]);
    }
    setDraft(null);
  }

  async function deleteAnnotation(id: string) {
    try {
      await api(`/api/annotations/${id}`, { method: "DELETE" });
      setNotes((prev) => prev.filter((n) => n.id !== id));
      setPins((prev) => prev.filter((p) => p.id !== id));
      setInks((prev) => prev.filter((p) => p.id !== id));
      markSaved();
    } catch {
      // ignore
    }
    setDraft(null);
  }

  function clearLpTimer() {
    if (lpStateRef.current.timer != null) {
      window.clearTimeout(lpStateRef.current.timer);
      lpStateRef.current.timer = null;
    }
  }

  function clearEraseMenuCloseTimer() {
    if (eraseMenuCloseTimer.current != null) {
      window.clearTimeout(eraseMenuCloseTimer.current);
      eraseMenuCloseTimer.current = null;
    }
  }

  function openEraseMenu() {
    const host = areaRef.current;
    const btn = undoBtnRef.current;
    if (!host || !btn) return;
    clearEraseMenuCloseTimer();
    setEraseMenuClosing(false);
    const hr = host.getBoundingClientRect();
    const br = btn.getBoundingClientRect();
    const relTop = br.top - hr.top;
    const below = relTop < 132;
    setEraseMenuPos({ left: br.left - hr.left + br.width / 2, top: below ? br.bottom - hr.top + 8 : relTop - 8, below });
    setEraseMenuOpen(true);
    setPlacingNote(false);
  }

  function closeEraseMenu() {
    if (!eraseMenuOpen || eraseMenuCloseTimer.current != null) return;
    setEraseMenuClosing(true);
    eraseMenuCloseTimer.current = window.setTimeout(() => {
      eraseMenuCloseTimer.current = null;
      setEraseMenuOpen(false);
      setEraseMenuClosing(false);
    }, 170);
  }

  // Keep the bubble menu inside the card horizontally so its overflow never creates a
  // horizontal scrollbar on the scrollable question column.
  useLayoutEffect(() => {
    if (!eraseMenuOpen || !eraseMenuPos) return;
    const menu = eraseMenuRef.current;
    const host = areaRef.current;
    if (!menu || !host) return;
    const hostW = host.getBoundingClientRect().width;
    const menuW = menu.offsetWidth;
    const pad = 8;
    const minLeft = Math.min(menuW / 2 + pad, hostW / 2);
    const maxLeft = Math.max(hostW - menuW / 2 - pad, hostW / 2);
    const nextLeft = Math.min(maxLeft, Math.max(minLeft, eraseMenuPos.left));
    if (Math.abs(nextLeft - eraseMenuPos.left) > 0.5) {
      setEraseMenuPos({ ...eraseMenuPos, left: nextLeft });
    }
  }, [eraseMenuOpen, eraseMenuPos]);

  useEffect(() => {
    clearEraseMenuCloseTimer();
    setEraseMenuOpen(false);
    setEraseMenuClosing(false);
    clearLpTimer();
  }, [q.id]);

  useEffect(() => {
    return () => clearEraseMenuCloseTimer();
  }, []);

  useEffect(() => {
    if (!eraseMenuOpen) return;
    const onDocDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement | null;
      if (t?.closest?.(".annot-bubble-menu, .annot-undo")) return;
      closeEraseMenu();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") closeEraseMenu(); };
    document.addEventListener("pointerdown", onDocDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDocDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [eraseMenuOpen]);

  async function eraseAllInks() {
    closeEraseMenu();
    const targets = inks.filter((a) => a.kind === "ink");
    if (!targets.length) return;
    setInks((prev) => prev.filter((a) => a.kind !== "ink"));
    for (const a of targets) {
      if (a.id.startsWith("local-")) {
        pendingTempRef.current.set(a.id, true);
      } else {
        void api(`/api/annotations/${a.id}`, { method: "DELETE" }).catch(() => {});
      }
    }
    markSaved();
  }

  async function undoInk() {
    const userInks = inks.filter((a) => a.data.author !== "blora" && a.data.source !== "blora");
    const last = userInks[userInks.length - 1];
    if (!last) return;
    setInks((prev) => prev.filter((a) => a.id !== last.id));
    if (last.id.startsWith("local-")) {
      // Still being created on the server; mark cancelled so completion cleans it up.
      pendingTempRef.current.set(last.id, true);
      markSaved();
      return;
    }
    await api(`/api/annotations/${last.id}`, { method: "DELETE" }).catch(() => {});
    markSaved();
  }

  function pointFromClient(clientX: number, clientY: number) {
    const rect = areaRef.current!.getBoundingClientRect();
    return {
      x: rect.width ? ((clientX - rect.left) / rect.width) * 1000 : 0,
      y: rect.height ? ((clientY - rect.top) / rect.height) * 600 : 0,
      nx: rect.width ? Math.min(0.95, Math.max(0.05, (clientX - rect.left) / rect.width)) : 0.5,
      ny: rect.height ? Math.min(0.94, Math.max(0.07, (clientY - rect.top) / rect.height)) : 0.5,
      topPx: clientY - rect.top,
    };
  }

  function isInteractiveTarget(target: EventTarget | null) {
    const el = target as HTMLElement | null;
    return Boolean(el?.closest?.(".annot-actions, .annot-editor, .annot-marker, .ink-answer-pad, input, textarea, select, label, a, button:not(.option), .q-material-toggle"));
  }

  function openDraftAt(clientX: number, clientY: number) {
    const p = pointFromClient(clientX, clientY);
    const host = areaRef.current;
    const mEl = host?.querySelector<HTMLElement>(".q-material-body");
    let material: { x: number; y: number } | undefined;
    if (host && mEl) {
      const hr = host.getBoundingClientRect();
      const mr = mEl.getBoundingClientRect();
      if (mr.width && mr.height && clientX >= mr.left && clientX <= mr.right && clientY >= mr.top && clientY <= mr.bottom) {
        material = {
          x: (clientX - mr.left) / mr.width,
          y: clientY - mr.top + mEl.scrollTop,
        };
      }
    }
    setShowHint(false);
    setDraft({ x: p.nx, y: p.ny, topPx: p.topPx, text: "", ...(material ? { material } : {}) });
  }

  /** Click 写批注 to enter placement mode: next tap on the question places the note there. */
  function toggleNotePlacement() {
    if (draft) {
      setPlacingNote(false);
      draftRef.current?.focus();
      return;
    }
    setPlacingNote((v) => !v);
    setShowHint(false);
  }

  function getScrollContainer(): HTMLElement | null {
    const host = areaRef.current;
    if (!host) return null;
    const focusMain = host.closest<HTMLElement>(".focus-main");
    if (focusMain) return focusMain;
    let el = host.parentElement;
    while (el) {
      const st = window.getComputedStyle(el);
      if (/(auto|scroll)/.test(st.overflowY) && el.scrollHeight > el.clientHeight) return el;
      el = el.parentElement;
    }
    return null;
  }

  function averageActivePointerY(): number {
    const list = Array.from(activePointers.current.values());
    return list.reduce((sum, p) => sum + p.y, 0) / Math.max(1, list.length);
  }

  // Direct draw by default: finger / stylus / mouse can draw immediately without picking a mode.
  // Pure taps do not capture pointer -> option buttons still answer normally.
  // Two-finger drag scrolls the page (and discards any partial first-finger stroke).
  function onPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (placingNote && !(e.target as HTMLElement | null)?.closest?.(".annot-actions, .annot-editor, .annot-bubble-menu")) {
      placeTapRef.current = { id: e.pointerId, sx: e.clientX, sy: e.clientY, x: e.clientX, y: e.clientY };
      drawState.current = null;
      return;
    }
    if (isInteractiveTarget(e.target)) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;

    activePointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (activePointers.current.size >= 2) {
      multiGesture.current = true;
      panState.current = { lastY: averageActivePointerY(), materialEl: drawState.current?.materialEl ?? null };
      drawState.current = null;
      stopLiveStroke();
      return;
    }
    if (multiGesture.current || draft) return;

    const p = pointFromClient(e.clientX, e.clientY);
    const materialEl = (e.target as HTMLElement | null)?.closest?.(".q-material-body") as HTMLElement | null;
    drawState.current = {
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      lastClientY: e.clientY,
      points: [`M ${p.x.toFixed(1)} ${p.y.toFixed(1)}`],
      moved: false,
      pointerType: e.pointerType,
      fromButton: Boolean((e.target as HTMLElement | null)?.closest?.(".option")),
      fromMaterial: Boolean(materialEl),
      materialEl,
    };
    suppressClick.current = false;
  }

  function onPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (placeTapRef.current && placeTapRef.current.id === e.pointerId) {
      placeTapRef.current.x = e.clientX;
      placeTapRef.current.y = e.clientY;
      return;
    }
    if (activePointers.current.has(e.pointerId)) {
      activePointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (multiGesture.current) {
        if (activePointers.current.size >= 2) {
          const avgY = averageActivePointerY();
          if (panState.current) {
            const dy = panState.current.lastY - avgY;
            const mEl = panState.current.materialEl;
            const scroller = mEl && mEl.scrollHeight > mEl.clientHeight + 1 ? mEl : getScrollContainer();
            if (scroller) scroller.scrollTop += dy;
            else window.scrollBy(0, dy);
            panState.current = { ...panState.current, lastY: avgY };
          }
        }
        return;
      }
    }

    const st = drawState.current;
    if (!st || st.pointerId !== e.pointerId) return;
    let justStarted = false;
    if (!st.moved) {
      if (Math.hypot(e.clientX - st.startClientX, e.clientY - st.startClientY) < 5) return;
      st.moved = true;
      justStarted = true;
      suppressClick.current = true;
      setShowHint(false);
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }
    }
    if (e.cancelable) e.preventDefault();
    const p = pointFromClient(e.clientX, e.clientY);
    const seg = `L ${p.x.toFixed(1)} ${p.y.toFixed(1)}`;
    st.points.push(seg);
    drawDRef.current = justStarted ? st.points.join(" ") : `${drawDRef.current} ${seg}`;
    if (justStarted) {
      setDrawingActive(true);
      setDrawingFromMaterial(Boolean(st.fromMaterial));
    }
    scheduleLiveStrokeFrame();
  }

  function onPointerUp(e: React.PointerEvent<HTMLDivElement>) {
    if (activePointers.current.delete(e.pointerId)) {
      if (multiGesture.current) {
        if (activePointers.current.size === 0) {
          multiGesture.current = false;
          panState.current = null;
        }
        drawState.current = null;
        stopLiveStroke();
        suppressClick.current = true;
        window.setTimeout(() => { suppressClick.current = false; }, 80);
        return;
      }
    }
    if (placeTapRef.current && placeTapRef.current.id === e.pointerId) {
      const pt = placeTapRef.current;
      placeTapRef.current = null;
      suppressClick.current = true;
      window.setTimeout(() => { suppressClick.current = false; }, 80);
      if (Math.hypot(pt.x - pt.sx, pt.y - pt.sy) < 12) {
        setPlacingNote(false);
        openDraftAt(pt.x, pt.y);
      }
      return;
    }
    const st = drawState.current;
    if (!st || st.pointerId !== e.pointerId) return;
    drawState.current = null;

    if (st.moved) {
      const path = st.points.join(" ");
      stopLiveStroke();
      const { excerpt, regions } = computeInkExcerptFromPath(areaRef.current, path);
      const payload: Record<string, unknown> = { path };
      if (st.fromMaterial) payload.fromMaterial = true;
      if (excerpt) {
        payload.excerpt = excerpt;
        payload.regions = regions as InkRegion[];
      }
      const anchors = computeInkAnchors(areaRef.current, path);
      if (anchors) payload.anchors = anchors;
      // Optimistic stroke: mount the saved ink in the same commit that unmounts the live
      // stroke so the browser never paints a blank frame while POST is in flight.
      const tempId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const localKey = (typeof crypto !== "undefined" && crypto.randomUUID) ? crypto.randomUUID() : tempId;
      pendingTempRef.current.set(tempId, false);
      setInks((prev) => [...prev, { id: tempId, localKey, kind: "ink", data: payload }]);
      createAnnotation("ink", payload).then((created) => {
        const cancelled = pendingTempRef.current.get(tempId) ?? false;
        pendingTempRef.current.delete(tempId);
        if (!created) {
          setInks((prev) => prev.filter((x) => x.id !== tempId));
          return;
        }
        if (cancelled) {
          void api(`/api/annotations/${created.id}`, { method: "DELETE" }).catch(() => {});
          return;
        }
        // Keep localKey so React updates the SAME <path> DOM node in place (no remount flash).
        setInks((prev) => prev.map((x) => (x.id === tempId ? { ...created, localKey } : x)));
      });
      // swallow the click that follows a drag so options are never toggled after a stroke
      window.setTimeout(() => { suppressClick.current = false; }, 80);
      return;
    }
    stopLiveStroke();
    suppressClick.current = false;
    // Double-tap (touch / pen) on non-button text opens a text note.
    if (st.pointerType !== "mouse" && !st.fromButton) {
      const now = Date.now();
      const prev = lastTap.current;
      if (prev && now - prev.t < 360 && Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < 28) {
        lastTap.current = null;
        openDraftAt(e.clientX, e.clientY);
      } else {
        lastTap.current = { t: now, x: e.clientX, y: e.clientY };
      }
    }
  }

  function onPointerCancel(e: React.PointerEvent<HTMLDivElement>) {
    placeTapRef.current = null;
    activePointers.current.delete(e.pointerId);
    if (activePointers.current.size === 0) {
      multiGesture.current = false;
      panState.current = null;
    }
    drawState.current = null;
    suppressClick.current = false;
    stopLiveStroke();
  }

  function onBodyDoubleClick(e: React.MouseEvent<HTMLDivElement>) {
    if (draft) return;
    if (isInteractiveTarget(e.target)) return;
    e.preventDefault();
    openDraftAt(e.clientX, e.clientY);
  }

  function onBodyClickCapture(e: React.MouseEvent<HTMLDivElement>) {
    if (!suppressClick.current) return;
    e.stopPropagation();
    e.preventDefault();
  }



  function editorPosition(d: { x: number; y: number; topPx?: number }) {
    const w = areaRef.current?.getBoundingClientRect().width ?? 600;
    const halfFrac = Math.min(0.45, 135 / Math.max(w, 220));
    const left = Math.min(1 - halfFrac, Math.max(halfFrac, d.x));
    const top = d.topPx != null ? `${Math.max(0, d.topPx).toFixed(1)}px` : `${(d.y * 100).toFixed(2)}%`;
    return { left: `${(left * 100).toFixed(2)}%`, top, below: d.y < 0.3 };
  }

  const toggleOption = (key: string) => {
    if (disabled) return;
    if (q.type === "single") onChange([key]);
    else if (q.type === "multiple") {
      const cur = Array.isArray(value) ? (value as string[]) : [];
      onChange(cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key].sort());
    }
  };
  const selected = Array.isArray(value) ? (value as string[]) : [];
  const isBloraAnnotation = (a: AnnotationItem) => a.data.author === "blora" || a.data.source === "blora";
  const userInks = inks.filter((a) => !isBloraAnnotation(a));
  const bloraInks = inks.filter(isBloraAnnotation);
  const isMaterialInkItem = (a: AnnotationItem) => {
    if (a.data.fromMaterial === true) return true;
    if (a.data.anchors?.ch?.[0] !== 999) return false;
    return !misAnchoredMaterialIdsRef.current.has(a.id);
  };
  const bloraNotes = notes.filter(isBloraAnnotation);
  const humanNotes = notes.filter((n) => !isBloraAnnotation(n));
  const anchoredNotes = humanNotes.filter((n) => typeof n.data.x === "number" && typeof n.data.y === "number");
  positionedMarkersRef.current = [...pins, ...anchoredNotes];
  const looseNotes = humanNotes.filter((n) => typeof n.data.x !== "number" || typeof n.data.y !== "number");
  const markerStyle = (item: AnnotationItem): CSSProperties => {
    const host = areaRef.current;
    const mEl = host?.querySelector<HTMLElement>(".q-material-body");
    let anchor = item.data.material;
    if (!anchor && host && mEl && typeof item.data.x === "number" && typeof item.data.y === "number") {
      const cached = legacyMaterialAnchorsRef.current[item.id];
      if (cached) {
        anchor = cached;
      } else {
        const hr = host.getBoundingClientRect();
        const mr = mEl.getBoundingClientRect();
        if (mr.width && mr.height) {
          const px = hr.left + item.data.x * hr.width;
          const py = hr.top + item.data.y * hr.height;
          if (px >= mr.left && px <= mr.right && py >= mr.top && py <= mr.bottom) {
            anchor = { x: (px - mr.left) / mr.width, y: py - mr.top + mEl.scrollTop };
            legacyMaterialAnchorsRef.current[item.id] = anchor;
          }
        }
      }
    }
    if (anchor) {
      if (!host || !mEl) return { display: "none" };
      const hr = host.getBoundingClientRect();
      const mr = mEl.getBoundingClientRect();
      const yInBody = anchor.y - materialScrollTop;
      if (yInBody < -12 || yInBody > mr.height + 12) return { display: "none" };
      return {
        left: `${(mr.left - hr.left + anchor.x * mr.width).toFixed(1)}px`,
        top: `${(mr.top - hr.top + yInBody).toFixed(1)}px`,
      };
    }
    return {
      left: `${(item.data.x ?? 0.5) * 100}%`,
      top: markerTops[item.id] != null ? `${markerTops[item.id]}px` : `${(item.data.y ?? 0.5) * 100}%`,
    };
  };

  const stemNodes = useMemo(() => highlightTextNodes(q.stem, highlights, "stem"), [q.stem, highlights]);
  const optionNodes = useMemo(() => {
    const map: Record<string, ReactNode> = {};
    for (const o of q.options) map[o.key] = highlightTextNodes(o.text, highlights, "options");
    return map;
  }, [q.options, highlights]);

  return (
    <div className="q-embed">
      <div
        className={`q-body${placingNote ? " placing-note" : ""}`}
        ref={areaRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onDoubleClick={onBodyDoubleClick}
        onClickCapture={onBodyClickCapture}
      >
        <div className="row between q-head" style={{ marginBottom: 12, gap: 8, flexWrap: "wrap" }}>
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <span className="pill">{q.composition ? "考场作文" : (TYPE_LABEL[q.type] ?? q.type)}</span>
            {q.composition && (
              <span className="pill">{q.composition.label} · 满分 {q.composition.maxScore} 分</span>
            )}
            {q.type === "essay" && !q.composition && (q.score ?? 0) > 0 && (
              <span className="pill">满分 {q.score} 分</span>
            )}
            {q.number && <span className="pill">第 {q.number} 题</span>}
            {q.knowledgePoints.map((k) => <span key={k} className="pill">{k}</span>)}
          </div>
          <div className="row annot-actions" style={{ gap: 6 }}>
            {(bloraInks.length > 0 || highlights.length > 0) && (
              <span className="annot-legend" aria-label="批注颜色说明">
                <span className="annot-legend-item"><i className="legend-swatch blora-ink" />Blora 笔画</span>
                {highlights.length > 0 && <span className="annot-legend-item"><i className="legend-swatch blora-hl" />Blora 高亮</span>}
              </span>
            )}
            <span className={`annot-status-slot${savedState !== "idle" ? " is-visible" : ""}`} aria-hidden={savedState === "idle"}>
              <span className={`annot-status ${savedState === "saving" ? "saving" : "saved"}`}>
                {savedState === "saving" ? "保存中" : (<><IconCheck width={12} height={12} />已保存</>)}
              </span>
            </span>
            <button
              type="button"
              className={`btn ghost annot-quick-btn${placingNote ? " primary" : ""}`}
              onClick={toggleNotePlacement}
              title={placingNote ? "点击取消放置便签" : "点击后，在题目任意位置点一下放置便签"}
            >
              <IconNote width={14} height={14} /><span>{placingNote ? "取消" : "写批注"}</span>
            </button>
            <button
              ref={undoBtnRef}
              type="button"
              className={`btn ghost annot-undo${userInks.length === 0 ? " is-disabled" : ""}${eraseMenuOpen ? " on" : ""}`}
              aria-disabled={userInks.length === 0}
              title="单击撤销上一笔 · 长按（或右键）弹出全部擦除"
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                clearLpTimer();
                lpStateRef.current.pointerId = e.pointerId;
                lpStateRef.current.sx = e.clientX;
                lpStateRef.current.sy = e.clientY;
                lpStateRef.current.timer = window.setTimeout(() => {
                  lpStateRef.current.timer = null;
                  lpStateRef.current.suppressClick = true;
                  openEraseMenu();
                }, 480);
              }}
              onPointerMove={(e) => {
                const st = lpStateRef.current;
                if (st.timer != null && st.pointerId === e.pointerId && Math.hypot(e.clientX - st.sx, e.clientY - st.sy) > 10) clearLpTimer();
              }}
              onPointerUp={() => clearLpTimer()}
              onPointerCancel={() => clearLpTimer()}
              onPointerLeave={() => clearLpTimer()}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                clearLpTimer();
                lpStateRef.current.suppressClick = true;
                openEraseMenu();
              }}
              onClick={(e) => {
                e.stopPropagation();
                clearLpTimer();
                if (lpStateRef.current.suppressClick) {
                  lpStateRef.current.suppressClick = false;
                  return;
                }
                if (eraseMenuOpen) { closeEraseMenu(); return; }
                if (userInks.length === 0) return;
                void undoInk();
              }}
            >
              <IconUndo width={14} height={14} /><span>撤销</span>
            </button>
            {q.type === "essay" && q.composition && (
              <Link
                to={`/essays/new?questionId=${q.id}`}
                className="btn ghost annot-quick-btn"
                title="按评分细则定档、圈画批注并对比复评"
              >
                <IconEssay width={14} height={14} /><span>批改作文</span>
              </Link>
            )}
          </div>
        </div>

        <QuestionMaterial material={q.material} groupLabel={materialGroupLabel} highlights={highlights} />
        <QuestionFigures figures={q.figures} />

        <div className="q-stem">{stemNodes}</div>

        {(q.type === "single" || q.type === "multiple") && (
          <div className="stack" style={{ marginTop: 14, gap: 8 }}>
            {q.options.map((o) => {
              const on = selected.includes(o.key);
              return (
                <button
                  key={o.key}
                  className={`option ${on ? "on" : ""}`}
                  onClick={() => toggleOption(o.key)}
                  disabled={disabled}
                >
                  <span className="opt-key">{o.key}</span>
                  <span>{optionNodes[o.key]}</span>
                </button>
              );
            })}
          </div>
        )}
        {q.type === "judge" && (
          <div className="row" style={{ marginTop: 14 }}>
            <button className={`btn ${value === true ? "primary" : ""}`} disabled={disabled} onClick={() => onChange(true)}>正确</button>
            <button className={`btn ${value === false ? "primary" : ""}`} disabled={disabled} onClick={() => onChange(false)}>错误</button>
          </div>
        )}
        {(q.type === "fill" || q.type === "essay") && (
          <HandwritingPad value={value} onChange={onChange} disabled={disabled} variant={q.type} composition={q.composition ?? null} />
        )}

        {footer}

        {bloraNotes.length > 0 && (
          <div className="blora-note-list">
            {bloraNotes.map((n) => (
              <div key={n.id} className="blora-note">
                <div className="blora-note-head">
                  <BloraAvatar size={18} />
                  <span className="blora-note-label">Blora 批注</span>
                  <button className="annot-link danger blora-note-del" onClick={() => deleteAnnotation(n.id)}>删除</button>
                </div>
                <Markdown text={n.data.text ?? ""} className="md-compact" />
              </div>
            ))}
          </div>
        )}

        {looseNotes.length > 0 && (
          <div className="stack" style={{ marginTop: 12, gap: 6 }}>
            {looseNotes.map((n) => (
              <div key={n.id} className="note-bubble loose">
                <span className="row" style={{ gap: 6 }}><IconNote width={15} height={15} /><span>{n.data.text}</span></span>
                <button className="annot-link danger" onClick={() => deleteAnnotation(n.id)}>删除</button>
              </div>
            ))}
          </div>
        )}

        {/* Direct annotation layer: drag to draw, click to add a note */}
        <svg className="ink-layer annot-layer" viewBox="0 0 1000 600" preserveAspectRatio="none">
          <defs>
            <clipPath id={materialClipId}>
              <rect x={materialClip?.x ?? 0} y={materialClip?.y ?? 0} width={materialClip?.w ?? 0} height={materialClip?.h ?? 0} />
            </clipPath>
          </defs>
          <g>
            {userInks.filter((a) => !isMaterialInkItem(a)).map((a) => (
              <path key={a.localKey ?? a.id} d={a.data.path} fill="none" stroke="var(--accent)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
            ))}
            {drawingActive && !drawingFromMaterial && (
              <path ref={currentPathElRef} d={drawDRef.current} fill="none" stroke="var(--accent)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
            )}
            {bloraInks.filter((a) => !isMaterialInkItem(a)).map((a) => (
              <path
                key={a.id}
                className="blora-ink-path"
                d={a.data.path}
                fill="none"
                stroke={a.data.color || "#e85d3f"}
                strokeWidth="3"
                strokeLinecap="round"
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
                pathLength={1000}
              />
            ))}
          </g>
          <g clipPath={`url(#${materialClipId})`}>
            {userInks.filter(isMaterialInkItem).map((a) => (
              <path key={a.localKey ?? a.id} d={a.data.path} fill="none" stroke="var(--accent)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
            ))}
            {drawingActive && drawingFromMaterial && (
              <path ref={currentPathElRef} d={drawDRef.current} fill="none" stroke="var(--accent)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
            )}
            {bloraInks.filter(isMaterialInkItem).map((a) => (
              <path
                key={a.id}
                className="blora-ink-path"
                d={a.data.path}
                fill="none"
                stroke={a.data.color || "#e85d3f"}
                strokeWidth="3"
                strokeLinecap="round"
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
                pathLength={1000}
              />
            ))}
          </g>
        </svg>

        {pins.map((p) => (
          <button
            key={p.id}
            className="annot-marker pin-marker"
            style={markerStyle(p)}
            title="点击写文字批注"
            onClick={(e) => {
              e.stopPropagation();
              const rect = e.currentTarget.getBoundingClientRect();
              const bodyTop = areaRef.current?.getBoundingClientRect().top ?? 0;
              setDraft({ x: p.data.x ?? 0.5, y: p.data.y ?? 0.5, topPx: rect.top - bodyTop, text: "", pinId: p.id });
            }}
          >
            <IconNote width={13} height={13} />
          </button>
        ))}

        {anchoredNotes.map((n) => (
          <button
            key={n.id}
            className={`annot-marker note-marker ${draft?.id === n.id ? "on" : ""}`}
            style={markerStyle(n)}
            title={n.data.text}
            onClick={(e) => {
              e.stopPropagation();
              const rect = e.currentTarget.getBoundingClientRect();
              const bodyTop = areaRef.current?.getBoundingClientRect().top ?? 0;
              setDraft({ x: n.data.x ?? 0.5, y: n.data.y ?? 0.5, topPx: rect.top - bodyTop, text: n.data.text ?? "", id: n.id });
            }}
          >
            <IconPen width={13} height={13} />
          </button>
        ))}

        {placingNote && !draft && (
          <div className="annot-hint placing-hint">在题目任意位置点一下放置便签（再点按钮或按 Esc 取消）</div>
        )}
        {showHint && !placingNote && !draft && notes.length === 0 && pins.length === 0 && inks.length === 0 && (
          <div className="annot-hint">
            {isCoarsePointer ? "直接圈划 · 双指滑动滚屏 · 双击写批注" : "拖动圈划 · 双击写批注 · 自动保存"}
          </div>
        )}

        {eraseMenuOpen && eraseMenuPos && (
          <div
            ref={eraseMenuRef}
            className={`annot-bubble-menu${eraseMenuPos.below ? " below" : ""}${eraseMenuClosing ? " is-leaving" : ""}`}
            role="menu"
            aria-label="批注擦除菜单"
            style={{ left: `${eraseMenuPos.left.toFixed(1)}px`, top: `${eraseMenuPos.top.toFixed(1)}px` }}
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <button type="button" className="annot-menu-item danger" role="menuitem" disabled={!inks.some((a) => a.kind === "ink")} onClick={() => void eraseAllInks()}>
              <IconEraser width={15} height={15} /><span>全部擦除</span>
            </button>
            <div className="annot-menu-caption">清除本题全部笔画（保留文字批注与高亮）</div>
          </div>
        )}

        {draft && (
          <div
            className={`annot-editor ${editorPosition(draft).below ? "below" : ""}`}
            style={{ left: editorPosition(draft).left, top: editorPosition(draft).top }}
            onClick={(e) => e.stopPropagation()}
          >
            <textarea
              ref={draftRef}
              rows={2}
              value={draft.text}
              onChange={(e) => setDraft((d) => (d ? { ...d, text: e.target.value } : d))}
              placeholder="写下批注…"
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  saveDraft();
                }
                if (e.key === "Escape") setDraft(null);
              }}
            />
            <div className="annot-editor-actions">
              {draft.id ? (
                <button type="button" className="annot-link danger" onClick={() => deleteAnnotation(draft.id!)}>删除</button>
              ) : null}
              <span style={{ flex: 1 }} />
              <button type="button" className="annot-link" onClick={() => setDraft(null)}>取消</button>
              <button type="button" className="annot-link primary" onClick={saveDraft}>保存</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
