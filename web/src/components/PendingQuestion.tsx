import { useState } from "react";
import { api, formatTime } from "../api";

export interface QuestionPrompt {
  id: string;
  text: string;
  options: string[];
  createdAt: string;
}

export function PendingQuestionCard({
  paperId,
  question,
  onSolved,
  className,
}: {
  paperId: string;
  question: QuestionPrompt;
  onSolved: () => void;
  className?: string;
}) {
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(payload: { answer?: string; skip?: boolean }) {
    setBusy(true);
    setError(null);
    try {
      await api(`/api/papers/${paperId}/answer`, {
        method: "POST",
        body: JSON.stringify({ requestId: question.id, ...payload }),
      });
      setSent(true);
      onSolved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "提交失败");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={`card${className ? ` ${className}` : ""}`} style={{ borderColor: "var(--accent)", marginTop: 12 }}>
      <div className="row between" style={{ marginBottom: 6 }}>
        <strong style={{ fontSize: 14 }}>Blora Agent 需要你确认</strong>
        <span className="small muted">{formatTime(question.createdAt)}</span>
      </div>
      <div style={{ whiteSpace: "pre-wrap", fontSize: 13.5, marginBottom: 10 }}>{question.text}</div>
      {question.options.length > 0 && (
        <div className="row" style={{ flexWrap: "wrap", gap: 8, marginBottom: 10 }}>
          {question.options.map((o) => (
            <button key={o} className="btn" disabled={busy || sent} onClick={() => submit({ answer: o })}>
              {o}
            </button>
          ))}
        </div>
      )}
      {sent ? (
        <div className="small muted">已回复。</div>
      ) : (
        <>
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <input
              className="ui-input"
              style={{ flex: "1 1 220px", minWidth: 180 }}
              value={answer}
              onChange={(e) => setAnswer(e.target.value)}
              placeholder="输入你的回答…"
              disabled={busy}
              onKeyDown={(e) => {
                if (e.key === "Enter" && answer.trim()) submit({ answer: answer.trim() });
              }}
            />
            <button
              className="btn primary"
              disabled={busy || !answer.trim()}
              onClick={() => submit({ answer: answer.trim() })}
            >
              回复
            </button>
            <button className="btn" disabled={busy} onClick={() => submit({ skip: true })}>
              跳过
            </button>
          </div>
          {error && <div className="small" style={{ color: "var(--danger)", marginTop: 6 }}>{error}</div>}
        </>
      )}
    </div>
  );
}
