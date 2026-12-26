import { useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { api } from "../api";
import { useFocusMode, useLeaveFocusCallback } from "../focus";
import { FocusBar } from "../components/practice/FocusBar";
import { BloraPageLoader } from "../components/BloraLoader";
import { useIsExitingLayer } from "../components/RouteTransition";
import { PracticeHub } from "../components/practice/PracticeHub";
import { PracticeRunner } from "../components/practice/PracticeRunner";
import { ReviewRunner } from "../components/practice/ReviewRunner";

export function PracticePage() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();

  const attemptId = params.get("attempt") || params.get("resume");
  const paperId = params.get("paper");
  const kp = params.get("kp") ?? undefined;
  const n = params.get("n") ?? undefined;
  const questionId = params.get("question") ?? undefined;
  const from = params.get("from") ?? undefined;
  const mode = params.get("mode") === "exam" ? "exam" : "practice";
  const review = params.get("review") === "1";


  const exitToHub = () => {
    if (from === "mistakes") navigate("/mistakes");
    else setParams({});
  };

  if (review) return <ReviewRunner onExit={() => setParams({})} />;

  if (attemptId) {
    return (
      <PracticeRunner
        key={attemptId}
        attemptId={attemptId}
        initialQuestionId={questionId ?? null}
        onExitToHub={() => {
          if (from === "mistakes") navigate("/mistakes");
          else navigate("/practice");
        }}
      />
    );
  }

  if (paperId || kp) {
    return (
      <StartBySpec
        paperId={paperId ?? undefined}
        kp={kp}
        limit={n ? Math.max(1, Number(n) || 0) : undefined}
        questionId={questionId}
        examMode={mode === "exam"}
        onStarted={(id, startQuestionId) => {
          const next = new URLSearchParams({ attempt: id });
          if (startQuestionId) next.set("question", startQuestionId);
          if (from) next.set("from", from);
          setParams(next, { replace: true });
        }}
        onCancel={exitToHub}
      />
    );
  }

  return <PracticeHub />;
}

function StartBySpec({
  paperId,
  kp,
  limit,
  questionId,
  examMode,
  onStarted,
  onCancel,
}: {
  paperId?: string;
  kp?: string;
  limit?: number;
  questionId?: string;
  examMode: boolean;
  onStarted: (attemptId: string, questionId?: string) => void;
  onCancel: () => void;
}) {
  const isExitingLayer = useIsExitingLayer();
  useFocusMode(!isExitingLayer);
  const handleCancel = useLeaveFocusCallback(onCancel);
  const [error, setError] = useState<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);
  const doneKeyRef = useRef<string | null>(null);
  const specKey = JSON.stringify([paperId, kp, limit, questionId, examMode, retryToken]);

  useEffect(() => {
    if (isExitingLayer || doneKeyRef.current === specKey) return;
    doneKeyRef.current = specKey;
    let alive = true;

    (async () => {
      try {
        const baseBody: Record<string, unknown> = { examMode };
        if (paperId) baseBody.paperId = paperId;
        if (kp) baseBody.kp = kp;
        if (limit) baseBody.limit = limit;
        if (questionId) {
          baseBody.questionIds = [questionId];
          baseBody.forceNew = true;
        }

        const r = await api<{
          session?: { attemptId: string } | null;
          resumable?: { id: string; answered: number; total: number; elapsedSec: number } | null;
        }>("/api/practice/start", { method: "POST", body: JSON.stringify(baseBody) });

        if (!alive) return;

        if (!questionId && r.resumable) {
          // Resume in place: PracticeRunner restores lastQuestionIndex / lastQuestionId and elapsed time.
          onStarted(r.resumable.id);
          return;
        }

        if (r.session?.attemptId) onStarted(r.session.attemptId, questionId);
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : "无法开始练习");
      }
    })();

    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [specKey, isExitingLayer]);

  if (!error) {
    return (
      <div className="focus-shell">
        <FocusBar title="准备练习" onExit={handleCancel} />
        <div className="focus-main"><BloraPageLoader text="正在加载…" inFocus /></div>
      </div>
    );
  }

  return (
    <div className="focus-shell">
      <FocusBar title="开始练习" onExit={handleCancel} />
      <div className="focus-main">
        <div className="wb-card" style={{ textAlign: "center", padding: "40px 24px" }}>
          <p className="notice err">{error}</p>
          <div className="row" style={{ justifyContent: "center", marginTop: 14, gap: 8 }}>
            <button className="btn" onClick={onCancel}>返回做题中心</button>
            <button className="btn primary" onClick={() => { setError(null); doneKeyRef.current = null; setRetryToken((t) => t + 1); }}>重试</button>
          </div>
        </div>
      </div>
    </div>
  );
}
