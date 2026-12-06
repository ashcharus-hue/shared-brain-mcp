import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config, ensureDir, exists, nowIso, toPosix } from "./core.mjs";
import { ingestTelemetry } from "./run-telemetry.mjs";

const DEFAULT_LOOKBACK_HOURS = 24;
const DEFAULT_MIN_AGE_MINUTES = 5;
const DEFAULT_MAX_FILES = 100;
const STATE_FILE = () => path.join(config.paths.root, "data", "antigravity-session-telemetry-state.json");

function isSubagentHead(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(4096);
    const read = fs.readSync(fd, buf, 0, 4096, 0);
    const head = buf.subarray(0, read).toString("utf8");
    const firstLine = head.split(/\r?\n/)[0] || "";
    try {
      const parsed = JSON.parse(firstLine);
      const content = typeof parsed?.content === "string" ? parsed.content : "";
      if (/<USER_REQUEST>/i.test(content)) return false;
      if (parsed?.source === "SYSTEM" && /\[Message\][\s\S]*?sender=/i.test(content)) return true;
    } catch {
      if (/<USER_REQUEST>/i.test(head)) return false;
      if (/\[Message\][^"]*?sender=/i.test(head)) return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function discoverRecentAntigravitySessionJsonl(args = {}) {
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
    collectBrainTranscripts(root, files, errors, includeSubagents);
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

export function ingestRecentAntigravitySessions(args = {}) {
  const discovery = discoverRecentAntigravitySessionJsonl(args);
  const statePathFs = STATE_FILE();
  const state = readState(statePathFs);
  const maxPendingFiles = resolveMaxPendingFiles(args);
  const selected = discovery.selected.map((file) => ({
    ...file,
    alreadyIngested: !args.force && stateHasFile(state, file)
  }));
  const allPending = selected.filter((file) => !file.alreadyIngested);
  const pending = maxPendingFiles === null ? allPending : allPending.slice(0, maxPendingFiles);
  const withState = {
    ...discovery,
    selected,
    statePath: toPosix(statePathFs),
    pendingCount: pending.length,
    pendingAvailableCount: allPending.length,
    pendingLimit: maxPendingFiles,
    skippedAlreadyIngested: selected.length - allPending.length,
    skippedByPendingLimit: allPending.length - pending.length
  };
  if (args.dryRun || args.preview) {
    return { ...withState, dryRun: true, recorded: 0, skipped: 0, ingest: null };
  }
  if (!pending.length) {
    return { ...withState, recorded: 0, skipped: 0, ingest: { ok: discovery.ok, path: null, errors: [] } };
  }
  const ingest = ingestTelemetry({
    antigravityJsonlPaths: pending.map((file) => file.path)
  });
  markIngested(statePathFs, state, pending, ingest);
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
  const supplied = normalizePathList(args.roots || args.sessionRoots);
  if (supplied.length) return supplied.map((r) => path.resolve(r));
  const configured = process.env.SHARED_BRAIN_ANTIGRAVITY_BRAIN_ROOT
    || config.paths.antigravityBrainRoot
    || path.join(os.homedir(), ".gemini", "antigravity", "brain");
  return [path.resolve(configured)];
}

function collectBrainTranscripts(brainRoot, files, errors, includeSubagents) {
  let entries = [];
  try {
    entries = fs.readdirSync(brainRoot, { withFileTypes: true });
  } catch (error) {
    errors.push({ root: toPosix(brainRoot), message: error.message });
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const lower = entry.name.toLowerCase();
    if (entry.name.startsWith(".") || lower === "tempmediastorage" || lower === "scratch") continue;
    const sessionDir = path.join(brainRoot, entry.name);
    const candidates = [
      path.join(sessionDir, ".system_generated", "logs", "transcript.jsonl"),
      path.join(sessionDir, "transcript.jsonl")
    ];
    for (const candidate of candidates) {
      if (!exists(candidate)) continue;
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile() || stat.size === 0) break;
        if (!includeSubagents && isSubagentHead(candidate)) break;
        files.push({
          path: path.resolve(candidate),
          mtimeMs: stat.mtimeMs,
          bytes: stat.size
        });
        break;
      } catch (error) {
        errors.push({ path: toPosix(candidate), message: error.message });
      }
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
  if (raw === undefined || raw === null || raw === false) return null;
  return Math.floor(boundedNumber(raw, DEFAULT_MAX_FILES, { min: 1, max: 5000 }));
}

function readState(stateFile) {
  if (!exists(stateFile)) return { version: 1, sessions: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    return {
      version: 1,
      sessions: parsed.sessions && typeof parsed.sessions === "object" ? parsed.sessions : {}
    };
  } catch {
    return { version: 1, sessions: {} };
  }
}

function writeState(stateFile, state) {
  ensureDir(path.dirname(stateFile));
  let merged = state.sessions || {};
  if (exists(stateFile)) {
    try {
      const onDisk = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      if (onDisk?.sessions && typeof onDisk.sessions === "object") {
        merged = { ...onDisk.sessions, ...state.sessions };
      }
    } catch {
      // fall back to in-memory view
    }
  }
  const payload = JSON.stringify({ version: 1, updatedAt: nowIso(), sessions: merged }, null, 2) + "\n";
  const tempPath = `${stateFile}.tmp-${process.pid}-${Date.now()}`;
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
  fs.renameSync(tempPath, stateFile);
  state.sessions = merged;
}

function stateHasFile(state, file) {
  const entry = state.sessions[toPosix(file.path)];
  return Boolean(entry && entry.mtimeMs === file.mtimeMs && entry.bytes === file.bytes && entry.status === "ingested");
}

function markIngested(stateFile, state, pending, ingest) {
  const errorSources = new Set((ingest.errors || []).map((error) => toPosix(String(error.source || ""))));
  for (const file of pending) {
    const source = toPosix(file.path);
    if (errorSources.has(source)) continue;
    state.sessions[source] = {
      status: "ingested",
      ingestedAt: nowIso(),
      mtime: file.mtime,
      mtimeMs: file.mtimeMs,
      bytes: file.bytes
    };
  }
  writeState(stateFile, state);
}
