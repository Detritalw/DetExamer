import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, formatTime } from "../api";
import { PendingQuestionCard, type QuestionPrompt } from "../components/PendingQuestion";
import { GlassSelect, useConfirm } from "../components/ui";
import { BloraPanel } from "../components/BloraPanel";
import { BloraAvatar } from "../components/BloraAvatar";
import { BloraPageLoader } from "../components/BloraLoader";
import { IconAdd, IconFolder, IconGrid, IconList, IconPlay, IconPractice, IconUpload } from "../icons";
import { ImportBatchPanel, type ImportBatchSummary } from "../components/ImportBatchPanel";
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

type TabKey = "all" | "review" | "published" | "parsing" | "failed";
type SortKey = "updated" | "count" | "accuracy";

function tabOf(p: PaperItem): Exclude<TabKey, "all"> {
  if (p.parseStatus === "uploaded" || p.parseStatus === "extracting" || p.parseStatus === "parsing") return "parsing";
  if (p.parseStatus === "failed") return "failed";
  if (p.status === "published") return "published";
  return "review";
}

const PARSE_LABEL: Record<string, [string, string]> = {
  uploaded: ["排队/待解析", "warn"],
  extracting: ["提取中", "warn"],
  parsing: ["AI 解析中", "warn"],
  ready: ["解析完成", "ok"],
  failed: ["解析失败", "err"],
};

