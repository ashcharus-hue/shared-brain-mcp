import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { buildHybridIndex, hybridIndexState, hybridRecallBatch } from "../src/hybrid-retrieval.mjs";
import {
  assertRetrievalDiagnostic,
  createRetrievalDiagnostic,
  recordRetrievalDiagnostics
} from "../src/retrieval-diagnostics.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const questionsPath = path.join(__dirname, "..", "data", "golden-questions.json");

function runChecks(checks, options = {}) {
  const results = hybridRecallBatch(checks.map((check) => ({
    query: check.query,
    limit: check.limit || 6,
    minConfidence: check.minConfidence ?? 0.28
  })));
  const diagnostics = checks.map((check, index) => createRetrievalDiagnostic({
    check,
    result: results[index],
    runId: options.runId,
    source: "golden-retrieval-test",
    generatedAt: options.generatedAt
  }));
  if (options.recordDiagnostics !== false) {
    recordRetrievalDiagnostics(diagnostics);
  }
  for (const diagnostic of diagnostics) {
    assertRetrievalDiagnostic(diagnostic);
  }
  return diagnostics;
}

function chunks(items, count) {
  const chunkCount = Math.max(1, Math.min(count, items.length));
  return Array.from({ length: chunkCount }, (_, index) =>
    items.filter((_, itemIndex) => itemIndex % chunkCount === index)
  ).filter((chunk) => chunk.length);
}

function parseJobs(argv) {
  const explicit = argv.find((arg) => arg.startsWith("--jobs="))?.split("=")[1]
    || process.env.SHARED_BRAIN_GOLDEN_JOBS;
  const jobs = Number(explicit);
  if (Number.isFinite(jobs) && jobs > 0) {
    return Math.floor(jobs);
  }
  return Math.min(4, Math.max(1, os.cpus().length - 1));
}

async function runMain() {
  const argv = process.argv.slice(2);
  const generatedAt = new Date().toISOString();
  const runId = `golden-retrieval:${generatedAt}`;
  const state = hybridIndexState();
  const shouldRebuild = argv.includes("--rebuild") || argv.includes("--full") || !state.exists || state.stale;
  if (shouldRebuild) {
    buildHybridIndex({ forceFull: argv.includes("--full") });
  }
  const checks = withSyntheticUnknownCheck(JSON.parse(fs.readFileSync(questionsPath, "utf8")));
  const jobs = parseJobs(argv);
  if (jobs === 1 || checks.length < 2) {
    runChecks(checks, { runId, generatedAt });
  } else {
    await Promise.all(chunks(checks, jobs).map((chunk) => new Promise((resolve, reject) => {
      const worker = new Worker(new URL(import.meta.url), { workerData: { checks: chunk, runId, generatedAt } });
      worker.on("message", (message) => {
        if (message?.ok) {
          resolve();
        } else {
          reject(new Error(message?.error || "Golden retrieval worker failed."));
        }
      });
      worker.on("error", reject);
      worker.on("exit", (code) => {
        if (code !== 0) {
          reject(new Error(`Golden retrieval worker exited with code ${code}`));
        }
      });
    })));
  }
  console.log("Golden Shared Brain retrieval checks passed.");
}

function withSyntheticUnknownCheck(checks) {
  const syntheticUnknown = {
    query: "qzvrom blythnar frobnicate xelphor drindle",
    answerable: false,
    minConfidence: 0.5
  };
  if (checks.some((check) => check?.query === syntheticUnknown.query)) {
    return checks;
  }
  return [...checks, syntheticUnknown];
}

if (isMainThread) {
  runMain().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
} else {
  try {
    runChecks(workerData.checks || [], {
      runId: workerData.runId,
      generatedAt: workerData.generatedAt
    });
    parentPort.postMessage({ ok: true });
  } catch (error) {
    parentPort.postMessage({ ok: false, error: error.message });
  }
}
