import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import { api, withBasePath } from "../api";
import { IconCheck, IconClose, IconImage, IconCamera, IconArrowLeft, IconArrowRight, IconTrash, IconZoomIn, IconZoomOut, IconFitView } from "../icons";
import { ParseActivity } from "./ParseActivity";
import { BloraAvatar } from "./BloraAvatar";
import { CroppedFigure } from "./CroppedFigure";

export type CaptureMode = "mistake" | "library";

export interface CaptureOptionDraft {
  label: string;
  text: string;
}

export interface CaptureFigureDraft {
  label: string;
  bbox: number[];
  sourceIndex: number;
}

export interface CaptureMaterialDraft {
  key: string;
  text: string;
  numbers: string[];
  figures: CaptureFigureDraft[];
}

export interface CaptureItemDraft {
  id: string;
  sourceIndex: number;
  number: string;
  subLabel: string;
  type: string;
  stem: string;
  options: CaptureOptionDraft[];
  materialKey: string | null;
  myAnswer: string | null;
  myAnswerConfidence: number;
  redLetter: string | null;
  redLetterConfidence: number;
  aiAnswer: string | null;
  referenceAnswer: string | null;
  referenceSource: string;
  redCheck: boolean;
  rule: string;
  verdict: "correct" | "wrong" | "partial" | "uncertain";
  verdictBasis: string;
  confidence: number;
  pendingReview: boolean;
  candidates: string[];
  redNotes: string[];
  evidence: string;
  bbox: number[];
  includeInMistakes: boolean;
}

export interface CaptureResultPayload {
  title: string;
  subject: string | null;
  printedTimeLimitMin: number | null;
  materials: CaptureMaterialDraft[];
  items: CaptureItemDraft[];
}

export interface CaptureView {
  id: string;
  mode: CaptureMode;
  status: "queued" | "recognizing" | "review" | "committed" | "failed";
  activity: string | null;
  title: string | null;
  subject: string | null;
  paperId: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  files: Array<{ fileId: string; name: string; mime: string; width: number | null; height: number | null; url: string }>;
  result: CaptureResultPayload;
  stats: { itemCount: number; wrongCount: number; pendingCount: number; includeMistakeCount: number };
}

export interface CaptureSummary {
  id: string;
  mode: CaptureMode;
  status: CaptureView["status"];
  activity: string | null;
  title: string | null;
  error: string | null;
  createdAt: string;
  stats: CaptureView["stats"];
}

const TYPE_LABELS: Record<string, string> = {
  single: "单选",
  multiple: "多选",
  judge: "判断",
  fill: "填空",
  essay: "大题",
};

const REF_SOURCE_LABELS: Record<string, string> = {
  red_letter: "红字母",
  red_text: "红字答案",
  ai_solved: "AI 解答",
  manual: "人工指定",
};

function isPending(it: CaptureItemDraft): boolean {
  return it.pendingReview || it.verdict === "uncertain";
}

function sortItemsForReview(items: CaptureItemDraft[]): CaptureItemDraft[] {
  // 待确认置顶，其余按原题顺序
  return [...items].sort((a, b) => {
    const ap = isPending(a) ? 0 : 1;
    const bp = isPending(b) ? 0 : 1;
    return ap !== bp ? ap - bp : 0;
  });
}

