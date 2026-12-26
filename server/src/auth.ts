import crypto from "node:crypto";
import type { FastifyRequest } from "fastify";
import type { DB } from "./db.js";
import { randomToken, sha256 } from "./crypto.js";

export interface UserRow {
  id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  role: string;
  status: string;
  created_at: string;
}

export const SESSION_COOKIE = "detexam_session";
const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString("base64url")}$${derived.toString("base64url")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [scheme, saltB64, hashB64] = stored.split("$");
  if (scheme !== "scrypt" || !saltB64 || !hashB64) return false;
  const salt = Buffer.from(saltB64, "base64url");
  const expected = Buffer.from(hashB64, "base64url");
  const actual = crypto.scryptSync(password, salt, expected.length);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

export function createSession(db: DB, userId: string): string {
  const token = randomToken(32);
  const now = new Date();
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?)`,
  ).run(sha256(token), userId, now.toISOString(), now.toISOString(), new Date(now.getTime() + SESSION_TTL_MS).toISOString());
  return token;
}

export function getSessionUser(db: DB, token: string | undefined): UserRow | null {
  if (!token) return null;
  const hash = sha256(token);
  const row = db
    .prepare(
      `SELECT u.*, s.expires_at, s.last_seen_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`,
    )
    .get(hash) as (UserRow & { expires_at: string; last_seen_at: string }) | undefined;
  if (!row) return null;
  if (row.status !== "active") return null;
  const now = Date.now();
  if (new Date(row.expires_at).getTime() < now) {
    db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hash);
    return null;
  }
  if (now - new Date(row.last_seen_at).getTime() > 60_000) {
    db.prepare("UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE token_hash = ?").run(
      new Date(now).toISOString(),
      new Date(now + SESSION_TTL_MS).toISOString(),
      hash,
    );
  }
  const { expires_at: _e, last_seen_at: _l, ...user } = row;
  return { ...user, avatar_url: user.avatar_url ?? null };
}

export function destroySession(db: DB, token: string | undefined): void {
  if (!token) return;
  db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256(token));
}

export function userCount(db: DB): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n;
}

export function createLocalUser(
  db: DB,
  username: string,
  displayName: string,
  password: string | null,
  role: string,
): UserRow {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const insert = db.transaction(() => {
    db.prepare(
      `INSERT INTO users (id, username, display_name, avatar_url, role, status, created_at) VALUES (?, ?, ?, NULL, ?, 'active', ?)`,
    ).run(id, username, displayName, role, now);
    if (password) {
      db.prepare(
        `INSERT INTO auth_identities (id, user_id, provider, subject, secret_hash, created_at) VALUES (?, ?, 'local', ?, ?, ?)`,
      ).run(crypto.randomUUID(), id, username, hashPassword(password), now);
    }
  });
  insert();
  return db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow;
}

export function isSecureRequest(req: FastifyRequest): boolean {
  if (req.protocol === "https") return true;
  const fwd = req.headers["x-forwarded-proto"];
  const val = Array.isArray(fwd) ? fwd[0] : fwd;
  return (val ?? "").split(",")[0].trim().toLowerCase() === "https";
}

export function sessionCookieOptions(secure: boolean) {
  return {
    httpOnly: true,
    // Cross-site iframes require SameSite=None (and therefore Secure on HTTPS).
    // Plain HTTP cannot use SameSite=None; Bearer tokens cover those clients.
    sameSite: (secure ? "none" : "lax") as "none" | "lax",
    path: "/",
    secure,
    maxAge: SESSION_TTL_MS / 1000,
  };
}

export function getBearerToken(req: FastifyRequest): string | undefined {
  const raw = req.headers.authorization;
  if (typeof raw !== "string") return undefined;
  const m = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return m?.[1]?.trim() || undefined;
}

/** Explicit (Bearer) token and Cookie token together, without duplicates. */
export function sessionTokensFromRequest(req: FastifyRequest): string[] {
  const tokens = [getBearerToken(req), req.cookies?.[SESSION_COOKIE]].filter((t): t is string => Boolean(t));
  return Array.from(new Set(tokens));
}

export function requireUser(db: DB, req: FastifyRequest): UserRow | null {
  // Prefer the explicit token from this session/login over a stale Cookie;
  // fall back to Cookie when the Bearer token is absent or no longer valid.
  const bearer = getBearerToken(req);
  if (bearer) {
    const user = getSessionUser(db, bearer);
    if (user) return user;
  }
  const cookieToken = req.cookies?.[SESSION_COOKIE];
  return getSessionUser(db, cookieToken);
}

export function validateUsername(username: string): string | null {
  if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) return "用户名需为 3–32 位字母、数字、下划线、点或短横线";
  return null;
}
