import fs from "node:fs";
import path from "node:path";
import { exists, toPosix } from "./core.mjs";
import {
  readAutomationStatus,
  readDreamRuns,
  runDreamMaintenance
} from "./dream-maintenance.mjs";
import { readJsonl, readLatestJsonl } from "./evidence-ledger.mjs";
import { analyzeOptimization } from "./optimization-analyzer.mjs";
import { analyzeAnswerBuilderShadowTrends } from "./answer-builder.mjs";
import { analyzeAnswerDiagnosticTrends } from "./answer-diagnostic-trends.mjs";
import { analyzeRetrievalDiagnosticTrends, normalizeRetrievalDiagnosticRecords } from "./retrieval-diagnostic-trends.mjs";
import { retrievalDiagnosticsPath } from "./retrieval-diagnostics.mjs";
import { toolHealth, toolHealthRepair, toolReviewQueue } from "./tool-maintenance.mjs";
import { toolStatus } from "./tool-query.mjs";

export const DASHBOARD_EVENT_FILES = Object.freeze({
  dreamRuns: "data/dream-runs.jsonl",
  agentRunEvents: "data/agent-run-events.jsonl",
  answerBuilderShadowRuns: "data/answer-builder-shadow-runs.jsonl",
  answerDiagnosticGoldenRuns: "data/answer-diagnostic-golden-runs.jsonl",
  retrievalDiagnostics: "data/retrieval-diagnostics.jsonl",
  contextAuditReport: "data/context-audit-report.json"
});

export async function buildMaintainerDashboardSnapshot({
  root,
  diagnosticLimit = 500,
  optimizeLimit = 80,
  queueLimit = 24,
  dreamLimit = 8,
  eventLimit = 24
} = {}) {
  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    status: await toolStatus(),
    health: await toolHealth({ writeDashboard: false }),
    queue: await toolReviewQueue({ action: "list", limit: queueLimit }),
    automations: readAutomationStatus(),
    dreamRuns: { ok: true, runs: readDreamRuns({ limit: dreamLimit }) },
    diagnostics: buildDashboardDiagnostics({ limit: diagnosticLimit }),
    optimization: analyzeOptimization({ limit: optimizeLimit }),
    events: { ok: true, events: dashboardEvents({ root, limit: eventLimit }) }
  };
}

export function buildDashboardDiagnostics({ limit = 500 } = {}) {
  const retrieval = analyzeRetrievalDiagnosticTrends({ limit });
  return {
    ok: true,
    retrieval: {
      ...retrieval,
      chart: retrievalChartSeries({ limit })
    },
    answer: analyzeAnswerDiagnosticTrends({ limit }),
    answerBuilderShadow: analyzeAnswerBuilderShadowTrends({ limit })
  };
}

export async function runDashboardDream(args = {}) {
  // Clamp autonomy: the dashboard "dream" button is a read-only safe preview.
  // Mirror runDashboardRepair's provenance pinning and explicitly OVERRIDE any
  // autonomy-elevating fields from the untrusted POST body so a token-authed
  // client cannot turn the button into a decision-making, repair-applying pass.
  return runDreamMaintenance({
    ...args,
    decide: false,
    maintain: false,
    applyRepairs: false,
    auto: false,
    mode: "safe",
    source: "Shared Brain Control Panel",
    agent: "shared-brain-control-panel"
  });
}

export async function runDashboardRepair(args = {}) {
  return toolHealthRepair({
    ...args,
    source: "Shared Brain Control Panel",
    reason: "User requested safe mechanical repair from the local control panel.",
    confidence: "high",
    agent: "shared-brain-control-panel"
  });
}

export function retrievalChartSeries({ limit = 500, maxPoints = 18 } = {}) {
  // Clamp to a positive bound so a negative limit cannot flip .slice() into the
  // wrong window and a huge one cannot force an unbounded read (audit CP-13/20).
  const safeLimit = Number.isFinite(Number(limit)) && Number(limit) >= 1 ? Math.min(Math.floor(Number(limit)), 5000) : 500;
  const records = normalizeRetrievalDiagnosticRecords(readJsonl(retrievalDiagnosticsPath())).slice(-safeLimit);
  const byRun = new Map();
  for (const record of records) {
    const key = record.runId || `unknown:${record.rawIndex}`;
    const existing = byRun.get(key) || {
      runId: key,
      generatedAt: record.generatedAt,
      total: 0,
      passed: 0,
      weak: 0,
      blocking: 0,
      matched: 0,
      candidates: 0
    };
    existing.generatedAt = latestString(existing.generatedAt, record.generatedAt);
    existing.total += 1;
    if (record.status === "passed") existing.passed += 1;
    if (record.status === "weak-evidence") existing.weak += 1;
    if (record.blocking) existing.blocking += 1;
    existing.matched += Number(record.resultSummary?.matchedCandidateCount || 0);
    existing.candidates += Number(record.resultSummary?.candidateCount || record.evidence?.length || 0);
    byRun.set(key, existing);
  }
  return [...byRun.values()]
    .sort((a, b) => String(a.generatedAt || "").localeCompare(String(b.generatedAt || "")))
    .slice(-maxPoints)
    .map((run, index, runs) => {
      // Precision is matched/candidates. When there are zero candidates we have
      // no precision signal at all; do NOT fall back to passed/total (that is
      // recall, and silently relabeling it as precision misleads the chart
      // reader — see UI-remediation rule against invented/relabeled metrics).
      const precision = run.candidates > 0 ? run.matched / run.candidates : null;
      const recall = run.passed / Math.max(1, run.total);
      const coverage = (run.passed + run.weak) / Math.max(1, run.total);
      return {
        index,
        count: runs.length,
        runId: run.runId,
        generatedAt: run.generatedAt,
        precision: precision === null ? null : roundMetric(precision),
        recall: roundMetric(recall),
        coverage: roundMetric(coverage),
        passed: run.passed,
        weak: run.weak,
        blocking: run.blocking,
        total: run.total
      };
    });
}

