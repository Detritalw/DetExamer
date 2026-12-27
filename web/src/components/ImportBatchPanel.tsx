import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../api";
import { useConfirm } from "./ui";
import { IconAdd, IconCheck, IconClose, IconCopy, IconFiles, IconRetry, IconTrash, IconWarning } from "../icons";

async function copyTextToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // fall through to textarea fallback (e.g. non-secure context over HTTP)
    }
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand("copy");
  } finally {
    document.body.removeChild(ta);
  }
}
import { ParseActivity } from "./ParseActivity";

interface ReportView {
  questionCount: number;
  answeredCount: number;
  confirmedAnswerCount: number;
  uncertainCount: number;
  unmatchedAnswerCount: number;
  warnings: string[];
}

interface BatchFileView {
  id: string;
  groupId: string | null;
  name: string;
  relPath: string;
  ext: string;
  mime: string;
  bytes: number;
  pageCount: number | null;
  role: string | null;
  roleLabel: string;
  status: string;
  error: string | null;
  excluded: boolean;
  existingPaperId: string | null;
}

interface BatchGroupView {
  id: string;
  title: string;
  subject: string | null;
  confidence: number;
  reason: string | null;
  source: string;
  confirmed: boolean;
  status: string;
  paperId: string | null;
  warnings: string[];
  files: BatchFileView[];
  paper: null | {
    id: string;
    title: string;
    subject: string | null;
    parseStatus: string;
    parseError: string | null;
    parseActivity?: string | null;
    questionCount: number;
    report: ReportView | null;
  };
}

interface BatchDetail {
  id: string;
  mode: string;
  status: string;
  assessError: string | null;
  autoConfirmThreshold: number;
  counts: {
    total: number;
    pendingGroups: number;
    committedGroups: number;
    unassigned: number;
    excluded: number;
    skipped: number;
    activeJobs: number;
    readyPapers: number;
  };
  pendingGroups: BatchGroupView[];
  committedGroups: BatchGroupView[];
  unassignedFiles: BatchFileView[];
  excludedFiles: BatchFileView[];
  skippedFiles: BatchFileView[];
}

export interface ImportBatchSummary {
  id: string;
  mode: string;
  status: string;
  assessError: string | null;
  createdAt: string;
  updatedAt: string;
  pendingCount: number;
  committedCount: number;
  unassignedCount: number;
  activeJobs: number;
}

interface DraftFile {
  id: string;
  name: string;
  relPath: string;
  role: string;
  bytes: number;
  pageCount: number | null;
}

interface DraftGroup {
  localKey: string;
  id?: string;
  title: string;
  subject: string;
  confidence: number;
  source: string;
  reason: string | null;
  files: DraftFile[];
}

const ROLE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "question", label: "题目" },
  { value: "answer", label: "答案" },
  { value: "explanation", label: "解析" },
  { value: "mixed", label: "混合" },
  { value: "unknown", label: "待定" },
];

