// Runs overdue upkeep one job at a time, started in the background by
// src/catch-up.mjs. Jobs: "dream" (safe dream pass), "health" (weekly health
// scan, then reindex to clear the stale marker the scan leaves).
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const run = (script, args = []) => {
  const started = new Date().toISOString();
  const r = spawnSync(process.execPath, [path.join(root, "scripts", script), ...args], {
    cwd: root, stdio: ["ignore", "ignore", "inherit"], windowsHide: true, timeout: 45 * 60 * 1000
  });
  console.log(JSON.stringify({ at: started, script, args, exit: r.status, signal: r.signal || null }));
  return r.status === 0;
};

for (const job of process.argv.slice(2)) {
  // Catch-up runs the safe dream pass (no autonomous --decide writes from an MCP server start)
  // plus Antigravity telemetry ingestion when overdue.
  if (job === "dream") {
    run("ingest-antigravity-sessions.mjs", ["lookbackHours=48", "maxFiles=200"]);
    run("dream.mjs", ["--safe", "--project-sync"]);
  }
  if (job === "health" && run("health.mjs")) run("reindex.mjs");
}