export function dashboardEvents({ root, limit = 24 } = {}) {
  const base = root || process.cwd();
  const eventPath = (key) => path.join(base, DASHBOARD_EVENT_FILES[key]);
  const events = [];
  const addEvent = (event) => {
    const timestamp = normalizeTimestamp(event.timestamp || event.generatedAt || event.recordedAt || event.startedAt);
    if (!timestamp) return;
    events.push({
      timestamp,
      title: String(event.title || "System event"),
      detail: String(event.detail || event.source || ""),
      kind: event.kind || "",
      provenance: "Live API",
      source: event.source || "",
      sourcePath: event.sourcePath ? toPosix(event.sourcePath) : ""
    });
  };

  for (const run of readLatestJsonl(eventPath("dreamRuns"), 8)) {
    const phaseCount = run.summary?.phaseCount ?? run.phases?.length ?? 0;
    addEvent({
      timestamp: run.generatedAt || run.startedAt,
      title: "Dream maintenance completed",
      detail: `${phaseCount} phases recorded in ${run.mode || "unknown"} mode`,
      kind: run.ok === false ? "warn" : "",
      source: "dream-runs.jsonl",
      sourcePath: eventPath("dreamRuns")
    });
  }

  for (const record of recentUniqueRuns(
    normalizeRetrievalDiagnosticRecords(readLatestJsonl(eventPath("retrievalDiagnostics"), 240)),
    5
  )) {
    addEvent({
      timestamp: record.generatedAt,
      title: "Retrieval diagnostics run",
      detail: `${record.runId || "run"} - ${record.status || "unknown"}`,
      kind: record.blocking || record.warning ? "warn" : "blue",
      source: "retrieval-diagnostics.jsonl",
      sourcePath: eventPath("retrievalDiagnostics")
    });
  }

  for (const run of readLatestJsonl(eventPath("answerDiagnosticGoldenRuns"), 5)) {
    addEvent({
      timestamp: run.generatedAt,
      title: "Answer diagnostics run",
      detail: `${run.passed || 0}/${run.fixtureCount || 0} fixtures passed`,
      kind: run.blockingRecords || run.warningRecords ? "warn" : "blue",
      source: "answer-diagnostic-golden-runs.jsonl",
      sourcePath: eventPath("answerDiagnosticGoldenRuns")
    });
  }

  for (const run of readLatestJsonl(eventPath("answerBuilderShadowRuns"), 5)) {
    addEvent({
      timestamp: run.generatedAt,
      title: "Shadow answer scan completed",
      detail: `${run.warningRecords || 0} warnings - ${run.blockingRecords || 0} blocking`,
      kind: run.blockingRecords || run.warningRecords ? "warn" : "blue",
      source: "answer-builder-shadow-runs.jsonl",
      sourcePath: eventPath("answerBuilderShadowRuns")
    });
  }

  for (const event of readLatestJsonl(eventPath("agentRunEvents"), 8)) {
    addEvent({
      timestamp: event.recordedAt || event.generatedAt || event.timestamp,
      title: event.title || titleCase(event.granularity || event.source || "Agent event"),
      detail: event.source || event.runtime || "agent telemetry",
      kind: event.passed === false || event.failures?.length ? "warn" : "",
      source: "agent-run-events.jsonl",
      sourcePath: eventPath("agentRunEvents")
    });
  }

  const contextAudit = readJsonFile(eventPath("contextAuditReport"));
  if (contextAudit) {
    addEvent({
      timestamp: contextAudit.generatedAt,
      title: "Context audit recorded",
      detail: `${contextAudit.summary?.surfaceCount || 0} surfaces inspected`,
      kind: contextAudit.summary?.missingSurfaces ? "warn" : "blue",
      source: "context-audit-report.json",
      sourcePath: eventPath("contextAuditReport")
    });
  }

  return events
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
    .slice(0, Math.max(1, Math.min(Number(limit) || 24, 100)));
}

function recentUniqueRuns(records, limit) {
  const byRun = new Map();
  for (const record of records) {
    byRun.set(record.runId || record.id || `${record.source}:${record.generatedAt}`, record);
  }
  return [...byRun.values()]
    .sort((a, b) => String(b.generatedAt || "").localeCompare(String(a.generatedAt || "")))
    .slice(0, limit);
}

function normalizeTimestamp(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function readJsonFile(target) {
  if (!exists(target)) return null;
  try {
    return JSON.parse(fs.readFileSync(target, "utf8"));
  } catch (error) {
    console.error(`Could not read JSON file ${target}: ${error.message}`);
    return null;
  }
}

function titleCase(value) {
  return String(value || "")
    .replace(/[-_]/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function latestString(left, right) {
  return String(right || "") > String(left || "") ? right : left;
}

function roundMetric(value) {
  return Math.max(0, Math.min(1, Math.round(Number(value || 0) * 1000) / 1000));
}
