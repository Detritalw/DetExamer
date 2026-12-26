import { BloraPageLoader } from "../components/BloraLoader";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { api, formatTime } from "../api";
import { IconArrowRight, IconCheck, IconNotebook, IconPen, IconPractice, IconUndo } from "../icons";
import { BloraAvatar } from "../components/BloraAvatar";
import { QuestionMaterial } from "../components/QuestionMaterial";

interface MistakeAnalysis {
  title: string;
  errorType: string;
  priority?: "high" | "medium" | "low";
  consolidation?: Consolidation;
  rootCause: string;
  correctApproach: string;
  keyTakeaway: string;
  tags: string[];
  knowledgePoints: string[];
  reviewTips: string;
}

interface MistakeReport {
  overview: string;
  focusPoints: { knowledgePoint: string; mistakeCount: number; advice: string }[];
  errorPatterns: { type: string; label: string; count: number; advice: string }[];
  studyPlan: string[];
  encouragement: string;
}

type Consolidation = "needs_work" | "improving" | "consolidated";

interface MistakeEntry {
  id: string;
  questionId: string;
  paperId: string;
  paperTitle: string;
  paperSubject: string | null;
  number: string | null;
  type: string;
  stem: string;
  material?: string | null;
  materialGroup?: string | null;
  options: unknown;
  answerStatus: string;
  knowledgePoints: string[];
  confidence: string | null;
  errorCause: string | null;
  aiFeedback: string | null;
  wrongCount: number;
  attempts?: { total: number; correct: number; wrong: number; latestCorrect: boolean };
  answeredAt: string | null;
  annotatedNotes: string[];
  status: "pending" | "analyzing" | "analyzed" | "error";
  error: string | null;
  title: string | null;
  errorType: string | null;
  analysis: MistakeAnalysis | null;
  mastered: boolean;
  masteredAt: string | null;
  analyzedAt: string | null;
  updatedAt: string;
}

interface MistakesResponse {
  entries: MistakeEntry[];
  counts: { total: number; analyzed: number; pending: number; error: number; mastered: number };
  report: MistakeReport | null;
  reportAt: string | null;
  organizing: boolean;
}

const ERROR_LABEL: Record<string, string> = {
  concept: "概念不清",
  calculation: "计算失误",
  misread: "审题错误",
  memory: "记忆缺口",
  method: "方法不当",
  careless: "粗心大意",
  other: "其他原因",
};

const TYPE_LABEL: Record<string, string> = {
  single: "单选",
  multiple: "多选",
  judge: "判断",
  fill: "填空",
  essay: "解答",
};

const PRIORITY_META: Record<string, { label: string; cls: string }> = {
  high: { label: "优先攻克", cls: "high" },
  medium: { label: "建议巩固", cls: "medium" },
  low: { label: "可快速回顾", cls: "low" },
};
const PRIORITY_RANK: Record<string, number> = { high: 0, medium: 1, low: 2 };

const CONSOLIDATION_META: Record<Consolidation, { label: string; cls: string }> = {
  needs_work: { label: "仍需巩固", cls: "danger" },
  improving: { label: "正在进步", cls: "warn" },
  consolidated: { label: "已能独立做对", cls: "ok" },
};

function effectiveConsolidation(entry: MistakeEntry): Consolidation {
  if (entry.mastered) return "consolidated";
  if (entry.analysis?.consolidation) return entry.analysis.consolidation;
  if (entry.attempts?.latestCorrect) return entry.attempts.correct >= 2 ? "consolidated" : "improving";
  return "needs_work";
}

function optionList(options: unknown): { key: string; text: string }[] {
  if (!Array.isArray(options)) return [];
  return options
    .map((o) => {
      if (!o || typeof o !== "object") return null;
      const item = o as Record<string, unknown>;
      const key = item.key == null ? "" : String(item.key);
      const text = item.text == null ? "" : String(item.text);
      if (!key && !text) return null;
      return { key, text };
    })
    .filter((x): x is { key: string; text: string } => Boolean(x));
}

function effectivePriority(entry: MistakeEntry): "high" | "medium" | "low" {
  if (entry.mastered) return "low";
  if (entry.analysis?.priority) return entry.analysis.priority;
  return entry.wrongCount >= 2 || entry.confidence === "high" ? "high" : "medium";
}

