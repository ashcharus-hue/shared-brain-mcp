import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config, nowIso, toPosix } from "./core.mjs";

export function runLockDiagnostics() {
  const root = path.resolve(config.paths.root);
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });

  const targets = [
    { name: "agent-run-events", lockPath: path.join(dataDir, "agent-run-events.jsonl.lock") },
    { name: "dream-pass", lockPath: path.join(dataDir, "dream-pass.lock") }
  ].map(runAdjacentProbe);

  return {
    ok: targets.every((target) => target.ok),
    generatedAt: nowIso(),
    mode: "non-destructive-adjacent-probe",
    targets
  };
}

function runAdjacentProbe(target) {
  const probeId = `${process.pid}.${crypto.randomUUID()}`;
  const tempPath = `${target.lockPath}.${probeId}.diagnostic.tmp`;
  const linkPath = `${target.lockPath}.${probeId}.diagnostic`;
  const checks = {
    tempWrite: { ok: false, errorCode: null },
    hardLink: { ok: false, errorCode: null },
    cleanup: { ok: false, errorCode: null }
  };

  try {
    fs.writeFileSync(tempPath, JSON.stringify({ probeId, pid: process.pid }), { encoding: "utf8", flag: "wx" });
    checks.tempWrite.ok = true;
  } catch (error) {
    checks.tempWrite.errorCode = errorCode(error);
  }

  if (checks.tempWrite.ok) {
    try {
      fs.linkSync(tempPath, linkPath);
      checks.hardLink.ok = true;
    } catch (error) {
      checks.hardLink.errorCode = errorCode(error);
    }
  } else {
    checks.hardLink.errorCode = "SKIPPED_TEMP_WRITE_FAILED";
  }

  const cleanupErrors = [];
  for (const probePath of [linkPath, tempPath]) {
    try {
      fs.unlinkSync(probePath);
    } catch (error) {
      if (error?.code !== "ENOENT") cleanupErrors.push(errorCode(error));
    }
  }
  const residualPaths = [linkPath, tempPath].filter((probePath) => fs.existsSync(probePath));
  checks.cleanup.ok = cleanupErrors.length === 0 && residualPaths.length === 0;
  checks.cleanup.errorCode = cleanupErrors[0] || null;

  const result = {
    name: target.name,
    lockPath: toPosix(target.lockPath),
    ok: Object.values(checks).every((check) => check.ok),
    checks
  };
  if (residualPaths.length) result.residualPaths = residualPaths.map(toPosix);
  return result;
}

function errorCode(error) {
  return String(error?.code || "UNKNOWN").slice(0, 80);
}
