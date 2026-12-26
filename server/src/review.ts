import type { DB } from "./db.js";

// FSRS-4.5 (default weights). Interval for desired retention 0.9 is exactly S days.
const W = [0.4872, 1.4003, 3.7145, 13.8206, 5.1618, 1.2298, 0.8975, 0.031, 1.6474, 0.1367, 1.0461, 2.1072, 0.0793, 0.3246, 1.587, 0.2272, 2.8755];
const DECAY = -0.5;
const FACTOR = 19 / 81;
const REQUEST_RETENTION = 0.9;
const MIN_STABILITY = 0.1;

function clampDifficulty(d: number): number {
  return Math.min(10, Math.max(1, d));
}

function initStability(g: number): number {
  return Math.max(MIN_STABILITY, W[g - 1]);
}

function initDifficulty(g: number): number {
  return clampDifficulty(W[4] - (g - 3) * W[5]);
}

export function retrievability(elapsedDays: number, stability: number): number {
  if (stability <= 0) return 0;
  return Math.pow(1 + (FACTOR * Math.max(0, elapsedDays)) / stability, DECAY);
}

function nextDifficulty(d: number, g: number): number {
  const next = d - W[6] * (g - 3);
  return clampDifficulty(W[7] * initDifficulty(4) + (1 - W[7]) * next);
}

function nextRecallStability(d: number, s: number, r: number, g: number): number {
  const hardPenalty = g === 2 ? W[15] : 1;
  const easyBonus = g === 4 ? W[16] : 1;
  return s * (1 + Math.exp(W[8]) * (11 - d) * Math.pow(s, -W[9]) * (Math.exp((1 - r) * W[10]) - 1) * hardPenalty * easyBonus);
}

function nextForgetStability(d: number, s: number, r: number): number {
  return W[11] * Math.pow(d, -W[12]) * (Math.pow(s + 1, W[13]) - 1) * Math.exp((1 - r) * W[14]);
}

export interface ReviewState {
  question_id: string;
  user_id: string;
  stability: number;
  difficulty: number;
  due_at: string;
  last_review_at: string | null;
  reps: number;
  lapses: number;
}

/**
 * Apply one review result. Grade: 1=Again(wrong), 2=Hard, 3=Good, 4=Easy.
 */
