import { BloraPageLoader } from "../components/BloraLoader";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { api, formatTime } from "../api";
import { IconArrowRight, IconNotebook, IconPractice, IconUndo } from "../icons";
import { BloraAvatar, BloraMark } from "../components/BloraAvatar";

interface Stats {
  totals: { answered: number; correct: number; wrong: number; accuracy: number; overconfident: number; underconfident: number };
  errorCauses: { cause: string; n: number }[];
  totalQuestions: number;
  knowledgePoints: { name: string; attempts: number; correct: number; accuracy: number; mastery: number; due: number }[];
  weakPoints: string[];
}

interface AnalysisReport {
  verdict: string;
  overview: string;
  masteryLabel: "excellent" | "good" | "fair" | "weak" | "starter";
  focusPoints: { knowledgePoint: string; mastery: number; priority: "high" | "medium" | "low"; advice: string }[];
  strengths: { knowledgePoint: string; evidence: string }[];
  risks: { label: string; detail: string }[];
  nextActions: { title: string; detail: string; kind: "review" | "practice" | "error_fix" | "plan"; knowledgePoint: string | null; link: string }[];
}

interface AnalysisResponse {
  stats: Stats;
  dueReviews: number;
  papers: number;
  mistakesPending: number;
  mistakesTotal: number;
  mistakesMastered: number;
  report: AnalysisReport | null;
  reportAt: string | null;
  organizing: boolean;
  starter: boolean;
}

const MASTERY_META: Record<string, { label: string; cls: string }> = {
  excellent: { label: "掌握优秀", cls: "low" },
  good: { label: "掌握良好", cls: "low" },
  fair: { label: "基础一般", cls: "medium" },
  weak: { label: "基础偏弱", cls: "high" },
  starter: { label: "起步阶段", cls: "medium" },
};

const PRIORITY_META: Record<string, { label: string; cls: string }> = {
  high: { label: "优先攻克", cls: "high" },
  medium: { label: "建议巩固", cls: "medium" },
  low: { label: "保持即可", cls: "low" },
};

const ACTION_META: Record<string, { label: string; icon: typeof IconPractice }> = {
  review: { label: "复习", icon: IconUndo },
  practice: { label: "练习", icon: IconPractice },
  error_fix: { label: "订正", icon: IconNotebook },
  plan: { label: "计划", icon: BloraMark },
};

