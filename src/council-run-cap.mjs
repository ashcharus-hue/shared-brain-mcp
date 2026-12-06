import fs from "node:fs";
import path from "node:path";
import { config } from "./core.mjs";

// Daily council-run cap (Phase 1 unit 1.3 — see docs/phase1-build-plan.md). A
// per-day counter that bounds how many times the autonomous council may run,
// the safety-envelope piece the council deferred out of Phase 0. The council
// invocation (unit 1.5) calls consumeCouncilRun() before opening a council and
// skips when it is not ok — so a misfiring or runaway pass can adjudicate at
// most `limit` cards per calendar day, then stops until the next day.
//
// FAIL-CLOSED, like the kill switch: the danger this guards against is
// UNDER-counting (which would let the council run away). So a present-but-
// unreadable/corrupt state file denies further runs rather than silently
// resetting the count to zero. Only a genuinely MISSING file is treated as a
// fresh day (count 0). A persist failure on increment also denies the run — a
// run we cannot record is a run we cannot bound.
//
// Everything is injectable (stateFile / limit / today) so tests never touch the
// real config, data directory, or wall clock.

const DEFAULT_CAP = 20;

function defaultStatePath() {
  return path.join(config.paths.root, "data", "council-run-cap.json");
}

function statePath(opts) {
  return (opts && opts.stateFile) || defaultStatePath();
}

// The configured cap: an explicit opts.limit wins; else config.policy
// .dailyCouncilRunCap if it is a non-negative integer; else the default. A cap
// of 0 is valid and means "no council runs" (a hard stop).
export function councilRunCapLimit(opts = {}) {
  if (Number.isInteger(opts.limit) && opts.limit >= 0) return opts.limit;
  try {
    const v = config.policy && config.policy.dailyCouncilRunCap;
    if (Number.isInteger(v) && v >= 0) return v;
  } catch {
    /* fall through to default */
  }
  return DEFAULT_CAP;
}

// Local calendar day, YYYY-MM-DD. opts.today overrides the clock (tests).
function localDayKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function todayKey(opts) {
  if (opts && typeof opts.today === "string" && opts.today.trim()) return opts.today.trim();
  return localDayKey(new Date());
}

// Read today's run count. Returns { ok, date, count, reason? }. A MISSING file
// is a fresh day (ok, count 0). A present file that cannot be read/parsed, or
// whose today-record carries an invalid count, fails closed (ok:false) so the
// caller denies the run. A stored date other than today rolls over to count 0.
function readState(opts) {
  const file = statePath(opts);
  const today = todayKey(opts);
  let exists;
  try {
    exists = fs.existsSync(file);
  } catch {
    return { ok: false, reason: "cap-state-path-unreadable", date: today, count: 0 };
  }
  if (!exists) return { ok: true, date: today, count: 0 };

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return { ok: false, reason: "cap-state-corrupt", date: today, count: 0 };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "cap-state-corrupt", date: today, count: 0 };
  }

  const storedDate = typeof parsed.date === "string" ? parsed.date.trim() : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(storedDate)) {
    // A present file with a MISSING or malformed date is NOT a fresh day. Failing
    // closed here is what stops a dateless/partial record (e.g. {"count":3}) from
    // silently resetting the count to 0 and bypassing the cap. (Only a genuinely
    // missing file — handled above — is a fresh day.)
    return { ok: false, reason: "cap-state-date-invalid", date: today, count: 0 };
  }
  if (storedDate !== today) {
    // A VALID prior day -> today starts fresh (rollover; recovers automatically).
    return { ok: true, date: today, count: 0 };
  }
  if (!Number.isInteger(parsed.count) || parsed.count < 0) {
    return { ok: false, reason: "cap-state-count-invalid", date: today, count: 0 };
  }
  return { ok: true, date: today, count: parsed.count };
}

// Persist today's count atomically AND durably: write a temp file, FLUSH it to
// disk (fsync) before the rename, then rename over the canonical file. The rename
// is atomic; the fsync ensures the temp's bytes are on disk first, so a power/OS
// crash cannot rename a not-yet-flushed temp into place and lose an authorized
// increment (durability hardening for an unattended safety counter). Concurrency:
// the council only runs inside the autonomous dream pass, which holds the
// non-overlap dream-lock (src/dream-lock.mjs) — so two autonomous passes cannot
// overlap, and within a pass adjudication is awaited sequentially (a single
// in-process writer). This counter code does NOT itself take a cross-process lock,
// so a FUTURE direct caller outside the dream-lock would be unprotected; today the
// outer dream-lock is the guarantee. Returns { ok, reason? }.
function writeState(opts, date, count) {
  const file = statePath(opts);
  let fd;
  // Unique per attempt: pid + hi-res time + randomness, so a crashed prior run
  // cannot collide on a reused PID and the temp path is not shared across
  // concurrent attempts. Cleaned up in the catch below if anything fails before
  // the rename.
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 10)}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const data = JSON.stringify({ version: 1, date, count, updatedAt: new Date().toISOString() });
    fd = fs.openSync(tmp, "w");
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
    // Best-effort: persist the rename itself by flushing the parent directory
    // entry (matters on POSIX, where a crash could otherwise lose the rename and
    // revive the old count). Unsupported on Windows — the machine of record —
    // where openSync on a directory throws, so the failure is ignored.
    try {
      const dfd = fs.openSync(path.dirname(file), "r");
      try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
    } catch { /* directory fsync unsupported (e.g. Windows) */ }
    return { ok: true };
  } catch (e) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* already closed */ }
    }
    // Best-effort cleanup so a crash/error between openSync and renameSync
    // doesn't accumulate stale temp files in data/.
    try { fs.unlinkSync(tmp); } catch { /* temp may not exist or already renamed */ }
    return { ok: false, reason: `cap-state-write-failed: ${e && e.message ? e.message : e}` };
  }
}

// Read-only inspector for status/digests. Never mutates state.
export function councilRunUsage(opts = {}) {
  const limit = councilRunCapLimit(opts);
  const state = readState(opts);
  if (!state.ok) {
    return { ok: false, reason: state.reason, date: state.date, used: null, limit, remaining: 0 };
  }
  return { ok: true, date: state.date, used: state.count, limit, remaining: Math.max(0, limit - state.count) };
}

// True iff at least one council run remains today (and state is accountable).
export function canRunCouncil(opts = {}) {
  const usage = councilRunUsage(opts);
  return usage.ok && usage.remaining > 0;
}

// Atomically claim one council run for today. Returns { ok, date, used, limit,
// remaining, reason? }. ok:true means the run is authorized AND recorded; the
// caller may open the council. ok:false (cap reached, unreadable state, or a
// failed persist) means DO NOT run — fail closed.
export function consumeCouncilRun(opts = {}) {
  const limit = councilRunCapLimit(opts);
  const state = readState(opts);
  if (!state.ok) {
    return { ok: false, reason: state.reason, date: state.date, used: null, limit, remaining: 0 };
  }
  if (state.count >= limit) {
    return { ok: false, reason: "daily-council-run-cap-reached", date: state.date, used: state.count, limit, remaining: 0 };
  }
  const next = state.count + 1;
  const written = writeState(opts, state.date, next);
  if (!written.ok) {
    // Could not record the increment -> a run we cannot account for could run
    // away, so refuse it.
    return { ok: false, reason: written.reason, date: state.date, used: state.count, limit, remaining: Math.max(0, limit - state.count) };
  }
  return { ok: true, date: state.date, used: next, limit, remaining: Math.max(0, limit - next) };
}
