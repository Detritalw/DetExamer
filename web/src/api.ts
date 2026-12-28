/**
 * Prefix a root-relative path with the reverse-proxy base path when this page is
 * served under one (the forwarder injects `window.__detritalExamPrefix` + shim.js,
 * which patches fetch/history but cannot intercept direct `window.location` writes).
 */
export function withBasePath(path: string): string {
  if (typeof window === "undefined") return path;
  const prefix = (window as unknown as { __detritalExamPrefix?: string }).__detritalExamPrefix;
  if (typeof prefix !== "string" || !prefix) return path;
  const base = prefix.replace(/\/+$/, "");
  if (!path.startsWith("/") || path.startsWith("//")) return path;
  if (path === base || path.startsWith(`${base}/`) || path.startsWith(`${base}?`) || path.startsWith(`${base}#`)) return path;
  return `${base}${path}`;
}

const SESSION_TOKEN_KEY = "detexam_session_token";
let memorySessionToken: string | null = null;

/** Storage access can throw SecurityError in sandboxed iframes (no allow-same-origin). */
export function safeLocalGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function safeLocalSet(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // storage blocked (sandboxed / privacy mode) — memory fallback still works
  }
}

export function getSessionToken(): string | null {
  if (memorySessionToken) return memorySessionToken;
  const saved = safeLocalGet(SESSION_TOKEN_KEY);
  if (saved) memorySessionToken = saved;
  return saved;
}

export function setSessionToken(token: string): void {
  memorySessionToken = token;
  safeLocalSet(SESSION_TOKEN_KEY, token);
}

export function clearSessionToken(): void {
  memorySessionToken = null;
  try {
    window.localStorage.removeItem(SESSION_TOKEN_KEY);
  } catch {
    // ignore storage errors in sandboxed contexts
  }
}

export function authHeaders(): Record<string, string> {
  const token = getSessionToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export async function api<T = unknown>(path: string, init?: RequestInit): Promise<T> {
  const hasBody = init?.body !== undefined && init?.body !== null;
  // Only string bodies are sent as JSON; FormData/Blob must keep the browser-set multipart boundary.
  const isJsonBody = typeof init?.body === "string";
  const res = await fetch(withBasePath(path), {
    credentials: "same-origin",
    ...init,
    headers: {
      ...authHeaders(),
      ...(hasBody && isJsonBody ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const err = (data as { error?: string } | null)?.error;
    throw new Error(typeof err === "string" ? err : `请求失败（${res.status}）`);
  }
  return data as T;
}

export interface User {
  id: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  role: string;
}

export interface ConnectionInfo {
  connected: boolean;
  baseUrl?: string;
  clientId?: string;
  scope?: string;
  username?: string | null;
  status?: string;
  accessExpiresAt?: string;
  updatedAt?: string;
}

export interface StatusResponse {
  version?: string;
  initialized: boolean;
  user: User | null;
  crewrouter: ConnectionInfo | null;
  blora: { ok: boolean; error?: string } | null;
}

export interface NotificationItem {
  id: string;
  category: string;
  kind: string;
  title: string;
  body: string | null;
  link: string | null;
  priority: string;
  created_at: string;
  read_at: string | null;
}

export function formatTime(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const diff = now.getTime() - d.getTime();
  if (diff < 60_000) return "刚刚";
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`;
  return d.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
