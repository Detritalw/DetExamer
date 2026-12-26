import { BloraPageLoader } from "../components/BloraLoader";
import { useCallback, useEffect, useRef, useState, type ComponentType } from "react";
import { Link } from "react-router-dom";
import {
  IconArrowRight,
  IconCheck,
  IconLibrary,
  IconNotebook,
  IconPractice,
  IconUndo,
} from "../icons";
import { BloraAvatar, BloraMark } from "../components/BloraAvatar";
import { api, formatTime, type ConnectionInfo, type User } from "../api";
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

type IconComponent = ComponentType<{ width?: number | string; height?: number | string; className?: string }>;

const KIND_META: Record<string, { label: string; cta: string; icon: IconComponent }> = {
  review: { label: "复习到期", cta: "开始复习", icon: IconUndo },
  practice: { label: "练习", cta: "开始练习", icon: IconPractice },
  error_fix: { label: "错题订正", cta: "进入错题本", icon: IconNotebook },
  new: { label: "新内容", cta: "去试卷库", icon: IconLibrary },
  task: { label: "任务", cta: "进入", icon: BloraMark },
};

function itemLink(it: PlanItem): string {
  if (it.link) return it.link;
  switch (it.kind) {
    case "review":
      return "/practice?review=1";
    case "error_fix":
      return "/mistakes";
    case "new":
      return "/library";
    case "practice":
      return "/practice";
    default:
      return "/analysis";
  }
}

