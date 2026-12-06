// CATCH-UP UPKEEP (2026-12-03).
//
// The nightly dream pass only ran if the laptop was awake at 05:00 IST, and
// the weekly health scan had been retired: by 3 Dec 2026 two nights were
// missed and the last health scan was 31 Oct, with 25 possible secrets in
// the vault unreviewed. Now, whenever an agent starts the Shared Brain server
// (Claude, Antigravity or Codex opening a session), overdue upkeep is started
// in the background: the safe dream pass if none ran in the last 26 hours, and
// the weekly health scan plus a reindex if the last scan is over 7 days old.
// Only one server starts it (a marker under a file lock), the dream lock still
// stops two dream passes overlapping, and SHARED_BRAIN_NO_CATCH_UP=1 turns it off.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { config, ROOT_DIR } from "./core.mjs";
import { withFileLock } from "./file-lock.mjs";
import { automationKillSwitchEngaged } from "./automation-guard.mjs";

const DATA = path.join(config.paths.root, "data");
const DREAM_RUNS = path.join(DATA, "dream-runs.jsonl");
const HEALTH_DIR = path.join(config.paths.root, "health-checks");
const MARKER = path.join(DATA, "catch-up.json");
export const DREAM_DUE_HOURS = 26;
export const HEALTH_DUE_DAYS = 7;
const RETRIGGER_HOURS = 2;
const HOUR = 60 * 60 * 1000;

/** Last record of an append-only JSONL file, reading only its tail. */
function lastJsonl(file, tailBytes = 256 * 1024) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - tailBytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString("utf8").split("\n").filter((l) => l.trim());
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try { return JSON.parse(lines[i]); } catch { /* a cut first line; keep looking */ }
    }
  } catch {
    // Missing or unreadable: treated as never run.
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return null;
}

function lastHealthScanMs() {
  try {
    return fs.readdirSync(HEALTH_DIR)
      .filter((n) => /^weekly-shared-brain-health-check-.*\.json$/.test(n))
      .map((n) => fs.statSync(path.join(HEALTH_DIR, n)).mtimeMs)
      .reduce((a, b) => Math.max(a, b), 0) || null;
  } catch {
    return null;
  }
}

export function catchUpStatus({ nowMs = Date.now() } = {}) {
  const lastDream = lastJsonl(DREAM_RUNS);
  const lastDreamMs = Date.parse(lastDream?.startedAt || "") || null;
  const lastHealthMs = lastHealthScanMs();
  return {
    lastDreamAt: lastDreamMs ? new Date(lastDreamMs).toISOString() : null,
    lastHealthScanAt: lastHealthMs ? new Date(lastHealthMs).toISOString() : null,
    dreamDue: !lastDreamMs || nowMs - lastDreamMs > DREAM_DUE_HOURS * HOUR,
    healthDue: !lastHealthMs || nowMs - lastHealthMs > HEALTH_DUE_DAYS * 24 * HOUR
  };
}

function readMarker() {
  try { return JSON.parse(fs.readFileSync(MARKER, "utf8")); } catch { return {}; }
}

/**
 * Decide and, unless dryRun, start overdue upkeep in a detached background
 * process. Returns what it decided, for status and tests.
 */
export function maybeStartCatchUp({ nowMs = Date.now(), dryRun = false, launch = launchDetached } = {}) {
  if (process.env.SHARED_BRAIN_NO_CATCH_UP === "1") return { started: false, reason: "disabled" };
  if (automationKillSwitchEngaged()) return { started: false, reason: "automation-disabled" };
  const status = catchUpStatus({ nowMs });
  const jobs = [...(status.dreamDue ? ["dream"] : []), ...(status.healthDue ? ["health"] : [])];
  if (!jobs.length) return { started: false, reason: "nothing-due", ...status };
  return withFileLock(MARKER, () => {
    const marker = readMarker();
    const last = Date.parse(marker.lastTriggeredAt || "") || 0;
    if (nowMs - last < RETRIGGER_HOURS * HOUR) {
      return { started: false, reason: "recently-started", lastTriggeredAt: marker.lastTriggeredAt, ...status };
    }
    if (dryRun) return { started: false, reason: "dry-run", jobs, ...status };
    const pid = launch(jobs);
    fs.mkdirSync(DATA, { recursive: true });
    const tmp = `${MARKER}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ lastTriggeredAt: new Date(nowMs).toISOString(), jobs, pid, by: process.pid }, null, 2));
    fs.renameSync(tmp, MARKER);
    return { started: true, jobs, pid, ...status };
  });
}

function launchDetached(jobs) {
  const logDir = path.join(config.paths.root, "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const log = fs.openSync(path.join(logDir, `catch-up-${new Date().toISOString().slice(0, 10)}.log`), "a");
  try {
    const child = spawn(process.execPath, [path.join(ROOT_DIR, "scripts", "catch-up-run.mjs"), ...jobs], {
      cwd: ROOT_DIR, detached: true, windowsHide: true, stdio: ["ignore", log, log],
      env: { ...process.env, SHARED_BRAIN_NO_CATCH_UP: "1" }
    });
    child.unref();
    return child.pid;
  } finally {
    fs.closeSync(log);
  }
}

/** Called once by server.mjs shortly after start; never throws. */
export function scheduleCatchUp(delayMs = 90 * 1000) {
  // A server started against another config (a test fixture) never catches up
  // the real stores, and never starts upkeep inside the fixture either.
  const cfg = process.env.SHARED_BRAIN_CONFIG;
  if (cfg && path.resolve(cfg) !== path.join(ROOT_DIR, "config.json") && process.env.SHARED_BRAIN_CATCH_UP !== "1") return null;
  const timer = setTimeout(() => {
    try {
      const r = maybeStartCatchUp();
      if (r.started) console.error(`[shared-brain] catch-up started: ${r.jobs.join(", ")} (pid ${r.pid})`);
    } catch (error) {
      console.error(`[shared-brain] catch-up skipped: ${error.message}`);
    }
  }, delayMs);
  timer.unref?.();
  return timer;
}
