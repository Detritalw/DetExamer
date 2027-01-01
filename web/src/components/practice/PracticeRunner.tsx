import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import { api, authHeaders, withBasePath } from "../../api";
import { useConfirm } from "../ui";
import { useFocusMode, useLeaveFocusCallback } from "../../focus";
import { useIsExitingLayer } from "../RouteTransition";
import { IconArrowLeft, IconArrowRight, IconCheck, IconClock, IconGrid } from "../../icons";
import { BloraAvatar } from "../BloraAvatar";
import { Markdown } from "../Markdown";
import { QuestionCard, type LiveAnnotationEvent } from "./QuestionCard";
import { AgentPanel } from "./AgentPanel";
import { AnswerSheet } from "./AnswerSheet";
import { AttemptSummary } from "./AttemptSummary";
import { FocusBar } from "./FocusBar";
import { useIsNarrow, useBodyScrollLock } from "../../layout";
import { BloraPageLoader } from "../BloraLoader";
import {
  TYPE_LABEL,
  answerText,
  formatDurationText,
  formatElapsed,
  isInkAnswer,
  isUnansweredValue,
  type AttemptSession,
  type SessionResponse,
} from "./types";
import { InkAnswerView } from "./HandwritingPad";
import type { CSSProperties, PointerEvent as ReactPointerEvent } from "react";

function toSubmitResult(r: SessionResponse | undefined) {
  if (!r || r.gradedBy === "draft") return undefined;
  if (r.gradedBy === "pending") return undefined;
  return r;
}

function attemptPosStorageKey(attemptId: string) {
  return `detexam_attempt_progress_${attemptId}`;
}

function attemptQtimeStorageKey(attemptId: string) {
  return `detexam_attempt_qtime_${attemptId}`;
}