export function CaptureReview({
  captureId,
  onClose,
  onCommitted,
}: {
  captureId: string;
  onClose: () => void;
  onCommitted?: (r: { paperId: string; questionCount: number; mistakeCount: number }) => void;
}) {
  const navigate = useNavigate();
  const [capture, setCapture] = useState<CaptureView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<CaptureResultPayload | null>(null);
  const [filter, setFilter] = useState<"all" | "wrong" | "pending" | "included">("all");
  const [activeItemId, setActiveItemId] = useState<string | null>(null);
  const [activePhotoIndex, setActivePhotoIndex] = useState(0);
  const [showOriginalPhoto, setShowOriginalPhoto] = useState(true);
  const [photoZoom, setPhotoZoom] = useState(1);
  const [photoBox, setPhotoBox] = useState({ w: 0, h: 0 });
  const [photoRatios, setPhotoRatios] = useState<Record<string, number>>({});
  const [photoViewportEl, setPhotoViewportEl] = useState<HTMLDivElement | null>(null);
  const itemCardRefs = useRef(new Map<string, HTMLDivElement>());
  const [savingDraft, setSavingDraft] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [committedResult, setCommittedResult] = useState<{ paperId: string; questionCount: number; mistakeCount: number } | null>(null);

  const dirtyRef = useRef(false);
  const initializedForRef = useRef<string | null>(null);
  const draftRef = useRef<CaptureResultPayload | null>(null);
  draftRef.current = draft;

  const load = useCallback(async () => {
    try {
      const r = await api<{ capture: CaptureView }>(`/api/photo-captures/${captureId}`);
      setCapture(r.capture);
      setLoadError(null);
      if ((r.capture.status === "review" || r.capture.status === "committed") && initializedForRef.current !== r.capture.id + ":" + r.capture.status) {
        initializedForRef.current = r.capture.id + ":" + r.capture.status;
        dirtyRef.current = false;
        const normalized: CaptureResultPayload = {
          ...r.capture.result,
          items: r.capture.result.items.map((it) => ({
            ...it,
            pendingReview: Boolean(it.pendingReview),
            includeInMistakes: Boolean(it.includeInMistakes),
          })),
        };
        setDraft(normalized);
        if (normalized.items[0]) {
          setActiveItemId(normalized.items[0].id);
          setActivePhotoIndex(normalized.items[0].sourceIndex);
        }
      }

    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "加载失败");
    }
  }, [captureId]);

  useEffect(() => {
    setCapture(null);
    setDraft(null);
    setCommittedResult(null);
    setActionError(null);
    initializedForRef.current = null;
    void load();
  }, [load]);

  // Poll only while recognition is busy
  useEffect(() => {
    if (!capture || (capture.status !== "queued" && capture.status !== "recognizing")) return;
    const t = window.setInterval(() => { void load(); }, 1500);
    return () => window.clearInterval(t);
  }, [capture?.status, load]);

  // Lock body scroll while modal open
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !submitting) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose, submitting]);

  // Debounced server draft autosave so mobile refreshes never lose edits
  useEffect(() => {
    if (!draft || capture?.status !== "review" || !dirtyRef.current) return;
    setSavingDraft(true);
    const timer = window.setTimeout(() => {
      void api(`/api/photo-captures/${captureId}/draft`, {
        method: "PUT",
        body: JSON.stringify({
          title: draft.title,
          subject: draft.subject,
          result: {
            title: draft.title,
            subject: draft.subject,
            printedTimeLimitMin: draft.printedTimeLimitMin,
            materials: draft.materials,
            items: draft.items,
          },
        }),
      })
        .then(() => { dirtyRef.current = false; })
        .catch(() => { /* keep dirty; commit sends full payload anyway */ })
        .finally(() => setSavingDraft(false));
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [draft, capture?.status, captureId]);

  function updateDraft(next: CaptureResultPayload) {
    dirtyRef.current = true;
    setDraft(next);
  }

  function updateItem(id: string, patch: Partial<CaptureItemDraft>) {
    if (!draft) return;
    updateDraft({
      ...draft,
      items: draft.items.map((it) => (it.id === id ? { ...it, ...patch } : it)),
    });
  }

  function setVerdict(it: CaptureItemDraft, verdict: CaptureItemDraft["verdict"]) {
    if (verdict === "wrong") {
      updateItem(it.id, { verdict, includeInMistakes: true, pendingReview: false });
    } else if (verdict === "correct") {
      updateItem(it.id, { verdict, includeInMistakes: false, pendingReview: false });
    } else {
      updateItem(it.id, { verdict, pendingReview: true });
    }
  }

  function applyCandidate(it: CaptureItemDraft, candidate: string) {
    const my = (it.myAnswer ?? "").trim().toUpperCase();
    const cand = candidate.trim().toUpperCase();
    const verdict: CaptureItemDraft["verdict"] = my && my === cand ? "correct" : "wrong";
    updateItem(it.id, {
      referenceAnswer: candidate,
      referenceSource: "manual",
      verdict,
      includeInMistakes: verdict === "wrong",
      pendingReview: false,
    });
  }

  const stats = useMemo(() => {
    const items = draft?.items ?? [];
    return {
      total: items.length,
      wrong: items.filter((i) => i.verdict === "wrong").length,
      pending: items.filter((i) => isPending(i)).length,
      included: items.filter((i) => i.includeInMistakes).length,
    };
  }, [draft?.items]);

  const visibleItems = useMemo(() => {
    if (!draft) return [];
    const ordered = sortItemsForReview(draft.items);
    if (filter === "wrong") return ordered.filter((i) => i.verdict === "wrong");
    if (filter === "pending") return ordered.filter((i) => isPending(i));
    if (filter === "included") return ordered.filter((i) => i.includeInMistakes);
    return ordered;
  }, [draft, filter]);

  const materialMap = useMemo(() => {
    const m = new Map<string, CaptureMaterialDraft>();
    for (const mat of draft?.materials ?? []) m.set(mat.key, mat);
    return m;
  }, [draft?.materials]);

  const activeItem = useMemo(
    () => draft?.items.find((i) => i.id === activeItemId) ?? null,
    [draft, activeItemId],
  );

  // Measure the left photo viewport so the stage box matches the image aspect ratio exactly
  useEffect(() => {
    if (!photoViewportEl) return;
    const measure = () => {
      setPhotoBox({ w: photoViewportEl.clientWidth, h: photoViewportEl.clientHeight });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(photoViewportEl);
    return () => ro.disconnect();
  }, [photoViewportEl]);

  const activeFile = capture?.files[activePhotoIndex] ?? null;
  const activeRatio = (activeFile && photoRatios[activeFile.fileId]) || 0.75;
  const stageW = (() => {
    const pad = 56;
    const availW = Math.max(120, photoBox.w - pad);
    const availH = Math.max(120, photoBox.h - pad);
    const fitW = Math.min(availW, availH * activeRatio);
    return Math.max(80, Math.round(fitW * photoZoom));
  })();
  const stageH = Math.round(stageW / activeRatio);

  function selectPhoto(index: number) {
    setActivePhotoIndex(index);
    setShowOriginalPhoto(true);
    setPhotoZoom(1);
  }

  function revealItemOnPhoto(itemId: string) {
    if (!photoViewportEl) return;
    window.setTimeout(() => {
      if (!photoViewportEl.isConnected) return;
      const box = photoViewportEl.querySelector<HTMLElement>(`[data-bbox-item="${CSS.escape(itemId)}"]`);
      if (!box) return;
      const vp = photoViewportEl.getBoundingClientRect();
      const br = box.getBoundingClientRect();
      const m = 36;
      let dx = 0;
      let dy = 0;
      if (br.left < vp.left + m || br.right > vp.right - m) dx = (br.left + br.right) / 2 - (vp.left + vp.right) / 2;
      if (br.top < vp.top + m || br.bottom > vp.bottom - m) dy = (br.top + br.bottom) / 2 - (vp.top + vp.bottom) / 2;
      if (dx || dy) photoViewportEl.scrollBy({ left: dx, top: dy, behavior: "smooth" });
    }, 50);
  }

  function itemMatchesFilter(it: CaptureItemDraft, f: "all" | "wrong" | "pending" | "included"): boolean {
    if (f === "all") return true;
    if (f === "wrong") return it.verdict === "wrong";
    if (f === "pending") return isPending(it);
    return it.includeInMistakes;
  }

  function focusItemInSource(it: CaptureItemDraft) {
    setActiveItemId(it.id);
    setActivePhotoIndex(it.sourceIndex);
    setShowOriginalPhoto(true);
    if (photoZoom > 1) revealItemOnPhoto(it.id);
  }

  function selectItemFromPhoto(it: CaptureItemDraft) {
    setActiveItemId(it.id);
    if (!itemMatchesFilter(it, filter)) setFilter("all");
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        itemCardRefs.current.get(it.id)?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
      });
    });
  }

  async function commit() {
    if (!draft || submitting) return;
    setSubmitting(true);
    setActionError(null);
    try {
      const r = await api<{ ok: boolean; paperId: string; questionCount: number; mistakeCount: number }>(
        `/api/photo-captures/${captureId}/commit`,
        {
          method: "POST",
          body: JSON.stringify({
            title: draft.title,
            subject: draft.subject,
            printedTimeLimitMin: draft.printedTimeLimitMin,
            materials: draft.materials,
            items: draft.items,
          }),
        },
      );
      dirtyRef.current = false;
      setCommittedResult({ paperId: r.paperId, questionCount: r.questionCount, mistakeCount: r.mistakeCount });
      onCommitted?.(r);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "入库失败");
    } finally {
      setSubmitting(false);
    }
  }

  async function retryRecognition() {
    setActionError(null);
    try {
      await api(`/api/photo-captures/${captureId}/retry`, { method: "POST", body: JSON.stringify({}) });
      initializedForRef.current = null;
      await load();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "重试失败");
    }
  }

  const isMistakeMode = capture?.mode !== "library";
  const doneSummary = committedResult ?? (capture?.status === "committed" && capture.paperId
    ? { paperId: capture.paperId, questionCount: capture.stats.itemCount, mistakeCount: capture.stats.includeMistakeCount }
    : null);

  const body = (
    <div className="capture-review-overlay" role="dialog" aria-modal="true" aria-label="核对拍照识别结果" onClick={() => { if (!submitting) onClose(); }}>
      <div className="capture-review-modal" onClick={(e) => e.stopPropagation()}>
        <div className="capture-review-head">
          <div>
            <div className="eyebrow">{isMistakeMode ? "拍错题 / 拍作业" : "导入作业试卷 · 含作答与批改"}</div>
            <h2>{isMistakeMode ? "核对识别结果，确认收入错题本" : "核对识别结果，入库试卷并同步错题"}</h2>
          </div>
          <button type="button" className="icon-btn" onClick={() => { if (!submitting) onClose(); }} aria-label="关闭核对窗口">
            <IconClose width={20} height={20} />
          </button>
        </div>

        <div className="capture-review-body">
          {!capture && !loadError && <div className="muted" style={{ padding: 24 }}>正在加载识别任务…</div>}
          {loadError && <div className="notice err">{loadError}</div>}

          {capture && (capture.status === "queued" || capture.status === "recognizing") && (
            <div className="capture-busy-card">
              <ParseActivity status={capture.status === "queued" ? "queued" : "parsing"} activity={capture.activity} variant="banner" />
              <p className="muted small" style={{ marginTop: 12 }}>
                可关闭窗口，完成后从页面顶部「继续核对」进入。
              </p>
              <div className="row" style={{ gap: 8, marginTop: 12 }}>
                <button type="button" className="btn ghost" onClick={onClose}>后台继续，先关闭</button>
              </div>
            </div>
          )}

          {capture?.status === "failed" && (
            <div className="notice err">
              <div><strong>拍照识别失败</strong></div>
              <p style={{ whiteSpace: "pre-wrap" }}>{capture.error || "未知错误"}</p>
              <div className="row" style={{ gap: 8, marginTop: 10 }}>
                <button type="button" className="btn primary" onClick={retryRecognition}>重新识别</button>
                <button type="button" className="btn ghost" onClick={onClose}>关闭</button>
              </div>
              {actionError && <p className="small">{actionError}</p>}
            </div>
          )}

          {doneSummary && (
            <div className="capture-done-card">
              <div className="row" style={{ gap: 10, alignItems: "center", marginBottom: 10 }}>
                <BloraAvatar size={28} />
                <h3 style={{ margin: 0 }}>已确认入库</h3>
              </div>
              <p>
                {isMistakeMode
                  ? `已将 ${doneSummary.mistakeCount} 道错题收入错题本（含当时原答、参考答案与红笔笔记）。`
                  : `试卷已加入试卷库（共 ${doneSummary.questionCount} 题），并同步了 ${doneSummary.mistakeCount} 道错题到错题本。`}
              </p>
              <div className="row" style={{ gap: 8, flexWrap: "wrap", marginTop: 14 }}>
                <button type="button" className="btn primary" onClick={() => { const pid = doneSummary.paperId; onClose(); navigate(isMistakeMode ? "/mistakes" : `/library/${pid}`); }}>
                  {isMistakeMode ? "去错题本看看" : "打开这份试卷"}
                </button>
                <button type="button" className="btn ghost" onClick={onClose}>留在当前页</button>
              </div>
            </div>
          )}

          {capture?.status === "review" && draft && !doneSummary && (
            <>
              <div className="capture-top-controls">
                <div className="capture-meta-inputs">
                  <label className="field capture-field-label capture-meta-title">
                    <span>标题</span>
                    <input value={draft.title} onChange={(e) => updateDraft({ ...draft, title: e.target.value })} />
                  </label>
                  <label className="field capture-field-label capture-meta-subject">
                    <span>科目</span>
                    <input value={draft.subject ?? ""} onChange={(e) => updateDraft({ ...draft, subject: e.target.value })} />
                  </label>
                  <label className="field capture-field-label capture-meta-time" title="用于后续做题练习的建议用时与倒计时">
                    <span>限时（分）</span>
                    <input
                      type="number"
                      min={5}
                      max={600}
                      value={draft.printedTimeLimitMin ?? ""}
                      placeholder="未标注"
                      onChange={(e) => updateDraft({ ...draft, printedTimeLimitMin: e.target.value ? Number(e.target.value) : null })}
                    />
                  </label>
                  <span className="capture-save-state small muted">
                    {savingDraft ? "草稿保存中…" : dirtyRef.current ? "有未保存更改" : "草稿已自动保存"}
                  </span>
                </div>
              </div>

              <div className={`capture-review-layout${showOriginalPhoto ? "" : " is-single"}`}>
                {showOriginalPhoto && (
                  <div className="capture-source-pane">
                    <div className="capture-source-toolbar">
                      {capture.files.length > 1 ? (
                        <div className="segment capture-page-seg">
                          {capture.files.map((f, i) => (
                            <button
                              type="button"
                              key={f.fileId}
                              className={activePhotoIndex === i ? "on" : ""}
                              onClick={() => selectPhoto(i)}
                            >
                              第 {i + 1} 张
                            </button>
                          ))}
                        </div>
                      ) : (
                        <span className="capture-source-label">原图 · 第 {activePhotoIndex + 1} 张</span>
                      )}
                      <div className="capture-zoom-controls">
                        <button type="button" className="capture-tool-btn" title="缩小" aria-label="缩小原图" disabled={photoZoom <= 1.001} onClick={() => setPhotoZoom((z) => Math.max(1, +(z / 1.3).toFixed(2)))}>
                          <IconZoomOut width={16} height={16} />
                        </button>
                        <button type="button" className="capture-zoom-label" title="恢复适应窗口大小" onClick={() => setPhotoZoom(1)}>
                          {photoZoom <= 1.001 ? <IconFitView width={14} height={14} /> : `${Math.round(photoZoom * 100)}%`}
                        </button>
                        <button type="button" className="capture-tool-btn" title="放大" aria-label="放大原图" disabled={photoZoom >= 4} onClick={() => setPhotoZoom((z) => Math.min(4, +(z * 1.3).toFixed(2)))}>
                          <IconZoomIn width={16} height={16} />
                        </button>
                        <button type="button" className="capture-tool-btn" title="收起原图" aria-label="收起原图" onClick={() => setShowOriginalPhoto(false)}>
                          <IconClose width={16} height={16} />
                        </button>
                      </div>
                    </div>
                    <div className="capture-photo-viewport" ref={setPhotoViewportEl}>
                      {activeFile && (
                        <div className="capture-photo-stage" style={{ width: stageW, height: stageH }}>
                          <img
                            src={withBasePath(activeFile.url)}
                            alt={`第 ${activePhotoIndex + 1} 张原图`}
                            className="capture-photo-img"
                            style={{ width: stageW, height: stageH }}
                            draggable={false}
                            onLoad={(e) => {
                              const im = e.currentTarget;
                              if (im.naturalWidth && im.naturalHeight) {
                                const ratio = im.naturalWidth / im.naturalHeight;
                                setPhotoRatios((prev) => (prev[activeFile.fileId] === ratio ? prev : { ...prev, [activeFile.fileId]: ratio }));
                              }
                            }}
                          />
                          {(draft.items ?? []).filter((it) => it.sourceIndex === activePhotoIndex && it.bbox.length === 4).map((it) => {
                            const isSel = it.id === activeItemId;
                            return (
                              <div
                                key={it.id}
                                data-bbox-item={it.id}
                                role="button"
                                tabIndex={0}
                                className={`capture-bbox-highlight${isSel ? " is-active" : ""}`}
                                title={`第 ${it.number} 题（点击定位到右侧题卡）`}
                                style={{
                                  left: `${it.bbox[0] / 10}%`,
                                  top: `${it.bbox[1] / 10}%`,
                                  width: `${Math.max(0.5, (it.bbox[2] - it.bbox[0]) / 10)}%`,
                                  height: `${Math.max(0.5, (it.bbox[3] - it.bbox[1]) / 10)}%`,
                                }}
                                onClick={(e) => { e.stopPropagation(); selectItemFromPhoto(it); }}
                                onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); selectItemFromPhoto(it); } }}
                              >
                                <span className="capture-bbox-tag">{it.number}</span>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                    <div className="capture-source-hint">红框当前题 · 蓝框其他题，点图框或卡片互相定位</div>
                  </div>
                )}

                <div className="capture-items-pane">
                  <div className="capture-items-toolbar">
                    <div className="segment capture-filter-bar">
                      <button type="button" className={filter === "all" ? "on" : ""} onClick={() => setFilter("all")}>全部 ({stats.total})</button>
                      <button type="button" className={filter === "wrong" ? "on" : ""} onClick={() => setFilter("wrong")}>判错 ({stats.wrong})</button>
                      <button type="button" className={filter === "pending" ? "on" : ""} onClick={() => setFilter("pending")}>待确认 ({stats.pending})</button>
                      <button type="button" className={filter === "included" ? "on" : ""} onClick={() => setFilter("included")}>已勾选 ({stats.included})</button>
                    </div>
                    {!showOriginalPhoto && (
                      <button type="button" className="btn ghost small-btn" onClick={() => setShowOriginalPhoto(true)}>
                        <IconImage width={15} height={15} /> 展开原图
                      </button>
                    )}
                  </div>
                  <div className="capture-items-scroll">
                    {visibleItems.length === 0 && <div className="capture-empty-hint muted">当前筛选条件下没有题目。</div>}
                    {visibleItems.map((it) => {
                      const file = capture.files[it.sourceIndex];
                      const hasCrop = Boolean(file && it.bbox.length === 4);
                      const pending = isPending(it);
                      const mat = it.materialKey ? materialMap.get(it.materialKey) : undefined;
                      const selected = activeItemId === it.id;
                      return (
                        <div
                          key={it.id}
                          ref={(el) => { if (el) itemCardRefs.current.set(it.id, el); else itemCardRefs.current.delete(it.id); }}
                          className={`capture-item-card${pending ? " is-pending" : ""}${selected ? " is-active" : ""}`}
                          onClick={() => { if (activeItemId !== it.id) focusItemInSource(it); }}
                        >
                          <div className="capture-item-head">
                            <div className="capture-item-head-main">
                              <label className="capture-include-check" onClick={(e) => e.stopPropagation()}>
                                <input
                                  type="checkbox"
                                  checked={it.includeInMistakes}
                                  onChange={(e) => updateItem(it.id, { includeInMistakes: e.target.checked })}
                                />
                                <span>入错题</span>
                              </label>
                              <label className="capture-num-wrap" onClick={(e) => e.stopPropagation()}>
                                <span className="muted">第</span>
                                <input
                                  className="capture-num-input"
                                  value={it.number}
                                  aria-label="题号"
                                  onChange={(e) => updateItem(it.id, { number: e.target.value })}
                                />
                                <span className="muted">题</span>
                              </label>
                              <span className="pill">{TYPE_LABELS[it.type] || it.type}</span>
                              {it.subLabel && <span className="small muted">{it.subLabel}</span>}
                            </div>
                            <div className="segment" onClick={(e) => e.stopPropagation()}>
                              <button type="button" className={it.verdict === "correct" ? "on ok-seg" : ""} onClick={() => setVerdict(it, "correct")}>对</button>
                              <button type="button" className={it.verdict === "wrong" ? "on err-seg" : ""} onClick={() => setVerdict(it, "wrong")}>错</button>
                              <button type="button" className={it.verdict === "uncertain" ? "on warn-seg" : ""} onClick={() => setVerdict(it, "uncertain")}>存疑</button>
                            </div>
                          </div>

                          {pending && (
                            <div className="capture-pending-banner" onClick={(e) => e.stopPropagation()}>
                              <strong>待确认：</strong>请选择「对 / 错」，或修改正确答案。
                              {it.candidates.length > 0 && (
                                <div className="row" style={{ gap: 6, marginTop: 6, flexWrap: "wrap" }}>
                                  {it.candidates.slice(0, 4).map((c) => (
                                    <button key={c} type="button" className="pick-chip" onClick={() => applyCandidate(it, c)}>
                                      采用 {c}
                                    </button>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}

                          <div className={`capture-item-body${hasCrop ? " has-crop" : ""}`}>
                            {hasCrop && file && (
                              <div className="capture-item-aside" onClick={(e) => e.stopPropagation()}>
                                <CroppedFigure
                                  sourceUrl={file.url}
                                  bbox={it.bbox}
                                  label="点击放大核对原图与笔迹"
                                  maxHeight={210}
                                  className="capture-item-crop"
                                />
                              </div>
                            )}
                            <div className="capture-item-main">
                              <label className="field capture-field-label" onClick={(e) => e.stopPropagation()}>
                                <span>题干</span>
                                <textarea rows={2} value={it.stem} onChange={(e) => updateItem(it.id, { stem: e.target.value })} />
                              </label>

                              {it.options.length > 0 && (
                                <div className="capture-options-box" onClick={(e) => e.stopPropagation()}>
                                  {it.options.map((o) => {
                                    const on = (it.referenceAnswer || "").toUpperCase() === o.label.toUpperCase();
                                    return (
                                      <button
                                        type="button"
                                        key={o.label}
                                        className={`capture-opt-chip ${on ? "is-answer" : ""}`}
                                        title="点击设为正确答案"
                                        onClick={() => updateItem(it.id, { referenceAnswer: o.label, referenceSource: "manual" })}
                                      >
                                        <strong>{o.label}.</strong> {o.text}
                                      </button>
                                    );
                                  })}
                                </div>
                              )}

                              <div className="capture-answer-grid" onClick={(e) => e.stopPropagation()}>
                                <label className="field capture-field-label">
                                  <span>我的原答（黑笔）</span>
                                  <input
                                    value={it.myAnswer ?? ""}
                                    placeholder="未辨认"
                                    onChange={(e) => updateItem(it.id, { myAnswer: e.target.value || null })}
                                  />
                                </label>
                                <label className="field capture-field-label">
                                  <span>参考答案{it.referenceSource === "red_letter" ? "（红字母）" : ""}</span>
                                  <input
                                    value={it.referenceAnswer ?? ""}
                                    onChange={(e) => updateItem(it.id, { referenceAnswer: e.target.value || null, referenceSource: "manual" })}
                                  />
                                </label>
                                <label className="field capture-field-label">
                                  <span>答案来源</span>
                                  <select
                                    value={it.referenceSource}
                                    onChange={(e) => updateItem(it.id, { referenceSource: e.target.value })}
                                  >
                                    {Object.entries(REF_SOURCE_LABELS).map(([k, label]) => (
                                      <option key={k} value={k}>{label}</option>
                                    ))}
                                  </select>
                                </label>
                              </div>

                              {(it.verdictBasis || (it.aiAnswer && it.referenceAnswer && it.aiAnswer !== it.referenceAnswer)) && (
                                <div className="capture-basis-note">
                                  {it.verdictBasis}
                                  {it.aiAnswer && it.referenceAnswer && it.aiAnswer !== it.referenceAnswer && (
                                    <span> · AI 独立解答为 <button type="button" className="link-inline" onClick={(e) => { e.stopPropagation(); updateItem(it.id, { referenceAnswer: it.aiAnswer, referenceSource: "manual" }); }}>{it.aiAnswer}</button></span>
                                  )}
                                </div>
                              )}

                              {it.redNotes.length > 0 && (
                                <div className="row" style={{ gap: 6, flexWrap: "wrap", marginTop: 8 }} onClick={(e) => e.stopPropagation()}>
                                  {it.redNotes.map((n, idx) => (
                                    <span key={idx} className="pill capture-red-note-pill">红笔笔记：{n}</span>
                                  ))}
                                </div>
                              )}
                            </div>
                          </div>

                          {mat && (
                            <details className="capture-material-details" onClick={(e) => e.stopPropagation()}>
                              <summary className="small muted">查看共用材料（{mat.numbers.join("、") || "同组题"} 题共用）与配图</summary>
                              <p className="small" style={{ whiteSpace: "pre-wrap" }}>{mat.text}</p>
                              <div className="question-figures">
                                {mat.figures.map((f, idx) => {
                                  const mf = capture.files[f.sourceIndex] || file;
                                  return mf ? <CroppedFigure key={idx} sourceUrl={mf.url} bbox={f.bbox} label={f.label} maxHeight={220} /> : null;
                                })}
                              </div>
                            </details>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            </>
          )}
        </div>

        {capture?.status === "review" && draft && !doneSummary && (
          <div className="capture-review-foot">
            <div className="row" style={{ gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <button
                type="button"
                className="btn ghost small-btn"
                onClick={() => {
                  updateDraft({
                    ...draft,
                    items: draft.items.map((it) => ({
                      ...it,
                      includeInMistakes: it.verdict === "wrong" && !isPending(it),
                    })),
                  });
                }}
              >
                只勾选判错题
              </button>
              <button
                type="button"
                className="btn ghost small-btn"
                onClick={() => updateDraft({ ...draft, items: draft.items.map((it) => ({ ...it, includeInMistakes: true })) })}
              >
                全勾
              </button>
              <span className="small muted">
                {isMistakeMode
                  ? `本次将把勾选的 ${stats.included} 题写入错题本`
                  : `试卷收录全部 ${stats.total} 题，其中勾选的 ${stats.included} 题同步进错题本`}
              </span>
            </div>
            <div className="row" style={{ gap: 8 }}>
              {actionError && <span className="err-text small">{actionError}</span>}
              <button type="button" className="btn primary" disabled={submitting} onClick={commit}>
                <IconCheck width={16} height={16} />
                {submitting ? "正在入库…" : isMistakeMode ? `确认收入错题本 (${stats.included})` : "确认入库试卷并同步错题"}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(body, document.body) : null;
}

/** Max photos per single recognition capture (mirrors server MAX_CAPTURE_FILES). */
export const MAX_STAGE_PHOTOS = 20;

interface StagedPhoto {
  id: string;
  file: File;
  preview: string;
}

function isImageFile(f: File): boolean {
  return f.type.startsWith("image/") || /\.(jpe?g|png|webp|heic|heif)$/i.test(f.name);
}

/**
 * 上传前用 canvas 把照片的 EXIF 旋转方向烘焙进像素，并导出「不带 EXIF、正向 RGB 的 JPG」。
 * 这样视觉模型收到的 base64、浏览器 <img> 显示、canvas 1:1 裁剪三者严格处于同一坐标系，
 * 彻底解决 iPhone 竖拍照片（EXIF Orientation=6）导致模型按横图给 bbox、浏览器按竖图裁图的错位。
 * 同时把 HEIC 转为视觉模型通用的 JPG、将超大照片限制在 maxEdge 以内加速上传。
 */
export async function prepareImageForStage(file: File, maxEdge = 2600): Promise<File> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("decode failed"));
      el.src = url;
    });
    const w0 = img.naturalWidth || img.width || 0;
    const h0 = img.naturalHeight || img.height || 0;
    if (!w0 || !h0) return file;
    const scale = Math.min(1, maxEdge / Math.max(w0, h0));
    const cw = Math.max(1, Math.round(w0 * scale));
    const ch = Math.max(1, Math.round(h0 * scale));
    const canvas = document.createElement("canvas");
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext("2d");
    if (!ctx) return file;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, cw, ch);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0, cw, ch);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.9));
    if (!blob) return file;
    const baseName = (file.name || "photo").replace(/\.[^.]+$/, "") || "photo";
    return new File([blob], `${baseName}.jpg`, { type: "image/jpeg", lastModified: Date.now() });
  } catch {
    return file;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Reusable launcher button that opens camera/gallery upload and hands back captureId. */
export function PhotoCaptureLauncher({
  mode,
  label,
  cameraLabel,
  className = "btn primary",
  onCaptureCreated,
  onError,
}: {
  mode: CaptureMode;
  label: string;
  cameraLabel?: string;
  className?: string;
  onCaptureCreated: (captureId: string) => void;
  onError?: (msg: string) => void;
}) {
  const galleryRef = useRef<HTMLInputElement | null>(null);
  const stageCameraRef = useRef<HTMLInputElement | null>(null);
  const stageGalleryRef = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [launcherError, setLauncherError] = useState<string | null>(null);
  const [stageOpen, setStageOpen] = useState(false);
  const [staged, setStaged] = useState<StagedPhoto[]>([]);
  const [stageBusy, setStageBusy] = useState(false);
  const [stageError, setStageError] = useState<string | null>(null);
  const stagedRef = useRef<StagedPhoto[]>([]);
  stagedRef.current = staged;

  // Revoke preview object URLs on unmount to avoid leaking large camera bitmaps.
  useEffect(() => {
    return () => {
      for (const p of stagedRef.current) URL.revokeObjectURL(p.preview);
    };
  }, []);

  useEffect(() => {
    if (!stageOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) setStageOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [stageOpen, busy]);

  function clearStaged() {
    for (const p of stagedRef.current) URL.revokeObjectURL(p.preview);
    stagedRef.current = [];
    setStaged([]);
  }

  function closeStage() {
    if (busy) return;
    clearStaged();
    setStageError(null);
    setStageOpen(false);
  }

  function startCameraShot() {
    if (stageBusy || busy) return;
    setStageError(null);
    // Synchronous in click handler so iOS/Android treat it as a user gesture and open native camera.
    stageCameraRef.current?.click();
  }

  async function appendToStage(list: FileList | File[] | null) {
    // 注意：必须先把活的 FileList 拷贝成数组（input.value="" 会原地清空它）
    const files = list ? Array.from(list) : [];
    if (!files.length) return;
    setStageBusy(true);
    setStageError(null);
    try {
      const accepted: StagedPhoto[] = [];
      const skipped: string[] = [];
      let room = MAX_STAGE_PHOTOS - stagedRef.current.length;
      for (const raw of files) {
        if (room <= 0) {
          skipped.push(`已达单次 ${MAX_STAGE_PHOTOS} 张上限`);
          continue;
        }
        if (!isImageFile(raw)) {
          skipped.push(`「${raw.name}」不是图片`);
          continue;
        }
        const f = await prepareImageForStage(raw);
        if (f.size > 20 * 1024 * 1024) {
          skipped.push(`「${raw.name}」超过 20MB`);
          continue;
        }
        room -= 1;
        accepted.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          file: f,
          preview: URL.createObjectURL(f),
        });
      }
      if (accepted.length) setStaged((prev) => [...prev, ...accepted]);
      if (skipped.length) setStageError(`部分照片未加入：${Array.from(new Set(skipped)).join("；")}`);
    } finally {
      setStageBusy(false);
    }
  }

  function removeStaged(id: string) {
    const target = stagedRef.current.find((p) => p.id === id);
    if (target) URL.revokeObjectURL(target.preview);
    setStaged((prev) => prev.filter((p) => p.id !== id));
  }

  function moveStaged(id: string, delta: -1 | 1) {
    setStaged((prev) => {
      const i = prev.findIndex((p) => p.id === id);
      const j = i + delta;
      if (i < 0 || j < 0 || j >= prev.length) return prev;
      const next = [...prev];
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
  }

  async function uploadStaged() {
    const files = stagedRef.current.map((p) => p.file);
    if (!files.length || busy) return;
    setBusy(true);
    setStageError(null);
    try {
      const form = new FormData();
      for (const f of files) form.append("files", f, f.name);
      const r = await api<{ capture: CaptureView; uploadErrors?: string[] }>(
        `/api/photo-captures?mode=${mode}`,
        { method: "POST", body: form },
      );
      if (r.uploadErrors?.length && r.capture.status === "failed") {
        throw new Error(r.uploadErrors.join("；"));
      }
      clearStaged();
      setStageOpen(false);
      onCaptureCreated(r.capture.id);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "照片上传失败";
      setStageError(msg);
      setLauncherError(msg);
      onError?.(msg);
    } finally {
      setBusy(false);
    }
  }

  // Gallery button: native multi-select, uploads straight away (quick path).
  async function uploadFilesDirect(list: FileList | File[] | null) {
    const arr = list ? Array.from(list) : [];
    if (!arr.length || busy) return;
    setBusy(true);
    setLauncherError(null);
    try {
      const prepared: File[] = [];
      for (const f of arr) prepared.push(await prepareImageForStage(f));
      const form = new FormData();
      for (const f of prepared) form.append("files", f, f.name);
      const r = await api<{ capture: CaptureView; uploadErrors?: string[] }>(
        `/api/photo-captures?mode=${mode}`,
        { method: "POST", body: form },
      );
      if (r.capture.status === "failed") {
        throw new Error(r.uploadErrors?.join("；") || r.capture.error || "照片未能通过校验");
      }
      onCaptureCreated(r.capture.id);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "照片上传失败";
      setLauncherError(msg);
      onError?.(msg);
    } finally {
      setBusy(false);
    }
  }

  const modalBody = (
    <div
      className="capture-review-overlay"
      onClick={(e) => { if (e.target === e.currentTarget) closeStage(); }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="photo-stage-modal" role="dialog" aria-modal="true" aria-label="连续拍照">
        <div className="photo-stage-head">
          <div>
            <div className="photo-stage-title">连续拍照 · 拍齐后一起识别</div>
            <div className="small muted">
              已选 {staged.length} / {MAX_STAGE_PHOTOS} 张；每拍一张会自动回到这里，可继续拍下一张，全部归入同一份{mode === "mistake" ? "错题采集" : "作业试卷"}。
            </div>
          </div>
          <button type="button" className="btn ghost small-btn" disabled={busy} onClick={closeStage} aria-label="关闭拍照面板">
            <IconClose width={16} height={16} />
          </button>
        </div>

        <div className="photo-stage-body">
          {staged.length === 0 ? (
            <div className="photo-stage-empty">
              <IconCamera width={30} height={30} />
              <div>还没有照片。点下方「拍一张」拍第一页，拍完确认后会回到本面板，可接着拍第 2、3 张。</div>
              <div className="small muted">也可以点「从相册添加」一次选择多张。</div>
            </div>
          ) : (
            <div className="photo-stage-grid">
              {staged.map((p, i) => (
                <div key={p.id} className="photo-stage-card">
                  <div className="photo-stage-thumb-wrap">
                    <img src={p.preview} alt={`第 ${i + 1} 张照片预览`} className="photo-stage-thumb" />
                    <span className="photo-stage-index">{i + 1}</span>
                  </div>
                  <div className="photo-stage-card-bar">
                    <button type="button" className="photo-stage-icon-btn" title="前移" disabled={i === 0 || busy} onClick={() => moveStaged(p.id, -1)}>
                      <IconArrowLeft width={13} height={13} />
                    </button>
                    <button type="button" className="photo-stage-icon-btn" title="后移" disabled={i === staged.length - 1 || busy} onClick={() => moveStaged(p.id, 1)}>
                      <IconArrowRight width={13} height={13} />
                    </button>
                    <button type="button" className="photo-stage-icon-btn danger" title="移除这张" disabled={busy} onClick={() => removeStaged(p.id)}>
                      <IconTrash width={13} height={13} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {stageError && <div className="photo-stage-error">{stageError}</div>}

          <div className="row" style={{ gap: 8, flexWrap: "wrap", marginTop: 12 }}>
            <button
              type="button"
              className="btn primary"
              disabled={stageBusy || busy || staged.length >= MAX_STAGE_PHOTOS}
              onClick={startCameraShot}
            >
              <IconCamera width={16} height={16} />
              <span>{stageBusy ? "正在读取照片…" : staged.length ? `再拍一张（下一张为第 ${staged.length + 1} 张）` : "拍一张"}</span>
            </button>
            <button
              type="button"
              className="btn ghost"
              disabled={stageBusy || busy || staged.length >= MAX_STAGE_PHOTOS}
              onClick={() => stageGalleryRef.current?.click()}
            >
              <IconImage width={16} height={16} />
              <span>从相册添加（可多选）</span>
            </button>
          </div>
        </div>

        <div className="photo-stage-foot">
          <span className="small muted">共 {staged.length} 张将合并为同一次识别，核对页可按「第 N 张」对照原图</span>
          <div className="row" style={{ gap: 8 }}>
            <button type="button" className="btn ghost" disabled={busy} onClick={closeStage}>取消</button>
            <button type="button" className="btn primary" disabled={!staged.length || busy || stageBusy} onClick={() => void uploadStaged()}>
              {busy ? `正在上传 ${staged.length} 张照片…` : `开始识别（${staged.length} 张）`}
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <span className="photo-launcher" onClick={(e) => e.stopPropagation()}>
      <button type="button" className={className} disabled={busy} onClick={() => galleryRef.current?.click()}>
        <IconImage width={17} height={17} /> {busy ? "正在读取/上传照片…" : label}
      </button>
      {cameraLabel && (
        <button
          type="button"
          className="btn ghost"
          disabled={busy}
          title="支持连续拍多张：拍完一张回到面板继续拍，拍齐后一起识别"
          onClick={() => {
            setLauncherError(null);
            setStageOpen(true);
            // Auto-open native camera for the first shot in the same user gesture.
            startCameraShot();
          }}
        >
          <IconCamera width={17} height={17} /> {busy ? "上传中…" : cameraLabel}
        </button>
      )}
      <input ref={galleryRef} type="file" accept="image/*" multiple style={{ display: "none" }} onChange={(e) => { const files = Array.from(e.target.files ?? []); e.target.value = ""; void uploadFilesDirect(files); }} />
      <input
        ref={stageCameraRef}
        type="file"
        accept="image/*"
        capture="environment"
        style={{ display: "none" }}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          void appendToStage(files);
        }}
      />
      <input
        ref={stageGalleryRef}
        type="file"
        accept="image/*"
        multiple
        style={{ display: "none" }}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          void appendToStage(files);
        }}
      />
      {launcherError && (
        <span className="photo-launcher-error" role="alert">
          上传失败：{launcherError}
          <button type="button" className="btn ghost small-btn" style={{ marginLeft: 6, height: 24, padding: "0 6px" }} onClick={() => setLauncherError(null)}>知道了</button>
        </span>
      )}
      {stageOpen && typeof document !== "undefined" ? createPortal(modalBody, document.body) : null}
    </span>
  );
}
