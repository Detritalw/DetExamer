import type { FastifyInstance, FastifyRequest } from "fastify";

/**
 * iOS "添加到主屏幕" standalone scope rules:
 * - Legacy WebClips (`apple-mobile-web-app-capable` without a manifest) scope to the
 *   exact start URL, so SPA navigation to `/library` etc. escapes into Safari chrome.
 * - With a Web App Manifest, iOS scopes standalone mode to `manifest.scope`.
 * Because DetExam runs both at `/` and behind subpath forwarders (e.g. `/exam/` via
 * nginx / `x-forwarded-prefix`), the manifest must be generated per deployment prefix.
 */

const APP_TOP_SEGMENTS = new Set([
  "api",
  "gateway",
  "assets",
  "brand",
  "vendor",
  "src",
  "node_modules",
  "manifest.webmanifest",
  "manifest.json",
  "library",
  "practice",
  "mistakes",
  "analysis",
  "notifications",
  "agent",
  "settings",
  "more",
]);

function cleanPrefix(candidate: string | null | undefined): string {
  if (!candidate) return "";
  const value = candidate.trim().replace(/\/+$/, "");
  if (!value || value === "/") return "";
  if (!/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(value)) return "";
  if (value.includes("..")) return "";
  return value;
}

export function resolvePwaBasePath(req: Pick<FastifyRequest, "headers">): string {
  const rawFwd = req.headers["x-forwarded-prefix"];
  const fwd = cleanPrefix(Array.isArray(rawFwd) ? rawFwd[0] : rawFwd?.split(",")[0]);
  if (fwd) return fwd;

  const referer = req.headers.referer;
  if (typeof referer === "string" && referer) {
    try {
      const path = new URL(referer).pathname;
      const seg = path.split("/").filter(Boolean)[0];
      // If Referer lives under a non-app directory (e.g. `/exam/` or `/exam/library`),
      // treat that directory as the app base prefix (`/exam` is commonly the prefix itself).
      if (seg && !APP_TOP_SEGMENTS.has(seg.toLowerCase())) {
        const candidate = cleanPrefix(`/${seg}`);
        if (candidate) return candidate;
      }
    } catch {
      // ignore malformed Referer
    }
  }
  return "";
}

export function buildWebManifest(basePath: string) {
  const base = cleanPrefix(basePath);
  const root = `${base}/`;
  const iconSrc = (name: string) => `${base}/brand/${name}`;
  return {
    id: root,
    name: "DetExam",
    short_name: "DetExam",
    description: "本地优先的智能试卷与做题空间",
    start_url: root,
    scope: root,
    display: "standalone",
    background_color: "#FAF7F8",
    theme_color: "#FAF7F8",
    lang: "zh-CN",
    icons: [
      { src: iconSrc("icon-192.png"), sizes: "192x192", type: "image/png", purpose: "any maskable" },
      { src: iconSrc("icon-512.png"), sizes: "512x512", type: "image/png", purpose: "any maskable" },
    ],
  };
}

export function registerPwaRoutes(app: FastifyInstance) {
  const sendManifest = async (req: FastifyRequest, reply: import("fastify").FastifyReply) => {
    reply.header("Content-Type", "application/manifest+json; charset=utf-8");
    reply.header("Cache-Control", "no-cache");
    return reply.send(buildWebManifest(resolvePwaBasePath(req)));
  };
  app.get("/manifest.webmanifest", sendManifest);
  app.get("/manifest.json", sendManifest);
}