export function HomePage({ user, crewrouter }: { user: User; crewrouter: ConnectionInfo | null }) {
  const [dash, setDash] = useState<Dashboard | null>(null);
  const [generating, setGenerating] = useState(false);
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

  // Blora keeps today's plan fresh: auto-generate when there is no plan for today yet.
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
        <BloraPageLoader text="正在加载…" />
      </>
    );
  }

  const isNew = dash.papers === 0 && dash.answered === 0;

  // ---------- First-run onboarding ----------
  if (isNew) {
    const steps = [
      {
        title: "连接 CrewRouter",
        desc: "登录 CrewRouter 账号即可使用 AI。",
        done: connected,
        cta: "去连接",
        to: "/settings",
      },
      {
        title: "导入一份试卷",
        desc: "上传 PDF、照片、Word 或文本，Blora 解析成题目。",
        done: dash.papers > 0,
        cta: "去导入",
        to: "/library",
      },
      {
        title: "开始做题",
        desc: "做题时可批注、要提示，提交后看解析，系统自动安排复习。",
        done: dash.answered > 0,
        cta: "开始做题",
        to: "/practice",
      },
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
                  <Link className={`btn ${i === current ? "primary" : ""}`} to={s.to}>
                    {s.cta}
                  </Link>
                )}
              </div>
            );
          })}
        </div>
      </>
    );
  }

  // ---------- Today workspace ----------
  const plan = dash.plan;
  const todayPlan = plan && plan.isToday ? plan : null;
  const items = todayPlan?.items ?? [];
  const doneCount = items.filter((i) => i.done).length;
  const nextIndex = items.findIndex((i) => !i.done);
  const allDone = items.length > 0 && nextIndex === -1;

  return (
    <>
      <div className="page-head today-head">
        <div>
          <div className="eyebrow">今日 · {todayLabel}</div>
          <h1>你好，{user.displayName || user.username}</h1>
          {(generating || !plan?.summary) && (
            <p>{generating ? "Blora 正在规划接下来的学习…" : "让 Blora 为你生成今天的计划。"}</p>
          )}
        </div>
        <div className="row" style={{ gap: 8 }}>
          <button className="btn ghost" onClick={() => load()}>刷新</button>
          <button className="btn" disabled={generating || !connected} onClick={() => generate()}>
            <BloraMark width={15} height={15} />
            {generating ? "Blora 规划中…" : "让 Blora 重新规划"}
          </button>
        </div>
      </div>

      {error && <div className="notice err" style={{ marginBottom: 12 }}>{error}</div>}
      {!connected && (
        <div className="notice" style={{ marginBottom: 12 }}>
          CrewRouter 未连接，Blora 暂时无法生成计划。
          <Link to="/settings" style={{ marginLeft: 8, fontWeight: 600, textDecoration: "underline" }}>去连接</Link>
        </div>
      )}

      <div className="today-layout">
        <section className="today-plan card">
          <div className="today-plan-head">
            <div className="row" style={{ gap: 10 }}>
              <span className={`today-orb ${generating ? "busy" : ""}`}>
                <BloraAvatar size={26} />
              </span>
              <div>
                <div className="eyebrow" style={{ marginBottom: 2 }}>Blora Agent</div>
                <h2 className="today-plan-title">接下来的计划</h2>
              </div>
            </div>
            {items.length > 0 && (
              <div className="today-progress">
                <span className="pill">{doneCount}/{items.length} 已完成</span>
                <div className="today-progress-track">
                  <div style={{ width: `${items.length ? Math.round((doneCount / items.length) * 100) : 0}%` }} />
                </div>
              </div>
            )}
          </div>

          {generating ? (
            <div className="today-generating">
              <div className="today-generating-orb">
                <BloraAvatar size={30} />
              </div>
              <h3>Blora 正在规划…</h3>
              <p className="small muted">通常需要十几秒。</p>
              <div className="today-skeleton" aria-hidden="true">
                <span /><span /><span />
              </div>
            </div>
          ) : todayPlan ? (
            <>
              {todayPlan.summary && <p className="today-summary">{todayPlan.summary}</p>}
              <div className="today-steps">
                {items.map((it, i) => {
                  const meta = KIND_META[it.kind] ?? KIND_META.task;
                  const KindIcon = meta.icon;
                  const isNext = !it.done && i === nextIndex;
                  return (
                    <div key={it.id} className={`today-step ${it.done ? "done" : ""} ${isNext ? "next" : ""}`}>
                      <button
                        className="today-step-idx"
                        onClick={() => toggle(it.id)}
                        title={it.done ? "标记为未完成" : "标记为完成"}
                        aria-label={it.done ? "标记为未完成" : "标记为完成"}
                      >
                        {it.done ? <IconCheck width={15} height={15} /> : i + 1}
                      </button>
                      <Link className="today-step-main" to={itemLink(it)}>
                        <div className="today-step-top">
                          <span className="today-step-kind">
                            <KindIcon width={14} height={14} />
                            {meta.label}
                          </span>
                          {it.knowledgePoint && <span className="pill">{it.knowledgePoint}</span>}
                          {it.targetCount != null && <span className="pill">约 {it.targetCount} 题</span>}
                          {it.durationMin != null && <span className="pill">{it.durationMin} 分钟</span>}
                        </div>
                        <strong className="today-step-title">{it.title}</strong>
                        {it.detail && <span className="today-step-detail">{it.detail}</span>}
                        <span className="today-step-cta">
                          {isNext ? meta.cta : "进入"}
                          <IconArrowRight width={14} height={14} />
                        </span>
                      </Link>
                      <button className="btn ghost today-step-done" onClick={() => toggle(it.id)}>
                        {it.done ? "撤销" : "完成"}
                      </button>
                    </div>
                  );
                })}
              </div>
              {allDone && (
                <div className="today-all-done">
                  <IconCheck width={15} height={15} />
                  <span>今日计划已全部完成。</span>
                </div>
              )}
            </>
          ) : (
            <div className="today-empty-plan">
              <div className="today-empty-orb"><BloraAvatar size={30} /></div>
              <h3>还没有今日计划</h3>
              <p>让 Blora 生成今天的计划。</p>
              <button className="btn primary" disabled={generating || !connected} onClick={() => generate()}>
                <BloraMark width={15} height={15} />
                让 Blora 生成计划
              </button>
            </div>
          )}
        </section>

        <aside className="today-side">
          <Link className="today-mini card" to="/practice?review=1">
            <span className="today-mini-label">今日待复习</span>
            <span className="today-mini-num">{dash.dueReviews}</span>
            <span className="today-mini-sub">{dash.dueReviews > 0 ? "点击开始复习" : "暂无到期题目"}</span>
          </Link>
          <Link className="today-mini card" to="/mistakes">
            <span className="today-mini-label">待巩固错题</span>
            <span className="today-mini-num">{dash.mistakesPending}</span>
            <span className="today-mini-sub">{dash.mistakesPending > 0 ? "查看 Blora 错因分析" : "暂无错题"}</span>
          </Link>
          <Link className="today-mini card" to="/analysis">
            <span className="today-mini-label">累计正确率</span>
            <span className="today-mini-num">{dash.answered > 0 ? `${Math.round(dash.accuracy * 100)}%` : "—"}</span>
            <span className="today-mini-sub">{dash.answered > 0 ? `${dash.answered} 次作答` : "还没有作答记录"}</span>
          </Link>
          <div className="today-shortcuts card">
            <div className="small muted" style={{ marginBottom: 6 }}>快捷入口</div>
            {[
              { to: "/practice", label: "开始做题", icon: IconPractice },
              { to: "/mistakes", label: "错题本", icon: IconNotebook },
              { to: "/library", label: "试卷库", icon: IconLibrary },
              { to: "/agent", label: "Blora Agent", icon: BloraMark },
            ].map((s) => (
              <Link key={s.to} to={s.to} className="today-shortcut">
                <s.icon width={15} height={15} />
                <span>{s.label}</span>
                <IconArrowRight width={13} height={13} />
              </Link>
            ))}
            {todayPlan && (
              <div className="small muted" style={{ marginTop: 8 }}>
                计划生成于 {formatTime(todayPlan.createdAt)}
              </div>
            )}
          </div>
        </aside>
      </div>
    </>
  );
}