export function scheduleReview(db: DB, userId: string, questionId: string, grade: number, now = new Date()): ReviewState {
  const existing = db
    .prepare("SELECT * FROM review_state WHERE question_id = ? AND user_id = ?")
    .get(questionId, userId) as ReviewState | undefined;
  const g = Math.min(4, Math.max(1, Math.round(grade)));
  let stability: number;
  let difficulty: number;
  let lapses = existing?.lapses ?? 0;
  let reps = existing?.reps ?? 0;
  if (!existing || existing.reps === 0) {
    stability = initStability(g);
    difficulty = initDifficulty(g);
  } else {
    const elapsedDays = existing.last_review_at
      ? Math.max(0, (now.getTime() - new Date(existing.last_review_at).getTime()) / 86_400_000)
      : 0;
    const r = retrievability(elapsedDays, existing.stability);
    difficulty = nextDifficulty(existing.difficulty, g);
    if (g === 1) {
      stability = Math.min(existing.stability, nextForgetStability(existing.difficulty, existing.stability, r));
      lapses += 1;
    } else {
      stability = nextRecallStability(existing.difficulty, existing.stability, r, g);
    }
    stability = Math.max(MIN_STABILITY, stability);
  }
  reps += 1;
  const intervalDays = Math.max(g === 1 ? 0.007 : 0.5, (9 * stability * (1 / REQUEST_RETENTION - 1)));
  const due = new Date(now.getTime() + intervalDays * 86_400_000);
  if (existing) {
    db.prepare(
      "UPDATE review_state SET stability = ?, difficulty = ?, due_at = ?, last_review_at = ?, reps = ?, lapses = ? WHERE question_id = ? AND user_id = ?",
    ).run(stability, difficulty, due.toISOString(), now.toISOString(), reps, lapses, questionId, userId);
  } else {
    db.prepare(
      "INSERT INTO review_state (question_id, user_id, stability, difficulty, due_at, last_review_at, reps, lapses) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(questionId, userId, stability, difficulty, due.toISOString(), now.toISOString(), reps, lapses);
  }
  return {
    question_id: questionId,
    user_id: userId,
    stability,
    difficulty,
    due_at: due.toISOString(),
    last_review_at: now.toISOString(),
    reps,
    lapses,
  };
}

export function gradeFromResult(isCorrect: number | null, confidence: string | null): number {
  if (isCorrect === 1) {
    if (confidence === "low") return 2;
    return 3;
  }
  if (isCorrect === 0) return confidence === "low" ? 1 : 1;
  // unknown (self graded partial etc.)
  return 2;
}

export interface KnowledgeStat {
  name: string;
  attempts: number;
  correct: number;
  accuracy: number;
  mastery: number;
  due: number;
}

export function dueCount(db: DB, userId: string): number {
  return (
    db
      .prepare("SELECT COUNT(*) AS n FROM review_state WHERE user_id = ? AND due_at <= ? AND reps > 0")
      .get(userId, new Date().toISOString()) as { n: number }
  ).n;
}

export function collectStats(db: DB, userId: string) {
  const totals = db
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN is_correct = 1 THEN 1 ELSE 0 END) AS correct,
              SUM(CASE WHEN is_correct = 0 THEN 1 ELSE 0 END) AS wrong,
              SUM(CASE WHEN confidence = 'high' AND is_correct = 0 THEN 1 ELSE 0 END) AS overconfident,
              SUM(CASE WHEN confidence = 'low' AND is_correct = 1 THEN 1 ELSE 0 END) AS underconfident
       FROM responses WHERE user_id = ?`,
    )
    .get(userId) as { total: number; correct: number | null; wrong: number | null; overconfident: number | null; underconfident: number | null };

  const causeRows = db
    .prepare(
      "SELECT error_cause AS cause, COUNT(*) AS n FROM responses WHERE user_id = ? AND error_cause IS NOT NULL GROUP BY error_cause",
    )
    .all(userId) as Array<{ cause: string; n: number }>;

  const questions = db
    .prepare("SELECT id, knowledge_points_json FROM questions WHERE user_id = ?")
    .all(userId) as Array<{ id: string; knowledge_points_json: string }>;
  const qKp = new Map<string, string[]>();
  for (const q of questions) {
    let kps: string[] = [];
    try {
      kps = JSON.parse(q.knowledge_points_json) as string[];
    } catch {
      kps = [];
    }
    qKp.set(q.id, Array.isArray(kps) ? kps : []);
  }

  const responses = db
    .prepare("SELECT question_id, is_correct, confidence, error_cause, created_at FROM responses WHERE user_id = ? ORDER BY created_at")
    .all(userId) as Array<{ question_id: string; is_correct: number | null; confidence: string | null; error_cause: string | null; created_at: string }>;
  const reviewByQ = new Map<string, ReviewState>();
  for (const r of db.prepare("SELECT * FROM review_state WHERE user_id = ?").all(userId) as ReviewState[]) {
    reviewByQ.set(r.question_id, r);
  }

  const kpMap = new Map<string, KnowledgeStat & { stabilitySum: number; stabilityCount: number }>();
  const now = Date.now();
  for (const r of responses) {
    if (r.is_correct == null) continue;
    for (const kp of qKp.get(r.question_id) ?? []) {
      let s = kpMap.get(kp);
      if (!s) {
        s = { name: kp, attempts: 0, correct: 0, accuracy: 0, mastery: 0, due: 0, stabilitySum: 0, stabilityCount: 0 };
        kpMap.set(kp, s);
      }
      s.attempts += 1;
      if (r.is_correct === 1) s.correct += 1;
      const st = reviewByQ.get(r.question_id);
      if (st) {
        s.stabilitySum += st.stability;
        s.stabilityCount += 1;
      }
    }
  }
  const dueQ = new Set<string>();
  for (const [qid, st] of reviewByQ) {
    if (st.due_at <= new Date(now).toISOString()) dueQ.add(qid);
  }
  for (const qid of dueQ) {
    for (const kp of qKp.get(qid) ?? []) {
      const s = kpMap.get(kp);
      if (s) s.due += 1;
    }
  }
  for (const s of kpMap.values()) {
    s.accuracy = s.attempts ? s.correct / s.attempts : 0;
    const avgStability = s.stabilityCount ? s.stabilitySum / s.stabilityCount : 0;
    const stabilityFactor = Math.min(1, avgStability / 21);
    s.mastery = Math.round((s.accuracy * 0.75 + stabilityFactor * 0.25) * 100) / 100;
  }

  const kps = [...kpMap.values()]
    .map(({ stabilitySum: _a, stabilityCount: _b, ...rest }) => rest)
    .sort((a, b) => a.mastery - b.mastery || b.attempts - a.attempts);

  const weakPoints = kps.filter((k) => k.attempts >= 1 && k.mastery < 0.7).slice(0, 6).map((k) => k.name);

  return {
    totals: {
      answered: totals.total,
      correct: totals.correct ?? 0,
      wrong: totals.wrong ?? 0,
      accuracy: totals.total ? Math.round(((totals.correct ?? 0) / totals.total) * 1000) / 1000 : 0,
      overconfident: totals.overconfident ?? 0,
      underconfident: totals.underconfident ?? 0,
    },
    errorCauses: causeRows,
    dueReviews: dueQ.size,
    knowledgePoints: kps,
    weakPoints,
    totalQuestions: questions.length,
  };
}
