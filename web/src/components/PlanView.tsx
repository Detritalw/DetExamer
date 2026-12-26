import { Link } from "react-router-dom";
import { IconArrowRight, IconCheck } from "../icons";

export interface PlanItem {
  id: string;
  title: string;
  detail: string | null;
  kind: string;
  knowledgePoint: string | null;
  targetCount: number | null;
  durationMin: number | null;
  link?: string | null;
  done: boolean;
}
export interface Plan {
  id: string;
  date: string;
  summary: string | null;
  createdAt: string;
  isToday: boolean;
  items: PlanItem[];
}

const KIND_LABEL: Record<string, string> = { review: "复习", practice: "练习", error_fix: "错题订正", new: "新内容", task: "任务" };

export function PlanView({ plan, onToggle }: { plan: Plan; onToggle: (id: string) => void }) {
  const doneCount = plan.items.filter((i) => i.done).length;
  return (
    <div className="card">
      <div className="row between" style={{ marginBottom: 10 }}>
        <div>
          <h3>{plan.isToday ? "今日学习计划" : `最近计划（${plan.date}）`}</h3>
          {plan.summary && <p style={{ marginTop: 4 }}>{plan.summary}</p>}
        </div>
        <span className="pill">{doneCount}/{plan.items.length} 已完成</span>
      </div>
      <div className="plan-list">
        {plan.items.map((it, i) => (
          <div key={it.id} className={`step ${!it.done && i === plan.items.findIndex((x) => !x.done) ? "current" : ""}`}>
            <button
              className="idx"
              style={{ background: it.done ? "var(--ok)" : undefined, color: it.done ? "#fff" : undefined, border: 0 }}
              title={it.done ? "标记为未完成" : "标记为完成"}
              onClick={() => onToggle(it.id)}
            >
              {it.done ? <IconCheck width={14} height={14} /> : i + 1}
            </button>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div className="row" style={{ gap: 8 }}>
                <strong style={{ textDecoration: it.done ? "line-through" : undefined, opacity: it.done ? 0.6 : 1 }}>{it.title}</strong>
                <span className="pill">{KIND_LABEL[it.kind] ?? it.kind}</span>
                {it.knowledgePoint && <span className="pill">{it.knowledgePoint}</span>}
                {it.targetCount != null && <span className="pill">约 {it.targetCount} 题</span>}
                {it.durationMin != null && <span className="pill">{it.durationMin} 分钟</span>}
              </div>
              {it.detail && <div className="small muted" style={{ marginTop: 3 }}>{it.detail}</div>}
            </div>
            {it.link && (
              <Link className="btn ghost" style={{ height: 28, fontSize: 12 }} to={it.link}>
                进入
                <IconArrowRight width={13} height={13} />
              </Link>
            )}
            <button className="btn ghost" style={{ height: 28, fontSize: 12 }} onClick={() => onToggle(it.id)}>{it.done ? "撤销" : "完成"}</button>
          </div>
        ))}
      </div>
    </div>
  );
}
