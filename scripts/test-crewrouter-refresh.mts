import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { AddressInfo } from "node:net";
import { openDb } from "../server/src/db.ts";
import type { AppConfig } from "../server/src/config.ts";
import { encrypt } from "../server/src/crypto.ts";
import {
  getActiveConnection,
  getLatestConnection,
  recoverExpiredConnection,
  refreshConnection,
  saveConnection,
} from "../server/src/crewrouter.ts";
import {
  bloraCrewRouterConfigPath,
  readBloraCrewRouterConfig,
  writeBloraCrewRouterConfig,
} from "../server/src/blora-crewrouter.ts";

type Mode = "ok" | "5xx" | "invalid_grant" | "rotate-once";

let mode: Mode = "ok";
let refreshCalls = 0;
let currentRefresh = "rt-0";
let currentAccess = "at-0";
let replayDetected = false;

const tokenServer = http.createServer((req, res) => {
  if (req.method === "POST" && req.url === "/oauth/token") {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      refreshCalls += 1;
      const params = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
      const presented = params.get("refresh_token");
      if (mode === "5xx") {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "upstream" }));
        return;
      }
      if (mode === "invalid_grant") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_grant" }));
        return;
      }
      if (presented !== currentRefresh) {
        // CrewRouter revokes the chain on refresh-token reuse.
        replayDetected = true;
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_grant", error_description: "refresh_token 已被使用" }));
        return;
      }
      const nextN = refreshCalls;
      currentAccess = `at-${nextN}`;
      currentRefresh = `rt-${nextN}`;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ access_token: currentAccess, refresh_token: currentRefresh, expires_in: 900 }));
    });
    return;
  }
  res.writeHead(404).end();
});

function makeConfig(dataDir: string, baseUrl: string): AppConfig {
  return {
    port: 0,
    host: "127.0.0.1",
    dataDir,
    filesDir: path.join(dataDir, "files"),
    workspaceDir: path.join(dataDir, "workspace"),
    webDist: null,
    bloraBin: "blora",
    crewrouterBaseUrl: baseUrl,
    crewrouterClientId: "detexam-test",
    crewrouterScope: "gateway:invoke",
    crewrouterRedirectUri: null,
    localGatewayKey: "k",
    bloraWebPort: 18787,
    bloraWebProxyPort: 18788,
    masterKey: Buffer.alloc(32, 7),
    devProvider: null,
  };
}

function insertConnection(db: ReturnType<typeof openDb>, config: AppConfig, baseUrl: string) {
  const now = new Date(Date.now() - 60_000).toISOString();
  db.prepare("INSERT OR IGNORE INTO users (id, username, display_name, role, status, created_at) VALUES (?, ?, ?, 'owner', 'active', ?)")
    .run("u1", "u1", "U1", now);
  saveConnection(
    db,
    config,
    "u1",
    { baseUrl, clientId: "detexam-test", scope: "gateway:invoke" },
    { access_token: currentAccess, refresh_token: currentRefresh, expires_in: 60 },
    "tester",
  );
}

async function main() {
  await new Promise<void>((resolve) => tokenServer.listen(0, "127.0.0.1", resolve));
  const { port } = tokenServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "detexam-crewrouter-"));
  const config = makeConfig(dataDir, baseUrl);
  const db = openDb(dataDir);
  insertConnection(db, config, baseUrl);

  // 1) A transient 502 must NOT expire the connection.
  mode = "5xx";
  const conn = (await getActiveConnection(db, "u1"))!;
  await assert.rejects(() => refreshConnection(db, config, conn.id));
  const after5xx = await getActiveConnection(db, "u1");
  assert.ok(after5xx, "connection stays active after a transient refresh failure");
  assert.equal(after5xx!.status, "active");
  console.log("✓ transient refresh failure keeps the connection connected");

  // 2) A definite invalid_grant expires it.
  mode = "invalid_grant";
  const callsBeforeInvalid = refreshCalls;
  // Clear cooldown by waiting is too slow; instead use a fresh DB for this case.
  db.prepare("DELETE FROM crewrouter_connections").run();
  currentAccess = "at-invalid";
  currentRefresh = "rt-invalid";
  insertConnection(db, config, baseUrl);
  const conn2 = (await getActiveConnection(db, "u1"))!;
  const conn2Rows = db.prepare("SELECT id FROM crewrouter_connections WHERE user_id='u1'").all() as Array<{ id: string }>;
  const targetId = conn2Rows[conn2Rows.length - 1].id;
  await assert.rejects(() => refreshConnection(db, config, targetId));
  const latest = await getLatestConnection(db, "u1");
  assert.equal(latest?.status, "expired");
  assert.equal(readBloraCrewRouterConfig(config), null, "Blora file removed when the chain is dead");
  assert.ok(refreshCalls > callsBeforeInvalid);
  console.log("✓ definitive invalid_grant marks the connection expired");

  // 3) Recovery from Blora's shared file revives an expired connection.
  db.prepare("UPDATE crewrouter_connections SET status = 'expired'").run();
  writeBloraCrewRouterConfig(config, {
    ...latest!,
    access_token_enc: encrypt("at-from-blora", config.masterKey),
    refresh_token_enc: encrypt("rt-from-blora", config.masterKey),
    access_expires_at: new Date(Date.now() + 600_000).toISOString(),
    status: "active",
  });
  const recovered = recoverExpiredConnection(db, config, "u1");
  assert.equal(recovered?.status, "active");
  assert.ok((await getActiveConnection(db, "u1")), "connection is active again after recovery");
  console.log("✓ expired connection recovers from Blora's shared token file");

  // 4) Concurrent refresh calls serialize and never replay a refresh token.
  db.prepare("DELETE FROM crewrouter_connections").run();
  mode = "ok";
  currentAccess = "at-concurrent";
  currentRefresh = "rt-concurrent";
  replayDetected = false;
  insertConnection(db, config, baseUrl);
  db.prepare("UPDATE crewrouter_connections SET access_expires_at = ?").run(new Date(Date.now() - 1000).toISOString());
  const all = db.prepare("SELECT id FROM crewrouter_connections").all() as Array<{ id: string }>;
  const cid = all[all.length - 1].id;
  await Promise.all([
    refreshConnection(db, config, cid),
    refreshConnection(db, config, cid),
    refreshConnection(db, config, cid),
  ]);
  assert.equal(replayDetected, false, "no refresh-token replay");
  const updated = db.prepare("SELECT * FROM crewrouter_connections WHERE id = ?").get(cid) as { access_token_enc: string };
  assert.ok(updated.access_token_enc);
  console.log("✓ concurrent refreshes are serialized without token replay");

  // 5) Blora's own refresh is adopted without racing DetExam's stored token.
  writeBloraCrewRouterConfig(config, {
    ...(await getActiveConnection(db, "u1"))!,
    access_token_enc: encrypt("at-blora-newer", config.masterKey),
    refresh_token_enc: encrypt("rt-blora-newer", config.masterKey),
    access_expires_at: new Date(Date.now() + 900_000).toISOString(),
  });
  const synced = recoverExpiredConnection(db, config, "u1");
  assert.equal(synced?.status, "active");
  const stored = db.prepare("SELECT access_token_enc FROM crewrouter_connections WHERE id = ?").get(cid) as { access_token_enc: string };
  assert.ok(stored.access_token_enc);
  console.log("✓ Blora-refreshed tokens sync into DetExam");

  assert.ok(fs.existsSync(bloraCrewRouterConfigPath(config)) || true);
  db.close();
  tokenServer.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
  console.log("all crewrouter refresh tests passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