export function AnalysisPage() {
  const [data, setData] = useState<AnalysisResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showAllKp, setShowAllKp] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await api<AnalysisResponse>("/api/analysis");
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

  const organizing = data?.organizing ?? false;

  useEffect(() => {
    if (!organizing) return;
    const t = window.setInterval(() => { void load(); }, 2600);
    return () => window.clearInterval(t);
  }, [organizing, load]);

  async function evaluate() {
    setBusy(true);
    try {
      await api("/api/analysis/evaluate", { method: "POST" });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "评估失败");
    } finally {
      setBusy(false);
    }
  }

  const sortedKps = useMemo(() => {
    const list = [...(data?.stats.knowledgePoints ?? [])];
    list.sort((a, b) => a.mastery - b.mastery);
    return list;
  }, [data]);

  if (loading && !data) {
    return (
      <>
        <div className="page-head">
          <div>
            <div className="eyebrow">Analysis</div>
            <h1>学情</h1>
          </div>
        </div>
        <BloraPageLoader text="正在加载…" />
      </>
    );
  }

  if (!data) {
    return (
      <>
        <div className="page-head"><div><div className="eyebrow">Analysis</div><h1>学情</h1></div></div>
        {error ? <div className="notice err">{error}</div> : <p className="muted">暂无数据</p>}
      </>
    );
  }

  const { stats, report } = data;
  const total = stats.totals;
  const accuracy = total.answered > 0 ? Math.round(total.accuracy * 100) : 0;
  const reportBusy = busy || organizing;
  const masteryMeta = report ? MASTERY_META[report.masteryLabel] ?? MASTERY_META.fair : MASTERY_META.fair;
  const visibleKps = showAllKp ? sortedKps : sortedKps.slice(0, 8);

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">Analysis</div>
          <h1>学情</h1>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <Link className="btn ghost" to="/">今日计划</Link>
          <button className="btn ghost" onClick={() => load()}>刷新</button>
          <button className="btn" disabled={reportBusy || data.starter} onClick={evaluate}>
            <BloraAvatar size={16} />
            {organizing ? "Blora 评估中…" : "让 Blora 重新评估"}
          </button>
        </div>
      </div>

      {error && <div className="notice err" style={{ marginBottom: 12 }}>{error}</div>}

      <div className="analysis-summary-line">
        <span className="pill">已作答 {total.answered} 次</span>
        {total.answered > 0 && (
          <span className="pill">正确率 {accuracy}%（对 {total.correct} / 错 {total.wrong}）</span>
        )}
        <span className="pill">到期复习 {data.dueReviews}</span>
        <span className="pill">待巩固错题 {data.mistakesPending}</span>
      </div>

      <section className="blora-eval card">
        <div className="blora-eval-head">
          <div className="row" style={{ gap: 10 }}>
            <BloraAvatar size={32} />
            <div>
              <div className="eyebrow" style={{ marginBottom: 1 }}>Blora Agent 评估</div>
              <h3>你的学习状态</h3>
            </div>
          </div>
          <div className="row" style={{ gap: 8 }}>
            {organizing && <span className="pill">评估中…</span>}
            {report && !data.starter && (
              <span className={`mcard-priority ${masteryMeta.cls}`}>{masteryMeta.label}</span>
            )}
            {data.reportAt && <span className="small muted">更新于 {formatTime(data.reportAt)}</span>}
          </div>
        </div>

        {report ? (
          <>
            <div className="analysis-verdict">{report.verdict}</div>
            <p className="blora-eval-overview">{report.overview}</p>

            {report.focusPoints.length > 0 && (
              <div className="blora-focus-list">
                {report.focusPoints.slice(0, 4).map((f, i) => {
                  const pr = PRIORITY_META[f.priority] ?? PRIORITY_META.medium;
                  return (
                    <div key={f.knowledgePoint} className="blora-focus-item">
                      <span className="blora-focus-rank">{i + 1}</span>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                          <strong>{f.knowledgePoint}</strong>
                          <span className={`mcard-priority ${pr.cls}`}>{pr.label}</span>
                          <span className="pill">掌握度 {f.mastery}%</span>
                        </div>
                        <div className="bar" style={{ marginTop: 6 }}>
                          <div
                            className="bar-fill"
                            style={{
                              width: `${Math.max(2, Math.min(100, f.mastery))}%`,
                              background: f.mastery < 50 ? "var(--danger)" : f.mastery < 75 ? "oklch(.7 .15 70)" : "var(--ok)",
                            }}
                          />
                        </div>
                        <p className="small muted" style={{ marginTop: 5 }}>{f.advice}</p>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {report.strengths.length > 0 && (
              <div className="analysis-strengths">
                <span className="small muted">做得不错：</span>
                {report.strengths.map((s) => (
                  <span key={s.knowledgePoint} className="pill ok" title={s.evidence}>{s.knowledgePoint}</span>
                ))}
              </div>
            )}

            {report.risks.length > 0 && (
              <div className="analysis-risks">
                {report.risks.map((r) => (
                  <div key={r.label} className="analysis-risk">
                    <strong>{r.label}</strong>
                    <span>{r.detail}</span>
                  </div>
                ))}
              </div>
            )}

            {report.nextActions.length > 0 && (
              <div className="analysis-actions">
                <div className="mcard-block-label" style={{ marginBottom: 2 }}>接下来做什么</div>
                {report.nextActions.map((a) => {
                  const meta = ACTION_META[a.kind] ?? ACTION_META.practice;
                  const ActionIcon = meta.icon;
                  return (
                    <Link key={`${a.kind}-${a.title}`} className="analysis-action" to={a.link}>
                      <span className="analysis-action-kind">
                        <ActionIcon width={14} height={14} />
                        {meta.label}
                      </span>
                      <span className="analysis-action-body">
                        <strong>{a.title}</strong>
                        {a.detail && <span className="small muted">{a.detail}</span>}
                      </span>
                      <IconArrowRight width={15} height={15} />
                    </Link>
                  );
                })}
              </div>
            )}
          </>
        ) : (
          <div className="analysis-evaluating">
            <BloraAvatar size={28} className="mistake-spark" />
            <span>Blora 正在评估你的学情…</span>
          </div>
        )}
      </section>

      <section className="card analysis-kp-card">
        <div className="row between" style={{ marginBottom: 10 }}>
          <div>
            <h3>知识点掌握度</h3>
            <p className="small muted" style={{ marginTop: 2 }}>从最薄弱到掌握最好</p>
          </div>
          {stats.knowledgePoints.length > 0 && (
            <span className="pill">{stats.knowledgePoints.length} 个知识点</span>
          )}
        </div>
        {sortedKps.length === 0 ? (
          <p className="muted">还没有带知识点的作答数据。</p>
        ) : (
          <>
            <div className="analysis-kp-list">
              {visibleKps.map((k) => {
                const pct = Math.round(k.mastery * 100);
                return (
                  <div key={k.name} className="analysis-kp-row">
                    <div className="row between" style={{ gap: 8 }}>
                      <span style={{ fontSize: 13.5, fontWeight: 550 }}>{k.name}</span>
                      <span className="small muted">{k.correct}/{k.attempts} 正确 · 掌握度 {pct}%</span>
                    </div>
                    <div className="bar">
                      <div
                        className="bar-fill"
                        style={{
                          width: `${Math.max(2, pct)}%`,
                          background: k.mastery < 0.5 ? "var(--danger)" : k.mastery < 0.75 ? "oklch(.7 .15 70)" : "var(--ok)",
                        }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
            {sortedKps.length > 8 && (
              <button className="btn ghost analysis-toggle" onClick={() => setShowAllKp((v) => !v)}>
                {showAllKp ? "收起" : `展开全部 ${sortedKps.length} 个知识点`}
              </button>
            )}
          </>
        )}
      </section>
    </>
  );
}
