import fs from "node:fs";
import path from "node:path";
import { config, ensureDir, exists, nowIso, toPosix } from "./core.mjs";
import { ingestTelemetry } from "./run-telemetry.mjs";

const DEFAULT_LOOKBACK_HOURS = 24;
const DEFAULT_MIN_AGE_MINUTES = 5;
const DEFAULT_MAX_FILES = 100;
const CODEX_SESSION_TELEMETRY_SCHEMA_VERSION = 3;
const STATE_FILE = path.join(config.paths.root, "data", "codex-session-telemetry-state.json");

export function discoverRecentCodexSessionJsonl(args = {}) {
  const nowMs = parseNow(args.now);
  const lookbackHours = boundedNumber(args.lookbackHours ?? args.hours, DEFAULT_LOOKBACK_HOURS, { min: 0.1, max: 24 * 30 });
  const minAgeMinutes = boundedNumber(args.minAgeMinutes ?? args.excludeActiveMinutes, DEFAULT_MIN_AGE_MINUTES, { min: 0, max: 24 * 60 });
  const maxFiles = Math.floor(boundedNumber(args.maxFiles ?? args.limit, DEFAULT_MAX_FILES, { min: 1, max: 5000 }));
  const newestAllowedMs = nowMs - minAgeMinutes * 60 * 1000;
  const window = resolveDiscoveryWindow(args, {
    nowMs,
    lookbackHours,
    newestAllowedMs
  });
  const roots = sessionRoots(args);
  const files = [];
  const missingRoots = [];
  const errors = [];

  for (const root of roots) {
    if (!exists(root)) {
      missingRoots.push(toPosix(root));
      continue;
    }
    collectJsonlFiles(root, files, errors);
  }

  const candidateFiles = files.map((file) => enrichSessionFile(file, window.mode));
  const selected = candidateFiles
    .filter((file) => file.windowMs >= window.startMs && file.windowMs < window.endMs && file.mtimeMs <= newestAllowedMs)
    .sort((a, b) => b.windowMs - a.windowMs)
    .slice(0, maxFiles);

  return {
    ok: errors.length === 0,
    generatedAt: nowIso(),
    windowMode: window.mode,
    windowStart: new Date(window.startMs).toISOString(),
    windowEnd: new Date(window.endMs).toISOString(),
    lookbackHours,
    minAgeMinutes,
    maxFiles,
    roots: roots.map(toPosix),
    missingRoots,
    discovered: files.length,
    selectedCount: selected.length,
    selected: selected.map(compactSessionFile),
    errors
  };
}

export function ingestRecentCodexSessions(args = {}) {
  const discovery = discoverRecentCodexSessionJsonl(args);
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
    codexJsonlPaths: pending.map((file) => file.path)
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
  const roots = [config.paths.codexSessionsRoot];
  if (args.includeArchived !== false) {
    roots.push(config.paths.codexArchivedSessions);
  }
  return roots.filter(Boolean).map((root) => path.resolve(root));
}

function collectJsonlFiles(root, files, errors) {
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
      collectJsonlFiles(target, files, errors);
      continue;
    }
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".jsonl")) {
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
    sessionStartedAt: file.sessionStartedMs ? new Date(file.sessionStartedMs).toISOString() : null,
    sessionStartedMs: file.sessionStartedMs ? Math.round(file.sessionStartedMs) : null,
    windowMs: Math.round(file.windowMs ?? file.mtimeMs),
    bytes: file.bytes
  };
}

function enrichSessionFile(file, windowMode) {
  const sessionStartedMs = inferSessionStartedMs(file.path);
  return {
    ...file,
    sessionStartedMs,
    windowMs: windowMode === "date-window" ? (sessionStartedMs || file.mtimeMs) : file.mtimeMs
  };
}

function inferSessionStartedMs(target) {
  const normalized = toPosix(String(target || ""));
  const rollout = normalized.match(/(?:^|\/)rollout-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})/i);
  if (rollout) {
    return Date.UTC(
      Number(rollout[1]),
      Number(rollout[2]) - 1,
      Number(rollout[3]),
      Number(rollout[4]),
      Number(rollout[5]),
      Number(rollout[6])
    );
  }
  const datedPath = normalized.match(/\/(\d{4})\/(\d{2})\/(\d{2})\//);
  if (datedPath) {
    return Date.UTC(Number(datedPath[1]), Number(datedPath[2]) - 1, Number(datedPath[3]));
  }
  return null;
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

function resolveDiscoveryWindow(args, { nowMs, lookbackHours, newestAllowedMs }) {
  const startValue = args.startDate ?? args.since ?? args.from;
  const endValue = args.endDate ?? args.until ?? args.to;
  const hasExplicitWindow = startValue !== undefined || endValue !== undefined;
  if (!hasExplicitWindow) {
    return {
      mode: "lookback",
      startMs: nowMs - lookbackHours * 60 * 60 * 1000,
      endMs: newestAllowedMs
    };
  }

  const parsedEndMs = endValue === undefined ? newestAllowedMs : parseDateBound(endValue, "endDate");
  const endMs = Math.min(parsedEndMs, newestAllowedMs);
  const startMs = startValue === undefined
    ? endMs - lookbackHours * 60 * 60 * 1000
    : parseDateBound(startValue, "startDate");
  if (startMs >= endMs) {
    throw new Error(`Invalid Codex session date window: ${new Date(startMs).toISOString()} must be before ${new Date(endMs).toISOString()}.`);
  }
  return {
    mode: "date-window",
    startMs,
    endMs
  };
}

function parseDateBound(value, label) {
  const parsed = Date.parse(String(value || ""));
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid ${label}: ${value}`);
  }
  return parsed;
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
  fs.writeFileSync(STATE_FILE, JSON.stringify({
    version: 1,
    updatedAt: nowIso(),
    sessions: state.sessions
  }, null, 2) + "\n", "utf8");
}

function stateHasFile(state, file) {
  const entry = state.sessions[toPosix(file.path)];
  return Boolean(
    entry
    && entry.mtimeMs === file.mtimeMs
    && entry.bytes === file.bytes
    && entry.status === "ingested"
    && entry.schemaVersion === CODEX_SESSION_TELEMETRY_SCHEMA_VERSION
  );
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
      schemaVersion: CODEX_SESSION_TELEMETRY_SCHEMA_VERSION,
      ingestedAt: nowIso(),
      mtime: file.mtime,
      mtimeMs: file.mtimeMs,
      bytes: file.bytes
    };
  }
  writeState(state);
}
