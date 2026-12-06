import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { recordLockRetryFailure, recordLockRetrySuccess } from "./lock-retry-evidence.mjs";

// Cross-process advisory mutex for read-modify-write of shared files (the
// promotion queue, the agent-run telemetry ledger, etc.). Several independent
// processes touch these files — the autonomous dream pass (cron), the MCP
// server, and ad-hoc maintainer scripts — so an in-process guard is not enough.
//
// Design mirrors dream-lock.mjs's race-free create (write a temp, then hard-link
// it into place so a concurrent reader never sees a half-written lock), but this
// is a BLOCKING mutex: callers wait their turn instead of skipping. The held
// region is always a short synchronous read+write, so waits are milliseconds.
//
// Single-machine scope (one operator's box), not a distributed lock. The waiter
// sleeps synchronously via Atomics.wait so existing synchronous write paths do
// not have to become async.

function syncSleep(ms) {
  // Block this thread for `ms` without burning CPU. A throwaway SharedArrayBuffer
  // lets Atomics.wait park until the timeout elapses (there is never a notify).
  if (ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // Atomics.wait can be unavailable on the main thread in some embeddings;
    // fall back to a bounded busy-wait so the mutex still functions.
    const until = Date.now() + ms;
    while (Date.now() < until) { /* spin */ }
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM = the process exists but is owned by someone else (treat as alive).
    return Boolean(err && err.code === "EPERM");
  }
}

function readLock(lockPath) {
  try {
    return JSON.parse(fs.readFileSync(lockPath, "utf8"));
  } catch {
    return null;
  }
}

// Atomically create lockPath ALREADY fully-populated: write the payload to a
// unique temp, then hard-link it into place. linkSync is an atomic
// create-or-EEXIST, so the instant lockPath exists it has complete content.
// Returns "created" | "held" | throws only on an unexpected hard error.
function atomicCreate(lockPath, payload) {
  const tmp = `${lockPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, payload, "utf8");
  } catch (err) {
    const evidence = recordLockRetryFailure({ lockPath, error: err, operation: "temp-write" });
    const identity = evidence?.commandHash ? `lock-command-hash:${evidence.commandHash} ` : "";
    throw new Error(`${identity}file-lock temp write failed for ${lockPath}: ${err && err.message ? err.message : err}`);
  }
  try {
    fs.linkSync(tmp, lockPath);
    recordLockRetrySuccess({ lockPath, operation: "lock-acquired" });
    return "created";
  } catch (err) {
    if (err && err.code === "EEXIST") return "held";
    const evidence = recordLockRetryFailure({ lockPath, error: err, operation: "hard-link" });
    const identity = evidence?.commandHash ? `lock-command-hash:${evidence.commandHash} ` : "";
    throw new Error(`${identity}file-lock link failed for ${lockPath}: ${err && err.message ? err.message : err}`);
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* best-effort temp cleanup */ }
  }
}

// withFileLock(target, fn, opts?) -> fn()'s return value.
// Serializes the synchronous fn() against other processes holding the same
// target's lock. Throws if the lock cannot be acquired within timeoutMs.
//
// opts:
//   timeoutMs (default 8000) — max wait before giving up (throws).
//   staleMs   (default 30000) — a held lock whose holder process is gone AND is
//                               older than this is reclaimed (crashed holder).
//   pollMs    (default 25)    — wait between acquisition attempts.
//   now       — injectable clock for tests.
//   lockPath  — override the lock file location (defaults to `${target}.lock`).
export function withFileLock(target, fn, opts = {}) {
  if (typeof fn !== "function") throw new Error("withFileLock requires a function to run while holding the lock.");
  const lockPath = opts.lockPath || `${target}.lock`;
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 8000;
  const staleMs = Number.isFinite(opts.staleMs) ? opts.staleMs : 30000;
  const pollMs = Number.isFinite(opts.pollMs) ? opts.pollMs : 25;
  const now = typeof opts.now === "function" ? opts.now : () => Date.now();

  try { fs.mkdirSync(path.dirname(lockPath), { recursive: true }); } catch { /* may exist */ }

  const token = `${process.pid}-${now()}-${crypto.randomUUID()}`;
  const payload = JSON.stringify({ token, pid: process.pid, atMs: now() });
  const deadline = now() + timeoutMs;

  for (;;) {
    if (atomicCreate(lockPath, payload) === "created") break;
    // Held by someone else — decide whether to reclaim a crashed holder or wait.
    const current = readLock(lockPath);
    if (current && !pidAlive(current.pid) && now() - Number(current.atMs || 0) > staleMs) {
      // Holder process is gone and the lock is old: reclaim, but only if the
      // on-disk lock STILL carries the token we just read (so we never delete a
      // successor that grabbed it in the meantime — same guard as dream-lock).
      const recheck = readLock(lockPath);
      if (recheck && recheck.token === current.token) {
        try { fs.unlinkSync(lockPath); } catch { /* lost the race; retry */ }
      }
      continue;
    }
    if (now() >= deadline) {
      throw new Error(`withFileLock: timed out after ${timeoutMs}ms waiting for ${lockPath} (held by pid ${current && current.pid}).`);
    }
    syncSleep(pollMs);
  }

  try {
    return fn();
  } finally {
    // Release ONLY if the on-disk lock still carries OUR token.
    const current = readLock(lockPath);
    if (current && current.token === token) {
      try { fs.unlinkSync(lockPath); } catch { /* best-effort */ }
    }
  }
}
