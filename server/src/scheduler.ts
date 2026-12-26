import type { DB } from "./db.js";
import { createNotification, getPrefs, unreadCount } from "./notifications.js";
import { dueCount } from "./review.js";

function today(): string {
  return new Date().toLocaleDateString("sv-SE");
}

function hhmm(date = new Date()): string {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function inQuietHours(prefs: { quietHours: { start: string; end: string } | null }, now = new Date()): boolean {
  if (!prefs.quietHours) return false;
  const cur = hhmm(now);
  const { start, end } = prefs.quietHours;
  if (!start || !end) return false;
  if (start <= end) return cur >= start && cur < end;
  return cur >= start || cur < end;
}

function getPlanForToday(db: DB, userId: string) {
  const plan = db
    .prepare("SELECT id FROM plans WHERE user_id = ? AND date = ? ORDER BY created_at DESC LIMIT 1")
    .get(userId, today()) as { id: string } | undefined;
  if (!plan) return null;
  const items = db.prepare("SELECT title, done_at FROM plan_items WHERE plan_id = ? ORDER BY sort_order").all(plan.id) as Array<{
    title: string;
    done_at: string | null;
  }>;
  return { items };
}

export function runScheduledChecks(db: DB, now = new Date()): void {
  const users = db.prepare("SELECT id FROM users WHERE status = 'active'").all() as Array<{ id: string }>;
  const day = today();
  for (const { id: userId } of users) {
    const prefs = getPrefs(db, userId);
    const quiet = inQuietHours(prefs, now);
    const cats = prefs.categories ?? {};

    // 1) Due review reminder (once per day)
    if (cats.review !== false && !quiet) {
      const due = dueCount(db, userId);
      if (due > 0) {
        createNotification(db, {
          userId,
          category: "review",
          kind: "review.due",
          title: "有到期题目需要复习",
          body: `今天有 ${due} 道题到期，建议先完成复习再练新题。`,
          link: "/practice?review=1",
          dedupeKey: `review_due:${day}`,
        });
      }
    }

    // 2) Daily digest at configured time
    if (cats.plan !== false && prefs.dailyDigestTime && !quiet && hhmm(now) >= prefs.dailyDigestTime) {
      const plan = getPlanForToday(db, userId);
      const due = dueCount(db, userId);
      if (plan || due > 0) {
        const pending = plan ? plan.items.filter((i) => !i.done_at) : [];
        const parts: string[] = [];
        if (due > 0) parts.push(`${due} 道到期复习`);
        if (pending.length > 0) parts.push(`${pending.length} 个待完成任务`);
        if (parts.length > 0) {
          const first = pending[0]?.title;
          createNotification(db, {
            userId,
            category: "plan",
            kind: "plan.digest",
            title: "今日学习摘要",
            body: `${parts.join("，")}${first ? `。先从“${first}”开始。` : "。"}`,
            link: "/",
            dedupeKey: `digest:${day}`,
          });
        }
      }
    }

    // 3) Expired CrewRouter connection reminder (once per day)
    if (cats.account !== false) {
      const expired = db
        .prepare("SELECT id FROM crewrouter_connections WHERE user_id = ? AND status = 'expired' LIMIT 1")
        .get(userId) as { id: string } | undefined;
      if (expired) {
        createNotification(db, {
          userId,
          category: "account",
          kind: "crewrouter.expired",
          title: "CrewRouter 授权已失效",
          body: "AI 功能暂时不可用，请到设置页重新连接 CrewRouter。",
          link: "/settings",
          priority: "high",
          dedupeKey: `crewrouter_expired:${day}`,
        });
      }
    }

    // 4) Stale unread inbox hygiene is intentionally left to the user.
    void unreadCount;
  }
}

export function startScheduler(db: DB): () => void {
  const tick = () => {
    try {
      runScheduledChecks(db);
    } catch (err) {
      console.error("[scheduler]", err);
    }
  };
  const startup = setTimeout(tick, 5_000);
  const interval = setInterval(tick, 60_000);
  return () => {
    clearTimeout(startup);
    clearInterval(interval);
  };
}
