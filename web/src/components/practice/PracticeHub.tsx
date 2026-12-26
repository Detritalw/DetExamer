import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, formatTime } from "../../api";
import { GlassSelect } from "../ui";
import { IconArrowRight, IconClock, IconExam, IconGrid, IconNotebook } from "../../icons";
import { CustomPracticeModal } from "./CustomPracticeModal";
import { BloraPageLoader } from "../BloraLoader";
import { formatElapsed } from "./types";

interface HubPaper {
  id: string;
  title: string;
  subject: string | null;
  status: string;
  parseStatus: string;
  updatedAt: string;
  questionCount: number;
  attemptsCount: number;
  lastAccuracy: number | null;
  activeAttemptId: string | null;
  activeAttemptExamMode?: boolean | null;
}

interface ActiveAttempt {
  id: string;
  title: string;
  mode: string;
  examMode: boolean;
  paperId: string;
  answered: number;
  total: number;
  updatedAt: string;
  lastQuestionIndex?: number | null;
}

interface PlanItem {
  id: string;
  title: string;
  kind: string;
  link: string | null;
  knowledgePoint: string | null;
  done: boolean;
}

interface HubData {
  dueReviews: number;
  unmasteredMistakes: number;
  weakPoints: string[];
  knowledgePoints: Array<{ name: string; mastery: number; attempts: number }>;
  stats: { totalQuestions: number; answered: number; accuracy: number };
  activeAttempts: ActiveAttempt[];
  plan: { id: string; summary: string | null; items: PlanItem[] } | null;
  papers: HubPaper[];
}

