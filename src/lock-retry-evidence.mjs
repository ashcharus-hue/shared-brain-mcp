import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config, toPosix } from "./core.mjs";

const VERSION = 1;
const RETRY_WINDOW_MS = 15 * 60 * 1000;
const MATCH_WINDOW_MS = 5 * 60 * 1000;
const GOVERNED_LOCK_NAMES = new Set([
  "agent-run-events.jsonl.lock",
  "dream-pass.lock"
]);

export function lockCommandHash(options = {}) {
  const payload = {
    execPath: String(options.execPath ?? process.execPath),
    argv: Array.isArray(options.argv) ? options.argv.map(String) : process.argv.map(String),
    cwd: normalizePath(options.cwd ?? process.cwd())
  };
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function recordLockRetryFailure({ lockPath, error, operation = "temp-write" } = {}, options = {}) {
  const governed = governedLock(lockPath, options);
  if (!governed || !isPermissionBoundary(error)) return null;
  const nowMs = resolveNowMs(options);
  const commandHash = options.commandHash || lockCommandHash(options);
  const key = evidenceKey(governed.name, commandHash);
  const markerPath = path.join(pendingDir(options), `${key}.json`);
  const marker = {
    version: VERSION,
    key,
    lockName: governed.name,
    lockPath: governed.relativePath,
    commandHash,
    failureAt: new Date(nowMs).toISOString(),
    failureCode: String(error?.code || "EPERM").slice(0, 40),
    failureOperation: String(operation || "temp-write").slice(0, 40)
  };
  try {
    fs.mkdirSync(path.dirname(markerPath), { recursive: true });
    fs.writeFileSync(markerPath, JSON.stringify(marker), "utf8");
    return { recorded: true, key, commandHash, markerPath: toPosix(markerPath) };
  } catch {
    return null;
  }
}

export function recordLockRetrySuccess({ lockPath, operation = "lock-acquired" } = {}, options = {}) {
  const governed = governedLock(lockPath, options);
  if (!governed) return null;
  const nowMs = resolveNowMs(options);
  const commandHash = options.commandHash || lockCommandHash(options);
  const key = evidenceKey(governed.name, commandHash);
  const markerPath = path.join(pendingDir(options), `${key}.json`);
  if (!fs.existsSync(markerPath)) return null;
  const marker = readJson(markerPath);
  if (!validMarker(marker, { governed, commandHash, nowMs, retryWindowMs: options.retryWindowMs })) {
    removeStaleMarker(markerPath, marker, nowMs, options.retryWindowMs);
    return null;
  }

  const successAt = new Date(nowMs).toISOString();
  const record = {
    version: VERSION,
    id: `lock-retry:${successAt.replace(/[-:.]/g, "")}:${key.slice(0, 12)}`,
    type: "lock-retry-evidence",
    status: "environmental-resolved",
    generatedAt: successAt,
    lockName: governed.name,
    lockPath: governed.relativePath,
    commandHash,
    failure: {
      at: marker.failureAt,
      operation: marker.failureOperation,
      errorCode: marker.failureCode
    },
    success: {
      at: successAt,
      operation: String(operation || "lock-acquired").slice(0, 40)
    },
    retryAgeMs: nowMs - Date.parse(marker.failureAt),
    provenance: "same-command-hash plus same governed lock path within bounded retry window"
  };

  try {
    const targetDir = evidenceDir(options);
    fs.mkdirSync(targetDir, { recursive: true });
    const target = path.join(targetDir, `${record.id.replace(/:/g, "-")}-${crypto.randomUUID()}.json`);
    fs.writeFileSync(target, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    try { fs.unlinkSync(markerPath); } catch { /* marker expires safely */ }
    return { ...record, path: toPosix(target) };
  } catch {
    return null;
  }
}

export function readLockRetryEvidence(options = {}) {
  const targetDir = evidenceDir(options);
  let entries = [];
  try {
    entries = fs.readdirSync(targetDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".json"))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(-Math.max(1, Math.min(Number(options.limit || 500), 5000)));
  } catch {
    return [];
  }
  return entries
    .map((entry) => readJson(path.join(targetDir, entry.name)))
    .filter(validEvidenceRecord);
}

export function hasPairedLockRetryEvidence(failure, observedAt, evidence, options = {}) {
  const lockName = lockNameFromFailure(failure);
  const commandHash = options.commandHash || lockCommandHashFromFailure(failure);
  const observedMs = Date.parse(String(observedAt || ""));
  if (!lockName || !commandHash || !Number.isFinite(observedMs)) return false;
  const matchWindowMs = Math.max(1000, Number(options.matchWindowMs || MATCH_WINDOW_MS));
  return (Array.isArray(evidence) ? evidence : []).some((record) => {
    if (!validEvidenceRecord(record) || record.lockName !== lockName || record.commandHash !== commandHash) return false;
    const failureMs = Date.parse(record.failure.at);
    const successMs = Date.parse(record.success.at);
    return Number.isFinite(failureMs)
      && Number.isFinite(successMs)
      && successMs >= failureMs
      && Math.abs(observedMs - failureMs) <= matchWindowMs;
  });
}

export function lockCommandHashFromFailure(failure) {
  const match = String(failure || "").match(/\block-command-hash:([a-f0-9]{64})\b/i);
  return match ? match[1].toLowerCase() : null;
}

export function lockNameFromFailure(failure) {
  const normalized = String(failure || "").replace(/\\/g, "/");
  const match = normalized.match(/\/data\/(agent-run-events\.jsonl\.lock|dream-pass\.lock)(?:[.:/'"\)\]}\s]|$)/i);
  return match ? match[1].toLowerCase() : null;
}

function governedLock(lockPath, options = {}) {
  if (!lockPath) return null;
  const root = path.resolve(options.root || config.paths.root);
  const dataDir = path.resolve(root, "data");
  const resolved = path.resolve(String(lockPath));
  if (path.dirname(resolved).toLowerCase() !== dataDir.toLowerCase()) return null;
  const name = path.basename(resolved).toLowerCase();
  if (!GOVERNED_LOCK_NAMES.has(name)) return null;
  return { name, relativePath: `data/${name}` };
}

function validMarker(marker, { governed, commandHash, nowMs, retryWindowMs } = {}) {
  if (!marker || marker.version !== VERSION) return false;
  const failureMs = Date.parse(String(marker.failureAt || ""));
  const windowMs = Math.max(1000, Number(retryWindowMs || RETRY_WINDOW_MS));
  return marker.lockName === governed.name
    && marker.lockPath === governed.relativePath
    && marker.commandHash === commandHash
    && Number.isFinite(failureMs)
    && nowMs >= failureMs
    && nowMs - failureMs <= windowMs;
}

function validEvidenceRecord(record) {
  return Boolean(record
    && record.version === VERSION
    && record.type === "lock-retry-evidence"
    && record.status === "environmental-resolved"
    && GOVERNED_LOCK_NAMES.has(String(record.lockName || "").toLowerCase())
    && /^[a-f0-9]{64}$/i.test(String(record.commandHash || ""))
    && Number.isFinite(Date.parse(String(record.failure?.at || "")))
    && Number.isFinite(Date.parse(String(record.success?.at || ""))));
}

function isPermissionBoundary(error) {
  return /^(?:EPERM|EACCES)$/i.test(String(error?.code || ""))
    || /operation not permitted|access (?:is )?denied|permission denied/i.test(String(error?.message || error || ""));
}

function evidenceKey(lockName, commandHash) {
  return crypto.createHash("sha256").update(`${lockName}\n${commandHash}`).digest("hex");
}

function pendingDir(options) {
  return path.resolve(options.pendingDir || path.join(os.tmpdir(), "shared-brain-os-lock-retry"));
}

function evidenceDir(options) {
  return path.resolve(options.evidenceDir || path.join(options.root || config.paths.root, "data", "lock-retry-evidence"));
}

function resolveNowMs(options) {
  if (typeof options.now === "function") return Number(options.now());
  if (Number.isFinite(options.nowMs)) return Number(options.nowMs);
  return Date.now();
}

function removeStaleMarker(markerPath, marker, nowMs, retryWindowMs) {
  const failureMs = Date.parse(String(marker?.failureAt || ""));
  const windowMs = Math.max(1000, Number(retryWindowMs || RETRY_WINDOW_MS));
  if (!Number.isFinite(failureMs) || nowMs - failureMs > windowMs) {
    try { fs.unlinkSync(markerPath); } catch { /* best effort */ }
  }
}

function readJson(target) {
  try {
    return JSON.parse(fs.readFileSync(target, "utf8"));
  } catch {
    return null;
  }
}

function normalizePath(value) {
  const normalized = path.resolve(String(value || "."));
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}
