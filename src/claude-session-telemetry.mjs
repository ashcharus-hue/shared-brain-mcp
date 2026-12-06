import fs from "node:fs";
import path from "node:path";
import { config, ensureDir, exists, nowIso, toPosix } from "./core.mjs";
import { ingestTelemetry } from "./run-telemetry.mjs";

const DEFAULT_LOOKBACK_HOURS = 24;
const DEFAULT_MIN_AGE_MINUTES = 5;
const DEFAULT_MAX_FILES = 100;
const STATE_FILE = path.join(config.paths.root, "data", "claude-session-telemetry-state.json");

// Claude Code writes one JSONL transcript per session under
// <claudeProjectsRoot>/<encoded-cwd>/<sessionId>.jsonl, with per-subagent
// transcripts nested under <session>/subagents/agent-*.jsonl. Top-level session
// files carry the human<->agent conversation; subagent files are isolated agent
// runs and are excluded by default to keep the telemetry ledger one record per
// real session.
export function discoverRecentClaudeSessionJsonl(args = {}) {
  const nowMs = parseNow(args.now);
  const lookbackHours = boundedNumber(args.lookbackHours ?? args.hours, DEFAULT_LOOKBACK_HOURS, { min: 0.1, max: 24 * 30 });
  const minAgeMinutes = boundedNumber(args.minAgeMinutes ?? args.excludeActiveMinutes, DEFAULT_MIN_AGE_MINUTES, { min: 0, max: 24 * 60 });
  const maxFiles = Math.floor(boundedNumber(args.maxFiles ?? args.limit, DEFAULT_MAX_FILES, { min: 1, max: 5000 }));
  const includeSubagents = args.includeSubagents === true;
  const newestAllowedMs = nowMs - minAgeMinutes * 60 * 1000;
  const startMs = nowMs - lookbackHours * 60 * 60 * 1000;
  const roots = sessionRoots(args);
  const files = [];
  const missingRoots = [];
  const errors = [];

  for (const root of roots) {
    if (!exists(root)) {
      missingRoots.push(toPosix(root));
      continue;
    }
    collectJsonlFiles(root, files, errors, includeSubagents);
  }

  const selected = files
    .filter((file) => file.mtimeMs >= startMs && file.mtimeMs <= newestAllowedMs)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, maxFiles);

  return {
    ok: errors.length === 0,
    generatedAt: nowIso(),
    windowMode: "lookback",
    windowStart: new Date(startMs).toISOString(),
    windowEnd: new Date(newestAllowedMs).toISOString(),
    lookbackHours,
    minAgeMinutes,
    maxFiles,
    includeSubagents,
    roots: roots.map(toPosix),
    missingRoots,
    discovered: files.length,
    selectedCount: selected.length,
    selected: selected.map(compactSessionFile),
    errors
  };
}

export function ingestRecentClaudeSessions(args = {}) {
  const discovery = discoverRecentClaudeSessionJsonl(args);
  const state = readState();
  const maxPendingFiles = resolveMaxPendingFiles(args);
  const selected = discovery.selected.map((file) => ({
    ...file,
    alreadyIngested: !args.force && stateHasFile(state, file)
  }));
  const allPending = selected.filter((file) => !file.alreadyIngested);
  const pending = maxPendingFiles === null ? allPending : allPending.slice(0, maxPendingFiles);
  const statePath = toPosix(STATE_FILE);
  const withState = {
    ...discovery,
    selected,
    statePath,
    pendingCount: pending.length,
    pendingAvailableCount: allPending.length,
    pendingLimit: maxPendingFiles,
    skippedAlreadyIngested: selected.length - allPending.length,
    skippedByPendingLimit: allPending.length - pending.length
  };
  if (args.dryRun || args.preview) {
    return {
      ...withState,
      dryRun: true,
      recorded: 0,
      skipped: 0,
      ingest: null
    };
  }
  if (!pending.length) {
    return {
      ...withState,
      recorded: 0,
      skipped: 0,
      ingest: {
        ok: discovery.ok,
        path: null,
        errors: []
      }
    };
  }

  const ingest = ingestTelemetry({
    claudeJsonlPaths: pending.map((file) => file.path)
  });
  markIngested(state, pending, ingest);
  const result = {
    ...withState,
    ok: discovery.ok && ingest.ok,
    recorded: ingest.recorded,
    skipped: ingest.skipped,
    ingest: {
      ok: ingest.ok,
      path: ingest.path,
      recorded: ingest.recorded,
      skipped: ingest.skipped,
      errors: ingest.errors,
      recordIds: ingest.records.map((record) => record.id)
    }
  };
  if (args.includeRecords) {
    result.ingest.records = ingest.records;
  }
  return result;
}

