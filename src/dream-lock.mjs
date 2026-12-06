import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { config } from "./core.mjs";
import { recordLockRetryFailure, recordLockRetrySuccess } from "./lock-retry-evidence.mjs";

// Non-overlap run lock for the autonomous dream pass. Two concurrent autonomous
// passes (e.g. a manual run launched while the nightly cron is mid-pass) could
// otherwise race the daily council-run cap (read-then-write) and the promotion
// queue (read-modify-write).
//
// Design (race-free by construction):
//   - acquire = EXCLUSIVE create or SKIP. The lock is created already fully
//     populated (write a temp, then hard-link it into place) so a concurrent
//     reader never sees a half-written lock. acquire NEVER reclaims a held lock —
//     reclaiming via unlink+create can never be atomic and would race a successor.
//   - release = unlink ONLY if the on-disk lock still carries OUR token, so a
//     late-finishing pass can never delete a successor's lock.
//   - recovery from a crashed pass (a stuck lock) is done by clearStaleDreamLock(),
//     which is called ONLY by the once-daily liveness watchdog — a single cleaner,
//     so there is no concurrent-unlink race.
// Fail-SAFE toward NOT running: if the lock is held or anything is uncertain the
// caller SKIPS (skipping is harmless; double-running is the danger). Single-machine
// scope (manual run vs cron on the operator's box), not a distributed lock.
// lockPath / staleMs / now are injectable so tests never touch the real data dir
// or wall clock.

// Is a process still alive? Existence check via signal 0: ESRCH = gone, EPERM =
// exists but not ours (treat as alive), success = exists. A missing/invalid pid is
// treated as not-alive (clearable). Injectable for tests.
function realPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

function defaultLockPath() {
  return path.join(config.paths.root, "data", "dream-pass.lock");
}

export function dreamLockPath(opts = {}) {
  return (opts && opts.lockPath) || defaultLockPath();
}

function readLock(lockPath) {
  try {
    return JSON.parse(fs.readFileSync(lockPath, "utf8"));
  } catch {
    return null;
  }
}

// Atomically create lockPath ALREADY fully-populated: write the payload to a unique
// temp, then hard-link it into place. linkSync is atomic create-or-EEXIST, so the
// instant lockPath exists it has complete content — no empty/partial-write window.
// Returns { created:true } | { created:false } (EEXIST) | { created:false, hard, reason }.
function atomicCreate(lockPath, payload) {
  const tmp = `${lockPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, payload, "utf8");
  } catch (err) {
    const evidence = recordLockRetryFailure({ lockPath, error: err, operation: "temp-write" });
    const identity = evidence?.commandHash ? `lock-command-hash:${evidence.commandHash} ` : "";
    return { created: false, hard: true, reason: `${identity}lock-temp-write: ${err && err.message ? err.message : err}` };
  }
  try {
    fs.linkSync(tmp, lockPath);
    recordLockRetrySuccess({ lockPath, operation: "lock-acquired" });
    return { created: true };
  } catch (err) {
    if (err && err.code === "EEXIST") return { created: false };
    const evidence = recordLockRetryFailure({ lockPath, error: err, operation: "hard-link" });
    const identity = evidence?.commandHash ? `lock-command-hash:${evidence.commandHash} ` : "";
    return { created: false, hard: true, reason: `${identity}lock-link: ${err && err.message ? err.message : err}` };
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* best-effort temp cleanup */ }
  }
}

// acquireDreamLock({ lockPath?, now? }) ->
//   { ok: true, lockPath, token } when held by US (run, then MUST releaseDreamLock), or
//   { ok: false, lockPath, reason, heldBy? } when the pass should be SKIPPED.
export function acquireDreamLock(opts = {}) {
  const lockPath = dreamLockPath(opts);
  const now = typeof opts.now === "function" ? opts.now : () => Date.now();

  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  } catch { /* directory may already exist */ }

  const token = `${process.pid}-${now()}-${crypto.randomUUID()}`;
  const payload = JSON.stringify({ token, pid: process.pid, startedAtMs: now(), startedAt: new Date(now()).toISOString() });

  const res = atomicCreate(lockPath, payload);
  if (res.created) return { ok: true, lockPath, token };
  if (res.hard) return { ok: false, lockPath, reason: res.reason };
  // Held by another pass — skip (the watchdog clears a crashed pass's stale lock).
  return { ok: false, lockPath, reason: "dream-pass-locked", heldBy: readLock(lockPath) };
}

// Release a lock acquired by acquireDreamLock — but ONLY if the on-disk lock still
// carries OUR token. If it is gone, corrupt, or a successor's, do nothing.
export function releaseDreamLock(lock) {
  if (!lock || !lock.lockPath) return;
  const current = readLock(lock.lockPath);
  if (!current || current.token !== lock.token) return;
  try { fs.unlinkSync(lock.lockPath); } catch { /* best-effort */ }
}

// READ-ONLY inspection for crash detection (used by the liveness watchdog). It
// NEVER deletes: no code path may auto-delete a lock it does not own, because any
// "delete if stuck" is a read-then-unlink TOCTOU that two cleaners (or a cleaner +
// a fresh acquire) can turn into deleting a live successor's lock. Instead the
// watchdog ALERTS the operator, who clears a genuinely stuck lock by deleting the
// file — a single deliberate human action, never concurrent. A lock is "stuck" if
// it is corrupt/unreadable or its holder PROCESS is gone (a crashed pass / reboot);
// a lock whose holder is alive is a pass genuinely running. Returns
// { present, stuck, reason, lockPath, heldBy? }. isPidAlive is injectable for tests.
export function inspectDreamLock(opts = {}) {
  const lockPath = dreamLockPath(opts);
  const isPidAlive = typeof opts.isPidAlive === "function" ? opts.isPidAlive : realPidAlive;

  let exists = false;
  try { exists = fs.existsSync(lockPath); } catch { /* treat as absent */ }
  if (!exists) return { present: false, stuck: false, reason: "no-lock", lockPath };

  const current = readLock(lockPath);
  if (current === null) return { present: true, stuck: true, reason: "corrupt-lock", lockPath, heldBy: null };
  if (isPidAlive(current.pid)) return { present: true, stuck: false, reason: "holder-alive", lockPath, heldBy: current };
  return { present: true, stuck: true, reason: "holder-dead", lockPath, heldBy: current };
}
