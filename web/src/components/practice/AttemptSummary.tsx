import { useMemo, useState } from "react";
import { api } from "../../api";
import { Markdown } from "../Markdown";
import { IconCheck } from "../../icons";
import { TYPE_LABEL, answerText, formatElapsed, isInkAnswer, isUnansweredValue, type AttemptSession, type SessionResponse } from "./types";
import { InkAnswerView } from "./HandwritingPad";
import { QuestionFigures } from "../CroppedFigure";

function resToView(r: SessionResponse | undefined): { isCorrect: number | null; selfGrade: string | null; aiFeedback: string | null; officialAnswer: unknown; explanation: string | null; answerStatus?: string | null; errorCause: string | null; gradedBy: string } | undefined {
  if (!r) return undefined;
  return {
    isCorrect: r.isCorrect,
    selfGrade: r.selfGrade,
    aiFeedback: r.aiFeedback,
    officialAnswer: r.officialAnswer,
    explanation: r.explanation ?? null,
    answerStatus: r.answerStatus,
    errorCause: r.errorCause,
    gradedBy: r.gradedBy,
  };
}

export function AttemptSummary({
  session,
  onRefresh,
  onRetryQuestionIds,
  onRetryWholePaper,
  onHub,
}: {
  session: AttemptSession;
  onRefresh: () => Promise<void>;
  onRetryQuestionIds: (questionIds: string[]) => Promise<void>;
  onRetryWholePaper: () => Promise<void>;
  onHub: () => void;
}) {
  const [expanded, setExpanded] = useState<Set<string>>(() => {
    const s = new Set<string>();
    session.questions.forEach((q) => {
      const r = session.responses[q.id];
      if (!r || r.isCorrect !== 1) s.add(q.id);
    });
    return s;
  });
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [actionBusy, setActionBusy] = useState(false);

  const pendingCount = useMemo(
    () => session.questions.filter((q) => session.responses[q.id]?.gradedBy === "pending").length,
    [session],
  );
  const total = session.questions.length;
  const objectiveQs = session.questions.filter((q) => !q.composition);
  const answeredCount = session.questions.filter((q) => !isUnansweredValue(session.responses[q.id]?.answer)).length;
  const correctCount = objectiveQs.filter((q) => session.responses[q.id]?.isCorrect === 1).length;
  const wrongCount = objectiveQs.filter((q) => session.responses[q.id]?.isCorrect === 0).length;
  const judgedCount = correctCount + wrongCount;
  const accuracy = judgedCount ? Math.round((correctCount / judgedCount) * 100) : null;
  const wrongIds = session.questions
    .filter((q) => {
      if (q.composition) return false;
      const r = session.responses[q.id];
      return !r || r.isCorrect !== 1;
    })
    .map((q) => q.id);

  async function regrade(qid: string, selfGrade: string, current: SessionResponse | undefined, compositionScore?: number) {
    setBusyIds((s) => new Set(s).add(qid));
    try {
      await api(`/api/attempts/${session.attemptId}/responses/${qid}`, {
        method: "POST",
        body: JSON.stringify({
          answer: current?.answer ?? null,
          confidence: current?.confidence ?? null,
          selfGrade,
          ...(compositionScore !== undefined ? { compositionScore } : {}),
          errorCause: current?.errorCause ?? null,
          forceGrade: true,
        }),
      });
      await onRefresh();
    } finally {
      setBusyIds((s) => {
        const next = new Set(s);
        next.delete(qid);
        return next;
      });
    }
  }

  async function saveCause(qid: string, cause: string, current: SessionResponse | undefined) {
    await api(`/api/attempts/${session.attemptId}/responses/${qid}`, {
      method: "POST",
      body: JSON.stringify({
        answer: current?.answer ?? null,
        confidence: current?.confidence ?? null,
        selfGrade: current?.selfGrade ?? null,
        errorCause: cause,
        forceGrade: true,
      }),
    }).catch(() => {});
    await onRefresh();
  }

  return (
    <div className="focus-main attempt-summary">
      <div className="wb-card summary-hero">
        <div className="row between" style={{ flexWrap: "wrap", gap: 12 }}>
          <div>
            <span className="pill ok"><IconCheck width={12} height={12} />{session.examMode ? "考试已交卷" : "练习已完成"}</span>
            <h2 style={{ marginTop: 10, fontSize: 24 }}>{session.title}</h2>
            <div className="small muted" style={{ marginTop: 4 }}>用时 {formatElapsed(session.elapsedSec)} · 共 {total} 题</div>
          </div>
          <div className="summary-numbers">
            {session.scoreTotals ? (
              <div className="summary-num"><strong>{session.scoreTotals.earned} / {session.scoreTotals.max}</strong><span>卷面得分</span></div>
            ) : null}
            <div className="summary-num"><strong>{accuracy != null ? `${accuracy}%` : "—"}</strong><span>正确率</span></div>
            <div className="summary-num"><strong className="ok-text">{correctCount}</strong><span>答对</span></div>
            <div className="summary-num"><strong className="err-text">{wrongCount}</strong><span>答错</span></div>
            <div className="summary-num"><strong>{total - answeredCount}</strong><span>未作答</span></div>
          </div>
        </div>
        {pendingCount > 0 && (
          <div className="notice summary-pending">Blora 正在评估主观题（剩余 {pendingCount} 题）…</div>
        )}
      </div>

      <div className="row summary-actions" style={{ flexWrap: "wrap", gap: 10, margin: "16px 0" }}>
        {wrongIds.length > 0 && (
          <button
            className="btn primary"
            disabled={actionBusy}
            onClick={async () => {
              setActionBusy(true);
              try { await onRetryQuestionIds(wrongIds); } finally { setActionBusy(false); }
            }}
          >
            重做错题（{wrongIds.length} 题）
          </button>
        )}
        {session.paper?.id && session.mode === "paper" && (
          <button
            className="btn"
            disabled={actionBusy}
            onClick={async () => {
              setActionBusy(true);
              try { await onRetryWholePaper(); } finally { setActionBusy(false); }
            }}
          >
            再做一遍
          </button>
        )}
        <button className="btn" onClick={onHub}>返回做题中心</button>
      </div>

      <div className="stack">
        {session.questions.map((q, idx) => {
          const r = session.responses[q.id];
          const view = resToView(r);
          const open = expanded.has(q.id);
          const isPending = view?.gradedBy === "pending";
          const verdictLabel = r?.gradedBy === "pending"
            ? (q.composition ? "Blora 评分中" : "Blora 评估中")
            : q.composition
              ? (r?.scoreEarned != null ? `得分 ${r.scoreEarned}/${r.scoreMax ?? q.composition.maxScore}` : "未作答")
              : !view
                ? "未作答"
                : view.isCorrect === 1
                  ? "正确"
                  : view.isCorrect === 0
                    ? (view.selfGrade === "partial" ? "部分正确" : "错误")
                    : "待自评";
          const verdictTone = isPending || !view || view.isCorrect == null ? "" : view.isCorrect === 1 ? "ok" : "err";
          return (
            <div key={q.id} className="wb-card summary-row">
              <div className="row between" style={{ cursor: "pointer", flexWrap: "wrap", gap: 8 }} onClick={() => {
                setExpanded((prev) => {
                  const next = new Set(prev);
                  if (next.has(q.id)) next.delete(q.id);
                  else next.add(q.id);
                  return next;
                });
              }}>
                <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                  <span className={`pill ${verdictTone}`}>{verdictLabel}</span>
                  <span className="pill">{q.composition ? "考场作文" : (TYPE_LABEL[q.type] ?? q.type)}</span>
                  {q.composition && q.number && <span className="small muted">第 {q.number} 题 · 满分 {q.composition.maxScore} 分</span>}
                  <span className="small muted">第 {q.number ?? idx + 1} 题</span>
                  {q.knowledgePoints.slice(0, 3).map((k) => <span key={k} className="pill">{k}</span>)}
                </div>
                <span className="small muted">{open ? "收起" : "展开详情"}</span>
              </div>
              {open && (
                <div className="summary-detail">
                  <div className="summary-stem">{q.stem}</div>
                  <QuestionFigures figures={q.figures} maxHeight={220} />
                  {q.options.length > 0 && (
                    <div className="small muted" style={{ marginTop: 6 }}>
                      {q.options.map((o) => `${o.key}. ${o.text}`).join("　")}
                    </div>
                  )}
                  {isInkAnswer(r?.answer) ? (
                    <div className="small" style={{ marginTop: 10 }}>
                      <div className="muted" style={{ marginBottom: 6 }}>你的作答</div>
                      <InkAnswerView answer={r.answer} />
                    </div>
                  ) : (
                    <div className="small" style={{ marginTop: 10 }}>
                      <span className="muted">你的作答：</span>{answerText(r?.answer) || <span className="muted">（未作答）</span>}
                    </div>
                  )}
                  <div className="small" style={{ marginTop: 4 }}>
                    {q.composition ? (
                      <span>
                        <span className="muted">作文评分：</span>
                        <strong>
                          {r?.scoreEarned != null ? `${r.scoreEarned} / ${r.scoreMax ?? q.composition.maxScore} 分` : "待评分"}
                        </strong>
                        <span className="muted">（按{q.composition.label}满分折算）</span>
                      </span>
                    ) : (
                      <>
                        <span className="muted">正确答案：</span><strong>{answerText(view?.officialAnswer) || "（未提供）"}</strong>
                        {view?.answerStatus && view.answerStatus !== "confirmed" && (
                          <span className="pill warn" style={{ marginLeft: 8 }}>{view.answerStatus === "ai-derived" ? "AI 推导" : "待确认"}</span>
                        )}
                      </>
                    )}
                  </div>
                  {view?.aiFeedback && (
                    <div style={{ marginTop: 10 }}>
                      <div className="small muted">{q.composition ? "Blora 评分意见" : "Blora 评估意见"}</div>
                      <Markdown text={view.aiFeedback} className="md-inline" />
                    </div>
                  )}
                  {view?.explanation && <div className="small" style={{ marginTop: 8, whiteSpace: "pre-wrap" }}><span className="muted">解析：</span>{view.explanation}</div>}
                  <div className="row" style={{ marginTop: 12, flexWrap: "wrap", gap: 6 }}>
                    {q.composition ? (
                      <>
                        <span className="small muted">手动改分</span>
                        <input
                          type="number"
                          min={0}
                          max={q.composition.maxScore}
                          step={0.5}
                          defaultValue={r?.scoreEarned ?? ""}
                          aria-label="作文得分"
                          disabled={busyIds.has(q.id)}
                          style={{ width: 76, height: 32, padding: "0 8px", borderRadius: 8, border: "1px solid var(--line-strong)", background: "var(--field)" }}
                          onKeyDown={(e) => {
                            if (e.key !== "Enter") return;
                            const v = Number((e.target as HTMLInputElement).value);
                            if (Number.isFinite(v)) void regrade(q.id, "self", r, Math.max(0, Math.min(q.composition!.maxScore, v)));
                          }}
                        />
                        <span className="small muted">/ {q.composition.maxScore} 分（回车确认）</span>
                      </>
                    ) : (
                      (q.type === "essay" || q.type === "fill" || view?.isCorrect != null) && (
                        <>
                          <span className="small muted">自评</span>
                          {[["correct", "正确"], ["partial", "部分正确"], ["wrong", "错误"]].map(([k, v]) => (
                            <button
                              key={k}
                              className={`pick-chip ${view?.selfGrade === k && view.gradedBy === "self" ? "on" : ""}`}
                              disabled={busyIds.has(q.id)}
                              onClick={() => regrade(q.id, k, r)}
                            >
                              {v}
                            </button>
                          ))}
                        </>
                      )
                    )}
                    {view?.isCorrect === 0 && !q.composition && (
                      <span className="row" style={{ gap: 6, marginLeft: 8, flexWrap: "wrap" }}>
                        <span className="small muted">错因</span>
                        {[["concept", "概念不清"], ["calc", "计算失误"], ["misread", "审题错误"], ["memory", "记忆缺口"]].map(([k, v]) => (
                          <button key={k} className={`pick-chip ${r?.errorCause === k ? "on" : ""}`} onClick={() => saveCause(q.id, k, r)}>{v}</button>
                        ))}
                      </span>
                    )}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
