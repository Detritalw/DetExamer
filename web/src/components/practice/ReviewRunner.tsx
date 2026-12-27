import { useEffect, useState } from "react";
import { api } from "../../api";
import { useFocusMode, useLeaveFocusCallback } from "../../focus";
import { useIsExitingLayer } from "../RouteTransition";
import { QuestionMaterial } from "../QuestionMaterial";
import { QuestionFigures } from "../CroppedFigure";
import { TYPE_LABEL, answerText } from "./types";
import { FocusBar } from "./FocusBar";
import { BloraPageLoader } from "../BloraLoader";

interface DueItem {
  review: { stability: number; difficulty: number; dueAt: string; reps: number; lapses: number };
  question: {
    id: string;
    paperId: string;
    number: string | null;
    type: string;
    stem: string;
    material: string | null;
    materialGroup?: string | null;
    options: { key: string; text: string }[]; figures?: Array<{ label?: string; bbox: number[]; sourceUrl: string }>;
    answer: unknown;
    explanation: string | null;
    knowledgePoints: string[];
    answerStatus: string;
  };
}

export function ReviewRunner({ onExit }: { onExit: () => void }) {
  const isExitingLayer = useIsExitingLayer();
  useFocusMode(!isExitingLayer);
  const handleExit = useLeaveFocusCallback(onExit);
  const [items, setItems] = useState<DueItem[]>([]);
  const [index, setIndex] = useState(0);
  const [revealed, setRevealed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [doneCount, setDoneCount] = useState(0);

  useEffect(() => {
    api<{ due: DueItem[] }>("/api/review/due")
      .then((r) => setItems(r.due))
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);

  const item = items[index];

  async function grade(g: number) {
    if (!item) return;
    await api(`/api/review/${item.question.id}/grade`, { method: "POST", body: JSON.stringify({ grade: g }) }).catch(() => {});
    setDoneCount((c) => c + 1);
    setRevealed(false);
    setIndex((i) => i + 1);
  }

  if (loading) {
    return (
      <div className="focus-shell">
        <FocusBar title="复习" onExit={handleExit} />
        <div className="focus-main"><BloraPageLoader text="正在加载…" inFocus /></div>
      </div>
    );
  }
  if (items.length === 0) {
    return (
      <div className="focus-shell">
        <FocusBar title="今日复习" onExit={handleExit} />
        <div className="focus-main">
          <div className="wb-card" style={{ textAlign: "center", padding: "48px 28px" }}>
            <h2>没有到期的题目</h2>
            <p className="muted" style={{ marginTop: 8 }}>做过的题会在合适的时间自动回到这里。</p>
            <button className="btn primary" style={{ marginTop: 16 }} onClick={onExit}>返回</button>
          </div>
        </div>
      </div>
    );
  }
  if (!item) {
    return (
      <div className="focus-shell">
        <FocusBar title="复习完成" onExit={handleExit} />
        <div className="focus-main">
          <div className="wb-card" style={{ textAlign: "center", padding: "48px 28px" }}>
            <h2>本次复习完成</h2>
            <p className="muted" style={{ marginTop: 8 }}>复习了 {doneCount} 道题。</p>
            <button className="btn primary" style={{ marginTop: 16 }} onClick={onExit}>完成</button>
          </div>
        </div>
      </div>
    );
  }

  const reviewGroup = item.question.materialGroup
    ? items.filter((x) => x.question.materialGroup === item.question.materialGroup)
    : [];
  const reviewGroupLabel = reviewGroup.length > 1
    ? `共用材料 · 共 ${reviewGroup.length} 题`
    : null;

  return (
    <div className="focus-shell">
      <FocusBar
        title={`到期复习 · ${index + 1} / ${items.length}`}
        onExit={handleExit}
        meta={<span className="small muted">先回忆，再看答案</span>}
      />
      <div className="focus-main">
        <div className="wb-card">
          <div className="row" style={{ gap: 8, marginBottom: 12 }}>
            <span className="pill">{TYPE_LABEL[item.question.type] ?? item.question.type}</span>
            {item.question.knowledgePoints.map((k) => <span key={k} className="pill">{k}</span>)}
          </div>
          <QuestionMaterial material={item.question.material} groupLabel={reviewGroupLabel} />
          <QuestionFigures figures={item.question.figures} />
          <div className="q-stem">{item.question.stem}</div>
          {item.question.options.length > 0 && (
            <div className="stack" style={{ marginTop: 14, gap: 8 }}>
              {item.question.options.map((o) => (
                <div key={o.key} className="review-option"><strong>{o.key}.</strong> {o.text}</div>
              ))}
            </div>
          )}
          {!revealed ? (
            <div className="row" style={{ marginTop: 22 }}>
              <button className="btn primary" style={{ height: 40, padding: "0 22px" }} onClick={() => setRevealed(true)}>显示答案</button>
            </div>
          ) : (
            <div className="focus-reveal">
              <div className="focus-answer-label">答案</div>
              <div className="focus-answer">{answerText(item.question.answer) || "（未提供）"}</div>
              {item.question.explanation && <p className="muted" style={{ marginTop: 8, whiteSpace: "pre-wrap" }}>{item.question.explanation}</p>}
              <div className="focus-grade">
                <span className="small muted">回忆得怎么样？</span>
                <button className="btn" onClick={() => grade(1)}>忘记了</button>
                <button className="btn" onClick={() => grade(2)}>困难</button>
                <button className="btn primary" onClick={() => grade(3)}>记得</button>
                <button className="btn" onClick={() => grade(4)}>很容易</button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
