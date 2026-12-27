import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";

export interface AppConfig {
  port: number;
  host: string;
  dataDir: string;
  filesDir: string;
  workspaceDir: string;
  webDist: string | null;
  bloraBin: string;
  crewrouterBaseUrl: string;
  crewrouterClientId: string;
  crewrouterScope: string;
  crewrouterRedirectUri: string | null;
  localGatewayKey: string;
  bloraWebPort: number;
  bloraWebProxyPort: number;
  bloraWebProxyHost?: string;
  masterKey: Buffer;
  devProvider: { baseUrl: string; apiKey: string; model: string } | null;
}

/**
 * Base URL at which local child processes (embedded Blora SDK, Blora Web) can
 * reach this DetExam server. Must respect config.host: when HOST is a specific
 * address (e.g. a Tailscale IP), 127.0.0.1 is NOT listening and refuses connects.
 */
export function localServerBaseUrl(config: Pick<AppConfig, "host" | "port">): string {
  const rawHost = (config.host || "127.0.0.1").trim();
  const host = rawHost === "0.0.0.0" || rawHost === "::" || rawHost === "[::]" ? "127.0.0.1" : rawHost;
  const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `http://${urlHost}:${config.port}`;
}

function loadMasterKey(dataDir: string): Buffer {
  if (process.env.DETEXAM_MASTER_KEY) {
    const raw = process.env.DETEXAM_MASTER_KEY;
    const buf = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
    if (buf.length !== 32) throw new Error("DETEXAM_MASTER_KEY must be 32 bytes (hex or base64)");
    return buf;
  }
  const keyFile = path.join(dataDir, "master.key");
  if (fs.existsSync(keyFile)) {
    const buf = Buffer.from(fs.readFileSync(keyFile, "utf8").trim(), "hex");
    if (buf.length !== 32) throw new Error(`invalid master key file: ${keyFile}`);
    return buf;
  }
  const buf = crypto.randomBytes(32);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(keyFile, buf.toString("hex"), { mode: 0o600 });
  return buf;
}

export function loadConfig(): AppConfig {
  const root = path.resolve(process.env.DETEXAM_ROOT ?? path.join(import.meta.dirname, "..", ".."));
  const dataDir = path.resolve(process.env.DETEXAM_DATA_DIR ?? path.join(root, "data"));
  const filesDir = path.join(dataDir, "files");
  const workspaceDir = path.join(dataDir, "workspace");
  for (const dir of [dataDir, filesDir, workspaceDir]) fs.mkdirSync(dir, { recursive: true });

  const port = Number(process.env.PORT ?? 4173);
  const host = process.env.HOST ?? "127.0.0.1";
  const webDistCandidate = process.env.DETEXAM_WEB_DIST
    ? path.resolve(process.env.DETEXAM_WEB_DIST)
    : path.resolve(root, "web", "dist");
  const devBase = process.env.DETEXAM_DEV_PROVIDER_BASE_URL;
  return {
    port,
    host,
    dataDir,
    filesDir,
    workspaceDir,
    webDist: fs.existsSync(path.join(webDistCandidate, "index.html")) ? webDistCandidate : null,
    bloraBin: process.env.BLORA_BIN ?? "blora",
    crewrouterBaseUrl: (process.env.DETEXAM_CREWROUTER_BASE_URL ?? "https://crewrouter.bloret.net").replace(/\/+$/, ""),
    crewrouterClientId: process.env.DETEXAM_CREWROUTER_CLIENT_ID ?? "detexam",
    crewrouterScope: process.env.DETEXAM_CREWROUTER_SCOPE ?? "gateway:invoke",
    crewrouterRedirectUri: process.env.DETEXAM_CREWROUTER_REDIRECT_URI
      ? process.env.DETEXAM_CREWROUTER_REDIRECT_URI
      : null,
    localGatewayKey: process.env.DETEXAM_GATEWAY_KEY ?? crypto.randomBytes(24).toString("base64url"),
    bloraWebPort: Number(process.env.DETEXAM_BLORA_WEB_PORT ?? 18787),
    bloraWebProxyPort: Number(process.env.DETEXAM_BLORA_WEB_PROXY_PORT ?? 18788),
    bloraWebProxyHost: process.env.DETEXAM_BLORA_PROXY_HOST ?? "0.0.0.0",
    masterKey: loadMasterKey(dataDir),
    devProvider: devBase
      ? {
          baseUrl: devBase.replace(/\/+$/, ""),
          apiKey: process.env.DETEXAM_DEV_PROVIDER_API_KEY ?? "",
          model: process.env.DETEXAM_DEV_PROVIDER_MODEL ?? "chat-1",
        }
      : null,
  };
}