function MistakeCard({
  entry,
  open,
  onToggle,
  onAnalyze,
  onMaster,
}: {
  entry: MistakeEntry;
  open: boolean;
  onToggle: () => void;
  onAnalyze: (id: string) => void;
  onMaster: (id: string) => void;
}) {
  const analysis = entry.analysis;
  const options = optionList(entry.options);
  const analyzing = entry.status === "pending" || entry.status === "analyzing";
  const priority = effectivePriority(entry);
  const pr = PRIORITY_META[priority] ?? PRIORITY_META.medium;
  const consolidation = effectiveConsolidation(entry);
  const co = CONSOLIDATION_META[consolidation];
  const kp = analysis?.knowledgePoints?.[0] || entry.knowledgePoints[0];
  const summaryLine = analysis?.keyTakeaway || analysis?.rootCause || "";
  const errorType = analysis?.errorType || entry.errorType;
  const attempts = entry.attempts ?? {
    total: entry.wrongCount,
    correct: 0,
    wrong: entry.wrongCount,
    latestCorrect: false,
  };
  const redoHref = `/practice?paper=${encodeURIComponent(entry.paperId)}&question=${encodeURIComponent(entry.questionId)}&from=mistakes`;

  return (
    <article className={`mcard card ${entry.mastered ? "mastered" : ""} ${open ? "open" : ""}`}>
      <div className="mcard-col">
        <Link className="mcard-main" to={redoHref}>
          <div className="mcard-tags">
            <span className={`mcard-priority ${pr.cls}`}>
              <BloraAvatar size={13} />
              {pr.label}
            </span>
            <span className={`mcard-consolidation ${co.cls}`}>{co.label}</span>
            {kp && <span className="pill ok">{kp}</span>}
            {errorType && <span className="pill warn">{ERROR_LABEL[errorType] ?? errorType}</span>}
          </div>
          <h3 className="mcard-title">{analysis?.title || entry.title || (entry.number ? `第 ${entry.number} 题` : "错题")}</h3>
          {summaryLine && <p className="mcard-summary">{summaryLine}</p>}
          {analyzing && (
            <div className="mcard-analyzing">
              <BloraAvatar size={18} className="mistake-spark" />
              <span>Blora 正在重新评估…</span>
            </div>
          )}
          <span className="mcard-redo">
            <IconPractice width={15} height={15} />
            进入工作台重新做题
            <IconArrowRight width={14} height={14} />
          </span>
        </Link>
        {entry.status === "error" && (
          <div className="notice err mcard-error">
            <span>评估失败：{entry.error || "未知错误"}</span>
            <button
              className="btn ghost mcard-retry"
              onClick={() => onAnalyze(entry.id)}
            >
              重试
            </button>
          </div>
        )}
      </div>

      <div className="mcard-side">
        <button
          className={`mcard-detail-btn ${open ? "on" : ""}`}
          onClick={onToggle}
          aria-expanded={open}
        >
          {open ? "收起评估" : "Blora 评估"}
        </button>
        <button
          className={`mcard-master ${entry.mastered ? "on" : ""}`}
          onClick={() => onMaster(entry.id)}
          title={entry.mastered ? "移回待巩固" : "标记为已掌握"}
        >
          {entry.mastered ? <IconUndo width={14} height={14} /> : <IconCheck width={14} height={14} />}
          {entry.mastered ? "移回" : "已掌握"}
        </button>
      </div>

      {open && (
        <div className="mcard-detail">
          <div className="mcard-progress">
            <span className={`mcard-consolidation ${co.cls}`}>
              <BloraAvatar size={13} />
              {co.label}
            </span>
            <span className="small muted">
              共作答 {attempts.total} 次 · 做对 {attempts.correct} 次 · 做错 {attempts.wrong} 次 · 最近一次{attempts.latestCorrect ? "答对" : "答错"}
            </span>
          </div>
          <QuestionMaterial
            material={entry.material}
            groupLabel={entry.materialGroup ? `共用材料 · ${entry.materialGroup}` : null}
            defaultOpen={false}
            className="mcard-material"
          />
          <div className="mcard-stem">{entry.stem}</div>
          {options.length > 0 && (
            <div className="mcard-options">
              {options.map((o) => (
                <span key={o.key || o.text}>
                  {o.key && <strong>{o.key}.</strong>} {o.text}
                </span>
              ))}
            </div>
          )}
          {entry.annotatedNotes.length > 0 && (
            <div className="mcard-notes">
              {entry.annotatedNotes.map((t, i) => (
                <span key={i} className="mcard-note">
                  <IconPen width={12} height={12} />
                  {t}
                </span>
              ))}
            </div>
          )}
          {analysis && (
            <div className="mcard-analysis">
              {analysis.rootCause && (
                <div className="mcard-block">
                  <span className="mcard-block-label">错因诊断</span>
                  <p>{analysis.rootCause}</p>
                </div>
              )}
              {analysis.keyTakeaway && (
                <div className="mcard-block">
                  <span className="mcard-block-label">巩固要点</span>
                  <p>{analysis.keyTakeaway}</p>
                </div>
              )}
              {analysis.reviewTips && (
                <div className="mcard-block">
                  <span className="mcard-block-label">巩固建议</span>
                  <p>{analysis.reviewTips}</p>
                </div>
              )}
              {(analysis.tags?.length ?? 0) > 0 && (
                <div className="row" style={{ gap: 6, flexWrap: "wrap", marginTop: 2 }}>
                  {analysis.tags.map((t) => (
                    <span key={t} className="pill">#{t}</span>
                  ))}
                </div>
              )}
            </div>
          )}
          <div className="mcard-detail-foot">
            <button
              className="btn ghost mcard-foot-btn"
              disabled={analyzing}
              onClick={() => onAnalyze(entry.id)}
            >
              <BloraAvatar size={15} />
              {analyzing ? "评估中…" : "让 Blora 重新评估"}
            </button>
            <Link className="annot-link" to={`/library/${entry.paperId}`}>
              查看原卷（{entry.paperTitle}{entry.number ? ` · 第 ${entry.number} 题` : ""}）
            </Link>
          </div>
        </div>
      )}
    </article>
  );
}

