import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgvOptions } from "../src/command-payload.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

const DEFAULT_LIMIT = 80;
// Per-check timeout (ms). Bare spawn with no timeout can hang the parent
// forever if any child blocks; this is the equivalent safety net used by
// spawnCapture in src/council-engine.mjs.
const DEFAULT_STEP_TIMEOUT_MS = 30 * 60 * 1000;
const options = parseArgvOptions(process.argv.slice(2), {
  continueOnFailure: false,
  limit: DEFAULT_LIMIT,
  skipTest: false,
  stepTimeoutMs: DEFAULT_STEP_TIMEOUT_MS
}, {
  aliases: {
    "--continue": { continueOnFailure: true },
    "continue=true": { continueOnFailure: true },
    "--skip-test": { skipTest: true },
    "skipTest=true": { skipTest: true }
  }
});
// A bare `--limit` (no value) collapses to boolean true under parseArgvOptions,
// which would forward `limit=true` to optimize and corrupt its record cap. Pin
// to a positive integer or fall back to the default.
const limitNumber = Number(options.limit);
const limitArg = Number.isFinite(limitNumber) && limitNumber > 0
  ? Math.floor(limitNumber)
  : DEFAULT_LIMIT;
options.limit = limitArg;
const stepTimeoutNumber = Number(options.stepTimeoutMs);
const stepTimeoutMs = Number.isFinite(stepTimeoutNumber) && stepTimeoutNumber > 0
  ? stepTimeoutNumber
  : DEFAULT_STEP_TIMEOUT_MS;
options.stepTimeoutMs = stepTimeoutMs;
const checks = [
  {
    name: "migration:guard",
    args: ["scripts/migration-guard.mjs"]
  },
  {
    name: "reindex",
    args: ["scripts/reindex.mjs"]
  },
  {
    name: "golden",
    args: ["scripts/golden-retrieval-test.mjs"]
  },
  {
    name: "answer:diagnostics:golden",
    args: ["scripts/answer-diagnostics-golden.mjs"]
  },
  {
    name: "answer:generation:golden",
    args: ["scripts/golden-answer-generation-test.mjs", "includeRecords=false", "strict=true"]
  },
  {
    name: "answer:builder:shadow",
    args: ["scripts/answer-builder-shadow.mjs", "includeRecords=false", "recordDiagnostics=true"]
  },
  {
    name: "answer:builder:trends",
    args: ["scripts/answer-builder-shadow-trends.mjs"]
  },
  {
    name: "answer:diagnostics:trends",
    args: ["scripts/answer-diagnostic-trends.mjs"]
  },
  {
    name: "design:eval",
    args: ["scripts/design-gate.mjs", "eval"]
  },
  {
    name: "context:audit",
    args: ["scripts/context-audit.mjs"]
  },
  {
    name: "optimize",
    args: ["scripts/optimize.mjs", `limit=${limitArg}`]
  },
  {
    name: "optimizer:hygiene",
    args: ["scripts/optimizer-hygiene.mjs", "dryRun=true"]
  },
  {
    name: "test",
    args: ["scripts/test.mjs"],
    skip: options.skipTest
  }
].filter((check) => !check.skip);

const startedAt = Date.now();
const results = [];

for (const [index, check] of checks.entries()) {
  console.log(`\n[agent:upgrade-check] ${index + 1}/${checks.length} ${check.name}`);
  const result = await runNode(check.args, stepTimeoutMs);
  results.push({
    name: check.name,
    ok: result.code === 0,
    code: result.code,
    durationMs: result.durationMs
  });
  if (result.code !== 0 && !options.continueOnFailure) {
    break;
  }
}

const failed = results.filter((result) => !result.ok);
const summary = {
  ok: failed.length === 0 && results.length === checks.length,
  generatedAt: new Date().toISOString(),
  durationMs: Date.now() - startedAt,
  checks: results,
  skipped: checks.length - results.length,
  options
};

console.log(`\n[agent:upgrade-check] summary`);
console.log(JSON.stringify(summary, null, 2));

if (!summary.ok) {
  process.exitCode = failed[0]?.code || 1;
}

// Run a child Node process and settle within `timeoutMs` no matter what. A
// stuck child (blocked on input, hung network call, etc.) would otherwise
// leave the parent waiting forever; on timeout we kill the whole process
// tree (taskkill /T on Windows reaps grandchildren) and settle ourselves.
function runNode(args, timeoutMs) {
  const started = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(res);
    };
    const child = spawn(process.execPath, args, {
      cwd: projectRoot,
      env: process.env,
      stdio: "inherit",
      windowsHide: true
    });
    if (timeoutMs && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        console.error(`[agent:upgrade-check] step timed out after ${timeoutMs}ms; killing process tree`);
        killTree(child);
        finish({
          code: 124,
          durationMs: Date.now() - started,
          timedOut: true
        });
      }, timeoutMs);
    }
    child.on("exit", (code) => {
      finish({
        code: code ?? 1,
        durationMs: Date.now() - started
      });
    });
    child.on("error", (error) => {
      console.error(error.message);
      finish({
        code: 1,
        durationMs: Date.now() - started
      });
    });
  });
}

// Force-kill a child AND its descendants on Windows. A plain child.kill()
// only reaps the top-level node.exe; the script's own grandchildren can keep
// inherited stdio pipes open and stall the parent. Mirrors killTree in
// src/council-engine.mjs.
function killTree(child) {
  try { child.kill(); } catch { /* already gone */ }
  const pid = child && child.pid;
  if (pid && process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      killer.on("error", () => { /* taskkill unavailable */ });
      killer.unref();
    } catch { /* ignore */ }
  }
  try { child.stdout?.destroy(); } catch { /* ignore */ }
  try { child.stderr?.destroy(); } catch { /* ignore */ }
  try { child.unref(); } catch { /* ignore */ }
}
