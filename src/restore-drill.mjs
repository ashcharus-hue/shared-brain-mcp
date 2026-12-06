import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config, exists, toPosix } from "./core.mjs";
import { runPythonJson } from "./python-sqlite-adapter.mjs";

export function runBackupRestoreDrill({ backupRoot = config.paths.backups, maxFiles = 10 } = {}) {
  if (!exists(backupRoot)) return { ok: true, skipped: "backup root missing", backupRoot: toPosix(backupRoot) };
  const files = listFiles(backupRoot)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, Math.max(1, Number(maxFiles) || 10));
  if (!files.length) return { ok: true, skipped: "no backup files", backupRoot: toPosix(backupRoot) };

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "shared-brain-restore-drill-"));
  const checked = [];
  try {
    for (const [index, item] of files.entries()) {
      const restored = path.join(tempRoot, `${index}-${path.basename(item.path)}`);
      fs.copyFileSync(item.path, restored);
      const sourceHash = sha256(item.path);
      const restoredHash = sha256(restored);
      if (sourceHash !== restoredHash) throw new Error(`Restore hash mismatch: ${item.path}`);
      const kind = validateRestoredFile(restored, item.path);
      checked.push({ source: toPosix(item.path), bytes: item.bytes, sha256: sourceHash, validation: kind });
    }
    return {
      ok: true,
      backupRoot: toPosix(backupRoot),
      summary: { filesChecked: checked.length, bytesChecked: checked.reduce((sum, item) => sum + item.bytes, 0) },
      checked
    };
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function listFiles(root) {
  const output = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) output.push(...listFiles(target));
    else if (entry.isFile()) {
      const stat = fs.statSync(target);
      output.push({ path: target, mtimeMs: stat.mtimeMs, bytes: stat.size });
    }
  }
  return output;
}

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function validateRestoredFile(restored, source) {
  const extension = path.extname(source).toLowerCase();
  if ([".sqlite", ".sqlite3", ".db"].includes(extension)) {
    const result = runPythonJson("import json, sqlite3, sys\nconn=sqlite3.connect(sys.argv[1])\ntry:\n print(json.dumps({'result': conn.execute('pragma quick_check').fetchone()[0]}))\nfinally:\n conn.close()", [restored], { label: "backup restore drill", timeoutMs: 30000 });
    if (result.result !== "ok") throw new Error(`Restored SQLite quick_check failed: ${source}`);
    return "sqlite-quick-check";
  }
  const text = fs.readFileSync(restored, "utf8");
  if (extension === ".json") JSON.parse(text);
  if (extension === ".jsonl") text.split(/\r?\n/).filter(Boolean).forEach((line) => JSON.parse(line));
  return extension === ".json" ? "json-parse" : extension === ".jsonl" ? "jsonl-parse" : "byte-for-byte";
}
