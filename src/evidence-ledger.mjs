import fs from "node:fs";
import path from "node:path";
import { ensureDir, exists, fileStamp, toPosix } from "./core.mjs";

export function appendJsonl(target, record) {
  ensureDir(path.dirname(target));
  fs.appendFileSync(target, `${JSON.stringify(record)}\n`, "utf8");
  return { path: toPosix(target), record };
}

export function readJsonl(target) {
  if (!exists(target)) {
    return [];
  }
  let raw = fs.readFileSync(target, "utf8");
  if (raw.charCodeAt(0) === 0xFEFF) {
    raw = raw.slice(1);
  }
  const out = [];
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    if (!line) continue;
    const parsed = parseJsonlLine(line);
    if (parsed !== undefined) out.push(parsed);
  }
  return out;
}

export function readLatestJsonl(target, limit = 20) {
  const numericLimit = Number(limit);
  const boundedLimit = Number.isFinite(numericLimit) ? Math.max(0, Math.floor(numericLimit)) : 0;
  if (boundedLimit === 0) return [];
  return readJsonl(target).slice(-boundedLimit);
}

export function replaceJsonl(target, records, options = {}) {
  ensureDir(path.dirname(target));
  const backup = options.backupDir && exists(target)
    ? backupJsonl(target, options.backupDir, options.backupName)
    : null;
  fs.writeFileSync(target, formatJsonl(records), "utf8");
  return {
    path: toPosix(target),
    records: records.length,
    backup
  };
}

export function writeJsonlArchive(records, { archiveDir, prefix }) {
  ensureDir(archiveDir);
  const archivePath = path.join(archiveDir, `${prefix}-${fileStamp()}.jsonl`);
  fs.writeFileSync(archivePath, formatJsonl(records), "utf8");
  return {
    path: toPosix(archivePath),
    records: records.length
  };
}

export function rotateRecords(records, keepLatest) {
  const keep = Math.max(0, Math.floor(Number(keepLatest) || 0));
  const splitAt = Math.max(0, records.length - keep);
  return {
    active: records.slice(splitAt),
    rotated: records.slice(0, splitAt),
    activeRecords: records.length - splitAt,
    rotatedRecords: splitAt
  };
}

function backupJsonl(target, backupDir, backupName) {
  ensureDir(backupDir);
  const backupPath = path.join(backupDir, backupName || path.basename(target));
  fs.copyFileSync(target, backupPath);
  return toPosix(backupPath);
}

function formatJsonl(records) {
  return records.map((record) => JSON.stringify(record)).join("\n") + (records.length ? "\n" : "");
}

function parseJsonlLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    // Skip bad lines (partial appends from crash, BOM artefacts, corrupt lines)
    // to match the resilient contract used by council-escalation.readEvents.
    return undefined;
  }
}
