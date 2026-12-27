import { useEffect, useRef, type RefObject } from "react";
import { IconClock, IconClose, IconUndo } from "../../icons";
import { formatDurationText, formatElapsed, formatShortDuration, type SessionResponse } from "./types";

function cellState(r: SessionResponse | undefined, current: boolean): { cls: string; label: string } {
  if (!r) return { cls: current ? "current" : "", label: "未作答" };
  if (r.gradedBy === "pending") return { cls: "draft", label: "Blora 评估中" };
  if (r.gradedBy === "draft" || r.draft) return { cls: current ? "current draft" : "draft", label: "已暂存" };
  if (r.isCorrect === 1) return { cls: current ? "current ok" : "ok", label: "正确" };
  if (r.isCorrect === 0) return { cls: current ? "current err" : "err", label: "错误" };
  return { cls: current ? "current draft" : "draft", label: "待判分" };
}

export function AnswerSheet({
  questionIds,
  questions,
  qElapsed,
  examDurationMin,
  examDurationSec,
  elapsedSec,
  index,
  responses,
  examMode,
  finished,
  onJump,
  onFinish,
  onRestart,
  onClose,
  toggleRef,
}: {
  questionIds: string[];
  questions?: Array<{ id: string; suggestedTimeSec?: number | null }>;
  qElapsed?: Record<string, number>;
  examDurationMin?: number | null;
  examDurationSec?: number | null;
  elapsedSec?: number;
  index: number;
  responses: Record<string, SessionResponse>;
  examMode: boolean;
  finished: boolean;
  onJump: (i: number) => void;
  onFinish: () => void;
  onRestart?: () => void;
  onClose: () => void;
  /** The 答题卡 toggle button that opens this popover; clicking it toggles rather than dismiss-and-reopen. */
  toggleRef?: RefObject<HTMLButtonElement | null>;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node | null;
      if (!t) return;
      if (panelRef.current && panelRef.current.contains(t)) return;
      if (toggleRef?.current && toggleRef.current.contains(t)) return;
      onClose();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown);
    };
  }, [onClose, toggleRef]);

  const entries = questionIds.map((id) => responses[id]).filter(Boolean) as SessionResponse[];
  const filledCount = entries.filter((r) => {
    const a = r.answer;
    return a != null && a !== "" && !(Array.isArray(a) && a.length === 0);
  }).length;
  const correctCount = entries.filter((r) => r.isCorrect === 1).length;
  const wrongCount = entries.filter((r) => r.isCorrect === 0).length;

  const suggestedById = new Map((questions ?? []).map((q) => [q.id, q.suggestedTimeSec ?? null]));
  const hasSuggested = Array.from(suggestedById.values()).some((v) => typeof v === "number" && v > 0);
  const hasAnyTimeInfo = hasSuggested || (examDurationSec != null && examDurationSec > 0);
  const examTotal = examDurationSec ?? null;
  const remaining = examTotal != null && elapsedSec != null ? examTotal - elapsedSec : null;

  return (
    <div className="answer-sheet-pop glass" ref={panelRef}>
      <div className="row between" style={{ marginBottom: 12 }}>
        <strong style={{ fontSize: 15 }}>答题卡</strong>
        <button className="icon-btn" style={{ width: 28, height: 28 }} onClick={onClose} aria-label="关闭答题卡"><IconClose width={14} height={14} /></button>
      </div>

      {examTotal != null && remaining != null && (
        <div className="sheet-time-summary">
          <div className="row between small">
            <span className="muted"><IconClock width={13} height={13} />考试时长</span>
            <strong>{examDurationMin ?? Math.round(examTotal / 60)} 分钟</strong>
          </div>
          <div className="row between small">
            <span className="muted">已用 / 剩余</span>
            <strong className={remaining < 0 ? "err-text" : ""}>
              {formatElapsed(elapsedSec ?? 0)} / {remaining < 0 ? `超时 ${formatElapsed(-remaining)}` : formatElapsed(remaining)}
            </strong>
          </div>
        </div>
      )}

      <div className="sheet-grid">
        {questionIds.map((qid, i) => {
          const st = cellState(responses[qid], i === index);
          const suggested = suggestedById.get(qid) ?? null;
          const spent = qElapsed?.[qid] ?? null;
          const over = suggested != null && spent != null && spent > suggested;
          const tipParts = [`第 ${i + 1} 题`, st.label];
          if (suggested != null) tipParts.push(`建议用时 ${formatDurationText(suggested)}`);
          if (spent != null) tipParts.push(`本题已用 ${formatElapsed(spent)}`);
          return (
            <button
              key={qid}
              className={`sheet-cell${suggested != null ? " with-time" : ""} ${st.cls}${over && !finished ? " over-time" : ""}`}
              onClick={() => { onJump(i); onClose(); }}
              title={tipParts.join(" · ")}
            >
              <span>{i + 1}</span>
              {suggested != null && <span className="sheet-cell-time">{formatShortDuration(suggested)}</span>}
            </button>
          );
        })}
      </div>
      {hasAnyTimeInfo && (
        <div className="small muted" style={{ marginTop: 8, fontSize: 11.5 }}>
          {hasSuggested ? "格内小字为该题建议用时（悬停查看详情）" : "悬停题号可查看用时详情"}
        </div>
      )}
      <div className="sheet-legend small muted">
        {examMode && !finished ? (
          <>
            <span><i className="lg draft" />已暂存</span>
            <span><i className="lg current" />当前</span>
            <span><i className="lg empty" />未答</span>
          </>
        ) : (
          <>
            <span><i className="lg ok" />正确 {correctCount}</span>
            <span><i className="lg err" />错误 {wrongCount}</span>
            <span><i className="lg draft" />待判/已暂存</span>
            <span><i className="lg empty" />未答</span>
          </>
        )}
      </div>
      <div className="small muted" style={{ margin: "10px 0 12px" }}>已填写 {filledCount} 题</div>
      {!finished && (
        <>
          <button className="btn primary" style={{ width: "100%" }} onClick={onFinish}>
            {examMode ? "交卷并判分" : "完成练习"}
          </button>
          {onRestart && (
            <button className="btn ghost" style={{ width: "100%", marginTop: 8, justifyContent: "center" }} onClick={onRestart}>
              <IconUndo width={14} height={14} /><span>重新开始本次练习</span>
            </button>
          )}
        </>
      )}
      {finished && (
        <button className="btn" style={{ width: "100%" }} onClick={onClose}>关闭</button>
      )}
    </div>
  );
}
