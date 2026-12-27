import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api } from "../api";
import { BloraAvatar } from "../components/BloraAvatar";
import { ParseActivity } from "../components/ParseActivity";
import { EssayAnnotatedText } from "../components/EssayAnnotatedText";
import { useConfirm } from "../components/ui";
import {
  IconArrowLeft,
  IconArrowRight,
  IconBookmark,
  IconCheck,
  IconClose,
  IconCompare,
  IconCopy,
  IconDocumentText,
  IconEssay,
  IconHighlight,
  IconPen,
  IconRetry,
  IconSuccessCircle,
  IconTrash,
  IconWarning,
} from "../icons";
import {
  ESSAY_KIND_META,
  SOURCE_TYPE_LABEL,
  copyTextSafe,
  essayLengthHint,
  kindMeta,
  type EssayAnnotation,
  type EssayComparison,
  type EssayReview,
  type EssaySessionInfo,
  type EssayVersionSummary,
} from "../components/essay-shared";

interface DetailData {
  session: EssaySessionInfo;
  rubricInfo: { rubricText: string; targetWordCount: number };
  versions: EssayVersionSummary[];
  review: EssayReview | null;
}

type TabKey = "annotate" | "score" | "polish" | "compare";

function fmtScore(n: number | null | undefined): string {
  return n === null || n === undefined ? "—" : String(n);
}

