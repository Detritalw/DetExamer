import fs from "node:fs";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";

export interface CrewRouterLock {
  release(): void;
}

/**
 * Cross-process advisory lock shared with Blora Agent's own OAuth refresh
 * (`$XDG_CONFIG_HOME/blora/crewrouter.json.lock`, taken by Blora via fs4).
 * Both processes rotate the same single-use refresh-token chain, and
 * CrewRouter revokes the whole chain when a token is presented twice, so both
 * sides must serialize refreshes on this path.
 */
const queues = new Map<string, Promise<void>>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function findFlock(): string | null {
  if (process.platform === "win32") return null;
  try {
    const bin = execFileSync("sh", ["-c", "command -v flock"], { encoding: "utf8" }).trim();
    return bin || null;
  } catch {
    return null;
  }
}

function spawnFlockHold(bin: string, lockPath: string): Promise<CrewRouterLock | null> {
  return new Promise((resolve) => {
    // `flock -n <file> sleep 120` exits with status 1 immediately when busy;
    // when it wins the lock it stays alive holding it until we kill it.
    const child = spawn(bin, ["-n", lockPath, "sleep", "120"], { stdio: "ignore" });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({
        release() {
          try {
            child.kill("SIGTERM");
          } catch {
            // ignore
          }
        },
      });
    }, 250);
    child.once("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(null);
    });
    child.once("exit", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(null);
    });
  });
}

async function acquireFlockLock(bin: string, lockPath: string, timeoutMs: number): Promise<CrewRouterLock | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const lock = await spawnFlockHold(bin, lockPath);
    if (lock) return lock;
    if (Date.now() >= deadline) return null;
    await sleep(50);
  }
}

async function acquireFileLock(lockPath: string, timeoutMs: number): Promise<CrewRouterLock> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeSync(fd, `${process.pid} ${Date.now()}\n`);
      } finally {
        fs.closeSync(fd);
      }
      return {
        release() {
          try {
            fs.unlinkSync(lockPath);
          } catch {
            // ignore
          }
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      try {
        const stat = fs.statSync(lockPath);
        const [pidText] = fs.readFileSync(lockPath, "utf8").trim().split(/\s+/);
        const owner = Number(pidText);
        const stale =
          Date.now() - stat.mtimeMs > 120_000 ||
          (Number.isFinite(owner) && owner !== process.pid && !pidAlive(owner));
        if (stale) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Lock vanished or is mid-write; retry.
      }
      if (Date.now() >= deadline) throw new Error("CrewRouter 凭据刷新被占用，请稍后重试");
      await sleep(40);
    }
  }
}

/**
 * Run `fn` while holding both the in-process queue for `lockPath` and the
 * cross-process lock at `lockPath`. The lock is released even if `fn` throws.
 */
export async function withCrewRouterLock<T>(lockPath: string, fn: () => Promise<T>, timeoutMs = 6_000): Promise<T> {
  const prev = queues.get(lockPath) ?? Promise.resolve();
  let releaseQueue!: () => void;
  const mine = new Promise<void>((resolve) => {
    releaseQueue = resolve;
  });
  const tail = prev.then(() => mine);
  queues.set(lockPath, tail);
  await prev;
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    const flockBin = findFlock();
    const lock = flockBin
      ? (await acquireFlockLock(flockBin, lockPath, timeoutMs)) ?? (await acquireFileLock(lockPath, timeoutMs))
      : await acquireFileLock(lockPath, timeoutMs);
    try {
      return await fn();
    } finally {
      lock.release();
    }
  } finally {
    releaseQueue();
    if (queues.get(lockPath) === tail) queues.delete(lockPath);
  }
}