function isQuestionRole(r: string | null | undefined): boolean {
  return r === "question" || r === "mixed" || r === "unknown" || r == null;
}

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}MB`;
  return `${Math.max(1, Math.round(n / 1024))}KB`;
}

function confBadge(conf: number): { label: string; tone: string } {
  if (conf >= 0.85) return { label: "把握高", tone: "ok" };
  if (conf >= 0.65) return { label: "把握中", tone: "warn" };
  return { label: "把握低", tone: "err" };
}

const PARSE_STATUS_LABEL: Record<string, [string, string]> = {
  uploaded: ["排队等待", "warn"],
  queued: ["排队等待", "warn"],
  extracting: ["提取内容中", "warn"],
  parsing: ["AI 解析中", "warn"],
  ready: ["解析完成", "ok"],
  failed: ["解析失败", "err"],
};

function toDraftGroup(g: BatchGroupView): DraftGroup {
  return {
    localKey: g.id,
    id: g.id,
    title: g.title,
    subject: g.subject || "",
    confidence: g.confidence,
    source: g.source,
    reason: g.reason,
    files: g.files
      .filter((f) => !f.excluded)
      .map((f) => ({ id: f.id, name: f.name, relPath: f.relPath, role: f.role || "question", bytes: f.bytes, pageCount: f.pageCount })),
  };
}

function toDraftFile(f: BatchFileView): DraftFile {
  return { id: f.id, name: f.name, relPath: f.relPath, role: f.role || "question", bytes: f.bytes, pageCount: f.pageCount };
}

function draftWarnings(g: DraftGroup): string[] {
  const w: string[] = [];
  if (g.files.length > 0 && !g.files.some((f) => isQuestionRole(f.role))) {
    w.push("这组只有答案/解析文件，没有题目文件，确认时会被跳过；请拖入题目卷或修改文件角色");
  }
  return w;
}

function sourceLabel(s: string): string {
  if (s === "agent") return "AI 分组";
  if (s === "rule") return "规则预分组";
  return "手动调整";
}

export function ImportBatchPanel({
  batchId,
  onClose,
  onPapersChanged,
}: {
  batchId: string;
  onClose?: () => void;
  onPapersChanged?: () => void;
}) {
  const navigate = useNavigate();
  const confirm = useConfirm();
  const [detail, setDetail] = useState<BatchDetail | null>(null);
  const [draftGroups, setDraftGroups] = useState<DraftGroup[]>([]);
  const [draftUnassigned, setDraftUnassigned] = useState<DraftFile[]>([]);
  const [checkedUnassigned, setCheckedUnassigned] = useState<Set<string>>(new Set());
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionErrors, setActionErrors] = useState<string[]>([]);
  const [copiedAssessError, setCopiedAssessError] = useState(false);
  const copyResetRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyResetRef.current) window.clearTimeout(copyResetRef.current);
    };
  }, []);
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);
  const lastSigRef = useRef("");
  const prevStatusRef = useRef<string>("");

  const markDirty = () => {
    dirtyRef.current = true;
    setDirty(true);
  };

  const syncFromDetail = useCallback((d: BatchDetail, force = false) => {
    setDetail(d);
    const statusFinishedAssess = prevStatusRef.current === "assessing" && d.status !== "assessing";
    prevStatusRef.current = d.status;
    if (statusFinishedAssess) {
      if (d.assessError) {
        setNotice(null);
      } else {
        setNotice("AI 分组已完成，请核对分组与答案角色后确认导入。");
      }
    }
    if (!dirtyRef.current || force || statusFinishedAssess) {
      dirtyRef.current = false;
      setDirty(false);
      setDraftGroups(d.pendingGroups.map(toDraftGroup));
      setDraftUnassigned(d.unassignedFiles.map(toDraftFile));
    }
    const sig = d.committedGroups.map((g) => `${g.id}:${g.paper?.parseStatus}:${g.paper?.questionCount}`).join("|");
    if (lastSigRef.current && sig !== lastSigRef.current) onPapersChanged?.();
    lastSigRef.current = sig;
  }, [onPapersChanged]);

  const load = useCallback(async (silent = false) => {
    try {
      const r = await api<{ batch: BatchDetail }>(`/api/import-batches/${batchId}`);
      if (r.batch) syncFromDetail(r.batch);
      if (!silent) setActionErrors([]);
    } catch (e) {
      if (!silent) setActionErrors([e instanceof Error ? e.message : "加载批次失败"]);
    } finally {
      setLoading(false);
    }
  }, [batchId, syncFromDetail]);

  useEffect(() => {
    setLoading(true);
    setDetail(null);
    dirtyRef.current = false;
    setDirty(false);
    lastSigRef.current = "";
    prevStatusRef.current = "";
    void load();
  }, [load]);

  const needsPoll = Boolean(
    detail &&
    (detail.status === "assessing" ||
      detail.counts.activeJobs > 0 ||
      detail.committedGroups.some((g) => g.paper && ["uploaded", "extracting", "parsing"].includes(g.paper.parseStatus))),
  );

  useEffect(() => {
    if (!needsPoll) return;
    const t = setInterval(() => void load(true), 2000);
    return () => clearInterval(t);
  }, [needsPoll, load]);

  const toPayload = (groups: DraftGroup[]) =>
    groups.map((g) => ({
      id: g.id,
      title: g.title.trim() || "未命名试卷",
      subject: g.subject.trim() || null,
      files: g.files.map((f) => ({ fileId: f.id, role: f.role })),
    }));

  async function savePlan(): Promise<boolean> {
    setBusyAction("save");
    setActionErrors([]);
    try {
      const r = await api<{ batch: BatchDetail }>(`/api/import-batches/${batchId}/plan`, {
        method: "PATCH",
        body: JSON.stringify({ groups: toPayload(draftGroups) }),
      });
      dirtyRef.current = false;
      setDirty(false);
      if (r.batch) syncFromDetail(r.batch, true);
      setNotice("分组调整已保存");
      return true;
    } catch (e) {
      setActionErrors([e instanceof Error ? e.message : "保存分组失败"]);
      return false;
    } finally {
      setBusyAction(null);
    }
  }

  async function confirmImport() {
    setBusyAction("confirm");
    setActionErrors([]);
    setNotice(null);
    try {
      const r = await api<{
        confirmedGroupIds: string[];
        errors: Array<{ title: string; error: string }>;
        batch: BatchDetail;
      }>(`/api/import-batches/${batchId}/confirm`, {
        method: "POST",
        body: JSON.stringify({ groups: toPayload(draftGroups), mode: "all" }),
      });
      dirtyRef.current = false;
      setDirty(false);
      if (r.batch) syncFromDetail(r.batch, true);
      const msgs = (r.errors || []).map((e) => `《${e.title}》：${e.error}`);
      if (r.confirmedGroupIds.length > 0) {
        setNotice(`已提交 ${r.confirmedGroupIds.length} 套试卷进入解析队列（并发受控，可离开本页）`);
        onPapersChanged?.();
      }
      if (msgs.length > 0) setActionErrors(msgs);
      else if (r.confirmedGroupIds.length === 0 && !detail?.committedGroups.length) setActionErrors(["没有可导入的分组，请检查分组内是否包含题目文件"]);
    } catch (e) {
      setActionErrors([e instanceof Error ? e.message : "确认导入失败"]);
    } finally {
      setBusyAction(null);
    }
  }

  async function reassess() {
    if (dirty && !(await confirm({ title: "重新智能评估", message: "重新评估会覆盖当前未保存的分组调整，确定继续吗？", confirmText: "重新评估" }))) return;
    setBusyAction("assess");
    setActionErrors([]);
    setNotice(null);
    setCopiedAssessError(false);
    try {
      await api(`/api/import-batches/${batchId}/assess`, { method: "POST" });
      dirtyRef.current = false;
      setDirty(false);
      await load(true);
    } catch (e) {
      setActionErrors([e instanceof Error ? e.message : "启动智能评估失败"]);
    } finally {
      setBusyAction(null);
    }
  }

  async function copyAssessError() {
    if (!detail?.assessError) return;
    const fullText = [
      "【DetExam AI 分组失败完整诊断信息】",
      `导出时间：${new Date().toLocaleString()}`,
      `批次 ID：${detail.id}`,
      `批次状态：${detail.status}`,
      `统计：文件总数 ${detail.counts.total}，待确认分组 ${detail.counts.pendingGroups}，未分组文件 ${detail.counts.unassigned}`,
      "",
      detail.assessError,
    ].join("\n");
    try {
      await copyTextToClipboard(fullText);
      setCopiedAssessError(true);
      if (copyResetRef.current) window.clearTimeout(copyResetRef.current);
      copyResetRef.current = window.setTimeout(() => setCopiedAssessError(false), 2200);
    } catch {
      setActionErrors(["复制失败，请展开完整错误详情后手动全选复制"]);
    }
  }

  async function retryFailed() {
    setBusyAction("retry");
    setActionErrors([]);
    try {
      await api(`/api/import-batches/${batchId}/retry`, { method: "POST" });
      await load(true);
      onPapersChanged?.();
    } catch (e) {
      setActionErrors([e instanceof Error ? e.message : "重试失败"]);
    } finally {
      setBusyAction(null);
    }
  }

  async function discardBatch() {
    const ok = await confirm({
      title: "清理导入批次",
      message: "将删除该批次的分组记录与未导入的暂存文件；已经生成或正在解析的试卷不受影响。确定清理吗？",
      confirmText: "清理批次",
      danger: true,
    });
    if (!ok) return;
    setBusyAction("delete");
    try {
      await api(`/api/import-batches/${batchId}`, { method: "DELETE" });
      onClose?.();
      onPapersChanged?.();
    } catch (e) {
      setActionErrors([e instanceof Error ? e.message : "清理失败"]);
    } finally {
      setBusyAction(null);
    }
  }

  async function restoreExcluded(fileIds: string[]) {
    setBusyAction("restore");
    try {
      const r = await api<{ batch: BatchDetail }>(`/api/import-batches/${batchId}/plan`, {
        method: "PATCH",
        body: JSON.stringify({ includeFileIds: fileIds }),
      });
      if (r.batch) syncFromDetail(r.batch, true);
    } catch (e) {
      setActionErrors([e instanceof Error ? e.message : "恢复文件失败"]);
    } finally {
      setBusyAction(null);
    }
  }

  // ---------- local plan editing helpers ----------
  function moveFile(fileId: string, targetLocalKey: string | null, nextRole?: string) {
    let found: DraftFile | null = null;
    for (const g of draftGroups) {
      const hit = g.files.find((f) => f.id === fileId);
      if (hit) { found = { ...hit }; break; }
    }
    if (!found) {
      const hit = draftUnassigned.find((f) => f.id === fileId);
      if (hit) found = { ...hit };
    }
    if (!found) return;
    const moved = { ...found, role: nextRole ?? found.role };
    const nextGroups = draftGroups.map((g) => ({ ...g, files: g.files.filter((f) => f.id !== fileId) }));
    if (targetLocalKey) {
      const target = nextGroups.find((g) => g.localKey === targetLocalKey);
      if (target) target.files.push(moved);
      else return;
    }
    setDraftGroups(nextGroups.filter((g) => g.files.length > 0));
    setDraftUnassigned((prev) => {
      const rest = prev.filter((f) => f.id !== fileId);
      return targetLocalKey ? rest : [...rest, moved];
    });
    markDirty();
  }

  function updateGroup(localKey: string, patch: Partial<DraftGroup>) {
    setDraftGroups((prev) => prev.map((g) => (g.localKey === localKey ? { ...g, ...patch } : g)));
    markDirty();
  }

  function updateFileRole(localKey: string, fileId: string, role: string) {
    setDraftGroups((prev) =>
      prev.map((g) => (g.localKey === localKey ? { ...g, files: g.files.map((f) => (f.id === fileId ? { ...f, role } : f)) } : g)),
    );
    markDirty();
  }

  function mergeWithNext(index: number) {
    if (index + 1 >= draftGroups.length) return;
    const a = draftGroups[index];
    const b = draftGroups[index + 1];
    const merged: DraftGroup = {
      ...a,
      confidence: Math.min(a.confidence, b.confidence),
      files: [...a.files, ...b.files.filter((bf) => !a.files.some((af) => af.id === bf.id))],
    };
    const next = draftGroups.filter((_, i) => i !== index && i !== index + 1);
    next.splice(index, 0, merged);
    setDraftGroups(next);
    markDirty();
  }

  function removeGroupToUnassigned(localKey: string) {
    const target = draftGroups.find((g) => g.localKey === localKey);
    if (!target) return;
    setDraftGroups((prev) => prev.filter((g) => g.localKey !== localKey));
    setDraftUnassigned((prev) => {
      const ids = new Set(prev.map((f) => f.id));
      return [...prev, ...target.files.filter((f) => !ids.has(f.id))];
    });
    markDirty();
  }

  function groupCheckedAsOne() {
    const ids = Array.from(checkedUnassigned);
    if (ids.length === 0) return;
    const files = draftUnassigned.filter((f) => ids.includes(f.id));
    if (files.length === 0) return;
    const normalized = files.map((f) => ({ ...f }));
    if (!normalized.some((f) => isQuestionRole(f.role))) normalized[0].role = "question";
    setDraftGroups((prev) => [
      ...prev,
      {
        localKey: `new-${Date.now()}`,
        title: normalized.find((f) => isQuestionRole(f.role))?.name.replace(/\.[^.]+$/, "") || "新建试卷组",
        subject: "",
        confidence: 0.9,
        source: "user",
        reason: "用户手动归组",
        files: normalized,
      },
    ]);
    setDraftUnassigned((prev) => prev.filter((f) => !ids.includes(f.id)));
    setCheckedUnassigned(new Set());
    markDirty();
  }

  function groupCheckedSeparately() {
    const ids = Array.from(checkedUnassigned);
    if (ids.length === 0) return;
    const files = draftUnassigned.filter((f) => ids.includes(f.id));
    const newGroups: DraftGroup[] = files.map((f, i) => ({
      localKey: `new-${Date.now()}-${i}`,
      title: f.name.replace(/\.[^.]+$/, ""),
      subject: "",
      confidence: 0.9,
      source: "user",
      reason: "用户指定每个文件单独成卷",
      files: [{ ...f, role: "question" }],
    }));
    setDraftGroups((prev) => [...prev, ...newGroups]);
    setDraftUnassigned((prev) => prev.filter((f) => !ids.includes(f.id)));
    setCheckedUnassigned(new Set());
    markDirty();
  }

  function handleDrop(e: React.DragEvent, targetLocalKey: string | null) {
    e.preventDefault();
    e.stopPropagation();
    setDragOverKey(null);
    const fid = e.dataTransfer.getData("text/plain");
    if (fid) moveFile(fid, targetLocalKey);
  }

  const batchStatusLabel = useMemo(() => {
    if (!detail) return "";
    switch (detail.status) {
      case "uploading": return "等待文件上传完成";
      case "assessing": return "AI 正在评估分组…";
      case "importing": return "正在队列中解析";
      case "review": return "待确认分组";
      case "completed": return "全部完成";
      case "partial": return "部分完成（有失败可重试）";
      default: return detail.status;
    }
  }, [detail]);

  const failedCount = detail ? detail.committedGroups.filter((g) => g.paper?.parseStatus === "failed" || g.status === "failed").length : 0;

  return (
    <div className="card import-batch-panel">
      <div className="row between import-batch-head" style={{ flexWrap: "wrap", gap: 10 }}>
        <div style={{ minWidth: 0 }}>
          <div className="row" style={{ gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <IconFiles />
            <strong style={{ fontSize: 15 }}>试卷导入批次</strong>
            {detail && <span className={`pill ${detail.status === "completed" ? "ok" : detail.status === "review" ? "warn" : ""}`}>{batchStatusLabel}</span>}
          </div>
          {detail && (
            <div className="small muted" style={{ marginTop: 4 }}>
              待确认 {draftGroups.length} 组 · 已导入 {detail.committedGroups.length} 套 · 未分组 {draftUnassigned.length} 个文件
              {detail.counts.skipped + detail.counts.excluded > 0 ? ` · 跳过/默认排除 ${detail.counts.skipped + detail.counts.excluded} 个` : ""}
            </div>
          )}
        </div>
        <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
          {detail && detail.status !== "assessing" && (draftGroups.length > 0 || detail.assessError) && (
            <button className="btn" onClick={() => void reassess()} disabled={busyAction !== null}>
              <IconRetry width={15} height={15} />重新智能评估
            </button>
          )}
          {failedCount > 0 && (
            <button className="btn" onClick={() => void retryFailed()} disabled={busyAction !== null}>
              <IconRetry width={15} height={15} />重试失败项（{failedCount}）
            </button>
          )}
          {onClose && <button className="btn ghost" onClick={onClose} disabled={busyAction !== null}>收起</button>}
          <button className="btn ghost" onClick={() => void discardBatch()} disabled={busyAction !== null} title="清理批次记录与未导入暂存文件（不影响已生成试卷）">
            <IconTrash width={15} height={15} />清理批次
          </button>
        </div>
      </div>

      {notice && <div className="import-note ok-note">{notice}</div>}
      {detail?.assessError && detail.status !== "assessing" && (
        <div className="import-note warn-note assess-error-card" role="alert">
          <div className="assess-error-top">
            <div className="assess-error-title">
              <IconWarning width={16} height={16} />
              <strong>AI 分组失败（已回退规则预分组）</strong>
            </div>
            <div className="assess-error-actions">
              <button
                type="button"
                className={`btn small-btn${copiedAssessError ? " primary" : ""}`}
                onClick={() => void copyAssessError()}
                title="复制完整错误内容（含批次 ID、模型、错误详情与模型原始输出）"
              >
                {copiedAssessError ? <IconCheck width={14} height={14} /> : <IconCopy width={14} height={14} />}
                <span>{copiedAssessError ? "已复制" : "复制完整错误"}</span>
              </button>
              <button
                type="button"
                className="btn primary small-btn"
                onClick={() => void reassess()}
                disabled={busyAction !== null || detail.status === "assessing"}
                title="使用全新会话和加强后的提示词重新执行 AI 分组"
              >
                <IconRetry width={14} height={14} />
                <span>重试 AI 分组</span>
              </button>
            </div>
          </div>
          <div className="small" style={{ marginBottom: 6 }}>
            {detail.assessError.split("\n")[0]} 下方为完整诊断信息（可直接滚动查看，或点击「复制完整错误」反馈问题）：
          </div>
          <pre className="assess-error-pre">{detail.assessError}</pre>
        </div>
      )}
      {actionErrors.length > 0 && (
        <div className="import-note err-note">
          {actionErrors.map((m, i) => <div key={i}>{m}</div>)}
        </div>
      )}

      {loading || !detail ? (
        loading ? (
          <div className="small muted" style={{ padding: "18px 4px" }}>正在读取批次详情…</div>
        ) : (
          <div className="small muted row between" style={{ padding: "14px 4px" }}>
            <span>该批次可能已被清理或不存在。</span>
            {onClose && <button className="btn small-btn" onClick={onClose}>关闭面板</button>}
          </div>
        )
      ) : (
        <>
          {detail.status === "assessing" && (
            <div className="import-assessing-banner">
              <div className="blora-mini-spinner" aria-hidden="true" />
              <div>
                <strong>Blora 正在读取文件样本、识别题目与答案角色并划分试卷套数…</strong>
                <div className="small muted" style={{ marginTop: 4 }}>文件已安全保存在本地暂存区，评估完成后可预览和修改分组。</div>
              </div>
            </div>
          )}

          {detail.status !== "assessing" && (
            <>
              {draftGroups.length === 0 && detail.committedGroups.length === 0 && (
                <div className="small muted" style={{ padding: "14px 4px" }}>
                  {draftUnassigned.length > 0
                    ? "当前没有已分好的组。可在下方「未分组文件」勾选文件归为一组或各自成卷，也可以点击「重新智能评估」。"
                    : "暂无可导入的分组文件。点击下方按钮查看被跳过的文件原因。"}
                </div>
              )}

              {draftGroups.length > 0 && (
                <div className="import-section-head small muted">
                  拖动文件可在组间调整归属；未分好组或把握低的项目可先调整后导入。未分组的文件不会被导入。
                </div>
              )}

              <div className="import-groups-grid">
                {draftGroups.map((g, index) => {
                  const cb = confBadge(g.confidence);
                  const ws = draftWarnings(g);
                  const dropKey = `g:${g.localKey}`;
                  return (
                    <div
                      key={g.localKey}
                      className={`import-group-card${dragOverKey === dropKey ? " drag-over" : ""}${ws.length ? " has-warning" : ""}`}
                      onDragOver={(e) => { e.preventDefault(); setDragOverKey(dropKey); }}
                      onDragLeave={() => setDragOverKey((k) => (k === dropKey ? null : k))}
                      onDrop={(e) => handleDrop(e, g.localKey)}
                    >
                      <div className="import-group-top">
                        <span className={`pill ${cb.tone}`}>{cb.label}</span>
                        <span className="small muted">{sourceLabel(g.source)}</span>
                        <span style={{ flex: 1 }} />
                        {draftGroups.length > 1 && index < draftGroups.length - 1 && (
                          <button className="btn ghost small-btn" onClick={() => mergeWithNext(index)} title={`与下一组「${draftGroups[index + 1].title}」合并为同一套`}>
                            与下一组合并
                          </button>
                        )}
                        <button className="btn ghost small-btn" onClick={() => removeGroupToUnassigned(g.localKey)} title="解散本组，文件移回未分组区">
                          移出分组
                        </button>
                      </div>

                      <input
                        className="ui-input import-title-input"
                        value={g.title}
                        onChange={(e) => updateGroup(g.localKey, { title: e.target.value })}
                        placeholder="试卷名称"
                        aria-label="试卷名称"
                      />
                      <div className="row" style={{ gap: 8 }}>
                        <input
                          className="ui-input import-subject-input"
                          value={g.subject}
                          onChange={(e) => updateGroup(g.localKey, { subject: e.target.value })}
                          placeholder="科目（可留空）"
                          aria-label="科目"
                        />
                        <span className="small muted" style={{ flex: 1, textAlign: "right" }}>{g.files.length} 个文件</span>
                      </div>
                      {g.reason && <div className="small muted import-reason">{g.reason}</div>}
                      {ws.map((w, i) => (
                        <div key={i} className="import-warning-line"><IconWarning width={14} height={14} />{w}</div>
                      ))}

                      <div className="import-file-list">
                        {g.files.map((f) => (
                          <div
                            key={f.id}
                            className="import-file-row"
                            draggable
                            onDragStart={(e) => { e.dataTransfer.setData("text/plain", f.id); e.dataTransfer.effectAllowed = "move"; }}
                            title={f.relPath}
                          >
                            <select
                              className={`import-role-select role-${f.role}`}
                              value={f.role}
                              onChange={(e) => updateFileRole(g.localKey, f.id, e.target.value)}
                              aria-label={`${f.name} 的文件角色`}
                            >
                              {ROLE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                            </select>
                            <span className="import-file-name">{f.name}</span>
                            <span className="small muted import-file-meta">{f.pageCount ? `${f.pageCount}页` : formatBytes(f.bytes)}</span>
                            <button className="import-icon-btn" onClick={() => moveFile(f.id, null)} title="移出到未分组" aria-label={`移出 ${f.name}`}>
                              <IconClose width={13} height={13} />
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>

              {draftUnassigned.length > 0 && (
                <div
                  className={`import-unassigned-box${dragOverKey === "unassigned" ? " drag-over" : ""}`}
                  onDragOver={(e) => { e.preventDefault(); setDragOverKey("unassigned"); }}
                  onDragLeave={() => setDragOverKey((k) => (k === "unassigned" ? null : k))}
                  onDrop={(e) => handleDrop(e, null)}
                >
                  <div className="row between" style={{ flexWrap: "wrap", gap: 8, marginBottom: 8 }}>
                    <strong className="small">未分组文件（{draftUnassigned.length}）<span className="muted" style={{ fontWeight: 400 }}> · 不会随上方分组自动导入</span></strong>
                    <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                      <button className="btn small-btn" disabled={checkedUnassigned.size === 0} onClick={groupCheckedAsOne}>
                        选中 {checkedUnassigned.size || ""} 个归为一组
                      </button>
                      <button className="btn small-btn" disabled={checkedUnassigned.size === 0} onClick={groupCheckedSeparately}>
                        选中各自成卷
                      </button>
                    </div>
                  </div>
                  <div className="import-unassigned-list">
                    {draftUnassigned.map((f) => (
                      <div
                        key={f.id}
                        className="import-unassigned-item"
                        draggable
                        onDragStart={(e) => { e.dataTransfer.setData("text/plain", f.id); e.dataTransfer.effectAllowed = "move"; }}
                        title={f.relPath}
                      >
                        <label className="row" style={{ gap: 6, minWidth: 0, cursor: "pointer" }}>
                          <input
                            type="checkbox"
                            checked={checkedUnassigned.has(f.id)}
                            onChange={() =>
                              setCheckedUnassigned((prev) => {
                                const next = new Set(prev);
                                if (next.has(f.id)) next.delete(f.id); else next.add(f.id);
                                return next;
                              })
                            }
                          />
                          <span className="import-file-name">{f.name}</span>
                        </label>
                        <select
                          className="import-assign-select"
                          value=""
                          onChange={(e) => { if (e.target.value) moveFile(f.id, e.target.value); }}
                          aria-label={`将 ${f.name} 分配到已有分组`}
                        >
                          <option value="">挂到某组…</option>
                          {draftGroups.map((g) => <option key={g.localKey} value={g.localKey}>{g.title.slice(0, 24)}</option>)}
                        </select>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {(draftGroups.length > 0 || dirty) && (
                <div className="import-action-bar">
                  <span className="small muted">默认保持为「草稿」，解析后在试卷库校对再发布{dirty ? " · 有未保存的分组调整" : ""}</span>
                  <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                    <button className="btn" onClick={() => void savePlan()} disabled={!dirty || busyAction !== null}>
                      保存分组调整
                    </button>
                    <button className="btn primary" onClick={() => void confirmImport()} disabled={draftGroups.length === 0 || busyAction !== null}>
                      <IconCheck width={15} height={15} />
                      {busyAction === "confirm" ? "正在提交…" : `确认导入 ${draftGroups.length} 套试卷`}
                    </button>
                  </div>
                </div>
              )}
            </>
          )}

          {detail.committedGroups.length > 0 && (
            <div className="import-committed-section">
              <div className="import-section-head"><strong className="small">已提交解析（{detail.committedGroups.length} 套）</strong></div>
              <div className="import-committed-list">
                {detail.committedGroups.map((g) => {
                  const st = g.paper?.parseStatus || g.status;
                  const [label, tone] = PARSE_STATUS_LABEL[st] || [st, ""];
                  const report = g.paper?.report;
                  const rolesSummary = ROLE_OPTIONS.slice(0, 4)
                    .map((r) => ({ label: r.label, n: g.files.filter((f) => f.role === r.value).length }))
                    .filter((x) => x.n > 0)
                    .map((x) => `${x.label} ${x.n}`)
                    .join(" · ");
                  return (
                    <div key={g.id} className="import-committed-row">
                      <div className="row between" style={{ gap: 8, flexWrap: "wrap" }}>
                        <div className="row" style={{ gap: 8, minWidth: 0, flexWrap: "wrap" }}>
                          <span className={`pill ${tone}`}>{label}</span>
                          <strong className="import-committed-title">{g.paper?.title || g.title}</strong>
                          <span className="small muted">{rolesSummary}</span>
                        </div>
                        <div className="row" style={{ gap: 6 }}>
                          {g.paperId && (
                            <button className="btn small-btn" onClick={() => navigate(`/library/${g.paperId}`)}>
                              {st === "ready" ? "去校对" : "打开查看"}
                            </button>
                          )}
                        </div>
                      </div>
                      <ParseActivity status={st} activity={g.paper?.parseActivity} />
                      {g.paper?.parseError && <div className="small import-error-text">{g.paper.parseError}</div>}
                      {report && (
                        <div className="small muted" style={{ marginTop: 4 }}>
                          共 {report.questionCount} 题 · 原答案确认 {report.confirmedAnswerCount} 题
                          {report.uncertainCount > 0 ? ` · 答案待确认 ${report.uncertainCount} 题` : ""}
                          {report.unmatchedAnswerCount > 0 ? ` · 未匹配答案 ${report.unmatchedAnswerCount} 条` : ""}
                        </div>
                      )}
                      {report?.warnings.map((w, i) => (
                        <div key={i} className="small import-warning-text">{w}</div>
                      ))}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {(detail.excludedFiles.length > 0 || detail.skippedFiles.length > 0) && (
            <details className="import-skipped-details">
              <summary className="small muted">
                查看已自动跳过或默认排除的 {detail.excludedFiles.length + detail.skippedFiles.length} 个文件
              </summary>
              <div className="import-skipped-list">
                {detail.excludedFiles.map((f) => (
                  <div key={f.id} className="import-skipped-row">
                    <span className="import-file-name">{f.relPath}</span>
                    <span className="small muted">与试卷库已有源文件重复，默认未导入</span>
                    <button className="btn ghost small-btn" onClick={() => void restoreExcluded([f.id])} disabled={busyAction !== null}>
                      <IconAdd width={13} height={13} />仍要加入待分组
                    </button>
                  </div>
                ))}
                {detail.skippedFiles.map((f) => (
                  <div key={f.id} className="import-skipped-row">
                    <span className="import-file-name">{f.relPath}</span>
                    <span className="small muted">{f.error || f.status}</span>
                  </div>
                ))}
              </div>
            </details>
          )}
        </>
      )}
    </div>
  );
}