export function PracticeHub({ onBloraPractice: _unused }: { onBloraPractice?: () => void }) {
  void _unused;
  const navigate = useNavigate();
  const [hub, setHub] = useState<HubData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [paperMode, setPaperMode] = useState<"practice" | "exam">("practice");
  const [subject, setSubject] = useState("all");
  const [keyword, setKeyword] = useState("");
  const [showDrafts, setShowDrafts] = useState(false);
  const [showAllActive, setShowAllActive] = useState(false);
  const [customOpen, setCustomOpen] = useState(false);
  const [starting, setStarting] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await api<HubData>("/api/practice/hub");
      setHub(r);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载失败");
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const startAndGo = useCallback(
    async (body: Record<string, unknown>, allowResumePrompt = true): Promise<string | null> => {
      if (starting) return null;
      setStarting(true);
      setError(null);
      try {
        const r = await api<{
          session?: { attemptId: string } | null;
          resumable?: { id: string; answered: number; total: number; elapsedSec: number } | null;
        }>("/api/practice/start", { method: "POST", body: JSON.stringify(body) });

        if (allowResumePrompt && r.resumable) {
          navigate(`/practice?attempt=${r.resumable.id}`);
          return r.resumable.id;
        }

        if (r.session?.attemptId) {
          navigate(`/practice?attempt=${r.session.attemptId}`);
          return r.session.attemptId;
        }
        return null;
      } catch (e) {
        setError(e instanceof Error ? e.message : "暂时无法开始练习");
        return null;
      } finally {
        setStarting(false);
      }
    },
    [navigate, starting],
  );

  const subjects = useMemo(() => {
    const s = new Set<string>();
    for (const p of hub?.papers ?? []) if (p.subject) s.add(p.subject);
    return Array.from(s).sort();
  }, [hub]);

  const papers = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    return (hub?.papers ?? []).filter((p) => {
      if (p.questionCount === 0) return false;
      if (!showDrafts && p.status !== "published") return false;
      if (subject !== "all" && p.subject !== subject) return false;
      if (kw && !`${p.title} ${p.subject ?? ""}`.toLowerCase().includes(kw)) return false;
      return true;
    });
  }, [hub, showDrafts, subject, keyword]);

  // Single clear recommendation for today.
  const hero = useMemo(() => {
    if (!hub) return null;
    const planItem = (hub.plan?.items ?? []).find((it) => !it.done && ["practice", "review", "error_fix"].includes(it.kind));
    if (hub.dueReviews > 0) {
      return {
        tag: "今日建议",
        title: `先复习 ${hub.dueReviews} 道到期的题`,
        desc: "几分钟就能完成。",
        actionLabel: "开始复习",
        onAction: () => navigate("/practice?review=1"),
      };
    }
    if (planItem) {
      return {
        tag: "今日计划",
        title: planItem.title,
        desc: "来自今日学习计划。",
        actionLabel: "按计划练习",
        onAction: () => {
          if (planItem.kind === "review") navigate("/practice?review=1");
          else if (planItem.link) navigate(planItem.link);
          else if (planItem.knowledgePoint) navigate(`/practice?kp=${encodeURIComponent(planItem.knowledgePoint)}`);
          else setCustomOpen(true);
        },
      };
    }
    if (hub.unmasteredMistakes > 0) {
      return {
        tag: "今日建议",
        title: `把 ${hub.unmasteredMistakes} 道未掌握的错题过一遍`,
        desc: "今日复习已完成。",
        actionLabel: "开始错题重做",
        onAction: () => startAndGo({ source: { kind: "mistakes", limit: 10 } }, false),
      };
    }
    return {
      tag: "今日建议",
      title: hub.stats.totalQuestions > 0 ? "随机抽 10 道题练练手" : "先挑一组题开始练习",
      desc: hub.weakPoints.length ? `近期可以多关注：${hub.weakPoints.slice(0, 3).join("、")}` : "",
      actionLabel: hub.stats.totalQuestions > 0 ? "开始一组练习" : "去试卷库",
      onAction: () => {
        if (hub.stats.totalQuestions > 0) startAndGo({ source: { kind: "random", limit: 10 } }, false);
        else navigate("/library");
      },
    };
  }, [hub, navigate, startAndGo]);

  if (!hub) {
    return (
      <>
        <div className="page-head"><div><div className="eyebrow">Practice</div><h1>做题</h1></div></div>
        {error ? <div className="notice err">{error}</div> : <BloraPageLoader text="正在加载…" />}
      </>
    );
  }

  const activeList = showAllActive ? hub.activeAttempts : hub.activeAttempts.slice(0, 1);

  return (
    <div className="hub-clean">
      <div className="page-head">
        <div>
          <div className="eyebrow">Practice</div>
          <h1>做题</h1>
        </div>
      </div>

      {error && <div className="notice err" style={{ marginBottom: 14 }}>{error}</div>}

      {hero && (
        <div className="hub-hero">
          <div className="hub-hero-copy">
            <span className="hub-hero-tag">{hero.tag}</span>
            <h2>{hero.title}</h2>
            <p>{hero.desc}</p>
          </div>
          <button className="btn primary hub-hero-btn" disabled={starting} onClick={hero.onAction}>
            {starting ? "正在准备…" : hero.actionLabel}
            <IconArrowRight width={16} height={16} />
          </button>
        </div>
      )}

      {activeList.length > 0 && (
        <div className="hub-resume-strip">
          {activeList.map((a) => (
            <button
              key={a.id}
              className="hub-resume-item"
              onClick={() => navigate(`/practice?attempt=${a.id}`)}
            >
              <span className="hub-resume-label">
                继续上次：<strong>{a.title}</strong>
                <span className="muted">（{a.examMode ? "考试" : "练习"} · {typeof a.lastQuestionIndex === "number" ? `做到第 ${a.lastQuestionIndex + 1} 题 · ` : ""}已答 {a.answered}/{a.total}）</span>
              </span>
              <IconArrowRight width={15} height={15} />
            </button>
          ))}
          {hub.activeAttempts.length > 1 && (
            <button className="hub-resume-more" onClick={() => setShowAllActive((v) => !v)}>
              {showAllActive ? "收起" : `还有 ${hub.activeAttempts.length - 1} 组未完成`}
            </button>
          )}
        </div>
      )}

      <div className="hub-quick-grid">
        <button
          className="hub-quick-item"
          disabled={hub.dueReviews === 0}
          onClick={() => navigate("/practice?review=1")}
        >
          <IconClock width={19} height={19} />
          <span className="hq-title">到期复习</span>
          <span className="hq-sub">{hub.dueReviews > 0 ? `${hub.dueReviews} 题待复习` : "今日已完成"}</span>
        </button>
        <button
          className="hub-quick-item"
          disabled={hub.unmasteredMistakes === 0 || starting}
          onClick={() => startAndGo({ source: { kind: "mistakes", limit: 10 } }, false)}
        >
          <IconNotebook width={19} height={19} />
          <span className="hq-title">错题重做</span>
          <span className="hq-sub">{hub.unmasteredMistakes > 0 ? `${hub.unmasteredMistakes} 道错题` : "没有错题"}</span>
        </button>
        <button
          className="hub-quick-item"
          disabled={hub.weakPoints.length === 0 || starting}
          onClick={() => startAndGo({ source: { kind: "weak", limit: 10 } }, false)}
        >
          <IconExam width={19} height={19} />
          <span className="hq-title">薄弱强化</span>
          <span className="hq-sub">{hub.weakPoints[0] ? `${hub.weakPoints[0]}${hub.weakPoints.length > 1 ? " 等" : ""}` : "暂未发现"}</span>
        </button>
        <button className="hub-quick-item" onClick={() => setCustomOpen(true)}>
          <IconGrid width={19} height={19} />
          <span className="hq-title">自由组卷</span>
          <span className="hq-sub">按条件挑题</span>
        </button>
      </div>

      {hub.papers.some((p) => p.questionCount > 0) && (
        <section className="hub-papers-section">
          <div className="hub-papers-head">
            <div className="segment">
              <button className={paperMode === "practice" ? "on" : ""} onClick={() => setPaperMode("practice")}>逐题练习</button>
              <button className={paperMode === "exam" ? "on" : ""} onClick={() => setPaperMode("exam")}>整卷考试</button>
            </div>
            <div className="hub-papers-filters">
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
                  style={{ height: 34, minWidth: 112 }}
                />
              )}
              <label className="small muted hub-draft-toggle">
                <input type="checkbox" checked={showDrafts} onChange={(e) => setShowDrafts(e.target.checked)} />
                含未发布
              </label>
            </div>
          </div>

          {papers.length === 0 ? (
            <p className="small muted" style={{ padding: "12px 2px" }}>没有符合条件的试卷。</p>
          ) : (
            <div className="hub-paper-list">
              {papers.map((p) => (
                <div key={p.id} className="hub-paper-item">
                  <div className="hub-paper-info" onClick={() => !starting && startAndGo({ paperId: p.id, examMode: paperMode === "exam" })}>
                    <div className="hub-paper-title">
                      {p.title}
                      {p.status !== "published" && <span className="pill">未发布</span>}
                    </div>
                    <div className="hub-paper-meta">
                      {p.subject || "未分科"} · {p.questionCount} 题
                      {p.lastAccuracy != null ? ` · 最近正确率 ${p.lastAccuracy}%` : ""}
                      {p.attemptsCount > 0 && !p.lastAccuracy ? ` · 做过 ${p.attemptsCount} 次` : ""}
                    </div>
                  </div>
                  {p.activeAttemptId && Boolean(p.activeAttemptExamMode ?? false) === (paperMode === "exam") ? (
                    <button className="btn" disabled={starting} onClick={() => startAndGo({ paperId: p.id, examMode: paperMode === "exam" })}>继续</button>
                  ) : (
                    <button
                      className="btn"
                      disabled={starting}
                      onClick={() => startAndGo({ paperId: p.id, examMode: paperMode === "exam" })}
                    >
                      {paperMode === "exam" ? "考试" : "开始"}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      <div className="hub-footer-link">
        <button className="annot-link primary" onClick={() => navigate("/library")}>去试卷库</button>
      </div>

      {customOpen && (
        <CustomPracticeModal
          subjects={subjects}
          knowledgePoints={hub.knowledgePoints.map((k) => k.name)}
          weakPoints={hub.weakPoints}
          onClose={() => setCustomOpen(false)}
          onStart={async (payload) => {
            await startAndGo(payload, false);
            setCustomOpen(false);
          }}
        />
      )}
    </div>
  );
}
