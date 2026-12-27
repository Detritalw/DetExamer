import { BloraPageLoader } from "../components/BloraLoader";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { IconArrowRight, IconCheck, IconLibrary, IconPractice, IconUndo } from "../icons";
import { BloraAvatar, BloraMark } from "../components/BloraAvatar";
import { api, type ConnectionInfo, type User } from "../api";
import type { Plan, PlanItem } from "../components/PlanView";

interface Dashboard {
  dueReviews: number;
  totalQuestions: number;
  accuracy: number;
  answered: number;
  papers: number;
  mistakesPending: number;
  plan: Plan | null;
}

interface NextAction {
  tag: string;
  title: string;
  desc: string;
  cta: string;
  run: () => void;
}

export function HomePage({ user, crewrouter }: { user: User; crewrouter: ConnectionInfo | null }) {
  const navigate = useNavigate();
  const [dash, setDash] = useState<Dashboard | null>(null);
  const [generating, setGenerating] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const autoTried = useRef(false);
  const connected = Boolean(crewrouter?.connected && crewrouter.status === "active");

  const load = useCallback(async () => {
    try {
      setDash(await api<Dashboard>("/api/dashboard"));
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载失败");
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const generate = useCallback(async () => {
    setGenerating(true);
    setError(null);
    try {
      const r = await api<{ plan: Plan }>("/api/plans/generate", {
        method: "POST",
        body: JSON.stringify({ dailyMinutes: 30 }),
      });
      setDash((prev) => (prev ? { ...prev, plan: r.plan } : prev));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Blora 生成计划失败");
    } finally {
      setGenerating(false);
    }
  }, []);

  useEffect(() => {
    if (!dash || !connected || generating || autoTried.current) return;
    if (dash.papers === 0 && dash.answered === 0) return;
    if (!dash.plan || !dash.plan.isToday || dash.plan.items.length === 0) {
      autoTried.current = true;
      void generate();
    }
  }, [dash, connected, generating, generate]);

  async function toggle(id: string) {
    await api(`/api/plan-items/${id}/toggle`, { method: "POST" });
    load();
  }

  // Directly start a practice session so one click lands in the runner, not another list page.
  const startSession = useCallback(async (body: Record<string, unknown>) => {
    if (starting) return;
    setStarting(true);
    setError(null);
    try {
      const r = await api<{
        session?: { attemptId: string } | null;
        resumable?: { id: string } | null;
      }>("/api/practice/start", { method: "POST", body: JSON.stringify(body) });
      const id = r.session?.attemptId || r.resumable?.id;
      if (id) navigate(`/practice?attempt=${id}`);
      else navigate("/practice");
    } catch (e) {
      setError(e instanceof Error ? e.message : "暂时无法开始练习");
    } finally {
      setStarting(false);
    }
  }, [navigate, starting]);

  const runPlanItem = useCallback((it: PlanItem) => {
    if (it.kind === "review") {
      navigate("/practice?review=1");
    } else if (it.kind === "error_fix") {
      void startSession({ source: { kind: "mistakes", limit: it.targetCount ?? 10 } });
    } else if (it.link && it.link.startsWith("/practice?")) {
      navigate(it.link);
    } else if (it.kind === "new") {
      navigate("/library");
    } else if (it.knowledgePoint) {
      void startSession({ kp: it.knowledgePoint, limit: it.targetCount ?? 10 });
    } else {
      void startSession({ source: { kind: "random", limit: it.targetCount ?? 10 } });
    }
  }, [navigate, startSession]);

  const todayLabel = new Date().toLocaleDateString("zh-CN", { month: "long", day: "numeric", weekday: "long" });

  if (!dash) {
    return (
      <>
        <div className="page-head">
          <div>
            <div className="eyebrow">今日 · {todayLabel}</div>
            <h1>你好，{user.displayName || user.username}</h1>
          </div>
        </div>
        {error ? <div className="notice err">{error}</div> : <BloraPageLoader text="正在加载…" />}
      </>
    );
  }

  const isNew = dash.papers === 0 && dash.answered === 0;

  if (isNew) {
    const steps = [
      { title: "连接 CrewRouter", desc: "登录后即可使用 Blora AI 解析与批改。", done: connected, cta: "去连接", to: "/settings" },
      { title: "上传试卷或拍照导入", desc: "拖入文件即可，自动解析完成就能直接做题。", done: dash.papers > 0, cta: "去上传", to: "/library" },
      { title: "开始做题", desc: "做错的题会自动进入错题本，之后一键重做。", done: dash.answered > 0, cta: "去做题", to: "/practice" },
    ];
    const current = steps.findIndex((s) => !s.done);
    return (
      <>
        <div className="page-head">
          <div>
            <div className="eyebrow">开始使用 · {todayLabel}</div>
            <h1>你好，{user.displayName || user.username}</h1>
            <p>三步就能开始。</p>
          </div>
        </div>
        <div className="onboard">
          {steps.map((s, i) => {
            const state = s.done ? "done" : i === current ? "current" : "todo";
            return (
              <div key={s.title} className={`onboard-step ${state}`}>
                <div className="onboard-num">{s.done ? <IconCheck width={14} height={14} /> : i + 1}</div>
                <div className="onboard-body">
                  <div className="onboard-title">
                    {s.title}
                    {s.done && <span className="pill ok">已完成</span>}
                  </div>
                  <div className="small muted">{s.desc}</div>
                </div>
                {!s.done && (
                  <Link className={`btn ${i === current ? "primary" : ""}`} to={s.to}>{s.cta}</Link>
                )}
              </div>
            );
          })}
        </div>
      </>
    );
  }

  const todayPlan = dash.plan && dash.plan.isToday ? dash.plan : null;
  const items = todayPlan?.items ?? [];
  const nextItem = items.find((i) => !i.done);

  const nextAction: NextAction = (() => {
    if (dash.dueReviews > 0) {
      return {
        tag: "现在该做的第一件事",
        title: `复习 ${dash.dueReviews} 道到期题目`,
        desc: "趁热打铁，几分钟就能完成一轮。",
        cta: `开始复习（${dash.dueReviews} 题）`,
        run: () => navigate("/practice?review=1"),
      };
    }
    if (nextItem) {
      const isMistake = nextItem.kind === "error_fix";
      return {
        tag: "今日计划 · 下一步",
        title: nextItem.title,
        desc: nextItem.detail || (isMistake ? "直接开始重做错题。" : "点下方按钮直接进入做题。"),
        cta: isMistake ? "重做错题" : "开始这一项",
        run: () => runPlanItem(nextItem),
      };
    }
    if (dash.mistakesPending > 0) {
      return {
        tag: "今日建议",
        title: `把 ${dash.mistakesPending} 道错题再过一遍`,
        desc: "今日计划已完成，趁状态好巩固一下错题。",
        cta: "开始错题重做",
        run: () => void startSession({ source: { kind: "mistakes", limit: 10 } }),
      };
    }
    return {
      tag: "今日建议",
      title: dash.totalQuestions > 0 ? "抽 10 道题保持手感" : "挑一份试卷开始练习",
      desc: dash.totalQuestions > 0 ? "今天还没有安排，随机练一组很轻松。" : "试卷解析完成后即可直接开始。",
      cta: dash.totalQuestions > 0 ? "随机练 10 题" : "去试卷库",
      run: () => {
        if (dash.totalQuestions > 0) void startSession({ source: { kind: "random", limit: 10 } });
        else navigate("/library");
      },
    };
  })();

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">今日 · {todayLabel}</div>
          <h1>你好，{user.displayName || user.username}</h1>
        </div>
      </div>

      {error && <div className="notice err" style={{ marginBottom: 12 }}>{error}</div>}
      {!connected && (
        <div className="notice" style={{ marginBottom: 12 }}>
          CrewRouter 未连接，暂时无法使用 AI 功能。
          <Link to="/settings" style={{ marginLeft: 8, fontWeight: 600, textDecoration: "underline" }}>去连接</Link>
        </div>
      )}

      <section className="today-hero-card card">
        <div style={{ minWidth: 0, flex: 1 }}>
          <span className="pill ok">{nextAction.tag}</span>
          <h2>{nextAction.title}</h2>
          <p>{nextAction.desc}</p>
        </div>
        <div className="today-hero-actions">
          <button className="btn primary today-hero-btn" disabled={starting} onClick={nextAction.run}>
            {starting ? "正在准备…" : nextAction.cta}
            <IconArrowRight width={16} height={16} />
          </button>
        </div>
      </section>

      <div className="today-layout">
        <section className="today-plan card">
          <div className="today-plan-head">
            <div className="row" style={{ gap: 10 }}>
              <BloraAvatar size={24} />
              <h2 className="today-plan-title" style={{ margin: 0 }}>今日计划</h2>
              {items.length > 0 && (
                <span className="small muted">{items.filter((i) => i.done).length}/{items.length} 已完成</span>
              )}
            </div>
            <button className="btn ghost" disabled={generating || !connected} onClick={() => generate()} title="让 Blora 重新安排今天的计划">
              {generating ? "规划中…" : "重新规划"}
            </button>
          </div>

          {generating ? (
            <div className="today-generating">
              <p className="small muted">Blora 正在规划今天的学习…</p>
            </div>
          ) : todayPlan && items.length > 0 ? (
            <div className="today-steps">
              {items.map((it, i) => (
                <div key={it.id} className={`today-step ${it.done ? "done" : ""}`}>
                  <button
                    className="today-step-idx"
                    onClick={() => toggle(it.id)}
                    title={it.done ? "标为未完成" : "标为完成"}
                    aria-label={it.done ? "标为未完成" : "标为完成"}
                  >
                    {it.done ? <IconCheck width={15} height={15} /> : i + 1}
                  </button>
                  <button type="button" className="today-step-main today-step-btn" onClick={() => !it.done && runPlanItem(it)}>
                    <strong className="today-step-title">{it.title}</strong>
                    {it.durationMin != null && <span className="small muted">约 {it.durationMin} 分钟</span>}
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <div className="today-empty-plan" style={{ padding: "18px 0" }}>
              <p className="small muted" style={{ marginBottom: 10 }}>让 Blora 按你的错题和薄弱点安排 30 分钟练习。</p>
              <button className="btn" disabled={generating || !connected} onClick={() => generate()}>
                <BloraMark width={15} height={15} />生成今日计划
              </button>
            </div>
          )}
        </section>

        <aside className="today-side">
          <button type="button" className="today-mini card" onClick={() => dash.dueReviews > 0 && navigate("/practice?review=1")} style={{ textAlign: "left", cursor: dash.dueReviews > 0 ? "pointer" : "default" }}>
            <span className="today-mini-label"><IconUndo width={14} height={14} style={{ marginRight: 4, verticalAlign: "-2px" }} />今日待复习</span>
            <span className="today-mini-num">{dash.dueReviews}</span>
            <span className="today-mini-sub">{dash.dueReviews > 0 ? "点击开始复习" : "暂无到期题目"}</span>
          </button>
          <Link className="today-mini card" to="/mistakes">
            <span className="today-mini-label">待巩固错题</span>
            <span className="today-mini-num">{dash.mistakesPending}</span>
            <span className="today-mini-sub">{dash.mistakesPending > 0 ? "去错题本重做" : "没有待巩固错题"}</span>
          </Link>
          <Link className="today-mini card" to="/analysis">
            <span className="today-mini-label">累计正确率</span>
            <span className="today-mini-num">{dash.answered > 0 ? `${Math.round(dash.accuracy * 100)}%` : "—"}</span>
            <span className="today-mini-sub">{dash.answered > 0 ? `${dash.answered} 次作答` : "还没有作答记录"}</span>
          </Link>
          <Link className="today-mini card" to="/practice" style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <span className="today-mini-label"><IconPractice width={14} height={14} style={{ marginRight: 4, verticalAlign: "-2px" }} />自由选试卷练习</span>
            <IconArrowRight width={15} height={15} />
          </Link>
          <Link className="today-mini card" to="/library" style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <span className="today-mini-label"><IconLibrary width={14} height={14} style={{ marginRight: 4, verticalAlign: "-2px" }} />导入新试卷</span>
            <IconArrowRight width={15} height={15} />
          </Link>
        </aside>
      </div>
    </>
  );
}
