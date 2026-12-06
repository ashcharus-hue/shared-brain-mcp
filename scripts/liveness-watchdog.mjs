import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { config } from "../src/core.mjs";
import { sendTelegram } from "../src/telegram-notify.mjs";
import { automationKillSwitchEngaged } from "../src/automation-guard.mjs";
import { inspectDreamLock } from "../src/dream-lock.mjs";

// Phase 0 OS-level liveness watchdog (run by a Windows Scheduled Task, SEPARATE
// from the Codex automation daemon, so it can detect when that daemon dies).
// It checks how long ago the daily dream pass last ran and alerts via Telegram
// if a tick was missed. Read docs/phase0-build-plan.md unit 5.

const DREAM_RUNS = path.join(config.paths.root, "data", "dream-runs.jsonl");
const MAX_AGE_HOURS = Number(process.env.SHARED_BRAIN_WATCHDOG_MAX_AGE_HOURS || 26);

// Most-recent run timestamp from the dream-runs ledger (latest parseable line),
// falling back to the file mtime, or null if there is no ledger at all.
export function latestRunTimestamp(filePath) {
  let anyLineParsed = false;
  let hadLines = false;
  try {
    const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/).filter((l) => l.trim());
    hadLines = lines.length > 0;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const rec = JSON.parse(lines[i]);
        anyLineParsed = true;
        const ts = rec.finishedAt || rec.startedAt || rec.completedAt || rec.ts || rec.timestamp;
        const parsed = ts ? Date.parse(ts) : NaN;
        if (!Number.isNaN(parsed)) return parsed;
      } catch {
        /* skip unparseable line */
      }
    }
  } catch {
    return null;
  }
  // If the ledger has lines but NONE parsed as JSON, the file is corrupt — do not
  // mask a down daemon by returning the recent mtime. Only fall back to mtime when
  // lines parsed but lacked a usable timestamp field (the legitimate mtime case),
  // or when the file legitimately has no lines yet.
  if (hadLines && !anyLineParsed) return null;
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
}

export function evaluateLiveness(latestMs, nowMs, maxAgeHours = MAX_AGE_HOURS) {
  if (latestMs === null || latestMs === undefined) {
    return { stale: true, reason: "no dream runs recorded" };
  }
  const ageHours = (nowMs - latestMs) / 3600000;
  if (ageHours > maxAgeHours) {
    return { stale: true, ageHours, reason: `last daily pass was ${ageHours.toFixed(1)}h ago (threshold ${maxAgeHours}h)` };
  }
  return { stale: false, ageHours };
}

async function main() {
  // When the operator has engaged the kill switch, downtime is expected — stay quiet.
  if (automationKillSwitchEngaged()) {
    console.log(JSON.stringify({ ok: true, skipped: "kill-switch" }));
    return;
  }
  // Detect (do NOT auto-delete) a stuck dream-pass lock left by a crashed pass /
  // reboot: it blocks every new autonomous pass. Auto-deleting a lock we do not own
  // is a TOCTOU that could delete a live successor's lock, so recovery is a single
  // deliberate human action — we ALERT with the exact file to remove.
  const lockState = inspectDreamLock();
  const result = evaluateLiveness(latestRunTimestamp(DREAM_RUNS), Date.now());
  if (result.stale || lockState.stuck) {
    const parts = [result.stale ? result.reason : "a stuck run lock is blocking new passes"];
    if (lockState.stuck) {
      const pid = lockState.heldBy && lockState.heldBy.pid ? lockState.heldBy.pid : "unknown";
      parts.push(`Stuck dream-pass lock (${lockState.reason}, holder pid ${pid}); delete ${lockState.lockPath} to let passes resume`);
    }
    // Terminate each clause so the message doesn't run on (evaluateLiveness reasons
    // carry no trailing punctuation).
    const reason = parts.map((p) => (/[.!?]$/.test(String(p).trim()) ? String(p).trim() : `${String(p).trim()}.`)).join(" ");
    const msg = `[Shared Brain OS] Watchdog: the daily automation pass looks DOWN — ${reason} Check the Codex automation runtime.`;
    const alert = await sendTelegram(msg);
    console.log(JSON.stringify({ ok: true, stale: result.stale, lockStuck: lockState.stuck, reason, alert }));
    // Fail the task only on a REAL send error, not when Telegram is simply not
    // wired yet (skipped) — that is expected during setup, not a failure.
    if (!alert.ok && !alert.skipped) process.exitCode = 1;
  } else {
    console.log(JSON.stringify({ ok: true, stale: false, lockStuck: false, ageHours: Number(result.ageHours.toFixed(2)) }));
  }
}

const invokedDirectly = process.argv[1] && pathToFileURL(fileURLToPath(import.meta.url)).href === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