export function MistakesPage() {
  const [data, setData] = useState<MistakesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState<"all" | "active" | "mastered">("all");
  const [openId, setOpenId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await api<MistakesResponse>("/api/mistakes");
      setData(r);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const pending = data?.counts.pending ?? 0;
  const organizing = data?.organizing ?? false;

  useEffect(() => {
    if (!pending && !organizing) return;
    const t = window.setInterval(() => { void load(); }, 2600);
    return () => window.clearInterval(t);
  }, [pending, organizing, load]);

  async function analyze(id: string) {
    try {
      await api(`/api/mistakes/${id}/analyze`, { method: "POST" });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "无法重新评估");
    }
  }

  async function toggleMaster(id: string) {
    try {
      await api(`/api/mistakes/${id}/master`, { method: "POST" });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作失败");
    }
  }

  async function organize() {
    setBusy(true);
    try {
      await api("/api/mistakes/organize", { method: "POST" });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "评估失败");
    } finally {
      setBusy(false);
    }
  }

  const entries = useMemo(() => data?.entries ?? [], [data]);
  const filtered = useMemo(() => {
    const list = filter === "active"
      ? entries.filter((e) => !e.mastered)
      : filter === "mastered"
        ? entries.filter((e) => e.mastered)
        : entries;
    return [...list].sort((a, b) => {
      if (a.mastered !== b.mastered) return a.mastered ? 1 : -1;
      const pr = (PRIORITY_RANK[effectivePriority(a)] ?? 1) - (PRIORITY_RANK[effectivePriority(b)] ?? 1);
      if (pr !== 0) return pr;
      const wa = a.attempts?.wrong ?? a.wrongCount;
      const wb = b.attempts?.wrong ?? b.wrongCount;
      if (wa !== wb) return wb - wa;
      return (b.updatedAt || "").localeCompare(a.updatedAt || "");
    });
  }, [entries, filter]);

  if (loading && !data) {
    return (
      <>
        <div className="page-head">
          <div>
            <div className="eyebrow">Mistakes</div>
            <h1>错题本</h1>
          </div>
        </div>
        <BloraPageLoader text="正在加载…" />
      </>
    );
  }

  const report = data?.report ?? null;
  const counts = data?.counts ?? { total: 0, analyzed: 0, pending: 0, error: 0, mastered: 0 };
  const reportBusy = busy || organizing;

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">Mistakes</div>
          <h1>错题本</h1>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <button className="btn ghost" onClick={() => load()}>刷新</button>
          <button className="btn" disabled={reportBusy || counts.analyzed === 0} onClick={organize}>
            <BloraAvatar size={16} />
            {organizing ? "Blora 评估中…" : "让 Blora 重新评估"}
          </button>
        </div>
      </div>

      {error && <div className="notice err" style={{ marginBottom: 12 }}>{error}</div>}

      {counts.total === 0 ? (
        <div className="card mistake-empty">
          <div className="mistake-empty-icon"><IconNotebook width={30} height={30} /></div>
          <h3>错题本还是空的</h3>
          <p style={{ marginTop: 6 }}>做错的题会自动整理到这里，并由 Blora 评估错因。</p>
          <Link className="btn primary" to="/practice" style={{ marginTop: 14 }}>去练习</Link>
        </div>
      ) : (
        <>
          <section className="blora-eval card">
            <div className="blora-eval-head">
              <div className="row" style={{ gap: 10 }}>
                <BloraAvatar size={32} />
                <div>
                  <div className="eyebrow" style={{ marginBottom: 1 }}>Blora Agent 评估</div>
                  <h3>先攻克这些</h3>
                </div>
              </div>
              <div className="row" style={{ gap: 8 }}>
                {organizing && <span className="pill">评估中…</span>}
                {data?.reportAt && <span className="small muted">更新于 {formatTime(data.reportAt)}</span>}
              </div>
            </div>
            {report ? (
              <>
                <p className="blora-eval-overview">{report.overview}</p>
                {report.focusPoints.length > 0 && (
                  <div className="blora-focus-list">
                    {report.focusPoints.slice(0, 3).map((f, i) => (
                      <div key={f.knowledgePoint} className="blora-focus-item">
                        <span className="blora-focus-rank">{i + 1}</span>
                        <div style={{ minWidth: 0 }}>
                          <div className="row" style={{ gap: 8 }}>
                            <strong>{f.knowledgePoint}</strong>
                            <span className="pill warn">{f.mistakeCount} 道</span>
                          </div>
                          <p className="small muted" style={{ marginTop: 2 }}>{f.advice}</p>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                {report.studyPlan.length > 0 && (
                  <details className="blora-eval-plan">
                    <summary>Blora 推荐的复习步骤</summary>
                    <ol>
                      {report.studyPlan.map((step, i) => <li key={i}>{step}</li>)}
                    </ol>
                  </details>
                )}
              </>
            ) : (
              <p className="muted" style={{ marginTop: 8 }}>
                {counts.pending > 0 || organizing
                  ? "Blora 正在评估错题…"
                  : "Blora 正在准备报告…"}
              </p>
            )}
          </section>

          <div className="mistake-toolbar">
            <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
              <button className={`pick-chip ${filter === "all" ? "on" : ""}`} onClick={() => setFilter("all")}>
                全部 {counts.total}
              </button>
              <button className={`pick-chip ${filter === "active" ? "on" : ""}`} onClick={() => setFilter("active")}>
                待巩固 {counts.total - counts.mastered}
              </button>
              <button className={`pick-chip ${filter === "mastered" ? "on" : ""}`} onClick={() => setFilter("mastered")}>
                已掌握 {counts.mastered}
              </button>
            </div>
            <span className="small muted">
              按 Blora 优先级排序{counts.pending > 0 ? ` · ${counts.pending} 道评估中` : ""}
            </span>
          </div>

          {filtered.length === 0 ? (
            <div className="card" style={{ padding: "26px 20px", textAlign: "center" }}>
              <p className="muted">{filter === "mastered" ? "还没有已掌握的错题。" : "没有待巩固的错题。"}</p>
            </div>
          ) : (
            <div className="mcard-list">
              {filtered.map((entry) => (
                <MistakeCard
                  key={entry.id}
                  entry={entry}
                  open={openId === entry.id}
                  onToggle={() => setOpenId((cur) => (cur === entry.id ? null : entry.id))}
                  onAnalyze={analyze}
                  onMaster={toggleMaster}
                />
              ))}
            </div>
          )}
        </>
      )}
    </>
  );
}
