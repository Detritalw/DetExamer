import crypto from "node:crypto";
import type { DB } from "./db.js";

export type NotificationCategory = "import" | "plan" | "review" | "analysis" | "account" | "system";

export interface NotificationInput {
  userId: string;
  category: NotificationCategory;
  kind: string;
  title: string;
  body?: string;
  link?: string;
  priority?: "low" | "normal" | "high";
  dedupeKey?: string;
}

export interface NotificationRow {
  id: string;
  user_id: string;
  category: string;
  kind: string;
  title: string;
  body: string | null;
  link: string | null;
  priority: string;
  dedupe_key: string | null;
  created_at: string;
  read_at: string | null;
}

type Listener = (n: NotificationRow) => void;
type PushHook = (n: NotificationRow) => void;
const listeners = new Map<string, Set<Listener>>();
let pushHook: PushHook | null = null;

export function setNotificationPushHook(hook: PushHook | null): void {
  pushHook = hook;
}

export function subscribeNotifications(userId: string, listener: Listener): () => void {
  let set = listeners.get(userId);
  if (!set) {
    set = new Set();
    listeners.set(userId, set);
  }
  set.add(listener);
  return () => {
    set!.delete(listener);
    if (set!.size === 0) listeners.delete(userId);
  };
}

export function createNotification(db: DB, input: NotificationInput): NotificationRow | null {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  try {
    db.prepare(
      `INSERT INTO notifications (id, user_id, category, kind, title, body, link, priority, dedupe_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.userId,
      input.category,
      input.kind,
      input.title,
      input.body ?? null,
      input.link ?? null,
      input.priority ?? "normal",
      input.dedupeKey ?? null,
      now,
    );
  } catch (err) {
    // Unique dedupe key hit: notification already exists, silently skip.
    if (String(err).includes("UNIQUE")) return null;
    throw err;
  }
  const row = db.prepare("SELECT * FROM notifications WHERE id = ?").get(id) as NotificationRow;
  const set = listeners.get(input.userId);
  if (set) for (const listener of set) listener(row);
  if (pushHook) {
    try { pushHook(row); } catch { /* external push is best-effort */ }
  }
  return row;
}

export function listNotifications(db: DB, userId: string, limit = 100): NotificationRow[] {
  return db
    .prepare("SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT ?")
    .all(userId, limit) as NotificationRow[];
}

export function unreadCount(db: DB, userId: string): number {
  return (
    db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL").get(userId) as {
      n: number;
    }
  ).n;
}

export function markRead(db: DB, userId: string, ids: string[] | "all"): number {
  const now = new Date().toISOString();
  if (ids === "all") {
    return db.prepare("UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL").run(now, userId)
      .changes;
  }
  if (ids.length === 0) return 0;
  const placeholders = ids.map(() => "?").join(",");
  return db
    .prepare(`UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL AND id IN (${placeholders})`)
    .run(now, userId, ...ids).changes;
}

export interface NotificationPrefs {
  categories: Record<string, boolean>;
  dailyDigestTime: string | null;
  quietHours: { start: string; end: string } | null;
  browserNotifications: boolean;
  crewrouterPush: boolean;
}

export const DEFAULT_PREFS: NotificationPrefs = {
  categories: { import: true, plan: true, review: true, analysis: true, account: true, system: true },
  dailyDigestTime: "08:00",
  quietHours: null,
  browserNotifications: false,
  crewrouterPush: false,
};

export function getPrefs(db: DB, userId: string): NotificationPrefs {
  const row = db.prepare("SELECT prefs_json FROM notification_prefs WHERE user_id = ?").get(userId) as
    | { prefs_json: string }
    | undefined;
  if (!row) return DEFAULT_PREFS;
  try {
    return { ...DEFAULT_PREFS, ...(JSON.parse(row.prefs_json) as Partial<NotificationPrefs>) };
  } catch {
    return DEFAULT_PREFS;
  }
}

export function savePrefs(db: DB, userId: string, prefs: NotificationPrefs): void {
  db.prepare(
    `INSERT INTO notification_prefs (user_id, prefs_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET prefs_json = excluded.prefs_json, updated_at = excluded.updated_at`,
  ).run(userId, JSON.stringify(prefs), new Date().toISOString());
}
