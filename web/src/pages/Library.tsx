import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, formatTime } from "../api";
import { PendingQuestionCard, type QuestionPrompt } from "../components/PendingQuestion";
import { GlassSelect, useConfirm } from "../components/ui";
import { BloraPanel } from "../components/BloraPanel";
import { BloraAvatar } from "../components/BloraAvatar";
import { BloraPageLoader } from "../components/BloraLoader";
import { ParseActivity } from "../components/ParseActivity";
import { IconAdd, IconPlay, IconTrash, IconUpload } from "../icons";
import { ImportBatchPanel, type ImportBatchSummary } from "../components/ImportBatchPanel";
import { CaptureReview, PhotoCaptureLauncher, type CaptureSummary } from "../components/CaptureReview";
import { BloraNarrowSheet } from "../components/BloraSheet";
import { useIsNarrow } from "../layout";
import { buildDirectGroups, collectDroppedFiles, isClientNoise, type UploadCandidate, type UploadMode, type UploadedBrief } from "../upload-helpers";

interface PaperItem {
  id: string;
  title: string;
  subject: string | null;
  status: string;
  sourceName: string | null;
  sourceMime: string | null;
  pageCount: number | null;
  parseStatus: string;
  parseError: string | null;
  parseActivity?: string | null;
  parseReport?: { warnings: string[] } | null;
  questionCount: number;
  attemptsCount?: number;
  lastAccuracy?: number | null;
  unmasteredMistakes?: number;
  activeAttempt?: { id: string; answered: number; questionCount: number; startedAt: string } | null;
  pendingQuestion: QuestionPrompt | null;
  createdAt: string;
  updatedAt: string;
}

type TabKey = "all" | "parsing" | "failed";

function tabOf(p: PaperItem): Exclude<TabKey, "all"> | null {
  if (p.parseStatus === "uploaded" || p.parseStatus === "extracting" || p.parseStatus === "parsing") return "parsing";
  if (p.parseStatus === "failed") return "failed";
  return null;
}

const UPLOAD_MODE_OPTIONS: Array<{ value: UploadMode; label: string; hint: string }> = [
  { value: "auto", label: "自动导入（推荐）", hint: "自动分组并直接解析。" },
  { value: "smart", label: "先确认分组再解析", hint: "预览分组结果，确认后再解析。" },
  { value: "merge", label: "全部合并成一份试卷", hint: "适合题目卷和答案卷分开成两个文件的情况。" },
  { value: "separate", label: "每个文件各建一份", hint: "每个文件单独解析为一套试卷。" },
];