export function EssayDetailPage() {
  const { sessionId = "" } = useParams<{ sessionId: string }>();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const confirm = useConfirm();

  const [data, setData] = useState<DetailData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedReviewId, setSelectedReviewId] = useState<string | null>(() => searchParams.get("review"));
  const [tab, setTab] = useState<TabKey>("annotate");
  const [enabledKinds, setEnabledKinds] = useState<Set<string>>(() => new Set(Object.keys(ESSAY_KIND_META)));
  const [showNumbers, setShowNumbers] = useState(false);
  const [activeAnnotationId, setActiveAnnotationId] = useState<string | null>(null);
  const [locateRange, setLocateRange] = useState<{ start: number; end: number; token: number } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  // 核对页草稿编辑状态
  const [draftText, setDraftText] = useState("");
  const [draftTitle, setDraftTitle] = useState("");
  const [draftMat, setDraftMat] = useState("");
  const [draftReq, setDraftReq] = useState("");
  const draftInitForRef = useRef<string | null>(null);

  // 复评 / 修改稿弹窗
  const [revisionOpen, setRevisionOpen] = useState(false);
  const [revisionText, setRevisionText] = useState("");
  const [revisionNote, setRevisionNote] = useState("");
  const [revisionSubmitting, setRevisionSubmitting] = useState(false);

  // 跨版本对比
  const [compareMode, setCompareMode] = useState<"chain" | "cross">("chain");
  const [crossFrom, setCrossFrom] = useState("");
  const [crossTo, setCrossTo] = useState("");
  const [crossData, setCrossData] = useState<EssayComparison | null>(null);

  const loadDetail = useCallback(async (reviewId?: string | null) => {
    try {
      const qs = reviewId ? `?reviewId=${encodeURIComponent(reviewId)}` : "";
      const r = await api<DetailData>(`/api/essay-sessions/${encodeURIComponent(sessionId)}${qs}`);
      setData(r);
      setError(null);
      if (r.review && reviewId) setSelectedReviewId(r.review.id);
      return r;
    } catch (e) {
      setError(e instanceof Error ? e.message : "读取作文详情失败");
      return null;
    }
  }, [sessionId]);

  useEffect(() => {
    void loadDetail(selectedReviewId || searchParams.get("review"));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  const review = data?.review ?? null;

  useEffect(() => {
    if (review && review.status === "draft" && draftInitForRef.current !== review.id) {
      draftInitForRef.current = review.id;
      setDraftText(review.essayText);
      setDraftTitle(data?.session.title ?? "");
      setDraftMat(data?.session.promptMaterial ?? "");
      setDraftReq(data?.session.promptRequirements ?? "");
    }
    if (review && review.status === "ready") {
      // 复评时默认同步跨版本对比的两个选择框
      const readyList = data?.versions.filter((v) => v.status === "ready") ?? [];
      if (!crossTo || !readyList.some((v) => v.id === crossTo)) setCrossTo(review.id);
      if ((!crossFrom || !readyList.some((v) => v.id === crossFrom)) && readyList.length >= 2) {
        setCrossFrom(readyList[readyList.length - 2].id);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [review?.id, review?.status, data?.versions.length]);

  // 批改或转写进行中：轮询直到完成或失败
  const isBusy = review?.status === "transcribing" || review?.status === "reviewing";
  useEffect(() => {
    if (!isBusy || !review) return;
    const targetId = review.id;
    const timer = window.setInterval(() => {
      void loadDetail(targetId);
    }, 1800);
    return () => window.clearInterval(timer);
  }, [isBusy, review?.id, loadDetail]); // eslint-disable-line react-hooks/exhaustive-deps

  // 跨版本自由对比请求
  useEffect(() => {
    if (tab !== "compare" || compareMode !== "cross" || !crossFrom || !crossTo || !data) return;
    void api<{ comparison: EssayComparison }>(`/api/essay-sessions/${sessionId}/compare?from=${crossFrom}&to=${crossTo}`)
      .then((r) => setCrossData(r.comparison))
      .catch(() => setCrossData(null));
  }, [tab, compareMode, crossFrom, crossTo, sessionId, data]);

  const selectVersion = (id: string) => {
    setActionError(null);
    void loadDetail(id);
  };

  const startDraftGrading = async () => {
    if (!review || !draftText.trim()) { setActionError("作文正文不能为空"); return; }
    setActionBusy(true);
    setActionError(null);
    try {
      await api(`/api/essay-reviews/${review.id}/start`, {
        method: "POST",
        body: JSON.stringify({ text: draftText.trim(), title: draftTitle.trim(), promptMaterial: draftMat.trim(), promptRequirements: draftReq.trim() }),
      });
      draftInitForRef.current = null;
      await loadDetail(review.id);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "提交批改失败");
    } finally {
      setActionBusy(false);
    }
  };

  const retryReview = async () => {
    if (!review) return;
    setActionBusy(true);
    setActionError(null);
    try {
      await api(`/api/essay-reviews/${review.id}/retry`, { method: "POST" });
      await loadDetail(review.id);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "重试失败");
    } finally {
      setActionBusy(false);
    }
  };

  const toggleMistakes = async () => {
    if (!review || actionBusy) return;
    setActionBusy(true);
    setActionError(null);
    try {
      await api(`/api/essay-reviews/${review.id}/mistakes`, { method: review.inMistakes ? "DELETE" : "POST" });
      await loadDetail(review.id);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "操作失败");
    } finally {
      setActionBusy(false);
    }
  };

  const deleteSession = async () => {
    if (!data) return;
    const ok = await confirm({ title: "删除作文档案", message: `确定删除《${data.session.title}》的全部批改记录吗？`, confirmText: "删除", danger: true });
    if (!ok) return;
    try {
      await api(`/api/essay-sessions/${sessionId}`, { method: "DELETE" });
      navigate("/essays");
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "删除失败");
    }
  };

  const updateTypoActive = async (deductionIndex: number, itemIndex: number, active: boolean) => {
    if (!review) return;
    setActionError(null);
    try {
      const r = await api<{ review: EssayReview }>(`/api/essay-reviews/${review.id}/typos`, {
        method: "PUT",
        body: JSON.stringify({ toggles: [{ deductionIndex, itemIndex, active }] }),
      });
      setData((prev) => (prev ? { ...prev, review: r.review } : prev));
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "重算失败");
    }
  };

  const toggleIgnoreAnnotation = async (annId: string) => {
    if (!review) return;
    const cur = new Set(review.annotations.filter((a) => a.ignored).map((a) => a.id));
    if (cur.has(annId)) cur.delete(annId); else cur.add(annId);
    setData((prev) => prev && prev.review
      ? { ...prev, review: { ...prev.review, annotations: prev.review.annotations.map((a) => a.id === annId ? { ...a, ignored: cur.has(annId) } : a) } }
      : prev);
    try {
      await api(`/api/essay-reviews/${review.id}/typos`, {
        method: "PUT",
        body: JSON.stringify({ ignoredAnnotationIds: Array.from(cur) }),
      });
    } catch { /* 乐观更新失败也不阻塞阅读 */ }
  };

  const openGenerateDraft = async () => {
    if (!review) return;
    setActionBusy(true);
    try {
      const r = await api<{ suggestedText: string; appliedIds: string[] }>(`/api/essay-reviews/${review.id}/draft-next`, {
        method: "POST",
        body: JSON.stringify({ selectedAnnotationIds: review.annotations.filter((a) => !a.ignored).map((a) => a.id) }),
      });
      setRevisionText(r.suggestedText || review.essayText);
      setRevisionNote(
        r.appliedIds.length
          ? `已把 ${r.appliedIds.length} 处客观修改建议（错字/语法/标点/用词）合成进下方草稿。请继续手动修改立意与结构，再提交为第 ${(data?.versions.length ?? 0) + 1} 版复评。`
          : `这份草稿暂未应用替换（原稿没有可自动替换的错字/语法项）。请结合立意、内容旁批手动修改后提交复评。`,
      );
      setRevisionOpen(true);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "生成草稿失败");
    } finally {
      setActionBusy(false);
    }
  };

  const openManualRevision = () => {
    if (!review) return;
    setRevisionText(review.essayText);
    setRevisionNote(`在当前第 ${review.versionNo} 版正文基础上修改。提交后将生成第 ${(data?.versions.length ?? 0) + 1} 版，并自动与上一版逐条核对批注修改状态。`);
    setRevisionOpen(true);
  };

  const submitRevision = async () => {
    if (!revisionText.trim()) { setActionError("修改稿正文不能为空"); return; }
    setRevisionSubmitting(true);
    setActionError(null);
    try {
      const r = await api<{ reviewId: string; sessionId: string }>(`/api/essay-sessions/${sessionId}/reviews`, {
        method: "POST",
        body: JSON.stringify({ text: revisionText.trim() }),
      });
      setRevisionOpen(false);
      setSelectedReviewId(r.reviewId);
      setTab("score");
      await loadDetail(r.reviewId);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "提交复评失败");
    } finally {
      setRevisionSubmitting(false);
    }
  };

  const copyWithFeedback = async (key: string, value: string) => {
    await copyTextSafe(value);
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1500);
  };

  const jumpToAnnotationInText = (a: EssayAnnotation) => {
    if (a.placed && a.start !== null && a.end !== null) {
      setTab("annotate");
      setEnabledKinds((prev) => {
        if (prev.has(a.kind)) return prev;
        const next = new Set(prev);
        next.add(a.kind);
        return next;
      });
      setActiveAnnotationId(a.id);
      setLocateRange({ start: a.start, end: a.end, token: Date.now() });
    }
  };

  const isEnglish = review ? (data?.session.essayKind === "english_practical" || data?.session.essayKind === "english_continuation") : false;
  const annotationNumbers = useMemo(() => {
    const m = new Map<string, number>();
    (review?.annotations ?? []).forEach((a, i) => m.set(a.id, i + 1));
    return m;
  }, [review?.annotations]);

  const placedAnnotations = useMemo(
    () => (review?.annotations ?? []).filter((a) => a.placed && !a.ignored && enabledKinds.has(a.kind)).sort((a, b) => (a.start ?? 0) - (b.start ?? 0)),
    [review?.annotations, enabledKinds],
  );
  const unplacedAnnotations = useMemo(
    () => (review?.annotations ?? []).filter((a) => !a.placed && !a.ignored && enabledKinds.has(a.kind)),
    [review?.annotations, enabledKinds],
  );

  if (error && !data) {
    return (
      <div className="card" style={{ marginTop: 20 }}>
        <div className="row" style={{ gap: 8, color: "var(--danger)" }}><IconWarning />{error}</div>
        <Link to="/essays" className="btn" style={{ marginTop: 14 }}>返回作文列表</Link>
      </div>
    );
  }
  if (!data || !review) {
    return (
      <div style={{ marginTop: 20 }}>
        <div className="card row" style={{ gap: 12 }}><BloraAvatar size={28} /><span>{error || "正在读取作文批改档案…"}</span></div>
      </div>
    );
  }

  const readyVersions = data.versions.filter((v) => v.status === "ready" && v.totalScore !== null);

  return (
    <div className="essay-detail-page">
      <div className="row between" style={{ flexWrap: "wrap", gap: 10 }}>
        <button className="btn ghost" style={{ paddingLeft: 0 }} onClick={() => navigate("/essays")}>
          <IconArrowLeft width={16} height={16} />作文列表
        </button>
        <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
          {review.status === "ready" && (
            <>
              <button className={`btn${review.inMistakes ? " is-active" : ""}`} disabled={actionBusy} onClick={() => void toggleMistakes()} title="手动把这篇作文加入或移出错题本，不影响做题正确率">
                <IconBookmark width={15} height={15} />{review.inMistakes ? "已加入错题本" : "加入错题本复习"}
              </button>
              <button className="btn" disabled={actionBusy} onClick={() => void openGenerateDraft()}>
                <IconHighlight width={15} height={15} />生成修改稿
              </button>
              <button className="btn primary" onClick={openManualRevision}>
                <IconPen width={15} height={15} />提交新版本复评
              </button>
            </>
          )}
          <button className="icon-btn" title="删除作文档案" aria-label="删除作文档案" onClick={() => void deleteSession()}><IconTrash width={16} height={16} /></button>
        </div>
      </div>

      <div style={{ marginTop: 8 }}>
        <div className="row" style={{ gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <span className="pill">{data.session.subject || (isEnglish ? "英语" : "语文")}</span>
          <span className="pill">满分 {data.session.maxScore} 分</span>
          <span className="pill">{SOURCE_TYPE_LABEL[review.sourceType] ?? review.sourceType}</span>
          {review.model && <span className="small muted">模型：{review.model}</span>}
        </div>
        <h1 style={{ fontSize: 22, marginTop: 8, fontWeight: 700 }}>{data.session.title}</h1>
      </div>

      {/* 版本时间线 */}
      {data.versions.length > 0 && (
        <div className="essay-timeline card">
          {data.versions.map((v, idx) => {
            const selected = review.id === v.id;
            return (
              <div key={v.id} className="essay-timeline-item">
                {idx > 0 && <span className="essay-timeline-sep"><IconArrowRight width={14} height={14} /></span>}
                <button type="button" className={`essay-version-chip${selected ? " is-active" : ""}`} onClick={() => selectVersion(v.id)}>
                  <strong>V{v.versionNo}</strong>
                  {v.status === "ready" && v.totalScore !== null ? (
                    <span className="essay-version-score">{v.totalScore} 分</span>
                  ) : (
                    <span className="small muted">
                      {v.status === "draft" ? "待核对" : v.status === "failed" ? "失败" : "处理中"}
                    </span>
                  )}
                  {v.band && <span className="small muted">{v.band}</span>}
                  {v.delta !== null && v.delta !== 0 && (
                    <span className={`small ${v.delta > 0 ? "essay-up-text" : "essay-down-text"}`}>{v.delta > 0 ? `+${v.delta}` : v.delta}</span>
                  )}
                </button>
              </div>
            );
          })}
        </div>
      )}

      {actionError && <div className="card row small" style={{ marginTop: 12, color: "var(--danger)", gap: 8 }}><IconWarning width={16} height={16} />{actionError}</div>}

      {/* 状态 1：转写中 */}
      {review.status === "transcribing" && (
        <div className="card" style={{ marginTop: 16, textAlign: "center", padding: "36px 20px" }}>
          <BloraAvatar size={52} />
          <h3 style={{ marginTop: 14, fontSize: 16 }}>正在辨认作文原文</h3>
          <p className="small muted" style={{ marginTop: 6 }}>转写完成后会停下来等你核对文字，不会直接拿识别稿扣分。</p>
          <div style={{ maxWidth: 520, margin: "18px auto 0" }}><ParseActivity status="parsing" activity={review.activity} variant="banner" /></div>
          {review.files.length > 0 && (
            <div className="essay-photo-grid" style={{ marginTop: 20, justifyContent: "center" }}>
              {review.files.map((f) => <div key={f.fileId} className="essay-photo-thumb"><img src={f.url} alt={f.name} /></div>)}
            </div>
          )}
        </div>
      )}

      {/* 状态 2：批改中 */}
      {review.status === "reviewing" && (
        <div className="card" style={{ marginTop: 16, padding: "32px 24px" }}>
          <div className="row" style={{ gap: 14, alignItems: "center" }}>
            <BloraAvatar size={46} />
            <div>
              <h3 style={{ fontSize: 16 }}>Blora 正在按评分细则精细批改第 {review.versionNo} 版</h3>
              <p className="small muted" style={{ marginTop: 4 }}>完成后自动展示总分档位、原文圈画旁批、片段升格对照与版本对比。</p>
            </div>
          </div>
          <div style={{ marginTop: 18 }}><ParseActivity status="parsing" activity={review.activity} variant="banner" /></div>
          <div className="essay-busy-steps">
            <span>审阅立意与要点</span><span>逐句检查语法与用词</span><span>锚定圈画位置</span><span>核算分值与档位</span>
          </div>
          {review.essayText && (
            <div className="essay-preview-paper" style={{ marginTop: 20 }}>{review.essayText}</div>
          )}
        </div>
      )}

      {/* 状态 3：失败 */}
      {review.status === "failed" && (
        <div className="card" style={{ marginTop: 16 }}>
          <div className="row" style={{ gap: 10, alignItems: "center" }}>
            <IconWarning width={22} height={22} style={{ color: "var(--danger)" }} />
            <strong>本次处理未完成</strong>
          </div>
          <p className="small" style={{ marginTop: 10, color: "var(--text-2)", lineHeight: 1.6 }}>{review.error || "未知错误"}</p>
          <div className="row" style={{ gap: 8, marginTop: 16 }}>
            <button className="btn primary" disabled={actionBusy} onClick={() => void retryReview()}><IconRetry width={15} height={15} />重新尝试</button>
            {review.essayText && (
              <button className="btn" onClick={() => {
                setDraftText(review.essayText);
                setDraftTitle(data.session.title);
                setDraftMat(data.session.promptMaterial);
                setDraftReq(data.session.promptRequirements);
                draftInitForRef.current = review.id;
                void api(`/api/essay-reviews/${review.id}/start`, { method: "POST", body: JSON.stringify({ text: review.essayText }) })
                  .then(() => loadDetail(review.id));
              }}>按当前正文重新批改</button>
            )}
          </div>
        </div>
      )}

      {/* 状态 4：转写/文档原文核对（不确认不批改） */}
      {review.status === "draft" && (
        <div className="card" style={{ marginTop: 16 }}>
          <div className="row" style={{ gap: 8, alignItems: "center" }}>
            <BloraAvatar size={22} />
            <h3 style={{ fontSize: 16 }}>批改前，请先核对作文原文</h3>
          </div>
          <p className="small muted" style={{ marginTop: 6, lineHeight: 1.6 }}>
            下面文字来自转写/文档提取。请先对照原图把识别错的字改正确再点开始批改——这样错别字扣分才不会冤枉你。
          </p>
          <div className="essay-draft-grid" style={{ marginTop: 16 }}>
            <div>
              {review.files.length > 0 ? (
                <div className="stack" style={{ gap: 10 }}>
                  {review.files.map((f, i) => (
                    <div key={f.fileId}>
                      <div className="small muted" style={{ marginBottom: 4 }}>第 {i + 1} 张原图</div>
                      <a href={f.url} target="_blank" rel="noreferrer"><img src={f.url} alt={f.name} className="essay-draft-img" /></a>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="card small muted" style={{ background: "var(--field)" }}>
                  文档已提取为右侧文本，请检查段落换行与正文是否完整。
                </div>
              )}
            </div>
            <div>
              <div className="essay-form-grid">
                <div className="field"><label>标题</label><input value={draftTitle} onChange={(e) => setDraftTitle(e.target.value)} placeholder="未命名作文" /></div>
                <div className="field"><label>字数统计（实时）</label><input value={essayLengthHint(draftText, isEnglish)} readOnly /></div>
              </div>
              <div className="field" style={{ marginTop: 10 }}>
                <label>确认后的作文正文（段落之间换行）</label>
                <textarea rows={16} value={draftText} onChange={(e) => setDraftText(e.target.value)} style={{ lineHeight: 1.85, fontSize: 14.5 }} />
              </div>
            </div>
          </div>
          <details style={{ marginTop: 14 }}>
            <summary className="small" style={{ cursor: "pointer", color: "var(--text-2)" }}>查看 / 修改题目材料与写作要求</summary>
            <div className="essay-form-grid" style={{ marginTop: 10, gridTemplateColumns: "1fr" }}>
              <div className="field"><label>题目材料</label><textarea rows={3} value={draftMat} onChange={(e) => setDraftMat(e.target.value)} /></div>
              <div className="field"><label>写作要求</label><textarea rows={2} value={draftReq} onChange={(e) => setDraftReq(e.target.value)} /></div>
            </div>
          </details>
          <div className="row" style={{ justifyContent: "flex-end", marginTop: 18, gap: 10 }}>
            <button className="btn primary" disabled={actionBusy} onClick={() => void startDraftGrading()}>
              {actionBusy ? "正在启动批改…" : "确认原文无误，开始精细批改"}
            </button>
          </div>
        </div>
      )}

      {/* 状态 5：批改完成报告 */}
      {review.status === "ready" && (
        <div style={{ marginTop: 16 }}>
          <div className="essay-report-tabs">
            {([
              { key: "annotate", label: "原文圈画与旁批", Icon: IconPen },
              { key: "score", label: "评分与总评", Icon: IconDocumentText },
              { key: "polish", label: "升格对照", Icon: IconHighlight },
              { key: "compare", label: "版本对比", Icon: IconCompare },
            ] as Array<{ key: TabKey; label: string; Icon: typeof IconPen }>).map((t) => (
              <button key={t.key} type="button" className={`essay-report-tab${tab === t.key ? " is-active" : ""}`} onClick={() => setTab(t.key)}>
                <t.Icon width={16} height={16} />{t.label}
                {t.key === "annotate" && <span className="essay-tab-count">{review.annotations.filter((a) => !a.ignored).length}</span>}
              </button>
            ))}
          </div>

          {tab === "annotate" && (
            <div className="card" style={{ marginTop: 12 }}>
              <div className="essay-filter-bar">
                <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                  {Object.entries(ESSAY_KIND_META).map(([k, m]) => {
                    const on = enabledKinds.has(k);
                    return (
                      <button
                        key={k}
                        type="button"
                        className={`ea-filter-chip${on ? " is-on" : ""}`}
                        style={on ? { borderColor: m.color, color: m.color } : undefined}
                        onClick={() => setEnabledKinds((prev) => {
                          const next = new Set(prev);
                          if (next.has(k)) next.delete(k); else next.add(k);
                          return next;
                        })}
                      >
                        <span className="ea-dot" style={{ background: m.color }} />{m.short}
                      </button>
                    );
                  })}
                </div>
                <label className="row small" style={{ gap: 6, cursor: "pointer" }}>
                  <input type="checkbox" checked={showNumbers} onChange={(e) => setShowNumbers(e.target.checked)} />
                  <span>显示编号</span>
                </label>
              </div>

              <div className="essay-annotate-grid">
                <div className="essay-paper-pane">
                  {data.session.promptMaterial && (
                    <details className="essay-prompt-coll" style={{ marginBottom: 14 }}>
                      <summary className="small">查看作文题目材料与要求</summary>
                      <div className="small muted" style={{ whiteSpace: "pre-wrap", marginTop: 8, lineHeight: 1.65 }}>{data.session.promptMaterial}{data.session.promptRequirements ? `\n\n${data.session.promptRequirements}` : ""}</div>
                    </details>
                  )}
                  <EssayAnnotatedText
                    text={review.essayText}
                    annotations={review.annotations}
                    enabledKinds={enabledKinds}
                    activeAnnotationId={activeAnnotationId}
                    onActiveAnnotationChange={setActiveAnnotationId}
                    showNumbers={showNumbers}
                    locateRange={locateRange}
                  />
                </div>

                <aside className="essay-sidebar-pane">
                  <div className="row between" style={{ marginBottom: 10 }}>
                    <strong style={{ fontSize: 13.5 }}>旁批卡片（点击定位原文）</strong>
                    <span className="small muted">{placedAnnotations.length} 处圈画</span>
                  </div>
                  {placedAnnotations.length === 0 && unplacedAnnotations.length === 0 && (
                    <p className="small muted" style={{ padding: "16px 4px" }}>当前筛选条件下没有旁批。</p>
                  )}
                  <div className="stack" style={{ gap: 10 }}>
                    {placedAnnotations.map((a) => (
                      <SidebarAnnotationCard
                        key={a.id}
                        a={a}
                        num={annotationNumbers.get(a.id) ?? 1}
                        active={activeAnnotationId === a.id}
                        copied={copiedKey === `r-${a.id}`}
                        onFocus={() => {
                          setActiveAnnotationId(a.id);
                          if (a.start !== null && a.end !== null) setLocateRange({ start: a.start, end: a.end, token: Date.now() });
                        }}
                        onCopy={() => void copyWithFeedback(`r-${a.id}`, a.replacement)}
                        onIgnore={() => void toggleIgnoreAnnotation(a.id)}
                      />
                    ))}
                  </div>

                  {review.annotations.filter((a) => a.ignored).length > 0 && (
                    <details style={{ marginTop: 16 }}>
                      <summary className="small muted" style={{ cursor: "pointer" }}>查看已忽略的批注（{review.annotations.filter((a) => a.ignored).length}）</summary>
                      <div className="stack" style={{ gap: 8, marginTop: 8, opacity: 0.75 }}>
                        {review.annotations.filter((a) => a.ignored).map((a) => (
                          <div key={a.id} className="essay-ann-card" style={{ borderLeftColor: kindMeta(a.kind).color }}>
                            <div className="row between"><strong className="small">{a.title}</strong>
                              <button className="btn ghost" style={{ height: 24, fontSize: 11 }} onClick={() => void toggleIgnoreAnnotation(a.id)}>恢复此条</button>
                            </div>
                            <p className="small" style={{ marginTop: 4 }}>{a.comment}</p>
                          </div>
                        ))}
                      </div>
                    </details>
                  )}

                  {unplacedAnnotations.length > 0 && (
                    <div style={{ marginTop: 18 }}>
                      <div className="small muted" style={{ marginBottom: 8 }}>段落与全文建议（不对应单一字句，不在正文画线）</div>
                      <div className="stack" style={{ gap: 10 }}>
                        {unplacedAnnotations.map((a) => (
                          <SidebarAnnotationCard
                            key={a.id}
                            a={a}
                            num={annotationNumbers.get(a.id) ?? 1}
                            active={false}
                            unplacedBadge={a.scope === "paragraph" && a.paragraphIndex !== null ? `第 ${a.paragraphIndex + 1} 段` : "全文建议"}
                            copied={false}
                            onFocus={() => {}}
                            onCopy={() => {}}
                            onIgnore={() => void toggleIgnoreAnnotation(a.id)}
                          />
                        ))}
                      </div>
                    </div>
                  )}
                </aside>
              </div>
            </div>
          )}

          {tab === "score" && (
            <div className="stack" style={{ marginTop: 12, gap: 14 }}>
              <div className="card essay-score-hero">
                <BloraAvatar size={44} />
                <div style={{ flex: 1, minWidth: 200 }}>
                  <div className="small muted">Blora 综合评定（后端按维度与扣分严格重算）</div>
                  <div className="row" style={{ alignItems: "baseline", gap: 12, marginTop: 4, flexWrap: "wrap" }}>
                    <span className="essay-big-score">{fmtScore(review.totalScore)}</span>
                    <span className="muted" style={{ fontSize: 16 }}>/ {review.maxScore ?? data.session.maxScore} 分</span>
                    {review.band && <span className="pill essay-band-pill">{review.band}</span>}
                    {review.comparison?.delta !== null && review.comparison?.delta !== undefined && (
                      <span className={`pill ${review.comparison.delta > 0 ? "essay-up-pill" : review.comparison.delta < 0 ? "essay-down-pill" : ""}`}>
                        较上一版 {review.comparison.delta > 0 ? `+${review.comparison.delta}` : review.comparison.delta} 分
                      </span>
                    )}
                  </div>
                  <div className="small muted" style={{ marginTop: 8 }}>
                    字数/词数统计：{review.wordCount} {isEnglish ? "词" : "字"}
                    {(data.rubricInfo.targetWordCount ?? 0) > 0 ? `（参考要求不少于 ${data.rubricInfo.targetWordCount} ${isEnglish ? "词" : "字"}）` : ""}
                  </div>
                </div>
              </div>

              <div className="card">
                <h3 style={{ fontSize: 15, marginBottom: 14 }}>维度得分</h3>
                <div className="stack" style={{ gap: 14 }}>
                  {review.dimensions.map((d) => {
                    const pct = d.maxScore > 0 ? Math.min(100, Math.max(0, (d.score / d.maxScore) * 100)) : 0;
                    return (
                      <div key={d.key}>
                        <div className="row between small">
                          <strong>{d.label}</strong>
                          <span><strong>{d.score}</strong> <span className="muted">/ {d.maxScore} 分</span></span>
                        </div>
                        <div className="essay-bar-track"><div className="essay-bar-fill" style={{ width: `${pct}%` }} /></div>
                        {d.comment && <p className="small muted" style={{ marginTop: 5, lineHeight: 1.6 }}>{d.comment}</p>}
                      </div>
                    );
                  })}
                </div>
              </div>

              {(review.themeAnalysis.materialCore || review.themeAnalysis.studentAngle || review.themeAnalysis.fitLevel) && (
                <div className="card">
                  <div className="row between">
                    <h3 style={{ fontSize: 15 }}>{isEnglish ? "审题与内容核对" : "审题立意分析"}</h3>
                    {review.themeAnalysis.fitLevel && <span className="pill essay-band-pill">{review.themeAnalysis.fitLevel}</span>}
                  </div>
                  <div className="essay-kv-list small">
                    {review.themeAnalysis.materialCore && <div><strong>材料核心 / 任务</strong><p>{review.themeAnalysis.materialCore}</p></div>}
                    {review.themeAnalysis.bestAngle && <div><strong>参考立意 / 思路</strong><p>{review.themeAnalysis.bestAngle}</p></div>}
                    {review.themeAnalysis.studentAngle && <div><strong>本文立意 / 情节</strong><p>{review.themeAnalysis.studentAngle}</p></div>}
                    {review.themeAnalysis.advice && <div><strong>调整建议</strong><p>{review.themeAnalysis.advice}</p></div>}
                  </div>
                </div>
              )}

              {((review.englishChecks.requiredPoints?.length ?? 0) > 0 || (review.englishChecks.openingContinuity?.length ?? 0) > 0 || review.englishChecks.wordCountNote) && (
                <div className="card">
                  <h3 style={{ fontSize: 15, marginBottom: 10 }}>英语专项核对</h3>
                  {review.englishChecks.requiredPoints && review.englishChecks.requiredPoints.length > 0 && (
                    <div className="stack" style={{ gap: 8 }}>
                      {review.englishChecks.requiredPoints.map((p, i) => (
                        <div key={i} className="row small" style={{ gap: 8, alignItems: "flex-start" }}>
                          {p.covered ? <IconCheck width={14} height={14} style={{ color: "var(--ok)", marginTop: 2 }} /> : <IconWarning width={14} height={14} style={{ color: "var(--danger)", marginTop: 2 }} />}
                          <div><strong>{p.point}</strong>{p.note ? <span className="muted">：{p.note}</span> : null}</div>
                        </div>
                      ))}
                    </div>
                  )}
                  {review.englishChecks.openingContinuity && review.englishChecks.openingContinuity.length > 0 && (
                    <div className="stack" style={{ gap: 8, marginTop: 12 }}>
                      {review.englishChecks.openingContinuity.map((p, i) => (
                        <div key={i} className="small card" style={{ padding: "10px 12px", background: "var(--field)" }}>
                          <strong>第 {p.paragraph} 段开头衔接：</strong>{p.linked ? "衔接合理" : "衔接需加强"}
                          {p.openingSentence && <div className="muted" style={{ marginTop: 4 }}>{p.openingSentence}</div>}
                          {p.comment && <div style={{ marginTop: 4 }}>{p.comment}</div>}
                        </div>
                      ))}
                    </div>
                  )}
                  {review.englishChecks.wordCountNote && <p className="small muted" style={{ marginTop: 10 }}>{review.englishChecks.wordCountNote}</p>}
                </div>
              )}

              <div className="card">
                <h3 style={{ fontSize: 15 }}>硬性扣分明细</h3>
                {review.deductions.length === 0 ? (
                  <p className="small muted" style={{ marginTop: 8 }}>本次没有扣分项。</p>
                ) : (
                  <div className="stack" style={{ gap: 12, marginTop: 10 }}>
                    {review.deductions.map((d, di) => (
                      <div key={di} className="essay-deduction-box">
                        <div className="row between">
                          <strong style={{ fontSize: 13.5 }}>{d.label}</strong>
                          <span style={{ color: "var(--danger)", fontWeight: 650 }}>-{d.points} 分</span>
                        </div>
                        {d.detail && <p className="small muted" style={{ marginTop: 4 }}>{d.detail}</p>}
                        {d.needsConfirm && (
                          <p className="small" style={{ marginTop: 6, color: "#b45309" }}>提示：原文来自拍照/手写转写，下面个别「错字」可能是识别误认。请核对，取消勾选后系统会立即重算扣分和总分。</p>
                        )}
                        {d.typoItems && d.typoItems.length > 0 && (
                          <div className="stack" style={{ gap: 6, marginTop: 8 }}>
                            {d.typoItems.map((t, ti) => (
                              <label key={ti} className="row small" style={{ gap: 8, alignItems: "center", cursor: "pointer" }}>
                                <input
                                  type="checkbox"
                                  checked={t.active !== false}
                                  onChange={(e) => void updateTypoActive(di, ti, e.target.checked)}
                                />
                                <span style={{ fontWeight: 600 }}>{t.wrong}</span>
                                <IconArrowRight width={13} height={13} className="muted" />
                                <span>{t.right || "正确写法"}</span>
                                {t.count > 1 && <span className="muted">（出现 {t.count} 次，不重复扣分）</span>}
                                <span className="muted" style={{ marginLeft: "auto" }}>{t.active !== false ? "计入扣分" : "已剔除"}</span>
                              </label>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {review.topSuggestions.length > 0 && (
                <div className="card">
                  <h3 style={{ fontSize: 15 }}>最优先做的改进</h3>
                  <ol style={{ paddingLeft: 20, marginTop: 10, lineHeight: 1.8, fontSize: 13.5 }}>
                    {review.topSuggestions.map((s, i) => <li key={i} style={{ marginBottom: 4 }}>{s}</li>)}
                  </ol>
                </div>
              )}

              <div className="card">
                <h3 style={{ fontSize: 15, marginBottom: 8 }}>全文总评</h3>
                <p style={{ fontSize: 14, lineHeight: 1.85, whiteSpace: "pre-wrap" }}>{review.summary || "本次模型未单独给出总评。"}</p>
              </div>
            </div>
          )}

          {tab === "polish" && (
            <div className="stack" style={{ marginTop: 12, gap: 14 }}>
              <div className="card small muted" style={{ padding: "12px 16px" }}>
                Blora 只挑选最值得打磨的片段做对照示范，讲解修改手法，不整篇代写范文——保证文章还是你自己的。
              </div>
              {review.polishExamples.length === 0 ? (
                <div className="card muted" style={{ padding: 28, textAlign: "center" }}>本次没有生成片段升格对照。</div>
              ) : review.polishExamples.map((p, i) => (
                <div key={i} className="card essay-polish-card">
                  <div className="row between" style={{ marginBottom: 10 }}>
                    <span className="pill">片段 {i + 1}</span>
                    <div className="row" style={{ gap: 6 }}>
                      {p.placed && (
                        <button
                          className="btn ghost"
                          style={{ height: 28, fontSize: 12 }}
                          onClick={() => {
                            if (p.start !== null && p.end !== null) {
                              setTab("annotate");
                              setActiveAnnotationId(null);
                              setLocateRange({ start: p.start, end: p.end, token: Date.now() });
                            }
                          }}
                        >定位原文</button>
                      )}
                      <button className="btn ghost" style={{ height: 28, fontSize: 12 }} onClick={() => void copyWithFeedback(`pol-${i}`, p.revised)}>
                        {copiedKey === `pol-${i}` ? <><IconCheck width={13} height={13} />已复制</> : <><IconCopy width={13} height={13} />复制升格句</>}
                      </button>
                    </div>
                  </div>
                  <div className="essay-polish-before">
                    <div className="small muted" style={{ marginBottom: 4 }}>原句</div>
                    <p style={{ lineHeight: 1.75 }}>{p.quote}</p>
                  </div>
                  <div className="essay-polish-after">
                    <div className="small" style={{ marginBottom: 4, fontWeight: 600 }}>升格参考</div>
                    <p style={{ lineHeight: 1.75 }}>{p.revised}</p>
                  </div>
                  {p.reason && <p className="small" style={{ marginTop: 10, lineHeight: 1.7, color: "var(--text-2)" }}><strong>修改思路：</strong>{p.reason}</p>}
                </div>
              ))}
            </div>
          )}

          {tab === "compare" && (
            <div className="stack" style={{ marginTop: 12, gap: 14 }}>
              {readyVersions.length < 2 ? (
                <div className="card" style={{ textAlign: "center", padding: "34px 20px" }}>
                  <IconCompare width={28} height={28} style={{ color: "var(--accent)" }} />
                  <h3 style={{ marginTop: 10, fontSize: 15 }}>完成一次修改复评后即可对比</h3>
                  <p className="small muted" style={{ marginTop: 6 }}>点击右上角「提交新版本复评」，系统会对比分数涨跌，并逐条核对上一版每条批注是否改到位。</p>
                  <button className="btn primary" style={{ marginTop: 16 }} onClick={openManualRevision}><IconPen width={15} height={15} />提交新版本复评</button>
                </div>
              ) : (
                <>
                  <div className="row" style={{ gap: 8, flexWrap: "wrap", marginTop: 2 }}>
                    <button className={`btn ghost${compareMode === "chain" ? " primary" : ""}`} onClick={() => setCompareMode("chain")}>直接上一版对比（含批注核对）</button>
                    <button className={`btn ghost${compareMode === "cross" ? " primary" : ""}`} onClick={() => setCompareMode("cross")}>任选两版对比分数维度</button>
                  </div>

                  {compareMode === "chain" && !review.comparison ? (
                    <div className="card" style={{ padding: 24, textAlign: "center" }}>
                      <p className="small muted">当前选中的第 {review.versionNo} 版是最早的版本（没有上一版可对比）。</p>
                      <div className="row" style={{ justifyContent: "center", marginTop: 12, gap: 8 }}>
                        {readyVersions.filter((v) => v.id !== review.id).slice(-2).map((v) => (
                          <button key={v.id} className="btn" onClick={() => selectVersion(v.id)}>查看第 {v.versionNo} 版报告</button>
                        ))}
                      </div>
                    </div>
                  ) : (
                    (() => {
                      const comp: EssayComparison | null = compareMode === "cross" ? crossData : review.comparison;
                      if (!comp) return <div className="card muted" style={{ padding: 20 }}>正在计算版本对比…</div>;
                      return (
                        <>
                          <div className="card">
                            <div className="row between" style={{ flexWrap: "wrap", gap: 10 }}>
                              <div className="row" style={{ alignItems: "center", gap: 10, fontSize: 18, flexWrap: "wrap" }}>
                                <span>{comp.prevScore !== null ? `${comp.prevScore} 分` : "—"}</span>
                                <IconArrowRight width={18} height={18} />
                                <strong>{comp.currentScore} 分</strong>
                                {comp.delta !== null && (
                                  <span className={`pill ${comp.delta > 0 ? "essay-up-pill" : comp.delta < 0 ? "essay-down-pill" : ""}`}>
                                    {comp.delta > 0 ? `提升 ${comp.delta}` : comp.delta < 0 ? `变化 ${comp.delta}` : "持平"} 分
                                  </span>
                                )}
                              </div>
                              {compareMode === "cross" && (
                                <div className="row" style={{ gap: 8, alignItems: "center" }}>
                                  <select value={crossFrom} onChange={(e) => setCrossFrom(e.target.value)} className="essay-compare-select">
                                    {readyVersions.map((v) => <option key={v.id} value={v.id}>基线 V{v.versionNo}</option>)}
                                  </select>
                                  <select value={crossTo} onChange={(e) => setCrossTo(e.target.value)} className="essay-compare-select">
                                    {readyVersions.map((v) => <option key={v.id} value={v.id}>目标 V{v.versionNo}</option>)}
                                  </select>
                                </div>
                              )}
                            </div>
                            {comp.summary && <p className="small" style={{ marginTop: 12, lineHeight: 1.75, color: "var(--text-2)" }}>{comp.summary}</p>}
                          </div>

                          <div className="card">
                            <h3 style={{ fontSize: 15, marginBottom: 12 }}>维度涨跌</h3>
                            <div className="stack" style={{ gap: 10 }}>
                              {comp.dimensionChanges.map((d) => (
                                <div key={d.key} className="row between small" style={{ padding: "8px 0", borderBottom: "1px solid var(--line)" }}>
                                  <strong>{d.label}</strong>
                                  <div className="row" style={{ gap: 10, alignItems: "center" }}>
                                    <span className="muted">{fmtScore(d.prevScore)} 到 <strong style={{ color: "var(--text)" }}>{d.currentScore}</strong>（满分 {d.maxScore}）</span>
                                    {d.delta !== null && <span className={`pill ${d.delta > 0 ? "essay-up-pill" : d.delta < 0 ? "essay-down-pill" : ""}`}>{d.delta > 0 ? `+${d.delta}` : d.delta}</span>}
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>

                          {!comp.crossVersion && comp.prevAnnotationStatus.length > 0 && (
                            <div className="card">
                              <div className="row between" style={{ flexWrap: "wrap", gap: 8, marginBottom: 14 }}>
                                <h3 style={{ fontSize: 15 }}>上一版批注逐条核对</h3>
                                <div className="small muted">
                                  已改到位 {comp.annotationStats.resolved} · 部分 {comp.annotationStats.partial} · 仍存在 {comp.annotationStats.persisting} · 本版批注 {comp.annotationStats.currentTotal ?? comp.annotationStats.newCount}
                                </div>
                              </div>
                              {([
                                { key: "resolved", label: "已改到位", icon: <IconSuccessCircle width={16} height={16} style={{ color: "var(--ok)" }} />, items: comp.prevAnnotationStatus.filter((x) => x.status === "resolved") },
                                { key: "partial", label: "部分改到位", icon: <IconHighlight width={15} height={15} style={{ color: "#b45309" }} />, items: comp.prevAnnotationStatus.filter((x) => x.status === "partial") },
                                { key: "persisting", label: "仍需注意", icon: <IconWarning width={15} height={15} style={{ color: "var(--danger)" }} />, items: comp.prevAnnotationStatus.filter((x) => x.status === "persisting") },
                              ] as const).map((group) => (
                                group.items.length > 0 ? (
                                  <div key={group.key} style={{ marginBottom: 16 }}>
                                    <div className="row" style={{ gap: 6, marginBottom: 8 }}>{group.icon}<strong style={{ fontSize: 13.5 }}>{group.label}（{group.items.length}）</strong></div>
                                    <div className="stack" style={{ gap: 8 }}>
                                      {group.items.map((it) => (
                                        <div key={it.annotationId} className="essay-prev-check-item">
                                          <div className="row between" style={{ gap: 8, flexWrap: "wrap" }}>
                                            <strong style={{ fontSize: 13 }}>#{it.index} {it.title} <span className="muted" style={{ fontWeight: 400 }}>（{kindMeta(it.kind).short}）</span></strong>
                                            {it.currentStart !== null && (
                                              <span className="small muted">本版仍含原句片段</span>
                                            )}
                                          </div>
                                          {it.quote && <p className="small muted" style={{ marginTop: 4 }}>原批位置：「{it.quote}」</p>}
                                          {it.comment && <p className="small" style={{ marginTop: 4, color: "var(--text-2)" }}>原建议：{it.comment}</p>}
                                          {it.note && <p className="small" style={{ marginTop: 6, fontWeight: 500 }}>复评核对：{it.note}</p>}
                                        </div>
                                      ))}
                                    </div>
                                  </div>
                                ) : null
                              ))}
                            </div>
                          )}
                        </>
                      );
                    })()
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* 修改稿编辑与提交复评弹窗 */}
      {revisionOpen && (
        <div className="essay-modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget && !revisionSubmitting) setRevisionOpen(false); }}>
          <div className="essay-modal glass" role="dialog" aria-label="修改后提交复评">
            <div className="row between" style={{ marginBottom: 12 }}>
              <h2 style={{ fontSize: 17 }}>修改作文并提交复评</h2>
              <button className="icon-btn" onClick={() => setRevisionOpen(false)} aria-label="关闭弹窗"><IconClose /></button>
            </div>
            {revisionNote && <p className="small muted" style={{ lineHeight: 1.65, marginBottom: 10 }}>{revisionNote}</p>}
            <textarea
              rows={18}
              value={revisionText}
              onChange={(e) => setRevisionText(e.target.value)}
              className="essay-revision-textarea"
            />
            <div className="row between" style={{ marginTop: 12, flexWrap: "wrap", gap: 10 }}>
              <span className="small muted">新稿长度：{essayLengthHint(revisionText, isEnglish)}</span>
              <div className="row" style={{ gap: 8 }}>
                <button className="btn" disabled={revisionSubmitting} onClick={() => setRevisionOpen(false)}>取消</button>
                <button className="btn primary" disabled={revisionSubmitting} onClick={() => void submitRevision()}>
                  {revisionSubmitting ? "正在提交…" : "提交为新版本并批改对比"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function SidebarAnnotationCard({
  a,
  num,
  active,
  copied,
  unplacedBadge,
  onFocus,
  onCopy,
  onIgnore,
}: {
  a: EssayAnnotation;
  num: number;
  active: boolean;
  copied: boolean;
  unplacedBadge?: string;
  onFocus: () => void;
  onCopy: () => void;
  onIgnore: () => void;
}) {
  const m = kindMeta(a.kind);
  return (
    <div
      className={`essay-ann-card${active ? " is-active" : ""}`}
      style={{ borderLeftColor: m.color }}
      onClick={onFocus}
    >
      <div className="row between" style={{ gap: 8 }}>
        <div className="row" style={{ gap: 6, alignItems: "center" }}>
          <span className="ea-num" style={{ background: m.color }}>{num}</span>
          <strong style={{ fontSize: 13 }}>{a.title || m.label}</strong>
        </div>
        <span className="small muted">{unplacedBadge ?? m.short}</span>
      </div>
      {a.quote && <p className="ea-quote" style={{ borderLeftColor: m.color }}>{a.quote}</p>}
      <p className="small" style={{ lineHeight: 1.65, marginTop: 6, color: "var(--text)" }}>{a.comment}</p>
      {a.replacement && (
        <div className="ea-repl-box small">
          <div>
            <div className="muted" style={{ fontSize: 11, marginBottom: 2 }}>建议改法</div>
            <strong>{a.replacement}</strong>
          </div>
          <button className="btn ghost" style={{ height: 26, fontSize: 11.5, flex: "none" }} onClick={(e) => { e.stopPropagation(); onCopy(); }}>
            {copied ? <><IconCheck width={12} height={12} />已复制</> : <><IconCopy width={12} height={12} />复制</>}
          </button>
        </div>
      )}
      <div className="row" style={{ justifyContent: "flex-end", marginTop: 6 }}>
        <button
          className="btn ghost"
          style={{ height: 24, fontSize: 11, padding: "0 6px", color: "var(--text-3)" }}
          onClick={(e) => { e.stopPropagation(); onIgnore(); }}
        >
          忽略此条
        </button>
      </div>
    </div>
  );
}