function sessionRoots(args) {
  const suppliedRoots = normalizePathList(args.roots || args.sessionRoots);
  if (suppliedRoots.length) {
    return suppliedRoots.map((root) => path.resolve(root));
  }
  return [config.paths.claudeProjectsRoot].filter(Boolean).map((item) => path.resolve(item));
}

function collectJsonlFiles(root, files, errors, includeSubagents) {
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    errors.push({ root: toPosix(root), message: error.message });
    return;
  }
  for (const entry of entries) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) {
      if (!includeSubagents && entry.name.toLowerCase() === "subagents") {
        continue;
      }
      collectJsonlFiles(target, files, errors, includeSubagents);
      continue;
    }
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".jsonl")) {
      continue;
    }
    if (!includeSubagents && entry.name.toLowerCase().startsWith("agent-")) {
      continue;
    }
    try {
      const stat = fs.statSync(target);
      files.push({
        path: path.resolve(target),
        mtimeMs: stat.mtimeMs,
        bytes: stat.size
      });
    } catch (error) {
      errors.push({ path: toPosix(target), message: error.message });
    }
  }
}

function compactSessionFile(file) {
  return {
    path: toPosix(file.path),
    mtime: new Date(file.mtimeMs).toISOString(),
    mtimeMs: Math.round(file.mtimeMs),
    bytes: file.bytes
  };
}

function normalizePathList(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.filter(Boolean).map(String);
  return String(value).split(",").map((item) => item.trim()).filter(Boolean);
}

function parseNow(value) {
  if (!value) return Date.now();
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function boundedNumber(value, fallback, { min, max }) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function resolveMaxPendingFiles(args) {
  const raw = args.maxPendingFiles ?? args.pendingLimit ?? args.maxPending;
  if (raw === undefined || raw === null || raw === false) {
    return null;
  }
  return Math.floor(boundedNumber(raw, DEFAULT_MAX_FILES, { min: 1, max: 5000 }));
}

function readState() {
  if (!exists(STATE_FILE)) {
    return { version: 1, sessions: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    return {
      version: 1,
      sessions: parsed.sessions && typeof parsed.sessions === "object" ? parsed.sessions : {}
    };
  } catch {
    return { version: 1, sessions: {} };
  }
}

function writeState(state) {
  ensureDir(path.dirname(STATE_FILE));
  // Merge our in-memory updates onto whatever is currently on disk so an
  // overlapping ingest run does not lose its just-written 'ingested' markers.
  let merged = state.sessions || {};
  if (exists(STATE_FILE)) {
    try {
      const onDisk = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
      if (onDisk && onDisk.sessions && typeof onDisk.sessions === "object") {
        merged = { ...onDisk.sessions, ...state.sessions };
      }
    } catch {
      // unreadable state on disk: fall back to our in-memory view
    }
  }
  const payload = JSON.stringify({
    version: 1,
    updatedAt: nowIso(),
    sessions: merged
  }, null, 2) + "\n";
  // Atomic write: temp file + fsync + rename, so a crash during write cannot
  // truncate the state file (which readState would silently treat as empty).
  const tempPath = `${STATE_FILE}.tmp-${process.pid}-${Date.now()}`;
  let fd = null;
  try {
    fd = fs.openSync(tempPath, "w");
    fs.writeFileSync(fd, payload, "utf8");
    try { fs.fsyncSync(fd); } catch {}
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
  fs.renameSync(tempPath, STATE_FILE);
  state.sessions = merged;
}

function stateHasFile(state, file) {
  const entry = state.sessions[toPosix(file.path)];
  return Boolean(entry && entry.mtimeMs === file.mtimeMs && entry.bytes === file.bytes && entry.status === "ingested");
}

function markIngested(state, pending, ingest) {
  const errorSources = new Set((ingest.errors || []).map((error) => toPosix(String(error.source || ""))));
  for (const file of pending) {
    const source = toPosix(file.path);
    if (errorSources.has(source)) {
      continue;
    }
    state.sessions[source] = {
      status: "ingested",
      ingestedAt: nowIso(),
      mtime: file.mtime,
      mtimeMs: file.mtimeMs,
      bytes: file.bytes
    };
  }
  writeState(state);
}