export function LibraryPage() {
  const [papers, setPapers] = useState<PaperItem[]>([]);
  const [tab, setTab] = useState<TabKey>("all");
  const [subject, setSubject] = useState<string>("all");
  const [sort, setSort] = useState<SortKey>("updated");
  const [keyword, setKeyword] = useState("");
  const [view, setView] = useState<"card" | "table">(() => {
    try {
      return localStorage.getItem("detexam.library.view") === "table" ? "table" : "card";
    } catch {
      return "card";
    }
  });
  const [uploadMode, setUploadMode] = useState<UploadMode>("smart");
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{ done: number; total: number } | null>(null);
  const [initialLoading, setInitialLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [bloraOpen, setBloraOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [activeBatchId, setActiveBatchId] = useState<string | null>(() => {
    try { return sessionStorage.getItem("detexam.activeImportBatch") || null; } catch { return null; }
  });
  const [recentBatches, setRecentBatches] = useState<ImportBatchSummary[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const confirm = useConfirm();

  const switchView = (v: "card" | "table") => {
    setView(v);
    try {
      localStorage.setItem("detexam.library.view", v);
    } catch {
      // ignore storage restrictions
    }
  };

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
    const t = setInterval(load, 2500);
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
            const r = await api<{ files: UploadedBrief[]; errors: string[] }>(
              `/api/import-batches/${batchId}/files?relPath=${encodeURIComponent(item.relPath)}`,
              { method: "POST", body: form, headers: {} },
            );
            uploaded.push(...(r.files || []));
            if (r.errors?.length) uploadErrors.push(...r.errors);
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
      const skippedCount = list.length - usable.length;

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
        if (r.confirmedGroupIds.length === 0) {
          setError(r.errors?.[0]?.error || "没有成功提交解析的分组");
        } else {
          setNotice(
            `${uploadMode === "merge" ? "已合并为 1 份试卷" : `已按每个文件单独成卷提交 ${r.confirmedGroupIds.length} 份试卷`}进入解析队列` +
              (skippedCount > 0 ? `（${skippedCount} 个重复或不支持文件已跳过）` : ""),
          );
        }
      } else {
        setActiveBatchId(batchId);
        await api(`/api/import-batches/${batchId}/assess`, { method: "POST" });
        setNotice("文件上传完成，Blora 正在评估分组与答案归属…");
      }

      if (uploadErrors.length > 0) {
        setError(`${uploadErrors.length} 个文件上传异常：${uploadErrors.slice(0, 3).join("；")}`);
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

  async function publish(p: PaperItem) {
    try {
      await api(`/api/papers/${p.id}`, { method: "PATCH", body: JSON.stringify({ status: "published" }) });
      setNotice(`《${p.title}》已发布`);
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "发布失败");
    }
  }

  async function remove(id: string) {
    if (!(await confirm({ title: "删除试卷", message: "确定删除这份试卷及全部题目吗？删除后无法恢复。", confirmText: "删除", danger: true }))) return;
    await api(`/api/papers/${id}`, { method: "DELETE" });
    load();
  }

  function startPractice(p: PaperItem, mode: "practice" | "exam") {
    navigate(`/practice?paper=${encodeURIComponent(p.id)}&mode=${mode}`);
  }

  const counts = useMemo(() => {
    const c: Record<TabKey, number> = { all: papers.length, review: 0, published: 0, parsing: 0, failed: 0 };
    for (const p of papers) c[tabOf(p)] += 1;
    return c;
  }, [papers]);

  const subjects = useMemo(() => {
    const set = new Set<string>();
    for (const p of papers) if (p.subject) set.add(p.subject);
    return Array.from(set).sort();
  }, [papers]);

  const visible = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    let list = papers.filter((p) => {
      if (tab !== "all" && tabOf(p) !== tab) return false;
      if (subject !== "all" && p.subject !== subject) return false;
      if (kw) {
        const hay = `${p.title} ${p.subject ?? ""} ${p.sourceName ?? ""}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
    list = [...list].sort((a, b) => {
      if (sort === "count") return b.questionCount - a.questionCount;
      if (sort === "accuracy") return (b.lastAccuracy ?? -1) - (a.lastAccuracy ?? -1);
      return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
    });
    return list;
  }, [papers, tab, subject, keyword, sort]);

  const renderStatsLine = (p: PaperItem) => {
    if (!p.attemptsCount && !p.unmasteredMistakes) return <span className="small muted">还没做过</span>;
    return (
      <span className="small muted">
        做过 {p.attemptsCount ?? 0} 次
        {p.lastAccuracy != null && ` · 最近正确率 ${p.lastAccuracy}%`}
        {p.unmasteredMistakes ? ` · 未掌握错题 ${p.unmasteredMistakes} 道` : ""}
      </span>
    );
  };

  const renderPrimary = (p: PaperItem) => {
    const t = tabOf(p);
    if (t === "parsing") return <button className="btn" disabled>解析中…</button>;
    if (t === "failed") return <button className="btn" onClick={() => retry(p.id)}>重新解析</button>;
    if (t === "review") {
      return (
        <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
          <button className="btn primary" onClick={() => navigate(`/library/${p.id}`)}>去校对</button>
          {p.questionCount > 0 && (
            <button className="btn" onClick={() => publish(p)}>发布</button>
          )}
          {p.questionCount > 0 && (
            <button className="btn ghost" onClick={() => startPractice(p, "practice")}>试做</button>
          )}
        </div>
      );
    }
    return (
      <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
        {p.activeAttempt ? (
          <button className="btn primary" onClick={() => navigate(`/practice?attempt=${p.activeAttempt!.id}`)}>继续做题（{p.activeAttempt.answered}/{p.activeAttempt.questionCount}）</button>
        ) : (
          <button className="btn primary" onClick={() => startPractice(p, "practice")}>
            <IconPlay width={15} height={15} />开始做题
          </button>
        )}
        {p.questionCount > 0 && (
          <button className="btn" onClick={() => startPractice(p, "exam")}>整卷考试</button>
        )}
        <button className="btn ghost" onClick={() => navigate(`/library/${p.id}`)}>查看</button>
      </div>
    );
  };

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">Library</div>
          <h1>试卷库</h1>
        </div>
        <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
          <button className="btn" disabled={creating} onClick={createBlank}>
            <IconAdd width={15} height={15} />新建空白卷
          </button>
          <button className={`btn ${bloraOpen ? "primary" : ""}`} onClick={() => setBloraOpen((o) => !o)}>
            <BloraAvatar size={18} />{bloraOpen ? "收起 Blora" : "问 Blora"}
          </button>
          <div className="segment">
            <button className={view === "card" ? "on" : ""} onClick={() => switchView("card")} title="卡片视图" aria-label="卡片视图"><IconGrid width={15} height={15} /></button>
            <button className={view === "table" ? "on" : ""} onClick={() => switchView("table")} title="表格视图" aria-label="表格视图"><IconList width={15} height={15} /></button>
          </div>
        </div>
      </div>

      <div className={`lib-shell${bloraOpen ? " with-blora" : ""}`}>
        <div className="lib-main">
          {error && <div className="notice err" style={{ marginBottom: 12 }}>{error}</div>}
          {notice && <div className="notice" style={{ marginBottom: 12 }}>{notice}</div>}

          <div className="lib-tabs">
            {(
              [
                ["all", "全部"],
                ["review", "待校对"],
                ["published", "已发布"],
                ["parsing", "解析中"],
                ["failed", "解析失败"],
              ] as Array<[TabKey, string]>
            ).map(([k, label]) => (
              <button key={k} className={`lib-tab ${tab === k ? "on" : ""}`} onClick={() => setTab(k)}>
                {label}<span className="lib-count">{counts[k]}</span>
              </button>
            ))}
          </div>

          <div className="lib-toolbar">
            <input
              className="lib-search"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="搜索试卷名、科目或文件名…"
            />
            <GlassSelect
              value={subject}
              options={[{ value: "all", label: "全部科目" }, ...subjects.map((s) => ({ value: s, label: s }))]}
              onChange={setSubject}
              ariaLabel="科目筛选"
              style={{ height: 36, minWidth: 120 }}
            />
            <GlassSelect
              value={sort}
              options={[
                { value: "updated", label: "最近更新" },
                { value: "count", label: "题数最多" },
                { value: "accuracy", label: "最近正确率" },
              ]}
              onChange={(v) => setSort(v as SortKey)}
              ariaLabel="排序"
              style={{ height: 36, minWidth: 130 }}
            />
            <button className="btn" onClick={() => setUploadOpen((o) => !o)}>{uploadOpen ? "收起上传" : "上传试卷"}</button>
          </div>

          {uploadOpen && (
            <div className="card" style={{ marginBottom: 16 }}>
              <div className="row between" style={{ marginBottom: 10, flexWrap: "wrap", gap: 8 }}>
                <div className="segment" style={{ flexWrap: "wrap" }}>
                  <button className={uploadMode === "smart" ? "on" : ""} onClick={() => setUploadMode("smart")}>智能分组（预览确认）</button>
                  <button className={uploadMode === "auto" ? "on" : ""} onClick={() => setUploadMode("auto")}>全自动导入高置信</button>
                  <button className={uploadMode === "merge" ? "on" : ""} onClick={() => setUploadMode("merge")}>全部合并成一份</button>
                  <button className={uploadMode === "separate" ? "on" : ""} onClick={() => setUploadMode("separate")}>每个文件各建一份</button>
                </div>
                <span className="small muted">
                  {uploadMode === "smart" && "上传文件夹或多个文件，Blora 自动识别多套试卷及题目/答案/解析对应关系，确认后按套解析"}
                  {uploadMode === "auto" && "高把握分组自动建卷解析，把握不足的保留在导入批次中待你确认"}
                  {uploadMode === "merge" && "手动指定这批文件共同组成一份试卷（适合明确的一对题目卷+答案卷）"}
                  {uploadMode === "separate" && "每个文件独立成一套试卷，不调用分组模型，直接排队解析"}
                </span>
              </div>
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
                  <strong>{uploading && uploadProgress ? `正在上传 ${uploadProgress.done}/${uploadProgress.total}…` : "拖拽文件夹或多个文件到这里，或点击选择"}</strong>
                </div>
                <div className="row" style={{ justifyContent: "center", gap: 8, marginTop: 10, flexWrap: "wrap" }}>
                  <button className="btn small-btn" disabled={uploading} onClick={(e) => { e.stopPropagation(); if (!uploading) inputRef.current?.click(); }}>选择多个文件</button>
                  <button className="btn small-btn" disabled={uploading} onClick={(e) => { e.stopPropagation(); if (!uploading) folderInputRef.current?.click(); }}>
                    <IconFolder width={16} height={16} />选择文件夹
                  </button>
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
                <div className="small muted" style={{ marginTop: 8 }}>
                  支持 PDF、DOCX、Markdown、TXT、CSV、PNG / JPG / WebP，单个文件 ≤ 20MB，单批最多 500 个；自动保留文件夹目录结构并去重
                </div>
              </div>
            </div>
          )}
          <input
            ref={inputRef}
            type="file"
            multiple
            accept=".pdf,.docx,.md,.markdown,.txt,.csv,.json,.png,.jpg,.jpeg,.webp,.gif,.bmp"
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

          {!activeBatchId && recentBatches.length > 0 && (
            <div className="row" style={{ gap: 6, flexWrap: "wrap", marginBottom: 14, alignItems: "center" }}>
              <span className="small muted">最近导入批次：</span>
              {recentBatches.slice(0, 4).map((b) => {
                const label =
                  b.status === "assessing" ? "智能分组中…" :
                  b.activeJobs > 0 ? `解析中（剩 ${b.activeJobs}）` :
                  b.pendingCount > 0 || b.unassignedCount > 0 ? `待确认 ${b.pendingCount} 组` :
                  b.status === "partial" ? "有失败项" : "已完成";
                return (
                  <button key={b.id} className="btn ghost small-btn" onClick={() => setActiveBatchId(b.id)}>
                    {new Date(b.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} · {label}
                  </button>
                );
              })}
            </div>
          )}

          {initialLoading && papers.length === 0 ? (
            <BloraPageLoader text="正在加载…" />
          ) : papers.length === 0 ? (
            <div className="card" style={{ textAlign: "center", padding: "40px 24px" }}>
              <h3>还没有试卷</h3>
              <p style={{ marginTop: 6 }}>上传试卷让 Blora 自动解析，或新建空白卷。</p>
              <div className="row" style={{ justifyContent: "center", marginTop: 14 }}>
                <button className="btn primary" onClick={() => setUploadOpen(true)}>上传试卷</button>
                <button className="btn" onClick={createBlank}>手动新建空白卷</button>
              </div>
            </div>
          ) : visible.length === 0 ? (
            <div className="card" style={{ textAlign: "center", padding: "30px 24px" }}>
              <p className="muted">当前筛选条件下没有试卷。</p>
              <button className="btn" style={{ marginTop: 10 }} onClick={() => { setTab("all"); setSubject("all"); setKeyword(""); }}>清除筛选</button>
            </div>
          ) : view === "card" ? (
            <div className="lib-grid">
              {visible.map((p) => {
                const [plabel, ptone] = PARSE_LABEL[p.parseStatus] ?? [p.parseStatus, ""];
                const t = tabOf(p);
                return (
                  <div key={p.id} className="card lib-card">
                    <div>
                      <div className="lib-card-title" onClick={() => navigate(`/library/${p.id}`)}>{p.title}</div>
                      <div className="lib-card-meta">{p.subject || "未分科"} · {p.questionCount} 题{p.pageCount ? ` · ${p.pageCount} 页` : ""} · {formatTime(p.updatedAt)}</div>
                      <div className="row" style={{ gap: 6, marginTop: 8, flexWrap: "wrap" }}>
                        <span className={`pill ${ptone}`}>{plabel}</span>
                        {t === "published" ? <span className="pill ok">已发布</span> : <span className="pill">草稿</span>}
                        {p.pendingQuestion && <span className="pill warn">Blora 有提问</span>}
                        {p.parseReport && p.parseReport.warnings.length > 0 && t !== "parsing" && (
                          <span className="pill warn" title={p.parseReport.warnings.join("\n")}>校对提示 {p.parseReport.warnings.length}</span>
                        )}
                      </div>
                    </div>
                    <div className="lib-card-stats">{renderStatsLine(p)}</div>
                    {p.parseError && t === "failed" && <div className="small" style={{ color: "var(--danger)" }}>{p.parseError.slice(0, 120)}</div>}
                    {p.pendingQuestion && <PendingQuestionCard className="pending-inline" key={p.pendingQuestion.id} paperId={p.id} question={p.pendingQuestion} onSolved={load} />}
                    {t === "parsing" && <div className="small muted">Blora 正在解析…</div>}
                    <div className="row between" style={{ marginTop: "auto", paddingTop: 6, flexWrap: "wrap", gap: 6 }}>
                      {renderPrimary(p)}
                      <div className="row" style={{ gap: 4 }}>
                        {t === "published" && (
                          <button className="btn ghost" onClick={() => retry(p.id)} title="重新解析">重新解析</button>
                        )}
                        <button className="btn danger" onClick={() => remove(p.id)}>删除</button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="card" style={{ padding: 0, overflowX: "auto" }}>
              <table className="lib-table">
                <thead>
                  <tr>
                    <th>试卷名称</th>
                    <th>科目</th>
                    <th>题数</th>
                    <th>状态</th>
                    <th>做题情况</th>
                    <th>更新时间</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {visible.map((p) => {
                    const [plabel, ptone] = PARSE_LABEL[p.parseStatus] ?? [p.parseStatus, ""];
                    return (
                      <tr key={p.id}>
                        <td>
                          <a onClick={() => navigate(`/library/${p.id}`)} style={{ cursor: "pointer", fontWeight: 600 }}>{p.title}</a>
                        </td>
                        <td className="small">{p.subject || "—"}</td>
                        <td className="small">{p.questionCount}</td>
                        <td>
                          <span className={`pill ${ptone}`}>{plabel}</span>{" "}
                          {p.status === "published" ? <span className="pill ok">已发布</span> : <span className="pill">草稿</span>}
                        </td>
                        <td>{renderStatsLine(p)}</td>
                        <td className="small muted">{formatTime(p.updatedAt)}</td>
                        <td>
                          <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                            {renderPrimary(p)}
                            <button className="btn danger" onClick={() => remove(p.id)}>删除</button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <div className="row" style={{ justifyContent: "flex-end", marginTop: 18 }}>
            <button className="btn" onClick={() => navigate("/practice")}><IconPractice width={15} height={15} />去做题中心</button>
          </div>
        </div>

        {bloraOpen && (
          <aside className="lib-blora">
            <BloraPanel
              scope="library"
              contextTitle="试卷库"
              onClose={() => setBloraOpen(false)}
              onRefreshData={() => load()}
              style={{ height: "calc(100vh - 100px)", position: "sticky", top: 12 }}
            />
          </aside>
        )}
      </div>
    </>
  );
}
