// KEEP THE AGENT-RUN LEDGER SMALL (2026-12-03).
//
// data/agent-run-events.jsonl had grown to 213 MB (6,889 records of ~32 KB),
// and every telemetry append read and parsed all of it to skip duplicates.
// Readers only use recent records (readLatestJsonl). This moves older records
// into a gzipped archive under data/archive/ (never deleted) and keeps their
// ids in an index, so duplicate checks still see every event ever recorded.
// Runs as a dream-pass phase; all writes happen under the ledger's own lock.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { audit, backupFile } from "./audit.mjs";
import { config, fileStamp, toPosix } from "./core.mjs";
import { readJsonl } from "./evidence-ledger.mjs";
import { withFileLock } from "./file-lock.mjs";

export const AGENT_RUN_EVENTS = path.join(config.paths.root, "data", "agent-run-events.jsonl");
const ARCHIVE_DIR = path.join(config.paths.root, "data", "archive");
export const ARCHIVED_IDS = path.join(ARCHIVE_DIR, "agent-run-events-archived-ids.txt");
const DAY = 24 * 60 * 60 * 1000;

export const ROTATION_POLICY = Object.freeze({ thresholdBytes: 64 * 1024 * 1024, keepDays: 45, minKeep: 500, maxKeep: 2000 });

/** Ids of every record already moved to the archive. */
export function archivedEventIds() {
  try {
    return new Set(fs.readFileSync(ARCHIVED_IDS, "utf8").split("\n").map((s) => s.trim()).filter(Boolean));
  } catch {
    return new Set();
  }
}

function recordTime(r) {
  return Date.parse(r?.recordedAt || r?.timestamp || r?.endedAt || r?.startedAt || "") || 0;
}

/** Which records stay: the last keepDays, never fewer than minKeep nor more than maxKeep. */
export function planRotation(records, { nowMs = Date.now(), keepDays, minKeep, maxKeep } = ROTATION_POLICY) {
  const cutoff = nowMs - keepDays * DAY;
  let splitAt = records.findIndex((r) => recordTime(r) >= cutoff);
  if (splitAt < 0) splitAt = records.length;
  splitAt = Math.min(splitAt, Math.max(0, records.length - minKeep));
  splitAt = Math.max(splitAt, records.length - maxKeep);
  return { keep: records.slice(splitAt), move: records.slice(0, splitAt) };
}

export function rotateAgentRunEvents({ dryRun = true, nowMs = Date.now(), policy = ROTATION_POLICY } = {}) {
  let size = 0;
  try { size = fs.statSync(AGENT_RUN_EVENTS).size; } catch { return { ok: true, changed: false, reason: "no-ledger" }; }
  if (size < policy.thresholdBytes) return { ok: true, changed: false, reason: "under-threshold", bytes: size };
  return withFileLock(AGENT_RUN_EVENTS, () => {
    const records = readJsonl(AGENT_RUN_EVENTS);
    const { keep, move } = planRotation(records, { nowMs, ...policy });
    const summary = { ok: true, bytesBefore: size, records: records.length, kept: keep.length, archived: move.length };
    if (!move.length) return { ...summary, changed: false, reason: "nothing-old-enough" };
    if (dryRun) return { ...summary, changed: false, dryRun: true };
    fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
    const backup = backupFile(AGENT_RUN_EVENTS, "telemetry-rotation");
    // 1. Write compressed archive; 2. Atomically replace ledger (rolling back tmp & archive on EPERM);
    // 3. Only then append archived ids so a failed Windows rename never creates duplicate .gz archives.
    const archivePath = path.join(ARCHIVE_DIR, `agent-run-events-${fileStamp()}.jsonl.gz`);
    const tmp = `${AGENT_RUN_EVENTS}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(archivePath, zlib.gzipSync(move.map((r) => JSON.stringify(r)).join("\n") + "\n"));
    try {
      fs.writeFileSync(tmp, keep.map((r) => JSON.stringify(r)).join("\n") + (keep.length ? "\n" : ""));
      fs.renameSync(tmp, AGENT_RUN_EVENTS);
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch {}
      try { fs.unlinkSync(archivePath); } catch {}
      throw error;
    }
    const movedIds = move.map((r) => r.id).filter(Boolean);
    if (movedIds.length) {
      fs.appendFileSync(ARCHIVED_IDS, movedIds.join("\n") + "\n");
    }
    const bytesAfter = fs.statSync(AGENT_RUN_EVENTS).size;
    audit({
      action: "telemetry-rotation",
      destination: "data/archive",
      source: "telemetry-rotation",
      reason: `Rotated agent-run-events.jsonl (${size} -> ${bytesAfter} bytes; archived ${move.length} records, kept ${keep.length}).`,
      confidence: "high",
      agent: "shared-brain-telemetry-rotation",
      target: toPosix(AGENT_RUN_EVENTS),
      backup: backup ? toPosix(backup) : null,
      note: `archive=${toPosix(archivePath)}`
    });
    return { ...summary, changed: true, archive: toPosix(archivePath), backup: backup ? toPosix(backup) : null, bytesAfter };
  });
}
