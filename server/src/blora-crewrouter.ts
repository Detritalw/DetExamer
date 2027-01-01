import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "./config.js";
import type { DB } from "./db.js";
import { decrypt, encrypt } from "./crypto.js";
import type { ConnectionRow } from "./crewrouter.js";
import { withCrewRouterLock } from "./crewrouter-lock.js";

/**
 * Blora Agent reads its CrewRouter login from `$XDG_CONFIG_HOME/blora/crewrouter.json`
 * (the file written by `blora connect login`). DetExam points Blora's XDG config
 * dir at a directory it owns and keeps that file in sync with its own OAuth
 * connection, so Blora works with CrewRouter without a second login.
 *
 * The file carries a single-use refresh-token chain shared with Blora, so all
 * writes go through `crewrouter.json.lock`.
 */
export function bloraXdgConfigHome(config: AppConfig): string {
  return path.join(config.dataDir, "blora-home", "xdg");
}

export function bloraCrewRouterConfigPath(config: AppConfig): string {
  return path.join(bloraXdgConfigHome(config), "blora", "crewrouter.json");
}

interface BloraOAuthCredential {
  client_id: string;
  access_token: string;
  refresh_token: string | null;
  expires_at: number | null;
  scope: string;
  api_key_id: string | null;
}

interface BloraConnectionFile {
  base_url: string;
  api_key: string;
  key_id: string | null;
  oauth: BloraOAuthCredential | null;
  account_username: string | null;
}

function normalizeBase(url: string): string {
  return url.replace(/\/+$/, "");
}

export function readBloraCrewRouterConfig(config: AppConfig): BloraConnectionFile | null {
  try {
    const raw = fs.readFileSync(bloraCrewRouterConfigPath(config), "utf8");
    const data = JSON.parse(raw) as Partial<BloraConnectionFile>;
    if (!data || typeof data.base_url !== "string") return null;
    const oauth = data.oauth && typeof data.oauth === "object"
      ? {
          client_id: String((data.oauth as BloraOAuthCredential).client_id ?? ""),
          access_token: String((data.oauth as BloraOAuthCredential).access_token ?? ""),
          refresh_token: (data.oauth as BloraOAuthCredential).refresh_token ? String((data.oauth as BloraOAuthCredential).refresh_token) : null,
          expires_at: typeof (data.oauth as BloraOAuthCredential).expires_at === "number" ? (data.oauth as BloraOAuthCredential).expires_at : null,
          scope: String((data.oauth as BloraOAuthCredential).scope ?? ""),
          api_key_id: (data.oauth as BloraOAuthCredential).api_key_id ? String((data.oauth as BloraOAuthCredential).api_key_id) : null,
        }
      : null;
    return {
      base_url: data.base_url,
      api_key: typeof data.api_key === "string" ? data.api_key : "",
      key_id: typeof data.key_id === "string" ? data.key_id : null,
      oauth,
      account_username: typeof data.account_username === "string" ? data.account_username : null,
    };
  } catch {
    return null;
  }
}

function writeUnlocked(config: AppConfig, row: ConnectionRow): void {
  const target = bloraCrewRouterConfigPath(config);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const file: BloraConnectionFile = {
    base_url: normalizeBase(row.base_url),
    api_key: "",
    key_id: null,
    oauth: {
      client_id: row.client_id,
      access_token: decrypt(row.access_token_enc, config.masterKey),
      refresh_token: row.refresh_token_enc ? decrypt(row.refresh_token_enc, config.masterKey) : null,
      expires_at: Math.floor(new Date(row.access_expires_at).getTime() / 1000),
      scope: row.scope,
      api_key_id: null,
    },
    account_username: row.crewrouter_username ?? null,
  };
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(file, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // best effort on platforms without POSIX modes
  }
  fs.renameSync(tmp, target);
}

/** Write the shared token file while holding the cross-process refresh lock. */
export async function writeBloraCrewRouterConfigLocked(config: AppConfig, row: ConnectionRow): Promise<void> {
  await withCrewRouterLock(`${bloraCrewRouterConfigPath(config)}.lock`, async () => {
    writeUnlocked(config, row);
  });
}

export function writeBloraCrewRouterConfig(config: AppConfig, row: ConnectionRow): void {
  writeUnlocked(config, row);
}

export function removeBloraCrewRouterConfig(config: AppConfig): void {
  try {
    fs.unlinkSync(bloraCrewRouterConfigPath(config));
  } catch {
    // already absent
  }
}

/**
 * Blora can refresh the shared token chain when it talks to CrewRouter. If it
 * did, adopt the newer tokens from its config file so both processes keep
 * using the same single-use refresh chain.
 */
export function syncConnectionFromBloraFile(db: DB, config: AppConfig, row: ConnectionRow): ConnectionRow {
  if (row.status !== "active") return row;
  const file = readBloraCrewRouterConfig(config);
  const oauth = file?.oauth;
  if (!file || !oauth || !oauth.access_token) return row;
  if (normalizeBase(file.base_url) !== normalizeBase(row.base_url)) return row;
  if (oauth.client_id !== row.client_id) return row;
  let dbAccess: string;
  try {
    dbAccess = decrypt(row.access_token_enc, config.masterKey);
  } catch {
    return row;
  }
  if (oauth.access_token === dbAccess) return row;
  const expiresAt =
    oauth.expires_at && oauth.expires_at > 0
      ? new Date(oauth.expires_at * 1000).toISOString()
      : new Date(Date.now() + 15 * 60 * 1000).toISOString();
  // Never move the chain backwards: a file token older than the one in the
  // database must not overwrite a fresher access/refresh pair.
  if (new Date(expiresAt).getTime() < new Date(row.access_expires_at).getTime()) return row;
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE crewrouter_connections
     SET access_token_enc = ?, refresh_token_enc = COALESCE(?, refresh_token_enc), access_expires_at = ?, scope = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    encrypt(oauth.access_token, config.masterKey),
    oauth.refresh_token ? encrypt(oauth.refresh_token, config.masterKey) : null,
    expiresAt,
    oauth.scope || row.scope,
    now,
    row.id,
  );
  return db.prepare("SELECT * FROM crewrouter_connections WHERE id = ?").get(row.id) as ConnectionRow;
}