export function LibraryPage() {
  const [papers, setPapers] = useState<PaperItem[]>([]);
  const [tab, setTab] = useState<TabKey>("all");
  const [subject, setSubject] = useState<string>("all");
  const [keyword, setKeyword] = useState("");
  const [uploadMode, setUploadMode] = useState<UploadMode>("auto");
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{ done: number; total: number } | null>(null);
  const [initialLoading, setInitialLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [bloraOpen, setBloraOpen] = useState(false);
  const narrow = useIsNarrow();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [activeBatchId, setActiveBatchId] = useState<string | null>(() => {
    try { return sessionStorage.getItem("detexam.activeImportBatch") || null; } catch { return null; }
  });
  const [recentBatches, setRecentBatches] = useState<ImportBatchSummary[]>([]);
  const [activeCaptureId, setActiveCaptureId] = useState<string | null>(null);
  const [openLibraryCaptures, setOpenLibraryCaptures] = useState<CaptureSummary[]>([]);
  const loadLibraryCaptures = useCallback(async () => {
    try {
      const r = await api<{ captures: CaptureSummary[] }>("/api/photo-captures?mode=library");
      setOpenLibraryCaptures((r.captures || []).filter((c) => c.status !== "committed"));
    } catch { /* ignore */ }
  }, []);
  const hasActiveLibraryCapture = openLibraryCaptures.some((c) => c.status === "queued" || c.status === "recognizing");
  useEffect(() => {
    void loadLibraryCaptures();
    if (!hasActiveLibraryCapture) return;
    const t = window.setInterval(() => { void loadLibraryCaptures(); }, 6000);
    return () => window.clearInterval(t);
  }, [loadLibraryCaptures]);
  const inputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const confirm = useConfirm();

  const load = useCallback(async () => {
    try {
      const r = await api<{ papers: PaperItem[] }>("/api/papers");
      setPapers(r.papers);
      setError(null);
      setInitialLoading(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载失败");
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (!papers.some((p) => ["parsing", "extracting", "uploaded"].includes(p.parseStatus))) return;
    const t = setInterval(load, 2000);
    return () => clearInterval(t);
  }, [papers, load]);

  const loadBatches = useCallback(async () => {
    try {
      const r = await api<{ batches: ImportBatchSummary[] }>("/api/import-batches?limit=6");
      setRecentBatches(r.batches || []);
    } catch {
      // non-blocking for the library page
    }
  }, []);

  useEffect(() => {
    void loadBatches();
  }, [loadBatches]);

  useEffect(() => {
    try {
      if (activeBatchId) sessionStorage.setItem("detexam.activeImportBatch", activeBatchId);
      else sessionStorage.removeItem("detexam.activeImportBatch");
    } catch { /* ignore */ }
  }, [activeBatchId]);

  useEffect(() => {
    const hasActive = recentBatches.some((b) => ["assessing", "importing"].includes(b.status) || b.activeJobs > 0);
    if (!hasActive) return;
    const t = setInterval(() => { void loadBatches(); }, 3000);
    return () => clearInterval(t);
  }, [recentBatches, loadBatches]);

  async function handleCandidates(rawCandidates: UploadCandidate[]) {
    if (uploading) return;
    const list = rawCandidates.filter((c) => !isClientNoise(c.relPath));
    if (list.length === 0) return;
    setUploading(true);
    setUploadProgress({ done: 0, total: list.length });
    setError(null);
    setNotice(null);
    setDragOver(false);

    let batchId: string | null = null;
    const uploaded: UploadedBrief[] = [];
    const uploadErrors: string[] = [];
    const uploadWarnings: string[] = [];
    try {
      const created = await api<{ batch: { id: string } }>("/api/import-batches", {
        method: "POST",
        body: JSON.stringify({ mode: uploadMode === "auto" ? "auto" : "preview" }),
      });
      batchId = created.batch.id;

      let cursor = 0;
      let done = 0;
      const worker = async () => {
        while (cursor < list.length) {
          const item = list[cursor++];
          try {
            const form = new FormData();
            form.append("files", item.file, item.file.name);
            const r = await api<{ files: UploadedBrief[]; errors: string[]; warnings?: string[] }>(
              `/api/import-batches/${batchId}/files?relPath=${encodeURIComponent(item.relPath)}`,
              { method: "POST", body: form, headers: {} },
            );
            uploaded.push(...(r.files || []));
            if (r.errors?.length) uploadErrors.push(...r.errors);
            if (r.warnings?.length) uploadWarnings.push(...r.warnings);
          } catch (err) {
            uploadErrors.push(`${item.file.name}：${err instanceof Error ? err.message : "上传失败"}`);
          } finally {
            done += 1;
            setUploadProgress({ done, total: list.length });
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(3, list.length) }, () => worker()));

      const usable = uploaded.filter((f) => f.status === "ready" && !f.excluded);
      if (usable.length === 0) {
        await api(`/api/import-batches/${batchId}`, { method: "DELETE" }).catch(() => {});
        batchId = null;
        const reasons = uploadErrors.length > 0 ? uploadErrors.slice(0, 4).join("；") : "所有文件均为不支持格式或与本次上传内容重复";
        setError(`没有可导入的文件。${reasons}`);
        return;
      }

      if (uploadMode === "merge" || uploadMode === "separate") {
        const groups = buildDirectGroups(uploadMode, uploaded);
        const r = await api<{ confirmedGroupIds: string[]; errors: Array<{ title: string; error: string }> }>(
          `/api/import-batches/${batchId}/confirm`,
          { method: "POST", body: JSON.stringify({ groups, mode: "all" }) },
        );
        setActiveBatchId(batchId);
        setUploadOpen(false);
        if (r.confirmedGroupIds.length === 0) {
          setError(r.errors?.[0]?.error || "没有成功提交解析的分组");
        } else {
          setNotice(`已开始解析 ${r.confirmedGroupIds.length} 份试卷。`);
        }
      } else {
        setActiveBatchId(batchId);
        setUploadOpen(false);
        await api(`/api/import-batches/${batchId}/assess`, { method: "POST" });
        setNotice(uploadMode === "auto"
          ? "文件已上传，正在自动分组并解析。"
          : "文件已上传，请在上方批次卡片中确认分组。");
      }

      if (uploadErrors.length > 0) {
        setError(`${uploadErrors.length} 个文件上传异常：${uploadErrors.slice(0, 3).join("；")}`);
      } else if (uploadWarnings.length > 0) {
        setNotice((prev) =>
          prev
            ? `${prev}（另自动跳过 ${uploadWarnings.length} 个重复或不支持文件）`
            : `文件已导入，自动跳过 ${uploadWarnings.length} 个重复或不支持文件`,
        );
      }
      await Promise.all([load(), loadBatches()]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "上传失败");
      if (batchId) setActiveBatchId(batchId);
    } finally {
      setUploading(false);
      setUploadProgress(null);
      if (inputRef.current) inputRef.current.value = "";
      if (folderInputRef.current) folderInputRef.current.value = "";
    }
  }

  function onFilesPicked(fileList: FileList | null) {
    if (!fileList) return;
    const list = Array.from(fileList).map((file) => ({
      file,
      relPath: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
    }));
    void handleCandidates(list);
  }

  async function createBlank() {
    setCreating(true);
    try {
      const r = await api<{ paper: { id: string } }>("/api/papers", {
        method: "POST",
        body: JSON.stringify({ title: "新建空白试卷" }),
      });
      navigate(`/library/${r.paper.id}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "创建失败");
    } finally {
      setCreating(false);
    }
  }

  async function retry(id: string) {
    try {
      await api(`/api/papers/${id}/parse`, { method: "POST" });
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "重试失败");
    }
  }

  async function remove(id: string) {
    if (!(await confirm({ title: "删除试卷", message: "确定删除这份试卷及全部题目吗？删除后无法恢复。", confirmText: "删除", danger: true }))) return;
    await api(`/api/papers/${id}`, { method: "DELETE" });
    load();
  }

  function startPractice(p: PaperItem) {
    if (p.activeAttempt) navigate(`/practice?attempt=${p.activeAttempt.id}`);
    else navigate(`/practice?paper=${encodeURIComponent(p.id)}`);
  }

  const counts = useMemo(() => {
    const c = { all: papers.length, parsing: 0, failed: 0 };
    for (const p of papers) {
      const t = tabOf(p);
      if (t) c[t] += 1;
    }
    return c;
  }, [papers]);

  useEffect(() => {
    if (tab === "parsing" && counts.parsing === 0) setTab("all");
    if (tab === "failed" && counts.failed === 0) setTab("all");
  }, [tab, counts.parsing, counts.failed]);

  const subjects = useMemo(() => {
    const set = new Set<string>();
    for (const p of papers) if (p.subject) set.add(p.subject);
    return Array.from(set).sort();
  }, [papers]);

  const visible = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    return papers.filter((p) => {
      const t = tabOf(p);
      if (tab !== "all" && t !== tab) return false;
      if (subject !== "all" && p.subject !== subject) return false;
      if (kw && !`${p.title} ${p.subject ?? ""} ${p.sourceName ?? ""}`.toLowerCase().includes(kw)) return false;
      return true;
    });
  }, [papers, tab, subject, keyword]);

  const uploadModeMeta = UPLOAD_MODE_OPTIONS.find((o) => o.value === uploadMode) ?? UPLOAD_MODE_OPTIONS[0];

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">试卷库</div>
          <h1>试卷库</h1>
        </div>
        <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
          <button className={`btn ${bloraOpen ? "primary" : ""}`} onClick={() => setBloraOpen((o) => !o)}>
            <BloraAvatar size={18} />{bloraOpen ? "收起 Blora" : "问 Blora"}
          </button>
          <button className="btn" disabled={creating} onClick={createBlank}>
            <IconAdd width={15} height={15} />手动新建
          </button>
          <button className="btn primary" onClick={() => setUploadOpen((o) => !o)}>
            <IconUpload width={15} height={15} />{uploadOpen ? "收起上传" : "上传试卷"}
          </button>
        </div>
      </div>

      <div className={`lib-shell${bloraOpen && !narrow ? " with-blora" : ""}`}>
        <div className="lib-main">
          {error && <div className="notice err" style={{ marginBottom: 12 }}>{error}</div>}
          {notice && <div className="notice" style={{ marginBottom: 12 }}>{notice}</div>}

          {(uploadOpen || papers.length === 0) && (
            <div className="card" style={{ marginBottom: 16 }}>
              <div
                className={`import-dropzone${dragOver ? " drag-over" : ""}`}
                onClick={() => !uploading && inputRef.current?.click()}
                onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  if (uploading) return;
                  setDragOver(false);
                  void collectDroppedFiles(e.dataTransfer)
                    .then((list) => handleCandidates(list))
                    .catch((err) => setError(err instanceof Error ? err.message : "读取拖拽文件失败"));
                }}
              >
                <div className="row" style={{ justifyContent: "center", gap: 8, color: "var(--accent)" }}>
                  <IconUpload width={22} height={22} />
                  <strong>{uploading && uploadProgress ? `正在上传 ${uploadProgress.done}/${uploadProgress.total}…` : "把试卷拖到这里，或点击选择文件"}</strong>
                </div>
                <div className="small muted" style={{ marginTop: 6 }}>
                  支持 PDF、Word、图片、ZIP 压缩包，题目卷和答案卷可一起拖入
                </div>
                <div className="row" style={{ justifyContent: "center", gap: 8, marginTop: 12, flexWrap: "wrap" }} onClick={(e) => e.stopPropagation()}>
                  <button className="btn primary" disabled={uploading} onClick={() => inputRef.current?.click()}>选择文件</button>
                  <PhotoCaptureLauncher
                    mode="library"
                    label="拍照导入作业试卷"
                    cameraLabel="拍照导入"
                    className="btn"
                    onCaptureCreated={(id) => { setActiveCaptureId(id); void loadLibraryCaptures(); }}
                    onError={(m) => setError(m)}
                  />
                  <button className="btn ghost" disabled={uploading} onClick={() => folderInputRef.current?.click()}>选择文件夹</button>
                </div>
                {uploading && uploadProgress && (
                  <div className="import-upload-progress">
                    <div
                      style={{
                        width: `${Math.round((uploadProgress.done / Math.max(1, uploadProgress.total)) * 100)}%`,
                        height: "100%",
                        background: "var(--accent)",
                        transition: "width .2s ease",
                      }}
                    />
                  </div>
                )}
              </div>
              <details className="lib-advanced-upload" style={{ marginTop: 10 }}>
                <summary className="small muted">高级选项：{uploadModeMeta.label}</summary>
                <div style={{ marginTop: 10 }}>
                  <GlassSelect
                    value={uploadMode}
                    options={UPLOAD_MODE_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
                    onChange={(v) => setUploadMode(v as UploadMode)}
                    ariaLabel="导入方式"
                    style={{ height: 36, width: "100%", maxWidth: 280 }}
                  />
                  <p className="small muted" style={{ marginTop: 6 }}>{uploadModeMeta.hint}</p>
                </div>
              </details>
            </div>
          )}
          <input
            ref={inputRef}
            type="file"
            multiple
            accept=".pdf,.docx,.md,.markdown,.txt,.csv,.json,.png,.jpg,.jpeg,.webp,.gif,.bmp,.zip"
            style={{ display: "none" }}
            onChange={(e) => onFilesPicked(e.target.files)}
          />
          <input
            ref={folderInputRef}
            type="file"
            multiple
            style={{ display: "none" }}
            {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
            onChange={(e) => onFilesPicked(e.target.files)}
          />

          {openLibraryCaptures.length > 0 && (
            <div className="row" style={{ gap: 6, flexWrap: "wrap", marginBottom: 14, alignItems: "center" }}>
              <span className="small muted">待核对的拍照试卷：</span>
              {openLibraryCaptures.slice(0, 6).map((c) => {
                const stLabel = c.status === "queued" || c.status === "recognizing" ? "识别中…" : c.status === "review" ? `去核对 (${c.stats.itemCount})` : "重试识别";
                return (
                  <button key={c.id} type="button" className={`pick-chip ${c.status === "review" ? "on" : ""}`} onClick={() => setActiveCaptureId(c.id)}>
                    {c.title || "拍照试卷"} · {stLabel}
                  </button>
                );
              })}
            </div>
          )}
          {activeCaptureId && (
            <CaptureReview
              captureId={activeCaptureId}
              onClose={() => { setActiveCaptureId(null); void load(); void loadLibraryCaptures(); }}
              onCommitted={() => { void load(); }}
            />
          )}

          {activeBatchId && (
            <div style={{ marginBottom: 16 }}>
              <ImportBatchPanel
                key={activeBatchId}
                batchId={activeBatchId}
                onClose={() => { setActiveBatchId(null); void loadBatches(); }}
                onPapersChanged={load}
              />
            </div>
          )}

          {!activeBatchId && recentBatches.some((b) => ["assessing", "importing"].includes(b.status) || b.activeJobs > 0 || b.pendingCount > 0 || b.status === "partial") && (
            <div className="row" style={{ gap: 6, flexWrap: "wrap", marginBottom: 14, alignItems: "center" }}>
              <span className="small muted">进行中的导入：</span>
              {recentBatches.filter((b) => ["assessing", "importing"].includes(b.status) || b.activeJobs > 0 || b.pendingCount > 0 || b.status === "partial").slice(0, 3).map((b) => {
                const label =
                  b.status === "assessing" ? "分组中…" :
                  b.activeJobs > 0 ? `解析中（剩 ${b.activeJobs}）` :
                  b.pendingCount > 0 || b.unassignedCount > 0 ? `待确认 ${b.pendingCount} 组` : "查看";
                return (
                  <button key={b.id} className="btn ghost small-btn" onClick={() => setActiveBatchId(b.id)}>{label}</button>
                );
              })}
            </div>
          )}

          {papers.length > 0 && (
            <div className="lib-toolbar">
              <input
                className="lib-search"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder="搜索试卷…"
              />
              {subjects.length > 0 && (
                <GlassSelect
                  value={subject}
                  options={[{ value: "all", label: "全部科目" }, ...subjects.map((s) => ({ value: s, label: s }))]}
                  onChange={setSubject}
                  ariaLabel="科目筛选"
                  style={{ height: 36, minWidth: 120 }}
                />
              )}
              {(counts.parsing > 0 || counts.failed > 0) && (
                <div className="segment" style={{ marginLeft: "auto" }}>
                  <button className={tab === "all" ? "on" : ""} onClick={() => setTab("all")}>全部</button>
                  {counts.parsing > 0 && (
                    <button className={tab === "parsing" ? "on" : ""} onClick={() => setTab("parsing")}>解析中 {counts.parsing}</button>
                  )}
                  {counts.failed > 0 && (
                    <button className={tab === "failed" ? "on" : ""} onClick={() => setTab("failed")}>失败 {counts.failed}</button>
                  )}
                </div>
              )}
            </div>
          )}

          {initialLoading && papers.length === 0 ? (
            <BloraPageLoader text="正在加载…" />
          ) : papers.length === 0 ? (
            <div className="card" style={{ textAlign: "center", padding: "36px 24px" }}>
              <h3>还没有试卷</h3>
              <p className="small muted" style={{ marginTop: 6 }}>拖入试卷文件，解析完成后即可开始做题。</p>
            </div>
          ) : visible.length === 0 ? (
            <div className="card" style={{ textAlign: "center", padding: "30px 24px" }}>
              <p className="muted">当前筛选条件下没有试卷。</p>
              <button className="btn" style={{ marginTop: 10 }} onClick={() => { setTab("all"); setSubject("all"); setKeyword(""); }}>清除筛选</button>
            </div>
          ) : (
            <div className="lib-grid">
              {visible.map((p) => {
                const t = tabOf(p);
                return (
                  <div key={p.id} className="card lib-card">
                    <div>
                      <div className="lib-card-title" onClick={() => navigate(`/library/${p.id}`)}>{p.title}</div>
                      <div className="lib-card-meta">
                        {p.subject || "未分科"} · {p.questionCount} 题{p.pageCount ? ` · ${p.pageCount} 页` : ""} · {formatTime(p.updatedAt)}
                      </div>
                      {(t || p.pendingQuestion) && (
                        <div className="row" style={{ gap: 6, marginTop: 8, flexWrap: "wrap" }}>
                          {t === "parsing" && <span className="pill warn">解析中</span>}
                          {t === "failed" && <span className="pill err">解析失败</span>}
                          {p.pendingQuestion && <span className="pill warn">Blora 有提问</span>}
                        </div>
                      )}
                    </div>
                    {(p.attemptsCount ?? 0) > 0 && (
                      <div className="lib-card-stats">
                        <span className="small muted">
                          做过 {p.attemptsCount} 次
                          {p.lastAccuracy != null && ` · 最近正确率 ${p.lastAccuracy}%`}
                        </span>
                      </div>
                    )}
                    {p.parseError && t === "failed" && <div className="small" style={{ color: "var(--danger)" }}>{p.parseError.slice(0, 120)}</div>}
                    {p.pendingQuestion && <PendingQuestionCard className="pending-inline" key={p.pendingQuestion.id} paperId={p.id} question={p.pendingQuestion} onSolved={load} />}
                    <ParseActivity status={p.parseStatus} activity={p.parseActivity} />
                    <div className="row between" style={{ marginTop: "auto", paddingTop: 8, flexWrap: "wrap", gap: 6 }}>
                      {t === "parsing" ? (
                        <button className="btn" disabled>解析中…</button>
                      ) : t === "failed" ? (
                        <button className="btn primary" onClick={() => retry(p.id)}>重新解析</button>
                      ) : p.questionCount > 0 ? (
                        <button className="btn primary" onClick={() => startPractice(p)}>
                          <IconPlay width={15} height={15} />{p.activeAttempt ? `继续做题（${p.activeAttempt.answered}/${p.activeAttempt.questionCount}）` : "开始做题"}
                        </button>
                      ) : (
                        <button className="btn" onClick={() => navigate(`/library/${p.id}`)}>去添加题目</button>
                      )}
                      <div className="row" style={{ gap: 4 }}>
                        <button className="btn ghost" onClick={() => navigate(`/library/${p.id}`)}>查看 / 校对</button>
                        <button className="btn ghost icon-only" title="删除试卷" aria-label="删除试卷" onClick={() => remove(p.id)}><IconTrash width={16} height={16} /></button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <BloraNarrowSheet narrow={narrow} open={bloraOpen} onClose={() => setBloraOpen(false)} className="lib-blora">
          <BloraPanel
            scope="library"
            contextTitle="试卷库"
            onClose={() => setBloraOpen(false)}
            onRefreshData={() => load()}
          />
        </BloraNarrowSheet>
      </div>
    </>
  );
}