export function PracticeRunner({
  attemptId,
  initialQuestionId,
  onExitToHub,
}: {
  attemptId: string;
  initialQuestionId?: string | null;
  onExitToHub: () => void;
}) {
  const isExitingLayer = useIsExitingLayer();
  useFocusMode(!isExitingLayer);

  const navigate = useNavigate();
  const confirm = useConfirm();
  const [session, setSession] = useState<AttemptSession | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [index, setIndex] = useState(0);
  const [answers, setAnswers] = useState<Record<string, unknown>>({});
  const [confidence, setConfidence] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [agentOpen, setAgentOpen] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const narrow = useIsNarrow();
  useBodyScrollLock(narrow && agentOpen);
  useEffect(() => {
    if (!narrow || !agentOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setAgentOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [narrow, agentOpen]);
  const sheetBtnRef = useRef<HTMLButtonElement | null>(null);
  const [agentWidth, setAgentWidth] = useState<number | null>(() => {
    try { const v = Number(localStorage.getItem("detexam_agent_w")); return v >= 260 && v <= 560 ? v : null; } catch { return null; }
  });
  const resizeRef = useRef<{ startX: number; startW: number } | null>(null);
  const onAgentResizeDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const panel = (e.currentTarget.parentElement as HTMLElement) ?? null;
    const startW = panel ? panel.getBoundingClientRect().width : (agentWidth ?? 360);
    resizeRef.current = { startX: e.clientX, startW };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onAgentResizeMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const st = resizeRef.current;
    if (!st) return;
    const maxW = Math.min(560, Math.max(300, window.innerWidth * 0.5));
    const next = Math.round(Math.min(maxW, Math.max(280, st.startW + (st.startX - e.clientX))));
    setAgentWidth(next);
    try { localStorage.setItem("detexam_agent_w", String(next)); } catch {}
  };
  const onAgentResizeUp = () => { resizeRef.current = null; };
  const onAgentResizeReset = () => { setAgentWidth(null); try { localStorage.removeItem("detexam_agent_w"); } catch {} };
  const [autoExplainKey, setAutoExplainKey] = useState(0);
  const [annotationsVersion, setAnnotationsVersion] = useState(0);
  const [liveAnnotationEvents, setLiveAnnotationEvents] = useState<LiveAnnotationEvent[]>([]);
  const liveAnnotationSeq = useRef(0);
  const [elapsed, setElapsed] = useState(0);
  const [qElapsed, setQElapsed] = useState<Record<string, number>>({});
  const latestQidRef = useRef<string | null>(null);
  const qElapsedRef = useRef(qElapsed);
  qElapsedRef.current = qElapsed;
  const latestIndexRef = useRef(0);
  latestIndexRef.current = index;
  const elapsedRef = useRef(0);
  elapsedRef.current = elapsed;
  const [slideDir, setSlideDir] = useState<"next" | "prev">("next");

  const draftTimer = useRef<number | null>(null);
  const focusMainRef = useRef<HTMLDivElement | null>(null);
  const sessionRef = useRef<AttemptSession | null>(null);
  sessionRef.current = session;
  const answersRef = useRef(answers);
  answersRef.current = answers;
  const confidenceRef = useRef(confidence);
  confidenceRef.current = confidence;

  const applySession = useCallback((s: AttemptSession) => {
    setSession(s);
    const nextAnswers: Record<string, unknown> = {};
    const nextConf: Record<string, string> = {};
    for (const [qid, r] of Object.entries(s.responses)) {
      if (r.answer !== undefined) nextAnswers[qid] = r.answer;
      if (r.confidence) nextConf[qid] = r.confidence;
    }
    if (!s.finished) {
      try {
        const raw = localStorage.getItem(attemptPosStorageKey(s.attemptId));
        if (raw) {
          const saved = JSON.parse(raw) as { answers?: Record<string, unknown> };
          for (const [k, v] of Object.entries(saved.answers ?? {})) {
            if (nextAnswers[k] === undefined && !isUnansweredValue(v)) nextAnswers[k] = v;
          }
        }
      } catch {}
    }
    setAnswers(nextAnswers);
    setConfidence(nextConf);
    setElapsed(s.elapsedSec);
    const nextQElapsed: Record<string, number> = {};
    for (const [qid, r] of Object.entries(s.responses)) {
      if (typeof r.timeMs === "number" && r.timeMs > 0) nextQElapsed[qid] = Math.round(r.timeMs / 1000);
    }
    if (!s.finished) {
      try {
        const raw = localStorage.getItem(attemptQtimeStorageKey(s.attemptId));
        if (raw) {
          const saved = JSON.parse(raw) as Record<string, unknown>;
          for (const [k, v] of Object.entries(saved)) {
            if (typeof v === "number" && v > 0) nextQElapsed[k] = Math.max(nextQElapsed[k] ?? 0, Math.floor(v));
          }
        }
      } catch {}
    }
    setQElapsed(nextQElapsed);
  }, []);

  const loadSession = useCallback(async () => {
    try {
      const s = await api<AttemptSession>(`/api/attempts/${attemptId}`);
      applySession(s);
      setError(null);
      return s;
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载失败");
      return null;
    } finally {
      setLoading(false);
    }
  }, [attemptId, applySession]);

  useEffect(() => {
    setLoading(true);
    loadSession().then((s) => {
      if (!s) return;
      let target = 0;
      if (initialQuestionId) {
        const idx = s.questions.findIndex((q) => q.id === initialQuestionId);
        if (idx >= 0) target = idx;
      } else if (!s.finished) {
        let localIdx = -1;
        try {
          const raw = localStorage.getItem(attemptPosStorageKey(s.attemptId));
          if (raw) {
            const j = JSON.parse(raw) as { index?: number };
            if (typeof j?.index === "number") localIdx = j.index;
          }
        } catch {}
        const serverIdx = typeof s.lastQuestionIndex === "number" ? s.lastQuestionIndex : -1;
        const cand = serverIdx >= 0 ? serverIdx : localIdx;
        if (s.lastQuestionId) {
          const byId = s.questions.findIndex((q) => q.id === s.lastQuestionId);
          if (byId >= 0) target = byId;
          else if (cand >= 0) target = cand;
        } else if (cand >= 0) target = cand;
        else {
          // Legacy attempt without recorded position: land on first unanswered question.
          const firstUn = s.questions.findIndex((q) => {
            const r = s.responses[q.id];
            return !r || (isUnansweredValue(r.answer) && !r.answered && !r.draft);
          });
          if (firstUn > 0) target = firstUn;
        }
        if (target < 0 || target >= s.questions.length) target = 0;
      }
      latestIndexRef.current = target;
      setIndex(target);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attemptId]);

  useEffect(() => {
    const t = setInterval(() => {
      const s = sessionRef.current;
      if (!s?.finished && document.visibilityState !== "hidden") {
        setElapsed((e) => e + 1);
        const qid = latestQidRef.current;
        if (qid) {
          setQElapsed((prev) => ({ ...prev, [qid]: (prev[qid] ?? 0) + 1 }));
        }
      }
    }, 1000);
    return () => clearInterval(t);
  }, []);

  // Persist per-question active time so resuming an attempt keeps each question's spent time.
  useEffect(() => {
    const s = session;
    if (!s || s.finished) return;
    const t = window.setTimeout(() => {
      try {
        localStorage.setItem(attemptQtimeStorageKey(s.attemptId), JSON.stringify(qElapsedRef.current));
      } catch {}
    }, 1500);
    return () => window.clearTimeout(t);
  }, [qElapsed, session?.attemptId, session?.finished]);

  // Mobile focus: each new question starts at the top of the reading column.
  useEffect(() => {
    focusMainRef.current?.scrollTo({ top: 0 });
  }, [index]);

  // Poll while Blora is grading subjective questions in the background.
  const hasPending = Boolean(session?.finished && Object.values(session.responses).some((r) => r.gradedBy === "pending"));
  useEffect(() => {
    if (!hasPending) return;
    const t = setInterval(async () => {
      try {
        const s = await api<AttemptSession>(`/api/attempts/${attemptId}`);
        setSession(s);
      } catch {
        // ignore transient poll failure
      }
    }, 2000);
    return () => clearInterval(t);
  }, [hasPending, attemptId]);

  const saveDraftNow = useCallback(async (qid: string) => {
    const s = sessionRef.current;
    if (!s || !s.examMode || s.finished) return;
    const ans = answersRef.current[qid];
    const conf = confidenceRef.current[qid] ?? null;
    try {
      const r = await api<{ answered?: boolean; gradedBy?: string }>(`/api/attempts/${s.attemptId}/responses/${qid}`, {
        method: "POST",
        body: JSON.stringify({ answer: ans ?? null, confidence: conf, timeMs: (qElapsedRef.current[qid] ?? 0) * 1000 }),
      });
      setSession((prev) => {
        if (!prev) return prev;
        const prevR = prev.responses[qid];
        return {
          ...prev,
          responses: {
            ...prev.responses,
            [qid]: {
              ...(prevR ?? ({} as SessionResponse)),
              answer: ans ?? null,
              confidence: conf,
              gradedBy: prevR && prevR.gradedBy !== "draft" ? prevR.gradedBy : (r.gradedBy ?? "draft"),
              draft: true,
              answered: Boolean(r.answered),
              isCorrect: null,
            },
          },
        };
      });
    } catch {
      // ignore autosave transient failures
    }
  }, []);

  const scheduleDraftSave = useCallback(
    (qid: string) => {
      const s = sessionRef.current;
      if (!s || !s.examMode || s.finished) return;
      if (draftTimer.current) window.clearTimeout(draftTimer.current);
      draftTimer.current = window.setTimeout(() => {
        void saveDraftNow(qid);
      }, 600);
    },
    [saveDraftNow],
  );

  useEffect(() => {
    return () => {
      if (draftTimer.current) window.clearTimeout(draftTimer.current);
    };
  }, []);

  const flushCurrentDraft = useCallback(async () => {
    if (draftTimer.current) {
      window.clearTimeout(draftTimer.current);
      draftTimer.current = null;
    }
    const s = sessionRef.current;
    const q = s?.questions[index];
    if (s?.examMode && !s.finished && q) await saveDraftNow(q.id);
  }, [index, saveDraftNow]);

  const persistLocalSnapshot = useCallback((idx: number, ansMap: Record<string, unknown>) => {
    const s = sessionRef.current;
    if (!s || s.finished) return;
    const q = s.questions[idx];
    if (!q) return;
    try {
      localStorage.setItem(
        attemptPosStorageKey(s.attemptId),
        JSON.stringify({ index: idx, questionId: q.id, answers: ansMap, at: Date.now() }),
      );
    } catch {}
  }, []);

  const sendProgressBeacon = useCallback((idx?: number) => {
    const s = sessionRef.current;
    if (!s || s.finished) return;
    const i = idx ?? latestIndexRef.current;
    const q = s.questions[i];
    if (!q) return;
    persistLocalSnapshot(i, answersRef.current);
    try {
      void fetch(withBasePath(`/api/attempts/${s.attemptId}/progress`), {
        method: "POST",
        keepalive: true,
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify({ index: i, questionId: q.id, elapsedSec: elapsedRef.current }),
      }).catch(() => {});
    } catch {}
  }, [persistLocalSnapshot]);

  // Persist current question index locally + URL immediately, and to server after a short debounce.
  useEffect(() => {
    const s = session;
    if (!s || s.finished) return;
    const q = s.questions[index];
    if (!q) return;
    persistLocalSnapshot(index, answersRef.current);
    try {
      const u = new URL(window.location.href);
      if (u.searchParams.get("attempt") === s.attemptId && u.searchParams.get("question") !== q.id) {
        u.searchParams.set("question", q.id);
        window.history.replaceState(window.history.state, "", `${u.pathname}${u.search}${u.hash}`);
      }
    } catch {}
    const timer = window.setTimeout(() => {
      void api(`/api/attempts/${s.attemptId}/progress`, {
        method: "POST",
        body: JSON.stringify({ index, questionId: q.id, elapsedSec: elapsedRef.current }),
      }).catch(() => {});
    }, 350);
    return () => window.clearTimeout(timer);
  }, [index, session?.attemptId, session?.finished, persistLocalSnapshot]);

  // Cache in-progress local answers (including unsubmitted practice answers) for instant restore.
  useEffect(() => {
    if (!session || session.finished) return;
    const t = window.setTimeout(() => persistLocalSnapshot(index, answers), 500);
    return () => window.clearTimeout(t);
  }, [answers, session?.attemptId, session?.finished, persistLocalSnapshot, index]);

  // Periodic active-time heartbeat and flush when tab hides or page unloads.
  useEffect(() => {
    if (!session || session.finished) return;
    const beat = window.setInterval(() => {
      if (document.visibilityState === "visible") sendProgressBeacon();
    }, 10000);
    const onVis = () => { if (document.visibilityState === "hidden") sendProgressBeacon(); };
    const onHide = () => sendProgressBeacon();
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("pagehide", onHide);
    return () => {
      window.clearInterval(beat);
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("pagehide", onHide);
    };
  }, [session?.attemptId, session?.finished, sendProgressBeacon]);

  async function restartPractice() {
    const s = sessionRef.current;
    if (!s || s.finished) return;
    const ok = await confirm({
      title: "重新开始这份练习？",
      message: "将清空本次未交卷的作答记录，用时归零并回到第 1 题（便签批注保留）。",
      confirmText: "重新开始",
      cancelText: "取消",
    });
    if (!ok) return;
    try {
      const r = await api<{ session?: AttemptSession }>(`/api/attempts/${s.attemptId}/restart`, { method: "POST", body: JSON.stringify({}) });
      if (r.session) {
        try {
          localStorage.removeItem(attemptPosStorageKey(s.attemptId));
          localStorage.removeItem(attemptQtimeStorageKey(s.attemptId));
        } catch {}
        applySession(r.session);
        setNotice(null);
        setSheetOpen(false);
        setSlideDir("prev");
        latestIndexRef.current = 0;
        setIndex(0);
        focusMainRef.current?.scrollTo({ top: 0 });
      }
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "重新开始失败");
    }
  }

  const changeAnswer = (qid: string, v: unknown) => {
    setAnswers((prev) => ({ ...prev, [qid]: v }));
    scheduleDraftSave(qid);
  };

  const changeConfidence = (qid: string, k: string) => {
    setConfidence((prev) => ({ ...prev, [qid]: k }));
    scheduleDraftSave(qid);
  };

  async function submitCurrent() {
    const s = sessionRef.current;
    const q = s?.questions[index];
    if (!s || !q || submitting) return;
    if (s.examMode && !s.finished) {
      await saveDraftNow(q.id);
      if (index < s.questions.length - 1) { setSlideDir("next"); setIndex((i) => i + 1); }
      return;
    }
    const ans = answersRef.current[q.id];
    if (isUnansweredValue(ans)) {
      setNotice("请先作答");
      return;
    }
    setNotice(null);
    setSubmitting(true);
    try {
      const r = await api<SessionResponse>(`/api/attempts/${s.attemptId}/responses/${q.id}`, {
        method: "POST",
        body: JSON.stringify({
          answer: ans,
          confidence: confidenceRef.current[q.id] ?? null,
          timeMs: (qElapsedRef.current[q.id] ?? 0) * 1000,
        }),
      });
      setSession((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          responses: {
            ...prev.responses,
            [q.id]: {
              answer: r.answer ?? ans,
              confidence: r.confidence ?? confidenceRef.current[q.id] ?? null,
              isCorrect: r.isCorrect,
              selfGrade: r.selfGrade,
              aiFeedback: r.aiFeedback,
              gradingError: r.gradingError ?? null,
              errorCause: r.errorCause,
              gradedBy: r.gradedBy,
              answered: true,
              officialAnswer: r.officialAnswer,
              pastStudentAnswer: r.pastStudentAnswer ?? null,
              explanation: r.explanation,
              answerStatus: r.answerStatus,
              scoreEarned: r.scoreEarned ?? null,
              scoreMax: r.scoreMax ?? null,
            },
          },
        };
      });
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "提交失败");
    } finally {
      setSubmitting(false);
    }
  }

  async function regrade(qid: string, selfGrade: string, compositionScore?: number) {
    const s = sessionRef.current;
    if (!s) return;
    const ans = answersRef.current[qid];
    await api(`/api/attempts/${s.attemptId}/responses/${qid}`, {
      method: "POST",
      body: JSON.stringify({
        answer: ans,
        confidence: confidenceRef.current[qid] ?? null,
        selfGrade,
        ...(compositionScore !== undefined ? { compositionScore } : {}),
        forceGrade: true,
      }),
    }).catch(() => {});
    await loadSession();
  }

  async function saveErrorCause(qid: string, cause: string) {
    const s = sessionRef.current;
    if (!s) return;
    const prevR = s.responses[qid];
    await api(`/api/attempts/${s.attemptId}/responses/${qid}`, {
      method: "POST",
      body: JSON.stringify({
        answer: answersRef.current[qid],
        confidence: confidenceRef.current[qid] ?? null,
        selfGrade: prevR?.selfGrade ?? null,
        errorCause: cause,
        forceGrade: true,
      }),
    }).catch(() => {});
    await loadSession();
  }

  const finishPractice = useCallback(async () => {
    const s = sessionRef.current;
    if (!s || finishing) return;
    if (draftTimer.current) window.clearTimeout(draftTimer.current);
    const unanswered = s.questions.filter((q) => {
      if (!s.examMode) return toSubmitResult(s.responses[q.id]) == null && isUnansweredValue(answersRef.current[q.id]);
      return isUnansweredValue(answersRef.current[q.id]);
    }).length;
    const ok = await confirm({
      title: s.examMode ? "确认交卷" : "完成本次练习",
      message: unanswered > 0
        ? `还有 ${unanswered} 题未作答，确定现在${s.examMode ? "交卷" : "完成练习"}吗？`
        : `确定现在${s.examMode ? "交卷" : "完成练习"}吗？`,
      confirmText: s.examMode ? "交卷" : "完成练习",
    });
    if (!ok) return;

    setFinishing(true);
    try {
      await flushCurrentDraft();
      const r = await api<{ session?: AttemptSession }>(`/api/attempts/${s.attemptId}/submit`, { method: "POST" });
      if (r.session) applySession(r.session);
      else await loadSession();
      setSheetOpen(false);
      setAgentOpen(false);
      window.scrollTo({ top: 0 });
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "交卷失败");
    } finally {
      setFinishing(false);
    }
  }, [applySession, confirm, finishing, flushCurrentDraft, loadSession]);

  // Keyboard shortcuts: arrows to switch questions, Ctrl/Cmd+Enter to submit, Esc handled by popovers.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const inInput = Boolean(el?.closest?.("input, textarea, select, [contenteditable='true']"));
      const s = sessionRef.current;
      if (!s || s.finished) return;
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        void submitCurrent();
        return;
      }
      if (inInput) return;
      if (e.key === "ArrowLeft" && index > 0) {
        e.preventDefault();
        void flushCurrentDraft();
        setSlideDir("prev"); setIndex(index - 1);
      } else if (e.key === "ArrowRight" && index < s.questions.length - 1) {
        e.preventDefault();
        void flushCurrentDraft();
        setSlideDir("next"); setIndex(index + 1);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index, flushCurrentDraft]);

  const flushDraftRef = useRef(flushCurrentDraft);
  flushDraftRef.current = flushCurrentDraft;
  const hubRef = useRef(onExitToHub);
  hubRef.current = onExitToHub;
  const handleExit = useLeaveFocusCallback(() => {
    void flushDraftRef.current();
    sendProgressBeacon();
    hubRef.current();
  });

  if (loading) {
    return (
      <div className="focus-shell">
        <FocusBar title="做题" onExit={handleExit} />
        <div className="focus-main"><BloraPageLoader text="正在加载…" inFocus /></div>
      </div>
    );
  }
  if (error || !session) {
    return (
      <div className="focus-shell">
        <FocusBar title="做题" onExit={handleExit} />
        <div className="focus-main">
          <div className="wb-card" style={{ textAlign: "center", padding: "40px 24px" }}>
            <p className={error ? "notice err" : "muted"}>{error ?? "没有找到这次练习。"}</p>
            <button className="btn primary" style={{ marginTop: 14 }} onClick={onExitToHub}>返回做题中心</button>
          </div>
        </div>
      </div>
    );
  }

  if (session.finished) {
    return (
      <div className="focus-shell">
        <FocusBar
          title={session.title}
          onExit={handleExit}
          meta={(
            <>
              <span className="pill ok">成绩单</span>
              <span className="focus-timer">{formatElapsed(elapsed)}</span>
            </>
          )}
        />
        <AttemptSummary
          session={session}
          onRefresh={async () => {
            await loadSession();
          }}
          onRetryQuestionIds={async (questionIds) => {
            const r = await api<{ session?: { attemptId: string } }>("/api/practice/start", {
              method: "POST",
              body: JSON.stringify({ source: { kind: "questionIds", questionIds }, examMode: false, forceNew: true }),
            });
            if (r.session?.attemptId) navigate(`/practice?attempt=${r.session.attemptId}`);
          }}
          onRetryWholePaper={async () => {
            if (!session.paper?.id) return;
            const r = await api<{ session?: { attemptId: string } }>("/api/practice/start", {
              method: "POST",
              body: JSON.stringify({ paperId: session.paper.id, examMode: session.examMode, forceNew: true }),
            });
            if (r.session?.attemptId) navigate(`/practice?attempt=${r.session.attemptId}`);
          }}
          onHub={handleExit}
        />
      </div>
    );
  }

  const q = session.questions[index];
  if (!q) {
    return (
      <div className="focus-shell">
        <FocusBar title={session.title} onExit={handleExit} />
        <div className="focus-main">
          <div className="wb-card" style={{ textAlign: "center", padding: "40px 24px" }}>
            <p className="muted">这次练习没有可作答的题目。</p>
            <button className="btn primary" style={{ marginTop: 14 }} onClick={handleExit}>返回做题中心</button>
          </div>
        </div>
      </div>
    );
  }

  const done = !session.examMode ? toSubmitResult(session.responses[q.id]) : undefined;
  const filledCount = session.questions.filter((x) => !isUnansweredValue(answers[x.id])).length;
  const correctCount = session.questions.filter((x) => session.responses[x.id]?.isCorrect === 1).length;
  const gradedCount = session.questions.filter((x) => toSubmitResult(session.responses[x.id]) != null).length;
  const progress = Math.round(((session.examMode ? filledCount : gradedCount) / session.questions.length) * 100);
  const questionIds = session.questions.map((x) => x.id);
  const materialGroupQuestions = q.materialGroup ? session.questions.filter((x) => x.materialGroup === q.materialGroup) : [];
  const materialGroupNumbers = materialGroupQuestions.map((x) => x.number).filter((n): n is string => Boolean(n));
  const materialGroupLabel = materialGroupQuestions.length > 1
    ? materialGroupNumbers.length > 1
      ? `共用材料 · 第 ${materialGroupNumbers[0]}–${materialGroupNumbers[materialGroupNumbers.length - 1]} 题`
      : `共用材料 · 共 ${materialGroupQuestions.length} 题`
    : null;

  latestQidRef.current = q?.id ?? null;
  const suggestedSec = typeof q.suggestedTimeSec === "number" && q.suggestedTimeSec > 0 ? q.suggestedTimeSec : null;
  const currentQSpent = qElapsed[q.id] ?? 0;
  const timeRatio = suggestedSec ? currentQSpent / suggestedSec : 0;
  const overSuggested = suggestedSec != null && currentQSpent > suggestedSec;
  const nearSuggested = !overSuggested && timeRatio >= 0.8;
  const examDurationSec = session.examDurationSec ?? null;
  const remainingExamSec = examDurationSec != null ? examDurationSec - elapsed : null;
  const examUrgent = remainingExamSec != null && remainingExamSec <= Math.max(300, Math.round((examDurationSec ?? 0) * 0.1));
  const examOver = remainingExamSec != null && remainingExamSec < 0;
  const examLimitPill = (
    <span className="pill exam-limit-pill" title="整卷考试时长（Blora 按考试时长规划）">
      <IconClock width={12} height={12} />限时 {session.examDurationMin} 分钟
    </span>
  );

  return (
    <div className={`focus-shell${agentOpen ? " with-agent" : ""}`}>
      <FocusBar
        title={session.title}
        onExit={handleExit}
        meta={(
          <>
            {session.examMode && <span className="pill warn exam-banner">整卷考试</span>}
            {session.examMode && examDurationSec != null && examLimitPill}
            <div className="focus-progress" title={session.examMode ? `已填写 ${filledCount}/${session.questions.length}` : `已提交 ${gradedCount}/${session.questions.length}`}>
              <span className="small muted">{index + 1} / {session.questions.length}</span>
              <div className="focus-progress-track"><div style={{ width: `${progress}%` }} /></div>
              {!session.examMode && <span className="small muted">对 {correctCount}</span>}
            </div>
            {session.examMode && remainingExamSec != null ? (
              <span
                className={`focus-timer exam-countdown${examOver ? " err" : examUrgent ? " warn" : ""}`}
                title={`考试剩余时间（总时长 ${session.examDurationMin} 分钟，已用 ${formatElapsed(elapsed)}）`}
              >
                {examOver ? "超时 " : "剩余 "}{formatElapsed(Math.abs(remainingExamSec))}
              </span>
            ) : (
              <span className="focus-timer" title="本次练习累计用时">{formatElapsed(elapsed)}</span>
            )}
          </>
        )}
      >
        <div className="focus-qnav" role="group" aria-label="切换题目">
          <button
            type="button"
            className="btn focus-bar-btn focus-qnav-btn"
            disabled={index === 0}
            onClick={() => { void flushCurrentDraft(); setSlideDir("prev"); setIndex(index - 1); }}
            aria-label="上一题"
            title="上一题（←）"
          >
            <IconArrowLeft width={15} height={15} /><span className="btn-label">上一题</span>
          </button>
          {index < session.questions.length - 1 ? (
            <button
              type="button"
              className="btn primary focus-bar-btn focus-qnav-btn"
              onClick={() => { void flushCurrentDraft(); setSlideDir("next"); setIndex(index + 1); }}
              aria-label="下一题"
              title="下一题（→）"
            >
              <span className="btn-label">下一题</span><IconArrowRight width={15} height={15} />
            </button>
          ) : (
            <button
              type="button"
              className="btn primary focus-bar-btn focus-qnav-btn"
              disabled={finishing}
              onClick={finishPractice}
              aria-label={session.examMode ? "交卷" : "完成练习"}
              title={session.examMode ? "交卷" : "完成练习"}
            >
              <IconCheck width={15} height={15} />
              <span className="btn-label">{finishing ? "处理中…" : session.examMode ? "交卷" : "完成练习"}</span>
            </button>
          )}
        </div>
        <button ref={sheetBtnRef} className={`btn focus-bar-btn ${sheetOpen ? "primary" : ""}`} onClick={() => setSheetOpen((o) => !o)} aria-label="答题卡" aria-expanded={sheetOpen} title="答题卡">
          <IconGrid width={15} height={15} /><span className="btn-label">答题卡</span>
        </button>
        <button className={`btn focus-bar-btn ${agentOpen ? "primary" : ""}`} onClick={() => setAgentOpen((o) => !o)} aria-label={agentOpen ? "收起 Blora" : "问 Blora"} title={agentOpen ? "收起 Blora" : "问 Blora"}>
          <BloraAvatar size={18} />
          <span className="btn-label">{agentOpen ? "收起 Blora" : "问 Blora"}</span>
        </button>
      </FocusBar>

      <div
        className={`focus-stage ${agentOpen ? "with-agent" : ""}`}
        style={(agentOpen && agentWidth && !narrow ? { "--agent-w": `${agentWidth}px` } : undefined) as CSSProperties | undefined}
      >
        <aside className="focus-rail" aria-label="题目列表">
          <div className="focus-rail-head">
            <span>题目</span>
            <span className="focus-rail-count">{session.examMode ? filledCount : gradedCount}/{session.questions.length}</span>
          </div>
          <div className="focus-rail-list">
            {session.questions.map((item, i) => {
              const r = session.responses[item.id];
              const doneR = !session.examMode ? toSubmitResult(r) : undefined;
              const st = doneR
                ? (doneR.isCorrect === 1 ? "ok" : doneR.isCorrect === 0 ? "err" : "draft")
                : !isUnansweredValue(answers[item.id]) ? "draft" : "";
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`focus-rail-item${i === index ? " on" : ""}`}
                  aria-current={i === index ? "step" : undefined}
                  onClick={() => {
                    void flushCurrentDraft();
                    setSlideDir(i < index ? "prev" : "next");
                    setIndex(i);
                  }}
                >
                  <span className="rail-num">{i + 1}</span>
                  <span className="rail-type">{item.composition ? "作文" : (TYPE_LABEL[item.type] ?? "题目")}</span>
                  <span className={`rail-dot ${st}`} aria-hidden="true" />
                </button>
              );
            })}
          </div>
          <div className="focus-rail-foot">
            <div className="focus-rail-track"><div style={{ width: `${progress}%` }} /></div>
            <span>{session.examMode ? `已填 ${filledCount}` : `已交 ${gradedCount}`} / {session.questions.length}</span>
          </div>
        </aside>

        {sheetOpen && (
          <AnswerSheet
            questionIds={questionIds}
            questions={session.questions.map((x) => ({ id: x.id, suggestedTimeSec: x.suggestedTimeSec ?? null }))}
            qElapsed={qElapsed}
            examDurationMin={session.examDurationMin ?? null}
            examDurationSec={session.examDurationSec ?? null}
            elapsedSec={elapsed}
            index={index}
            responses={session.responses}
            examMode={session.examMode}
            finished={session.finished}
            onJump={async (i) => {
              await flushCurrentDraft();
              setIndex(i);
            }}
            onFinish={finishPractice}
            onRestart={() => { void restartPractice(); }}
            onClose={() => setSheetOpen(false)}
            toggleRef={sheetBtnRef}
          />
        )}

        <div className="focus-main" ref={focusMainRef}>
          {(suggestedSec != null || examDurationSec != null) && (
            <div className={`q-time-bar${overSuggested ? " over" : nearSuggested ? " near" : ""}`} aria-label="做题时间参考">
              <div className="q-time-main">
                <IconClock width={15} height={15} />
                {suggestedSec != null ? (
                  <>
                    <span className="q-time-suggested">建议用时 <strong>{formatDurationText(suggestedSec)}</strong></span>
                    <span className="q-time-sep">·</span>
                    <span className="q-time-spent">本题已用 <strong>{formatElapsed(currentQSpent)}</strong></span>
                    <span className={`pill ${overSuggested ? "err" : nearSuggested ? "warn" : "ok"}`}>
                      {overSuggested
                        ? `超出建议 ${formatElapsed(currentQSpent - suggestedSec)}`
                        : `建议剩余 ${formatElapsed(suggestedSec - currentQSpent)}`}
                    </span>
                  </>
                ) : (
                  <span className="q-time-suggested">本题未规划用时</span>
                )}
              </div>
              {remainingExamSec != null && (
                <div className="q-time-exam">
                  <span className="small muted">全卷已用 {formatElapsed(elapsed)}</span>
                  <span className={`small${examOver || examUrgent ? " exam-remaining-alert" : ""}`}>
                    {examOver ? `已超时 ${formatElapsed(-remainingExamSec)}` : `考试剩余 ${formatElapsed(remainingExamSec)}`}
                  </span>
                </div>
              )}
              {suggestedSec != null && (
                <div className="q-time-track" title={`建议 ${formatDurationText(suggestedSec)}，已用 ${formatElapsed(currentQSpent)}`}>
                  <div style={{ width: `${Math.min(100, Math.round(timeRatio * 100))}%` }} />
                </div>
              )}
            </div>
          )}
          <div key={q.id} className={`wb-card question-paper q-slide-${slideDir}`}>
            <QuestionCard
              q={q}
              index={index}
              value={answers[q.id]}
              onChange={(v) => changeAnswer(q.id, v)}
              disabled={Boolean(done)}
              annotationVersion={annotationsVersion}
              liveEvents={liveAnnotationEvents}
              materialGroupLabel={materialGroupLabel}
              footer={(
                <>
            {!done && session.examMode && (
              <div className="focus-submit">
                <div className="focus-confidence">
                  <span className="small muted">把握</span>
                  <div className="segment">
                    {[["high", "确定"], ["medium", "不确定"], ["low", "猜的"]].map(([k, v]) => (
                      <button key={k} className={confidence[q.id] === k ? "on" : ""} onClick={() => changeConfidence(q.id, k)}>{v}</button>
                    ))}
                  </div>
                </div>
                {notice && <div className="notice err" style={{ marginBottom: 8 }}>{notice}</div>}
                <span className="small muted">答案已自动保存</span>
              </div>
            )}

            {!done && !session.examMode && (
              <div className="focus-submit">
                <div className="focus-confidence">
                  <span className="small muted">把握</span>
                  <div className="segment">
                    {[["high", "确定"], ["medium", "不确定"], ["low", "猜的"]].map(([k, v]) => (
                      <button key={k} className={confidence[q.id] === k ? "on" : ""} onClick={() => changeConfidence(q.id, k)}>{v}</button>
                    ))}
                  </div>
                </div>
                {notice && <div className="notice err" style={{ marginBottom: 8 }}>{notice}</div>}
                <button className="btn primary focus-submit-btn" onClick={submitCurrent} disabled={submitting}>
                  {submitting ? ((q.type === "fill" || q.type === "essay") ? "Blora 评估中…" : "提交中…") : "提交答案"}
                </button>
              </div>
            )}

            {done && (
              <div className="focus-result">
                <div className="row between" style={{ gap: 8, flexWrap: "wrap" }}>
                  <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                    {q.composition ? (
                      <strong className={done.isCorrect === 1 ? "ok-text" : done.isCorrect === 0 ? "err-text" : ""}>
                        {done.gradedBy === "pending"
                          ? "Blora 评分中…"
                          : done.scoreEarned != null
                            ? `得分 ${done.scoreEarned} / ${done.scoreMax ?? q.composition.maxScore} 分`
                            : "待评分"}
                      </strong>
                    ) : (
                      <strong className={done.isCorrect === 1 ? "ok-text" : done.isCorrect === 0 ? "err-text" : ""}>
                        {done.isCorrect === 1
                          ? "回答正确"
                          : done.isCorrect === 0
                            ? done.selfGrade === "partial" ? "部分正确" : "回答错误"
                            : "待自评"}
                      </strong>
                    )}
                    {done.gradedBy === "ai" && <span className="pill">Blora 评估</span>}
                    {(done.gradedBy === "self" || done.gradedBy === "rule") && (q.type === "fill" || q.type === "essay") && (
                      <span className="pill">{done.gradedBy === "self" ? "人工修正" : "规则判分"}</span>
                    )}
                    {done.answerStatus && done.answerStatus !== "confirmed" && !q.composition && (
                      <span className="pill warn">答案来源：{done.answerStatus === "ai-derived" ? "AI 推导，请核对" : "待确认"}</span>
                    )}
                  </div>
                  <button className="btn ghost" onClick={() => { setAgentOpen(true); setAutoExplainKey((k) => k + 1); }}>
                    <BloraAvatar size={16} />
                    Blora 解析
                  </button>
                </div>
                {done.aiFeedback && (
                  <>
                    <div className="focus-answer-label" style={{ marginTop: 12 }}>{q.composition ? "Blora 评分意见" : "Blora 评估意见"}</div>
                    <Markdown text={done.aiFeedback} className="md-inline" />
                  </>
                )}
                {done.pastStudentAnswer != null && done.pastStudentAnswer !== "" && (
                  <div className="past-answer-box">
                    <span className="small muted">纸上当时作答</span>
                    <strong>{done.pastStudentAnswer}</strong>
                  </div>
                )}
                {!q.composition && (
                  <>
                    <div className="focus-answer-label" style={{ marginTop: 12 }}>正确答案</div>
                    <div className="focus-answer">{answerText(done.officialAnswer) || "（未提供）"}</div>
                  </>
                )}
                {done.gradingError && <div className="notice err" style={{ marginTop: 10 }}>{done.gradingError}（可在下方手动评分）</div>}
                {isInkAnswer(done.answer ?? answers[q.id]) ? (
                  <div style={{ marginTop: 10 }}>
                    <div className="small muted" style={{ marginBottom: 6 }}>你的作答</div>
                    <InkAnswerView answer={(done.answer ?? answers[q.id]) as Parameters<typeof InkAnswerView>[0]["answer"]} />
                  </div>
                ) : (
                  <div className="small muted" style={{ marginTop: 8 }}>你的作答：{answerText(done.answer ?? answers[q.id]) || "（未作答）"}</div>
                )}
                {done.explanation && <p style={{ marginTop: 10, whiteSpace: "pre-wrap" }}><span className="muted">解析：</span>{done.explanation}</p>}
                {q.composition ? (
                  <div className="row" style={{ marginTop: 12, flexWrap: "wrap", gap: 6, alignItems: "center" }}>
                    <span className="small muted">手动改分</span>
                    <input
                      type="number"
                      min={0}
                      max={q.composition.maxScore}
                      step={0.5}
                      defaultValue={done.scoreEarned ?? ""}
                      aria-label="作文得分"
                      style={{ width: 76, height: 32, padding: "0 8px", borderRadius: 8, border: "1px solid var(--line-strong)", background: "var(--field)" }}
                      onKeyDown={(e) => {
                        if (e.key !== "Enter") return;
                        const v = Number((e.target as HTMLInputElement).value);
                        if (Number.isFinite(v)) void regrade(q.id, "self", Math.max(0, Math.min(q.composition!.maxScore, v)));
                      }}
                    />
                    <span className="small muted">/ {q.composition.maxScore} 分（回车确认）</span>
                  </div>
                ) : (
                  (q.type === "essay" || q.type === "fill") && (
                    <div className="row" style={{ marginTop: 12, flexWrap: "wrap", gap: 6 }}>
                      <span className="small muted">{done.gradedBy === "ai" ? "人工修正" : "自评"}</span>
                      {[["correct", "正确"], ["partial", "部分正确"], ["wrong", "错误"]].map(([k, v]) => (
                        <button
                          key={k}
                          className={`pick-chip ${done.selfGrade === k && done.gradedBy === "self" ? "on" : ""}`}
                          onClick={() => regrade(q.id, k)}
                        >
                          {v}
                        </button>
                      ))}
                    </div>
                  )
                )}
                {done.isCorrect === 0 && !q.composition && (
                  <div className="row" style={{ marginTop: 12, flexWrap: "wrap", gap: 6 }}>
                    <span className="small muted">错因</span>
                    {[["concept", "概念不清"], ["calc", "计算失误"], ["misread", "审题错误"], ["memory", "记忆缺口"]].map(([k, v]) => (
                      <button key={k} className={`pick-chip ${done.errorCause === k ? "on" : ""}`} onClick={() => saveErrorCause(q.id, k)}>{v}</button>
                    ))}
                  </div>
                )}
              </div>
            )}
                </>
              )}
            />
          </div>
        </div>

        {agentOpen && (() => {
          const panel = (
            <aside
              className="focus-agent"
              role={narrow ? "dialog" : undefined}
              aria-modal={narrow ? true : undefined}
              aria-label="Blora 助手"
            >
              {!narrow && (
                <div
                  className="agent-resizer"
                  role="separator"
                  aria-orientation="vertical"
                  title="左右拖动调整 Blora 面板宽度，双击恢复自动宽度"
                  onPointerDown={onAgentResizeDown}
                  onPointerMove={onAgentResizeMove}
                  onPointerUp={onAgentResizeUp}
                  onPointerCancel={onAgentResizeUp}
                  onDoubleClick={onAgentResizeReset}
                />
              )}
              <AgentPanel
                q={q}
                submitted={Boolean(done)}
                autoExplainKey={autoExplainKey}
                disableExplain={session.examMode && !session.finished}
                attemptId={session.attemptId}
                onClose={() => setAgentOpen(false)}
                onAnnotationsChanged={() => setAnnotationsVersion((v) => v + 1)}
                onLiveAnnotation={(ev) => setLiveAnnotationEvents((prev) => [...prev.slice(-39), { ...ev, seq: ++liveAnnotationSeq.current }])}
              />
            </aside>
          );
          if (!narrow) return panel;
          return createPortal(
            <>
              <div className="focus-agent-backdrop" onClick={() => setAgentOpen(false)} aria-hidden="true" />
              {panel}
            </>,
            document.body,
          );
        })()}
      </div>
    </div>
  );
}
