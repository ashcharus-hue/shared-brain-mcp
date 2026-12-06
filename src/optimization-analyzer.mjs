import fs from "node:fs";
import path from "node:path";
import { config, exists, nowIso, slug, toPosix } from "./core.mjs";
import { hasVerificationEvidence, isHistoricalDisposition, normalizeHardFails, normalizeTrace, traceSummary } from "./design-evidence.mjs";
import { readJsonl, readLatestJsonl } from "./evidence-ledger.mjs";
import { analyzeRetrievalDiagnosticTrends } from "./retrieval-diagnostic-trends.mjs";
import { analyzeAnswerDiagnosticTrends } from "./answer-diagnostic-trends.mjs";
import {
  analyzeAnswerDiagnostics,
  compactAnswerDiagnostic,
  normalizeAnswerDiagnosticRecords
} from "./answer-diagnostics.mjs";
import {
  analyzeAnswerBuilderShadowTrends,
  answerBuilderShadowRunsPath
} from "./answer-builder.mjs";
import { analyzeSkillGaps } from "./skill-gap-analysis.mjs";
import { hasPairedLockRetryEvidence, readLockRetryEvidence } from "./lock-retry-evidence.mjs";
import { isCodexExpectedTestFixtureOutput, isGenericCodexSessionTheme } from "./telemetry-source-adapters.mjs";

const BENCHMARK_EVENTS = path.join(config.paths.root, "data", "shared-brain-benchmarks.jsonl");
const DESIGN_BENCHMARK_RESULTS = path.join(config.paths.root, "data", "design-benchmark-results.jsonl");
const CONTEXT_PACKETS = path.join(config.paths.root, "data", "context-packets.jsonl");
const AGENT_RUN_EVENTS = path.join(config.paths.root, "data", "agent-run-events.jsonl");
const CONTEXT_AUDIT_REPORT = path.join(config.paths.root, "data", "context-audit-report.json");
const RETRIEVAL_DIAGNOSTICS = path.join(config.paths.root, "data", "retrieval-diagnostics.jsonl");
const ANSWER_DIAGNOSTICS = path.join(config.paths.root, "data", "answer-diagnostics.jsonl");
const ANSWER_DIAGNOSTIC_GOLDEN_RUNS = path.join(config.paths.root, "data", "answer-diagnostic-golden-runs.jsonl");
const ANSWER_BUILDER_SHADOW_RUNS = answerBuilderShadowRunsPath();
const WINDOWS_COMMAND_GUARDRAILS_LIVE_AT = Date.parse("2026-06-20T14:30:00.000Z");
const AGENT_TOOL_GUARDRAILS_LIVE_AT = Date.parse("2026-06-21T05:10:00.000Z");

export function toolOptimize(args = {}) {
  const action = String(args.action || "analyze").toLowerCase();
  if (!["analyze", "report"].includes(action)) {
    throw new Error(`Unknown optimization action: ${action}`);
  }
  return analyzeOptimization(args);
}

export function classifyOptimizationSeverity(recommendations = []) {
  if (recommendations.some((item) => item?.severity === "high")) return "attention";
  if (recommendations.length > 0) return "watch";
  return "healthy";
}

export function analyzeOptimization(args = {}) {
  const limit = Math.max(1, Math.min(Number(args.limit || 50), 500));
  const retrievalDiagnosticLimit = Math.max(limit, Math.min(Number(args.retrievalDiagnosticLimit || 250), 5000));
  const thresholds = {
    tokenTotal: Number(args.tokenThreshold || args.tokenThresholdTotal || 24000),
    costUsd: Number(args.costThresholdUsd || 0.5),
    latencyMs: Number(args.latencyThresholdMs || 60000),
    repairCount: Number(args.repairThreshold || 3),
    contextCharacters: Number(args.contextCharacterThreshold || 10000),
    promptBloatCharacters: Number(args.promptBloatCharacters || 12000),
    promptFootprintBytes: Number(args.promptFootprintBytes || 50000),
    enabledToolsets: Number(args.enabledToolsetsThreshold || 18),
    enabledMcpServers: Number(args.enabledMcpServersThreshold || 4),
    qualityScore: Number(args.qualityThreshold || 0.8),
    designAverageScore: Number(args.designAverageThreshold || 4),
    cachedTokens: Number(args.cachedTokenThreshold || 1),
    cacheOpportunityTokens: Number(args.cacheOpportunityTokenThreshold || args.tokenThreshold || 24000)
  };
  const benchmarkRecords = normalizeBenchmarkRecords(readLatestJsonl(BENCHMARK_EVENTS, limit), "sharedBrainBenchmark");
  const designRecords = normalizeBenchmarkRecords(readLatestJsonl(DESIGN_BENCHMARK_RESULTS, limit), "designBenchmark");
  const rawAgentRunRecords = readLatestJsonl(AGENT_RUN_EVENTS, limit);
  const agentRunRecords = normalizeTelemetryRecords(rawAgentRunRecords, "agentRunTelemetry");
  const activeAgentRunRecords = collapseCurrentTelemetry(agentRunRecords);
  // Cap each source independently so benchmark/design records are not crowded out
  // when activeAgentRunRecords is large (previously a flat slice(-limit) over the
  // concatenation could drop all benchmark and design records).
  const records = [
    ...benchmarkRecords.slice(-limit),
    ...designRecords.slice(-limit),
    ...activeAgentRunRecords.slice(-limit)
  ];
  const activeRecords = records.filter((record) =>
    !isHistoricalDisposition(record) && !isControlPlaneTelemetryRecord(record)
  );
  const sessionRecords = activeRecords.filter(isSessionTelemetryRecord);
  // Session JSONL values cover an entire saved conversation. Keep them as
  // capacity signals, not task-level cost or latency regressions.
  const actionableRecords = activeRecords.filter((record) =>
    !isSessionTelemetryRecord(record)
      && record.type !== "aggregate"
      && record.type !== "brain-vs-baseline"
  );
  const contextPackets = readLatestJsonl(CONTEXT_PACKETS, limit);
  const retrievalDiagnosticRecords = normalizeRetrievalDiagnosticRecords(readLatestJsonl(RETRIEVAL_DIAGNOSTICS, retrievalDiagnosticLimit));
  const currentRetrievalDiagnosticRecords = collapseCurrentRetrievalDiagnostics(retrievalDiagnosticRecords);
  const retrievalDiagnosticTrendReport = analyzeRetrievalDiagnosticTrends({ limit: retrievalDiagnosticLimit });
  const answerDiagnosticRecords = normalizeAnswerDiagnosticRecords(readLatestJsonl(ANSWER_DIAGNOSTICS, retrievalDiagnosticLimit))
    .filter((record) => args.includeGoldenAnswerDiagnostics || record.source !== "answer-diagnostics-golden")
    .filter((record) => args.includeExpectedAnswerControls || !record.expectedControl);
  const answerDiagnosticReport = analyzeAnswerDiagnostics({ limit: retrievalDiagnosticLimit });
  const answerDiagnosticTrendReport = analyzeAnswerDiagnosticTrends({ limit: retrievalDiagnosticLimit });
  const answerBuilderShadowTrendReport = analyzeAnswerBuilderShadowTrends({ limit: retrievalDiagnosticLimit });
  const lockRetryEvidence = readLockRetryEvidence();

  const highTokenTasks = topBy(actionableRecords, (record) => record.metrics.tokenTotal, thresholds.tokenTotal);
  const highTokenSessions = topBy(sessionRecords, (record) => record.metrics.tokenTotal, thresholds.tokenTotal);
  const highCostTasks = topBy(actionableRecords, (record) => record.metrics.costUsd, thresholds.costUsd);
  const slowTasks = topBy(actionableRecords, (record) => record.metrics.latencyMs, thresholds.latencyMs);
  const longRunningSessions = topBy(sessionRecords, (record) => record.metrics.latencyMs, thresholds.latencyMs);
  const historicalAggregateUsage = topBy(records.filter((record) => record.type === "aggregate"), (record) => record.metrics.tokenTotal, thresholds.tokenTotal);
  const failureCases = activeRecords.filter((record) => hasTaskFailures(record));
  const allToolFailureCases = activeRecords.filter((record) => hasToolFailures(record));
  const resolvedToolFailureCases = allToolFailureCases.filter((record) => toolFailureRecordDisposition(record, lockRetryEvidence) === "resolved");
  const sandboxSuspectedToolFailureCases = allToolFailureCases.filter((record) => toolFailureRecordDisposition(record, lockRetryEvidence) === "sandbox-suspected");
  const toolFailureCases = allToolFailureCases.filter((record) => toolFailureRecordDisposition(record, lockRetryEvidence) === "actionable");
  const serviceToolFailureCases = toolFailureCases.filter((record) => toolFailureScope(record) === "shared-brain-service");
  const externalToolFailureCases = toolFailureCases.filter((record) => toolFailureScope(record) === "external-project");
  const unknownScopeToolFailureCases = toolFailureCases.filter((record) => toolFailureScope(record) === "unknown");
  const toolFailureSummary = summarizeToolFailures(allToolFailureCases, lockRetryEvidence);
  const repairLoops = actionableRecords.filter((record) =>
    record.repairCount >= thresholds.repairCount
      && record.passed !== true
      && !isResolvedHistoricalToolLoop(record)
  );
  const serviceFailureCases = failureCases.filter((record) => toolFailureScope(record) !== "external-project");
  const externalFailureCases = failureCases.filter((record) => toolFailureScope(record) === "external-project");
  const serviceRepairLoops = repairLoops.filter((record) => toolFailureScope(record) !== "external-project");
  const externalRepairLoops = repairLoops.filter((record) => toolFailureScope(record) === "external-project");
  const lowQuality = actionableRecords.filter((record) => qualityBelowThreshold(record, thresholds));
  const contextWaste = analyzeContextPackets(contextPackets, thresholds);
  const promptBloat = analyzePromptBloat(thresholds);
  const promptFootprint = analyzePromptFootprint(records, thresholds);
  const toolSurfaceOverload = analyzeToolSurface(records, thresholds);
  const mcpOveruse = activeRecords.filter((record) => isMcpOveruse(record));
  const subagentObservability = analyzeSubagentObservability(activeRecords);
  const wrongPrimitive = activeRecords.filter((record) => hasWrongPrimitiveSignal(record));
  const traceGaps = analyzeTraceGaps(actionableRecords);
  const cacheMissedOpportunities = analyzeCacheMissedOpportunities(actionableRecords, thresholds);
  const weakVerification = analyzeWeakVerification(activeRecords);
  const contextAudit = analyzeContextAudit();
  const retrievalDiagnostics = analyzeRetrievalDiagnostics(currentRetrievalDiagnosticRecords);
  const codexSessionReview = analyzeCodexSessionReview(activeAgentRunRecords, {
    now: args.now,
    windowDays: args.sessionReviewWindowDays || args.windowDays || 7,
    minClusterSize: args.sessionReviewMinClusterSize || 2,
    minFrictionScore: args.sessionReviewMinFrictionScore || 4,
    thresholds,
    lockRetryEvidence
  });

  const recommendations = buildRecommendations({
    highTokenTasks,
    highTokenSessions,
    highCostTasks,
    slowTasks,
    longRunningSessions,
    failureCases,
    toolFailureCases,
    repairLoops,
    lowQuality,
    contextWaste,
    promptBloat,
    promptFootprint,
    toolSurfaceOverload,
    mcpOveruse,
    subagentObservability,
    wrongPrimitive,
    traceGaps,
    cacheMissedOpportunities,
    weakVerification,
    contextAuditIssues: contextAudit.issues,
    contextAuditAdvisories: contextAudit.advisories,
    retrievalDiagnostics,
    codexSessionReview,
    retrievalDiagnosticTrends: retrievalDiagnosticTrendReport.trends,
    retrievalDiagnosticStability: retrievalDiagnosticTrendReport.stability,
    answerDiagnostics: answerDiagnosticRecords.map(compactAnswerDiagnostic),
    answerDiagnosticSummary: answerDiagnosticReport.summary,
    answerDiagnosticTrends: answerDiagnosticTrendReport.trends,
    answerDiagnosticCalibration: answerDiagnosticTrendReport.calibration,
    answerDiagnosticSourceReports: answerDiagnosticTrendReport.sourceReports,
    answerBuilderShadowSummary: answerBuilderShadowTrendReport.summary,
    answerBuilderShadowTrends: answerBuilderShadowTrendReport.trends,
    answerBuilderShadowCalibration: answerBuilderShadowTrendReport.calibration
  });

  const severity = classifyOptimizationSeverity(recommendations);
  return {
    ok: !args.strict || !recommendations.some((item) => item.severity === "high"),
    generatedAt: nowIso(),
    severity,
    thresholds,
    sources: {
      benchmarkEvents: toPosix(BENCHMARK_EVENTS),
      designBenchmarkResults: toPosix(DESIGN_BENCHMARK_RESULTS),
      agentRunEvents: toPosix(AGENT_RUN_EVENTS),
      contextPackets: toPosix(CONTEXT_PACKETS),
      retrievalDiagnostics: toPosix(RETRIEVAL_DIAGNOSTICS),
      answerDiagnostics: toPosix(ANSWER_DIAGNOSTICS),
      answerDiagnosticGoldenRuns: toPosix(ANSWER_DIAGNOSTIC_GOLDEN_RUNS),
      answerBuilderShadowRuns: toPosix(ANSWER_BUILDER_SHADOW_RUNS)
    },
    summary: {
      analyzedRecords: records.length,
      benchmarkRecords: benchmarkRecords.length,
      designBenchmarkRecords: designRecords.length,
      agentRunRecords: agentRunRecords.length,
      activeAgentRunRecords: activeAgentRunRecords.length,
      contextPackets: contextPackets.length,
      retrievalDiagnosticLimit,
      highTokenTasks: highTokenTasks.length,
      highTokenSessions: highTokenSessions.length,
      historicalAggregateUsage: historicalAggregateUsage.length,
      highCostTasks: highCostTasks.length,
      slowTasks: slowTasks.length,
      longRunningSessions: longRunningSessions.length,
      failureCases: failureCases.length,
      serviceFailureCases: serviceFailureCases.length,
      externalFailureCases: externalFailureCases.length,
      toolFailureCases: toolFailureCases.length,
      resolvedToolFailureCases: resolvedToolFailureCases.length,
      sandboxSuspectedToolFailureCases: sandboxSuspectedToolFailureCases.length,
      serviceToolFailureCases: serviceToolFailureCases.length,
      externalToolFailureCases: externalToolFailureCases.length,
      unknownScopeToolFailureCases: unknownScopeToolFailureCases.length,
      toolFailures: toolFailureSummary,
      repairLoops: repairLoops.length,
      serviceRepairLoops: serviceRepairLoops.length,
      externalRepairLoops: externalRepairLoops.length,
      lowQuality: lowQuality.length,
      contextWaste: contextWaste.length,
      promptBloat: promptBloat.length,
      promptFootprint: promptFootprint.length,
      toolSurfaceOverload: toolSurfaceOverload.length,
      mcpOveruse: mcpOveruse.length,
      subagentObservabilityIssues: subagentObservability.length,
      wrongPrimitiveCases: wrongPrimitive.length,
      traceGaps: traceGaps.length,
      cacheMissedOpportunities: cacheMissedOpportunities.length,
      weakVerification: weakVerification.length,
      contextAuditIssues: contextAudit.issues.length,
      contextAuditAdvisories: contextAudit.advisories.length,
      codexSessionReviewSessions: codexSessionReview.summary.sessionsReviewed,
      codexSessionRepeatedAmbiguity: codexSessionReview.summary.repeatedAmbiguity,
      codexSessionExpensiveBacktracks: codexSessionReview.summary.expensiveBacktracks,
      codexSessionMissingCapabilities: codexSessionReview.summary.missingCapabilities,
      codexSessionFollowUps: codexSessionReview.summary.followUps,
      codexSessionSuppressedFollowUps: codexSessionReview.summary.suppressedFollowUps,
      retrievalDiagnosticRecords: retrievalDiagnosticRecords.length,
      retrievalDiagnosticCurrentRecords: currentRetrievalDiagnosticRecords.length,
      retrievalDiagnosticFailures: retrievalDiagnostics.filter((item) => item.blocking).length,
      retrievalDiagnosticWarnings: retrievalDiagnostics.filter((item) => item.warning).length,
      retrievalDiagnosticsByStatus: countBy(currentRetrievalDiagnosticRecords, (record) => record.status || "unknown"),
      retrievalDiagnosticTrends: retrievalDiagnosticTrendReport.summary.trends,
      retrievalDiagnosticStability: retrievalDiagnosticTrendReport.summary.stability,
      answerDiagnosticRecords: answerDiagnosticRecords.length,
      answerDiagnosticWarnings: answerDiagnosticRecords.filter((record) => record.warning).length,
      answerDiagnosticsByStatus: countBy(answerDiagnosticRecords, (record) => record.status || "unknown"),
      answerDiagnosticSources: answerDiagnosticTrendReport.summary.bySource,
      answerDiagnosticRawSources: answerDiagnosticTrendReport.summary.byRawSource,
      answerDiagnosticSourceReports: answerDiagnosticTrendReport.summary.sourceReports,
      answerDiagnosticTrends: answerDiagnosticTrendReport.summary.trends,
      answerDiagnosticCalibration: answerDiagnosticTrendReport.summary.calibration,
      answerBuilderShadowRuns: answerBuilderShadowTrendReport.summary.records,
      answerBuilderShadowWarningRuns: answerBuilderShadowTrendReport.summary.warningRuns,
      answerBuilderShadowBlockingRuns: answerBuilderShadowTrendReport.summary.blockingRuns,
      answerBuilderShadowTrends: answerBuilderShadowTrendReport.summary.trends,
      answerBuilderShadowCalibration: answerBuilderShadowTrendReport.summary.calibration
    },
    findings: {
      highTokenTasks,
      highTokenSessions,
      historicalAggregateUsage,
      highCostTasks,
      slowTasks,
      longRunningSessions,
      failureCases: failureCases.slice(0, 10).map(compactRecord),
      toolFailureCases: toolFailureCases.slice(0, 10).map(compactToolFailureRecord),
      resolvedToolFailureCases: resolvedToolFailureCases.slice(0, 50).map(compactToolFailureRecord),
      sandboxSuspectedToolFailureCases: sandboxSuspectedToolFailureCases.slice(0, 10).map(compactToolFailureRecord),
      toolFailureSummary,
      repairLoops: repairLoops.slice(0, 10).map(compactRecord),
      lowQuality: lowQuality.slice(0, 10).map(compactRecord),
      contextWaste,
      promptBloat,
      promptFootprint,
      toolSurfaceOverload,
      mcpOveruse: mcpOveruse.slice(0, 10).map(compactRecord),
      subagentObservability,
      wrongPrimitive: wrongPrimitive.slice(0, 10).map((record) => ({
        ...compactRecord(record),
        commandGuardrails: windowsCommandGuardrails(record)
      })),
      traceGaps,
      cacheMissedOpportunities,
      weakVerification,
      contextAuditIssues: contextAudit.issues,
      contextAuditAdvisories: contextAudit.advisories,
      codexSessionReview,
      retrievalDiagnostics,
      retrievalDiagnosticTrends: retrievalDiagnosticTrendReport.trends,
      retrievalDiagnosticStability: retrievalDiagnosticTrendReport.stability,
      answerDiagnostics: answerDiagnosticRecords.map(compactAnswerDiagnostic),
      answerDiagnosticSummary: answerDiagnosticReport.summary,
      answerDiagnosticTrends: answerDiagnosticTrendReport.trends,
      answerDiagnosticCalibration: answerDiagnosticTrendReport.calibration,
      answerDiagnosticSourceReports: answerDiagnosticTrendReport.sourceReports,
      answerBuilderShadowSummary: answerBuilderShadowTrendReport.summary,
      answerBuilderShadowTrends: answerBuilderShadowTrendReport.trends,
      answerBuilderShadowCalibration: answerBuilderShadowTrendReport.calibration
    },
    recommendations
  };
}

function normalizeTelemetryRecords(records, source) {
  return records.map((record) => {
    const metrics = normalizeMetrics(record);
    const trace = normalizeTrace(record.trace);
    const verification = record.verification || metrics.verification || null;
    const hardFails = normalizeHardFails(record, { trace, verification });
    return {
      id: record.id || null,
      source,
      runtime: record.runtime || null,
      recordedAt: record.recordedAt || record.generatedAt || null,
      type: record.granularity || record.type || "agent-run",
      title: record.title || null,
      prompt: record.prompt || null,
      model: record.model || null,
      contextPacketId: record.contextPacketId || null,
      score: numberOrNull(record.score ?? metrics.qualityScore),
      passed: record.passed ?? record.ok ?? null,
      passReason: record.passReason || null,
      failures: normalizeFailures({ ...record, hardFails }),
      hardFails,
      warnings: Array.isArray(record.warnings) ? record.warnings : [],
      repairCount: adjustedTelemetryRepairCount(record, Number(record.repairCount ?? record.revisionCount ?? 0)),
      toolSources: record.toolSources || record.sources || [],
      trace,
      verification,
      metrics,
      metadata: record.metadata || {},
      raw: record
    };
  });
}

function adjustedTelemetryRepairCount(record, repairCount) {
  if (record?.runtime !== "codex" || record?.metadata?.rawKind !== "codex-jsonl") return repairCount;
  const review = record.metadata?.sessionReview || record.metrics?.sessionReview;
  const backtracks = Array.isArray(review?.backtrackSignals) ? review.backtrackSignals : [];
  if (!backtracks.length) return repairCount;
  const internalTexts = new Set(backtracks
    .filter((signal) => signal?.type === "event_msg")
    .map((signal) => canonicalReviewText(signal?.text))
    .filter(Boolean));
  const actionable = backtracks.filter((signal) =>
    signal?.type !== "event_msg"
      && !internalTexts.has(canonicalReviewText(signal?.text))
      && !isCodexStoredReviewNoise(signal)
  );
  const initialConversationIndex = actionable.findIndex((signal) => !signal?.tool);
  if (initialConversationIndex >= 0) actionable.splice(initialConversationIndex, 1);
  return actionable.length;
}

function canonicalReviewText(text) {
  return String(text || "").trim().toLowerCase().replace(/\s+/g, " ").slice(0, 160);
}

function isResolvedHistoricalToolLoop(record) {
  if (!hasWrongPrimitiveSignal(record)) return false;
  const observed = record.trace?.endedAt
    ? [record.trace.endedAt]
    : ((record.raw?.metadata?.sessionReview?.backtrackSignals || []).map((signal) => signal?.timestamp).filter(Boolean));
  const timestamps = (observed.length ? observed : [record.recordedAt])
    .map((value) => Date.parse(value || ""))
    .filter(Number.isFinite);
  if (!timestamps.length) return false;
  return Math.max(...timestamps) < WINDOWS_COMMAND_GUARDRAILS_LIVE_AT;
}

function collapseCurrentTelemetry(records) {
  const currentStateTypes = new Set(["prompt-footprint", "tool-surface"]);
  const latestByKey = new Map();
  const retained = [];
  for (const record of records) {
    const rawSource = String(record.raw?.source || "").trim();
    const isSourceSnapshot = isSessionTelemetryRecord(record) && rawSource;
    if (!currentStateTypes.has(record.type) && !isSourceSnapshot) {
      retained.push(record);
      continue;
    }
    const sessionId = record.raw?.sessionId || record.metadata?.sessionId || null;
    const key = isSourceSnapshot
      ? ["session-source", record.runtime || "unknown", sessionId || rawSource].join(":")
      : [record.runtime || "unknown", record.type, record.raw?.platform || rawSource || "default"].join(":");
    const existing = latestByKey.get(key);
    if (!existing || String(record.recordedAt || "") > String(existing.recordedAt || "")) {
      latestByKey.set(key, record);
    }
  }
  return [...retained, ...latestByKey.values()]
    .sort((a, b) => String(a.recordedAt || "").localeCompare(String(b.recordedAt || "")));
}

function isSessionTelemetryRecord(record) {
  return record?.type === "session"
    || ["codex-jsonl", "claude-jsonl", "antigravity-jsonl"].includes(record?.raw?.metadata?.rawKind);
}

function isControlPlaneTelemetryRecord(record) {
  return record?.metadata?.sessionKind === "control-plane-assessment"
    || record?.raw?.metadata?.sessionKind === "control-plane-assessment"
    || isCodexScaffoldingReviewText(record?.title)
    || /^The following is the Codex agent history(?: whose request action you are assessing| added since your last approval assessment)\b/i.test(String(record?.title || "").trim());
}

function toolFailureScope(record) {
  const cwd = record?.raw?.metadata?.cwd || record?.metadata?.cwd || null;
  if (!cwd) return "unknown";
  try {
    const root = path.resolve(config.paths.root);
    const target = path.resolve(String(cwd));
    const relative = path.relative(root, target);
    const inside = relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
    return inside ? "shared-brain-service" : "external-project";
  } catch {
    return "unknown";
  }
}

function normalizeBenchmarkRecords(records, source) {
  return records.map((record) => {
    const metrics = normalizeMetrics(record);
    const trace = normalizeTrace(record.trace);
    const verification = record.verification || metrics.verification || null;
    const hardFails = normalizeHardFails(record, { trace, verification });
    return {
      id: record.id || null,
      source,
      recordedAt: record.recordedAt || record.generatedAt || null,
      type: record.type || record.benchmarkType || record.artifactType || "unknown",
      title: record.title || record.benchmarkTitle || null,
      prompt: record.prompt || null,
      model: record.model || null,
      contextPacketId: record.contextPacketId || null,
      score: numberOrNull(record.score ?? record.averageScore ?? metrics.qualityScore),
      passed: record.passed ?? record.ok ?? null,
      passReason: record.passReason || null,
      failures: normalizeFailures({ ...record, hardFails }),
      hardFails,
      warnings: Array.isArray(record.warnings) ? record.warnings : [],
      repairCount: Number(record.repairCount ?? record.revisionCount ?? record.repairLoop?.iterations ?? 0),
      toolSources: record.toolSources || record.sources || record.sourceResources || [],
      trace,
      verification,
      metrics,
      metadata: record.metadata || {},
      raw: record
    };
  });
}

function normalizeMetrics(record) {
  const metrics = record.metrics && typeof record.metrics === "object" && !Array.isArray(record.metrics)
    ? record.metrics
    : {};
  const tokenUsage = metrics.tokenUsage || record.tokenUsage || record.tokens || null;
  const cache = metrics.cache || record.cache || record.trace?.cache || null;
  const verification = metrics.verification || record.verification || record.trace?.verification || null;
  return {
    tokenUsage,
    tokenTotal: tokenTotal(tokenUsage),
      cost: metrics.cost || record.cost || null,
      costUsd: costUsd(metrics.cost || record.cost || record.costUsd),
      latencyMs: numberOrNull(metrics.latencyMs ?? record.latencyMs ?? record.durationMs),
      qualityScore: numberOrNull(metrics.qualityScore ?? record.qualityScore ?? record.score ?? record.averageScore),
      cache,
      cachedTokens: numberOrNull(cache?.cachedTokens ?? metrics.cachedTokens ?? record.cachedTokens),
      cacheHitRate: numberOrNull(cache?.cacheHitRate ?? metrics.cacheHitRate ?? record.cacheHitRate),
      promptCacheKey: cache?.promptCacheKey || metrics.promptCacheKey || record.promptCacheKey || null,
      staticContextBytes: numberOrNull(cache?.staticContextBytes ?? metrics.staticContextBytes ?? record.staticContextBytes),
      variableContextBytes: numberOrNull(cache?.variableContextBytes ?? metrics.variableContextBytes ?? record.variableContextBytes),
      cacheablePrefixBytes: numberOrNull(cache?.cacheablePrefixBytes ?? metrics.cacheablePrefixBytes ?? record.cacheablePrefixBytes),
      verification,
      promptFootprint: metrics.promptFootprint || record.promptFootprint || null,
      promptFootprintBytes: numberOrNull(metrics.promptFootprint?.totalBytes ?? record.promptFootprint?.totalBytes),
      toolSchemaBytes: numberOrNull(metrics.promptFootprint?.toolSchemaBytes ?? record.promptFootprint?.toolSchemaBytes),
      toolCount: numberOrNull(metrics.promptFootprint?.toolCount ?? record.promptFootprint?.toolCount),
      toolSurface: metrics.toolSurface || record.toolSurface || null,
      enabledToolsets: numberOrNull(metrics.toolSurface?.enabledToolsets ?? record.toolSurface?.enabledToolsets),
      enabledMcpServers: numberOrNull(metrics.toolSurface?.enabledMcpServers ?? record.toolSurface?.enabledMcpServers),
      conversation: metrics.conversation || record.conversation || null,
      sessionReview: metrics.sessionReview || record.sessionReview || record.metadata?.sessionReview || null,
      sessions: numberOrNull(metrics.sessions ?? record.sessions),
      messages: numberOrNull(metrics.messages ?? record.messages),
      toolCalls: numberOrNull(metrics.toolCalls ?? record.toolCalls)
  };
}

function normalizeFailures(record) {
  const failures = [
    ...(Array.isArray(record.failures) ? record.failures : []),
    ...(Array.isArray(record.hardFails) ? record.hardFails : [])
  ];
  return failures.map((failure) => {
    if (typeof failure === "string") return failure;
    return failure?.name || failure?.message || failure?.reason || JSON.stringify(failure);
  }).filter(Boolean);
}

function topBy(records, getter, threshold) {
  return records
    .map((record) => ({ ...compactRecord(record), value: getter(record) }))
    .filter((record) => Number.isFinite(record.value) && record.value >= threshold)
    .sort((a, b) => b.value - a.value)
    .slice(0, 10);
}

function compactRecord(record) {
  const summary = traceSummary(record.trace);
  return {
    id: record.id,
    source: record.source,
    type: record.type,
    title: record.title,
    prompt: record.prompt,
    model: record.model,
    contextPacketId: record.contextPacketId,
    score: record.score,
    passed: record.passed,
    repairCount: record.repairCount,
    metrics: record.metrics,
    traceSummary: {
      steps: summary.steps,
      toolTimeline: summary.toolTimeline
    },
    verification: record.verification,
      failures: record.failures.slice(0, 5)
  };
}

function hasTaskFailures(record) {
  if (["codex-jsonl", "claude-jsonl", "antigravity-jsonl"].includes(record.raw?.metadata?.rawKind)
    && (record.raw?.metadata?.taskOutcome || "unknown") === "unknown") {
    return false;
  }
  return record.passed === false
    || record.raw?.ok === false
    || record.failures.length > 0
    || record.hardFails.length > 0;
}

function hasToolFailures(record) {
  if (!["codex-jsonl", "claude-jsonl", "antigravity-jsonl"].includes(record.raw?.metadata?.rawKind)) return false;
  return record.failures.length > 0 || Number(record.raw?.metadata?.toolFailureCount || 0) > 0;
}

function compactToolFailureRecord(record) {
  return {
    ...compactRecord(record),
    toolFailureGuardrails: toolFailureGuardrails(record),
    scope: toolFailureScope(record),
    observedAt: recordObservedAt(record)
  };
}

function toolFailureRecordDisposition(record, lockRetryEvidence = []) {
  if (!record.failures.length) return "actionable";
  const dispositions = record.failures.map((failure) => individualToolFailureDisposition(record, failure, lockRetryEvidence));
  if (dispositions.every((value) => value === "resolved")) return "resolved";
  if (dispositions.every((value) => value !== "actionable") && dispositions.includes("sandbox-suspected")) {
    return "sandbox-suspected";
  }
  return "actionable";
}

function individualToolFailureDisposition(record, failure, lockRetryEvidence = []) {
  const observedAt = Date.parse(recordObservedAt(record) || "");
  const text = String(failure || "");
  if (/Decision gate: promote .* refused .* verdict missing/i.test(text)) return "resolved";
  if (isSandboxLockTempFailure(text)) {
    return hasPairedLockRetryEvidence(text, recordObservedAt(record), lockRetryEvidence)
      ? "resolved"
      : "sandbox-suspected";
  }
  if (isExpectedSandboxProcessProbeFailure(text)) return "resolved";
  if (isBenignShellProbeFailure(text)) return "resolved";
  if (toolFailureKind(text) === "benign-command-probe") return "resolved";
  if (/rg: regex parse error|rg: unrecognized flag|volume label syntax|filename, directory name|ParserError/i.test(text)) {
    return Number.isFinite(observedAt) && observedAt < WINDOWS_COMMAND_GUARDRAILS_LIVE_AT ? "resolved" : "actionable";
  }
  if (/Blocked:|has not been read yet|Input validation error: Invalid arguments|InputValidationError:|String to replace not found|Found \d+ matches of the string to replace|File does not exist|Path does not exist|No such file or directory|Could not find|command not found|not recognized as a name of a cmdlet|Select-Object:.*parameter|Invalid workflow script|Server not found|ECONNREFUSED|fetch failed|timed out|timeout|Task .* is not running|No task found with ID|local changes .* overwritten by checkout|Remove-Item .* blocked|unknown arguments|no checks reported|checks\s+pending|NO VERCEL TOKEN|syntax error near unexpected token/i.test(text)) {
    return Number.isFinite(observedAt) && observedAt < AGENT_TOOL_GUARDRAILS_LIVE_AT ? "resolved" : "actionable";
  }
  return "actionable";
}

function isResolvedToolFailureRecord(record, lockRetryEvidence = []) {
  return toolFailureRecordDisposition(record, lockRetryEvidence) === "resolved";
}

function summarizeToolFailures(records, lockRetryEvidence = []) {
  const items = records.flatMap((record) => record.failures.map((failure) => ({
    kind: toolFailureKind(failure),
    scope: toolFailureScope(record),
    disposition: individualToolFailureDisposition(record, failure, lockRetryEvidence)
  })));
  return {
    records: records.length,
    total: items.length,
    resolved: items.filter((item) => item.disposition === "resolved").length,
    sandboxSuspected: items.filter((item) => item.disposition === "sandbox-suspected").length,
    actionable: items.filter((item) => item.disposition === "actionable").length,
    byKind: countBy(items, (item) => item.kind),
    actionableByKind: countBy(items.filter((item) => item.disposition === "actionable"), (item) => item.kind),
    actionableByScope: countBy(items.filter((item) => item.disposition === "actionable"), (item) => item.scope)
  };
}

function toolFailureKind(failure) {
  const text = String(failure || "");
  if (/Decision gate: promote .* refused .* verdict missing/i.test(text)) return "expected-policy-block";
  if (isSandboxLockTempFailure(text)) return "sandbox-lock-temp";
  if (isExpectedSandboxProcessProbeFailure(text)) return "sandbox-process-probe";
  if (/rg: regex parse error|rg: unrecognized flag/i.test(text)) return "rg-regex";
  if (/volume label syntax|filename, directory name/i.test(text)) return "windows-wildcard-path";
  if (/ParserError/i.test(text)) return "powershell-syntax";
  if (/Blocked:/i.test(text)) return "blocked-wait-chain";
  if (/has not been read yet/i.test(text)) return "read-before-write";
  if (/Input validation error: Invalid arguments|InputValidationError:/i.test(text)) return "tool-arguments";
  if (/String to replace not found/i.test(text)) return "stale-edit";
  if (/Found \d+ matches of the string to replace/i.test(text)) return "ambiguous-edit";
  if (/File does not exist|Path does not exist|No such file or directory|Could not find|Cannot find package|ERR_MODULE_NOT_FOUND|Get-(?:Content|Item):|IO error for operation/i.test(text)) return "missing-path";
  if (/command not found|not recognized as a name of a cmdlet|Select-Object:.*parameter|syntax error near unexpected token|Output:\s*(?:\x1b\[[0-9;]*m)*(?:ffmpeg|ffprobe):/i.test(text)) return "wrong-shell";
  if (/Invalid workflow script|Script parse error/i.test(text)) return "workflow-syntax";
  if (/Server not found|ECONNREFUSED|fetch failed/i.test(text)) return "missing-server";
  if (/timed out|timeout/i.test(text)) return "timeout";
  if (/Failed to fill element|waiting for getBy|locator resolved/i.test(text)) return "selector-or-ui";
  if (/Task .* is not running|No task found with ID/i.test(text)) return "task-lifecycle";
  if (/local changes .* overwritten by checkout|Remove-Item .* blocked/i.test(text)) return "expected-safety-block";
  if (/unknown arguments/i.test(text)) return "shell-quoting";
  if (/no checks reported|checks\s+pending/i.test(text)) return "external-ci-state";
  if (/NO VERCEL TOKEN/i.test(text)) return "missing-credential";
  if (/^Exit code [12](?:\s*|\s*----|\s*===.*)$/is.test(text)) return "benign-command-probe";
  if (isBenignShellProbeFailure(text)) return "benign-shell-probe";
  if (/ERR_ASSERTION|Build error|Turbopack|\bfailed\b|\bfatal\b|test-results|eslint|lint/i.test(text)) return "build-or-test";
  return "other";
}

function isBenignShellProbeFailure(text) {
  if (!/shell_command exit code 1:/i.test(text)) return false;
  return !/(?:\berror\b|failed|failure|ParserError|Traceback|timed out|timeout|unrecognized flag|volume label syntax|filename, directory name|access denied|permission denied|not recognized|cannot find|exception)/i.test(text);
}

function isExpectedSandboxProcessProbeFailure(text) {
  return /\btasklist(?:\.exe)?\b/i.test(String(text || ""))
    && /\baccess (?:is )?denied\b/i.test(String(text || ""));
}

function isSandboxLockTempFailure(failure) {
  const text = String(failure || "");
  if (!/(?:EPERM|operation not permitted)/i.test(text)) return false;
  const normalized = text.replace(/\\/g, "/");
  const lockName = "(?:agent-run-events\\.jsonl|dream-pass)\\.lock";
  return new RegExp(`file-lock temp write failed for .*?/data/${lockName}:`, "i").test(normalized)
    || new RegExp(`/data/${lockName}\\.\\d+\\.[0-9a-f-]+\\.tmp`, "i").test(normalized);
}

function recordObservedAt(record) {
  if (record.trace?.endedAt) return record.trace.endedAt;
  const signalTimes = (record.raw?.metadata?.sessionReview?.backtrackSignals || [])
    .map((signal) => signal?.timestamp)
    .filter(Boolean)
    .sort();
  return signalTimes.at(-1) || record.recordedAt || null;
}

function toolFailureGuardrails(record) {
  const text = record.failures.join("\n");
  const guardrails = [...windowsCommandGuardrails(record)];
  if (record.failures.some(isSandboxLockTempFailure)) {
    guardrails.push({
      kind: "sandbox-lock-temp",
      safePattern: "Verify the exact governed lock-temp path, rerun the unchanged command once with elevation, and do not patch service code or delete a live lock."
    });
  }
  if (/Blocked:/i.test(text)) {
    guardrails.push({
      kind: "blocked-wait-chain",
      safePattern: "Poll with the runtime wait tool or run one read command per call; do not chain sleep/Start-Sleep with file reads."
    });
  }
  if (/has not been read yet/i.test(text)) {
    guardrails.push({
      kind: "read-before-write",
      safePattern: "Read the target file immediately before Edit or Write."
    });
  }
  if (/Input validation error: Invalid arguments/i.test(text)) {
    guardrails.push({
      kind: "tool-arguments",
      safePattern: "Validate required tool fields before calling: name, expression, selector, path, or command."
    });
  }
  if (/String to replace not found/i.test(text)) {
    guardrails.push({ kind: "stale-edit", safePattern: "Re-read target and match current text before Edit." });
  }
  if (/Found \d+ matches of the string to replace/i.test(text)) {
    guardrails.push({ kind: "ambiguous-edit", safePattern: "Add unique surrounding context or set replace_all only when every match should change." });
  }
  if (/File does not exist|Path does not exist|No such file or directory|Could not find/i.test(text)) {
    guardrails.push({ kind: "missing-path", safePattern: "List or search files first; use exact discovered path." });
  }
  if (/command not found|not recognized as a name of a cmdlet|Select-Object:.*parameter|syntax error near unexpected token/i.test(text)) {
    guardrails.push({ kind: "wrong-shell", safePattern: "Use PowerShell cmdlets only in PowerShell and POSIX commands only in Bash." });
  }
  if (/Task .* is not running|No task found with ID/i.test(text)) {
    guardrails.push({ kind: "task-lifecycle", safePattern: "Check task state before polling or reading task output." });
  }
  if (/local changes .* overwritten by checkout|Remove-Item .* blocked/i.test(text)) {
    guardrails.push({ kind: "expected-safety-block", safePattern: "Keep protected-path and dirty-worktree blocks; choose a non-destructive path." });
  }
  if (/unknown arguments/i.test(text)) {
    guardrails.push({ kind: "shell-quoting", safePattern: "Quote every argument containing spaces before running CLI commands." });
  }
  if (/no checks reported|checks\s+pending/i.test(text)) {
    guardrails.push({ kind: "external-ci-state", safePattern: "Treat missing or pending checks as external state; poll with a bounded wait." });
  }
  if (/NO VERCEL TOKEN/i.test(text)) {
    guardrails.push({ kind: "missing-credential", safePattern: "Stop and request operator action; never create or expose credentials." });
  }
  if (/Invalid workflow script|Script parse error/i.test(text)) {
    guardrails.push({ kind: "workflow-syntax", safePattern: "Use plain JavaScript in workflow scripts; remove TypeScript annotations and interfaces." });
  }
  if (/Server not found|ECONNREFUSED|fetch failed/i.test(text)) {
    guardrails.push({ kind: "missing-server", safePattern: "Check service health and start required local server before browser or integration checks." });
  }
  if (/timed out|timeout/i.test(text)) {
    guardrails.push({
      kind: "timeout",
      safePattern: "Inspect process, console, or result artifact before retrying; use condition polling for long work."
    });
  }
  if (/Decision gate: promote .* refused .* verdict missing/i.test(text)) {
    guardrails.push({
      kind: "expected-policy-block",
      safePattern: "Keep council verdict gate enabled; route missing verdict to council or operator review."
    });
  }
  if (record.failures.some(isBenignShellProbeFailure)) {
    guardrails.push({
      kind: "benign-shell-probe",
      safePattern: "Treat exit code 1 from a no-match search as an empty result, not task failure."
    });
  }
  return [...new Map(guardrails.map((item) => [item.kind, item])).values()];
}

function qualityBelowThreshold(record, thresholds) {
  if (record.source === "designBenchmark") {
    return Number.isFinite(record.score) && record.score < thresholds.designAverageScore;
  }
  return Number.isFinite(record.metrics.qualityScore) && record.metrics.qualityScore < thresholds.qualityScore;
}

function analyzeContextPackets(packets, thresholds) {
  return packets
    .map((packet) => {
      const selectedCharacters = Number(packet.budget?.selectedCharacters || 0);
      const maxEvidence = Number(packet.budget?.maxEvidence || packet.evidence?.length || 0);
      const rejectedCount = Array.isArray(packet.rejected) ? packet.rejected.length : 0;
      const evidenceCount = Array.isArray(packet.evidence) ? packet.evidence.length : 0;
      const reasons = [];
      if (selectedCharacters >= thresholds.contextCharacters) reasons.push("selected context is large");
      if (maxEvidence >= 12) reasons.push("evidence limit is high");
      if (rejectedCount > evidenceCount) reasons.push("many candidates rejected after retrieval");
      return {
        id: packet.id,
        query: packet.query,
        taskType: packet.taskType,
        generatedAt: packet.generatedAt,
        selectedCharacters,
        maxEvidence,
        evidenceCount,
        rejectedCount,
        reasons
      };
    })
    .filter((item) => item.reasons.length)
    .sort((a, b) => b.selectedCharacters - a.selectedCharacters)
    .slice(0, 10);
}

function analyzePromptBloat(thresholds) {
  const candidates = [
    config.paths.codexAgents && { label: "Codex AGENTS", path: config.paths.codexAgents },
    config.paths.dDriveAgents && { label: "D Drive AGENTS", path: config.paths.dDriveAgents },
    { label: "Shared Brain README", path: path.join(config.paths.root, "README.md") }
  ].filter(Boolean);
  return candidates
    .filter((candidate) => exists(candidate.path))
    .map((candidate) => {
      const text = fs.readFileSync(candidate.path, "utf8");
      return {
        label: candidate.label,
        path: toPosix(candidate.path),
        characters: text.length,
        lines: text.split(/\r?\n/).length
      };
    })
    .filter((item) => item.characters >= thresholds.promptBloatCharacters)
    .sort((a, b) => b.characters - a.characters);
}

function analyzePromptFootprint(records, thresholds) {
  return records
    .filter((record) => Number.isFinite(record.metrics.promptFootprintBytes) && record.metrics.promptFootprintBytes >= thresholds.promptFootprintBytes)
    .map((record) => ({
      ...compactRecord(record),
      value: record.metrics.promptFootprintBytes,
      promptFootprint: record.metrics.promptFootprint
    }))
    .sort((a, b) => b.value - a.value)
    .slice(0, 10);
}

function analyzeToolSurface(records, thresholds) {
  return records
    .filter((record) => {
      const surface = record.metrics.toolSurface;
      if (!surface) return false;
      const disableCandidates = record.metadata?.disableCandidates || [];
      const hardCandidates = disableCandidates.filter((item) => ["disable-by-default", "ingredient-source-only"].includes(item.action));
      return Number(record.metrics.enabledToolsets || 0) >= thresholds.enabledToolsets
        || Number(record.metrics.enabledMcpServers || 0) >= thresholds.enabledMcpServers
        || hardCandidates.length > 0;
    })
    .map((record) => ({
      ...compactRecord(record),
      enabledToolsets: record.metrics.enabledToolsets,
      enabledMcpServers: record.metrics.enabledMcpServers,
      disableCandidates: record.metadata?.disableCandidates || []
    }))
    .slice(0, 10);
}

function isMcpOveruse(record) {
  if (record.type === "tool-surface") return false;
  const text = JSON.stringify({
    type: record.type,
    prompt: record.prompt,
    failures: record.failures,
    toolSources: record.toolSources,
    metadata: record.metadata,
    raw: {
      passReason: record.passReason,
      warnings: record.warnings
    }
  }).toLowerCase();
  const mcpMentioned = /\bmcp\b/.test(text);
  const oneOff = /one[- ]off|quick|typo|simple|unnecessary|sprawl|wrong-primitive/.test(text);
  const routeIsMcp = String(record.metadata?.primitiveRoute || record.raw?.primitiveRoute || "").toLowerCase() === "mcp";
  const justified = Boolean(record.metadata?.mcpJustification || record.raw?.mcpJustification || record.metadata?.justification);
  return (mcpMentioned && oneOff) || (routeIsMcp && !justified);
}

function analyzeSubagentObservability(records) {
  const issues = [];
  for (const record of records) {
    const handoffs = record.metadata?.subagentHandoffs || record.raw?.subagentHandoffs || [];
    const routeIsSubagent = String(record.metadata?.primitiveRoute || record.raw?.primitiveRoute || "").toLowerCase() === "subagent";
    if (routeIsSubagent && !handoffs.length) {
      issues.push({
        ...compactRecord(record),
        issue: "subagent route recorded without handoff details"
      });
      continue;
    }
    for (const [index, handoff] of (Array.isArray(handoffs) ? handoffs : []).entries()) {
      const missing = ["purpose", "input", "output", "reason"].filter((field) => !handoff?.[field]);
      if (missing.length) {
        issues.push({
          ...compactRecord(record),
          handoffIndex: index,
          missing,
          issue: "subagent handoff missing observability fields"
        });
      }
    }
  }
  return issues.slice(0, 10);
}

function hasWrongPrimitiveSignal(record) {
  const text = JSON.stringify({
    type: record.type,
    failures: record.failures,
    metadata: record.metadata,
    prompt: record.prompt,
    passReason: record.passReason
  }).toLowerCase();
  return /wrong[-_ ]primitive|primitive[-_ ]mismatch|mcp[-_ ]for[-_ ]one[-_ ]off|unnecessary[-_ ]subagent|prompt[-_ ]bloat|rg:\s*regex parse error|rg:.*volume label syntax is incorrect/.test(text);
}

function windowsCommandGuardrails(record) {
  const text = (record.failures || []).join("\n");
  const guardrails = [];
  if (/rg:\s*regex parse error/i.test(text)) {
    guardrails.push({
      kind: "rg-regex",
      safePattern: "Use rg -F 'literal' path, or rg -e 'one' -e 'two' path for multiple patterns."
    });
  }
  if (/rg:.*volume label syntax is incorrect/i.test(text)) {
    guardrails.push({
      kind: "windows-wildcard-path",
      safePattern: "Use rg -n 'pattern' directory -g '*.sql'; do not pass a wildcard path to rg on Windows."
    });
  }
  if (/ParserError[\s\S]*\$[A-Za-z_]\w*:/i.test(text)) {
    guardrails.push({
      kind: "powershell-variable-colon",
      safePattern: "Use Write-Output \"${file}: $lines\" when a colon follows a PowerShell variable."
    });
  }
  return guardrails;
}

function analyzeTraceGaps(records) {
  const traceOptionalTypes = new Set(["prompt-footprint", "tool-surface"]);
  const issues = [];
  for (const record of records) {
    if (traceOptionalTypes.has(record.type)) continue;
    const missing = [];
    if (!record.trace || !Array.isArray(record.trace.steps) || record.trace.steps.length === 0) {
      missing.push("trace.steps");
    }
    if (Number(record.metrics.toolCalls || 0) > 0 && (!Array.isArray(record.trace?.toolTimeline) || record.trace.toolTimeline.length === 0)) {
      missing.push("trace.toolTimeline");
    }
    if (Number(record.metrics.tokenTotal || 0) > 0 && !record.metrics.cache) {
      missing.push("metrics.cache");
    }
    if (missing.length) {
      issues.push({
        ...compactRecord(record),
        missing,
        issue: "run is missing trace-grade observability fields"
      });
    }
  }
  return issues.slice(0, 10);
}

function analyzeCacheMissedOpportunities(records, thresholds) {
  return records
    .filter((record) => {
      if (["prompt-footprint", "tool-surface"].includes(record.type)) return false;
      const tokenTotalValue = Number(record.metrics.tokenTotal || 0);
      const inputTokens = Number(record.metrics.tokenUsage?.input || record.metrics.tokenUsage?.inputTokens || record.metrics.tokenUsage?.prompt_tokens || 0);
      const cachedTokens = Number(record.metrics.cachedTokens || 0);
      const hasStablePrefixSignal = Number(record.metrics.staticContextBytes || 0) > 0
        || Number(record.metrics.cacheablePrefixBytes || 0) > 0
        || Boolean(record.metrics.promptCacheKey);
      return tokenTotalValue >= thresholds.cacheOpportunityTokens
        && cachedTokens < thresholds.cachedTokens
        && (inputTokens > 0 || hasStablePrefixSignal);
    })
    .map((record) => ({
      ...compactRecord(record),
      issue: "large run has no recorded cached-token benefit",
      cachedTokens: record.metrics.cachedTokens || 0,
      promptCacheKey: record.metrics.promptCacheKey || null
    }))
    .slice(0, 10);
}

function analyzeWeakVerification(records) {
  const issues = [];
  for (const record of records) {
    if (!requiresVerification(record)) continue;
    const verification = record.verification || record.metrics.verification || {};
    const screenshots = Number(verification.screenshots || 0);
    const browserChecks = Number(verification.browserChecks || 0);
    const testCommands = Number(verification.testCommands || 0);
    const evals = Number(verification.evals || 0);
    const missing = [];
    if (isDesignRecord(record) && screenshots === 0) missing.push("screenshots");
    if (requiresBrowserVerification(record) && browserChecks === 0) missing.push("browser/responsive checks");
    if (!hasVerificationEvidence(verification, record.raw || record)) missing.push("test or verification command");
    if (record.raw?.behaviorChanged === true && evals === 0) missing.push("eval or trace grade for behavior change");
    if (missing.length) {
      issues.push({
        ...compactRecord(record),
        missing,
        issue: "serious design or agent behavior work lacks verification evidence"
      });
    }
  }
  return issues.slice(0, 10);
}

function analyzeCodexSessionReview(normalizedRecords, { now, windowDays, minClusterSize, minFrictionScore, thresholds, lockRetryEvidence }) {
  const codexRawRecords = normalizedRecords
    .filter((record) => record.runtime === "codex" && record.raw?.metadata?.rawKind === "codex-jsonl")
    .map((record) => record.raw)
    .filter((record) => !isCodexScaffoldingReviewText(record.title) && !isControlPlaneTelemetryRecord(record));
  const codexRecords = normalizedRecords.filter((record) =>
    record.runtime === "codex"
      && record.raw?.metadata?.rawKind === "codex-jsonl"
      && !isControlPlaneTelemetryRecord(record)
  );
  const sessions = codexRecords
    .map((record) => compactCodexSessionReviewRecord(record, lockRetryEvidence))
    .filter(Boolean);
  const repeatedAmbiguity = sessions.filter((session) =>
    session.ambiguitySignals.length > 0
  );
  const expensiveBacktracks = sessions.filter((session) => {
    const tokenTotalValue = Number(session.metrics?.tokenTotal || 0);
    const toolCalls = Number(session.metrics?.toolCalls || 0);
    const backtracks = session.backtrackSignals.length || Number(session.repairCount || 0);
    return backtracks > 0 && (
      tokenTotalValue >= thresholds.tokenTotal
      || toolCalls >= 15
      || Number(session.conversation?.toolErrors || 0) > 0
    );
  });
  const missingCapabilities = sessions.flatMap((session) =>
    session.missingCapabilitySignals.map((signal) => ({
      recordId: session.id,
      sessionId: session.sessionId,
      title: session.title,
      sourcePath: session.sourcePath,
      kind: signal.kind,
      target: signal.target || signal.kind,
      text: signal.text,
      followUp: followUpForCapabilitySignal(signal, session)
    }))
  );
  const skillGapReport = analyzeSkillGaps({
    records: codexRawRecords,
    now,
    windowDays,
    minClusterSize,
    minFrictionScore
  });
  const candidateFollowUps = [
    ...sessions.flatMap((session) => (session.followUps || []).map((followUp) => ({
      ...followUp,
      requireRecurrence: true,
      evidence: [{
        recordId: session.id,
        sessionId: session.sessionId,
        title: session.title,
        sourcePath: session.sourcePath,
        reason: followUp.reason
      }]
    }))),
    ...missingCapabilities.map((item) => ({ ...item.followUp, requireRecurrence: false })),
    ...skillGapReport.candidates.map((candidate) => ({ ...followUpForSkillGapCandidate(candidate), requireRecurrence: false }))
  ].filter(Boolean);
  const consolidated = consolidateSessionFollowUps(candidateFollowUps, { minClusterSize });
  const followUps = consolidated.followUps;
  const suppressedFollowUps = sessions.reduce((summary, session) => {
    summary.genericTheme += Number(session.suppressedFollowUps?.genericTheme || 0);
    summary.resolvedFailure += Number(session.suppressedFollowUps?.resolvedFailure || 0);
    return summary;
  }, {
    genericTheme: 0,
    resolvedFailure: 0,
    resolvedTarget: consolidated.suppressed.resolvedTarget,
    recurrence: consolidated.suppressed.recurrence
  });
  suppressedFollowUps.total = Object.values(suppressedFollowUps).reduce((sum, value) => sum + Number(value || 0), 0);

  return {
    ok: true,
    summary: {
      sessionsReviewed: sessions.length,
      repeatedAmbiguity: repeatedAmbiguity.length,
      expensiveBacktracks: expensiveBacktracks.length,
      missingCapabilities: missingCapabilities.length,
      skillGapCandidates: skillGapReport.candidates.length,
      followUps: followUps.length,
      suppressedFollowUps,
      byFollowUpKind: countBy(followUps, (item) => item.kind)
    },
    repeatedAmbiguity: repeatedAmbiguity.slice(0, 10),
    expensiveBacktracks: expensiveBacktracks.slice(0, 10),
    missingCapabilities: missingCapabilities.slice(0, 20),
    skillGapCandidates: skillGapReport.candidates.slice(0, 10),
    suppressedFollowUps,
    followUps
  };
}

function compactCodexSessionReviewRecord(record, lockRetryEvidence = []) {
  const review = record.metadata?.sessionReview || record.metrics?.sessionReview;
  if (!review || typeof review !== "object") return null;
  if (isCodexScaffoldingReviewText(record.title)) return null;
  const rawAmbiguitySignals = Array.isArray(review.ambiguitySignals) ? review.ambiguitySignals : [];
  const rawBacktrackSignals = Array.isArray(review.backtrackSignals) ? review.backtrackSignals : [];
  const rawMissingCapabilitySignals = Array.isArray(review.missingCapabilitySignals) ? review.missingCapabilitySignals : [];
  const scaffoldingTexts = new Set([
    ...rawAmbiguitySignals,
    ...rawBacktrackSignals,
    ...rawMissingCapabilitySignals
  ].filter((signal) => isCodexScaffoldingReviewText(signal?.text)).map((signal) => String(signal.text).trim()));
  const conversation = { ...(review.conversation || record.metrics?.conversation || {}) };
  if (scaffoldingTexts.size && Number.isFinite(Number(conversation.userTurns))) {
    conversation.userTurns = Math.max(0, Number(conversation.userTurns) - scaffoldingTexts.size);
  }
  const ambiguitySignals = rawAmbiguitySignals.filter((signal) => !isCodexStoredReviewNoise(signal)).slice(0, 5);
  const resolvedToolFailure = isResolvedToolFailureRecord(record, lockRetryEvidence);
  const storedBacktrackSignals = rawBacktrackSignals
    .filter((signal) => !isCodexStoredReviewNoise(signal));
  const suppressedResolvedFailure = resolvedToolFailure
    ? storedBacktrackSignals.filter((signal) => signal?.tool).length
    : 0;
  const backtrackSignals = storedBacktrackSignals
    .filter((signal) => !resolvedToolFailure || !signal?.tool)
    .slice(0, 5);
  const missingCapabilitySignals = rawMissingCapabilitySignals
    .filter((signal) => !isCodexStoredReviewNoise(signal))
    .filter((signal) => !isCodexExpectedTestFixtureOutput(signal?.text))
    .slice(0, 8);
  const theme = review.theme || record.title || "codex-session";
  const followUps = [];
  const hasActionableTheme = !isGenericCodexSessionTheme(theme);
  if (hasActionableTheme && ambiguitySignals.length) {
    followUps.push(optimizerFollowUpTarget("skill", theme));
  }
  if (hasActionableTheme && backtrackSignals.length) {
    followUps.push({
      ...optimizerFollowUpTarget("script", theme),
      recurrenceKey: [...new Set(backtrackSignals.map((signal) => toolFailureKind(signal?.text)))].sort().join("+")
    });
  }
  const suppressedGenericTheme = hasActionableTheme
    ? 0
    : Number(ambiguitySignals.length > 0) + Number(backtrackSignals.length > 0);
  return {
    id: record.id,
    sessionId: record.raw?.sessionId || record.metadata?.sessionId || null,
    title: record.title,
    sourcePath: record.raw?.source || null,
    model: record.model,
    recordedAt: record.recordedAt,
    // record.repairCount is already adjusted by adjustedTelemetryRepairCount which
    // strips isCodexStoredReviewNoise signals; do not subtract that noise twice.
    repairCount: Math.max(0, Number(record.repairCount || 0)),
    conversation,
    metrics: {
      tokenTotal: record.metrics?.tokenTotal,
      toolCalls: record.metrics?.toolCalls,
      latencyMs: record.metrics?.latencyMs,
      costUsd: record.metrics?.costUsd
    },
    ambiguitySignals,
    backtrackSignals,
    missingCapabilitySignals,
    suppressedFollowUps: {
      genericTheme: suppressedGenericTheme,
      resolvedFailure: suppressedResolvedFailure
    },
    followUps
  };
}

function isCodexScaffoldingReviewText(text) {
  return /^(?:# AGENTS\.md instructions|# Response annotations:|<environment_context>|<permissions instructions>|<recommended_plugins>|<in-app-browser-context\b|IMPORTANT:\s*Do NOT read or execute any files under ~\/\.claude\/|the following is the Codex agent history(?: whose request action you are assessing| added since your last approval assessment)\b)/i.test(String(text || "").trim());
}

function isCodexStoredReviewNoise(signal) {
  if (isCodexStoredReviewNoiseText(signal?.text)) return true;
  if (isExpectedSandboxProcessProbe(signal)) return true;
  if (!signal?.tool) return false;
  return !/(?:exit code:\s*[1-9]\d*|\b(?:status|state):\s*(?:failed|error)\b|\berror:)/i.test(String(signal.text || ""));
}

function isExpectedSandboxProcessProbe(signal) {
  const text = String(signal?.text || "");
  return Boolean(signal?.tool)
    && /\btasklist(?:\.exe)?\b/i.test(text)
    && /\baccess (?:is )?denied\b/i.test(text);
}

function isCodexStoredReviewNoiseText(text) {
  const normalized = String(text || "").trim();
  return isCodexScaffoldingReviewText(normalized) || /^Exit code:\s*0\b/i.test(normalized);
}

function followUpForCapabilitySignal(signal, session) {
  const target = optimizerFollowUpTarget(signal.kind, signal.target || session.title || "codex-session");
  return {
    kind: target.kind,
    target: target.target,
    reason: signal.text || "missing capability signal in saved Codex session",
    nextAction: target.nextAction,
    evidence: [{
      recordId: session.id,
      sessionId: session.sessionId,
      title: session.title,
      sourcePath: session.sourcePath,
      reason: signal.text
    }]
  };
}

function followUpForSkillGapCandidate(candidate) {
  const target = optimizerFollowUpTarget(candidate.kind, candidate.theme || candidate.candidate);
  return {
    kind: target.kind,
    target: target.target,
    reason: candidate.tell,
    nextAction: candidate.nextAction || target.nextAction,
    sessions: candidate.sessions,
    frictionScoreTotal: candidate.frictionScoreTotal,
    evidence: (candidate.evidence || []).map((item) => ({
      recordId: item.recordId,
      title: item.title,
      reason: (item.reasons || []).join("; ")
    }))
  };
}

function optimizerFollowUpTarget(kind, value) {
  const name = slug(String(value || "codex-session")).slice(0, 48) || "codex-session";
  if (kind === "skill") {
    return {
      kind: "skill",
      target: `skills/${name}/SKILL.md`,
      nextAction: `Draft or update skills/${name}/SKILL.md with the recurring procedure and routing checks.`
    };
  }
  if (kind === "mcp") {
    return {
      kind: "mcp",
      target: `mcp:${name}`,
      nextAction: `Check the MCP registry for ${name}; propose a connector only if no governed surface exists.`
    };
  }
  if (kind === "script") {
    return {
      kind: "script",
      target: `scripts/${name}-check.mjs`,
      nextAction: `Add or update scripts/${name}-check.mjs so the repeated verification/backtrack path is executable.`
    };
  }
  return {
    kind: "tool-surface",
    target: `tool-surface:${name}`,
    nextAction: `Review the tool surface for ${name}; enable, document, or propose the missing route.`
  };
}

export function consolidateSessionFollowUps(items, { minClusterSize = 2 } = {}) {
  const grouped = new Map();
  let resolvedTarget = 0;
  for (const item of items) {
    if (isResolvedRepoFollowUp(item)) {
      resolvedTarget += 1;
      continue;
    }
    const recurrenceKey = item.requireRecurrence ? String(item.recurrenceKey || "") : "";
    const key = `${item.kind}:${item.target}:${item.requireRecurrence ? "recurring" : "direct"}:${recurrenceKey}`;
    const existing = grouped.get(key);
    if (!existing) {
      grouped.set(key, {
        kind: item.kind,
        target: item.target,
        reason: item.reason || null,
        nextAction: item.nextAction || null,
        sessions: Number(item.sessions || 0),
        frictionScoreTotal: Number(item.frictionScoreTotal || 0),
        requireRecurrence: Boolean(item.requireRecurrence),
        evidence: Array.isArray(item.evidence) ? item.evidence.slice(0, 4) : []
      });
      continue;
    }
    existing.sessions += Number(item.sessions || 0);
    existing.frictionScoreTotal += Number(item.frictionScoreTotal || 0);
    for (const evidence of Array.isArray(item.evidence) ? item.evidence : []) {
      if (existing.evidence.length >= 4) break;
      existing.evidence.push(evidence);
    }
    existing.nextAction ||= item.nextAction || null;
    existing.reason ||= item.reason || null;
  }
  const normalized = [...grouped.values()]
    .map((item) => ({
      ...item,
      sessions: item.sessions || uniqueEvidenceRecords(item.evidence),
      frictionScoreTotal: item.frictionScoreTotal ? Number(item.frictionScoreTotal.toFixed(2)) : null
    }));
  const recurrence = normalized.filter((item) => item.requireRecurrence && Number(item.sessions || 0) < minClusterSize).length;
  const followUps = normalized
    .filter((item) => !item.requireRecurrence || Number(item.sessions || 0) >= minClusterSize)
    .map(({ requireRecurrence, ...item }) => item)
    .sort((a, b) => Number(b.sessions || 0) - Number(a.sessions || 0)
      || String(a.kind).localeCompare(String(b.kind))
      || String(a.target).localeCompare(String(b.target)))
    .slice(0, 20);
  return { followUps, suppressed: { resolvedTarget, recurrence } };
}

function isResolvedRepoFollowUp(item) {
  if (!["skill", "script"].includes(String(item?.kind || ""))) {
    return false;
  }
  const target = String(item?.target || "").replace(/\\/g, "/");
  if (!/^(skills|scripts)\//.test(target)) {
    return false;
  }
  const absolute = path.resolve(config.paths.root, target);
  const root = path.resolve(config.paths.root);
  if (absolute !== root && !absolute.startsWith(root + path.sep)) {
    return false;
  }
  return exists(absolute);
}

function uniqueEvidenceRecords(evidence) {
  const ids = new Set((evidence || []).map((item) => item.sessionId || item.sourcePath || item.recordId || item.title).filter(Boolean));
  return ids.size || (evidence || []).length;
}

function analyzeContextAudit() {
  if (!exists(CONTEXT_AUDIT_REPORT)) return { issues: [], advisories: [] };
  let report;
  try {
    report = JSON.parse(fs.readFileSync(CONTEXT_AUDIT_REPORT, "utf8"));
  } catch {
    // A truncated/corrupt context-audit-report.json should degrade gracefully
    // instead of bringing down the whole optimization run.
    return { issues: [], advisories: [] };
  }
  const findings = (report.surfaces || [])
    .filter((surface) => ["high", "medium"].includes(surface.recommendation?.severity))
    .filter((surface) => surface.category !== "skill" && surface.category !== "wiki-procedure")
    .map((surface) => ({
      label: surface.label,
      path: surface.path,
      loadMode: surface.loadMode,
      category: surface.category,
      characters: surface.characters,
      roughTokens: surface.roughTokens,
      duplicateLines: surface.duplicateLines,
      recommendation: surface.recommendation,
      actionability: isExternalAutomationSurface(surface) ? "external-owner" : "local"
    }));
  return {
    issues: findings.filter((item) => item.actionability === "local").slice(0, 10),
    advisories: findings.filter((item) => item.actionability === "external-owner").slice(0, 10)
  };
}

function isExternalAutomationSurface(surface) {
  if (surface?.category !== "automation" || !surface?.path) return false;
  const root = path.resolve(config.paths.root).toLowerCase();
  const target = path.resolve(String(surface.path)).toLowerCase();
  return target !== root && !target.startsWith(root + path.sep.toLowerCase());
}

function normalizeRetrievalDiagnosticRecords(records) {
  return records
    .filter((record) => record && typeof record === "object")
    .map((record) => ({
      id: record.id || null,
      source: record.source || "retrieval-diagnostics",
      runId: record.runId || null,
      generatedAt: record.generatedAt || record.recordedAt || null,
      diagnosticVersion: numberOrNull(record.diagnosticVersion),
      scope: record.scope || null,
      query: record.query || null,
      status: record.status || "unknown",
      blocking: Boolean(record.blocking),
      warning: Boolean(record.warning),
      answerable: record.answerable || null,
      confidence: record.confidence || null,
      expectations: record.expectations || {},
      failureModes: Array.isArray(record.failureModes) ? record.failureModes : [],
      weakSignals: Array.isArray(record.weakSignals) ? record.weakSignals : [],
      evidence: Array.isArray(record.evidence) ? record.evidence : [],
      resultSummary: record.resultSummary || {},
      message: record.message || null
    }));
}

function collapseCurrentRetrievalDiagnostics(records) {
  const latestByQuery = new Map();
  for (const record of records) {
    const key = [record.diagnosticVersion ?? "unknown", record.scope || "unknown", record.query || record.id || "unknown"].join(":");
    const existing = latestByQuery.get(key);
    if (!existing || String(record.generatedAt || "") >= String(existing.generatedAt || "")) {
      latestByQuery.set(key, record);
    }
  }
  return [...latestByQuery.values()]
    .sort((a, b) => String(a.generatedAt || "").localeCompare(String(b.generatedAt || "")));
}

function analyzeRetrievalDiagnostics(records) {
  return records
    .filter((record) => record.status !== "passed")
    .map(compactRetrievalDiagnostic)
    .sort((a, b) => Number(b.blocking) - Number(a.blocking)
      || String(b.generatedAt || "").localeCompare(String(a.generatedAt || "")))
    .slice(0, 20);
}

function compactRetrievalDiagnostic(record) {
  const evidence = Array.isArray(record.evidence) ? record.evidence : [];
  const matchingEvidence = evidence.filter((item) =>
    (item.matchedExpectedTerms || []).length || (item.matchedForbiddenTerms || []).length
  );
  const expectedRanks = evidence
    .filter((item) => (item.matchedExpectedTerms || []).length)
    .map((item) => Number(item.rank))
    .filter(Number.isFinite);
  return {
    id: record.id,
    source: record.source,
    runId: record.runId,
    generatedAt: record.generatedAt,
    diagnosticVersion: record.diagnosticVersion,
    query: record.query,
    status: record.status,
    blocking: record.blocking,
    warning: record.warning,
    failureModes: record.failureModes,
    weakSignals: record.weakSignals,
    confidence: record.confidence,
    answerable: record.answerable,
    missingAnyOf: record.expectations?.missingAnyOf || [],
    missingAllOf: record.expectations?.missingAllOf || [],
    forbiddenMatches: record.expectations?.forbiddenMatches || [],
    candidateCount: Number(record.resultSummary?.candidateCount ?? evidence.length),
    matchedCandidateCount: Number(record.resultSummary?.matchedCandidateCount ?? matchingEvidence.length),
    bestExpectedRank: expectedRanks.length ? Math.min(...expectedRanks) : null,
    retrievalSignals: record.resultSummary?.retrievalSignals || [],
    stores: record.resultSummary?.stores || [],
    message: record.message
  };
}

function requiresVerification(record) {
  if (["aggregate", "prompt-footprint", "tool-surface"].includes(record.type)) return false;
  if (isPreflightRecord(record) && record.raw?.behaviorChanged !== true) return false;
  return isDesignRecord(record)
    || record.raw?.behaviorChanged === true
    || /(agent|routing|prompt|skill|tool|mcp|subagent|codex|shared brain|eval|benchmark|telemetry|trace)/i.test([record.type, record.title, record.prompt].filter(Boolean).join(" "));
}

function isPreflightRecord(record) {
  return /preflight|prep\b|planning/.test([record.type, record.title, record.prompt].filter(Boolean).join(" ").toLowerCase());
}

function isDesignRecord(record) {
  return record.source === "designBenchmark"
    || /(design|ui|ux|frontend|website|app|dashboard|receipt|landing|component|visual)/i.test([record.type, record.title, record.prompt].filter(Boolean).join(" "));
}

function requiresBrowserVerification(record) {
  if (!isDesignRecord(record)) return false;
  if (/^(?:document|print|pdf|pptx|deck|slide|carousel|social|image|video)$/i.test(String(record.type || "").trim())) {
    return false;
  }
  const artifact = [record.type, record.title, record.prompt].filter(Boolean).join(" ");
  return /\b(?:web(?:site|app)?|frontend|landing|dashboard|screen|component|game|responsive|browser|html|ui|ux|app)\b/i.test(artifact);
}

function buildRecommendations(findings) {
  const recommendations = [];
  const serviceFailureCases = findings.failureCases.filter((record) => toolFailureScope(record) !== "external-project");
  const serviceWrongPrimitive = findings.wrongPrimitive.filter((record) => toolFailureScope(record) !== "external-project");
  const serviceRepairLoops = findings.repairLoops.filter((record) => toolFailureScope(record) !== "external-project");
  if (findings.highTokenTasks.length) {
    recommendations.push({
      category: "tokens",
      severity: "high",
      recommendation: "Use fewer docs or smaller context packets for the highest-token tasks.",
      nextAction: "Lower maxEvidence, use KG facts over long notes, dedupe more aggressively, or inspect files with scripts instead of model context.",
      evidence: findings.highTokenTasks.slice(0, 3)
    });
  }
  if (findings.highTokenSessions.length || findings.longRunningSessions.length) {
    recommendations.push({
      category: "session-volume",
      severity: "low",
      recommendation: "Treat saved-session token and wall-clock totals as capacity telemetry, not task regressions.",
      nextAction: "Use compact context, stable prompt prefixes, and bounded phases when a current session repeatedly grows; do not open a repair from one long session.",
      evidence: [...findings.highTokenSessions.slice(0, 2), ...findings.longRunningSessions.slice(0, 2)].slice(0, 3)
    });
  }
  if (findings.highCostTasks.length) {
    recommendations.push({
      category: "cost",
      severity: "medium",
      recommendation: "Route easy work through cheaper local primitives or cheaper model/tool paths.",
      nextAction: "Add quick/serious/design-critical mode checks before heavy context or model routes.",
      evidence: findings.highCostTasks.slice(0, 3)
    });
  }
  if (findings.slowTasks.length) {
    recommendations.push({
      category: "latency",
      severity: "medium",
      recommendation: "Reduce latency by using local scripts, narrower retrieval, and fewer repair passes.",
      nextAction: "Replace repeated manual model reasoning with shell, SQLite, Playwright, or repo-local scripts where possible.",
      evidence: findings.slowTasks.slice(0, 3)
    });
  }
  if (serviceFailureCases.length || serviceWrongPrimitive.length) {
    recommendations.push({
      category: "failures",
      severity: "high",
      recommendation: "Turn failures and wrong-primitive choices into regression cases.",
      nextAction: "Add golden/design/benchmark cases for stale retrieval, bad source routing, MCP overuse, unnecessary subagents, or missing evidence.",
      evidence: [...serviceWrongPrimitive.slice(0, 3).map(compactRecord), ...serviceFailureCases.slice(0, 3).map(compactRecord)]
    });
  }
  const retrievalFailures = (findings.retrievalDiagnostics || []).filter((item) => item.blocking);
  const retrievalWarnings = (findings.retrievalDiagnostics || []).filter((item) => item.warning);
  const retrievalTrends = findings.retrievalDiagnosticTrends || {};
  const retrievalStability = findings.retrievalDiagnosticStability || null;
  const newlyFailing = retrievalTrends.newlyFailing || [];
  const repeatedWeak = retrievalTrends.repeatedWeak || [];
  const repeatedWeakQueries = new Set(repeatedWeak.map((item) => String(item.query || "").trim().toLowerCase()));
  const retrievalWatchEvidence = [
    ...repeatedWeak,
    ...retrievalWarnings.filter((item) => !repeatedWeakQueries.has(String(item.query || "").trim().toLowerCase()))
  ].slice(0, 3);
  if (newlyFailing.length || retrievalFailures.length) {
    recommendations.push({
      category: "retrieval-diagnostics",
      severity: "high",
      recommendation: "Fix blocking retrieval evidence failures before tuning generation.",
      nextAction: "Classify each failed golden question as missing, stale, noisy, ranked too low, selected, or rejected; then repair sources, ranking, or expectations.",
      evidence: [...newlyFailing.slice(0, 3), ...retrievalFailures.slice(0, 3)].slice(0, 3)
    });
  } else if (repeatedWeak.length || retrievalWarnings.length) {
    recommendations.push({
      category: "retrieval-diagnostics",
      severity: "medium",
      recommendation: "Watch weak retrieval evidence as trend data before making it a hard gate.",
      nextAction: "Let weak-evidence accumulate across golden runs, then calibrate rank, snippet, and confidence thresholds once the categories stay stable.",
      evidence: retrievalWatchEvidence
    });
  }
  if (!retrievalStability?.frozen && retrievalStability?.readyToFreeze) {
    recommendations.push({
      category: "retrieval-contract",
      severity: "low",
      recommendation: "Freeze the v1 retrieval-evidence diagnostic contract.",
      nextAction: retrievalStability.nextAction,
      evidence: [retrievalStability.summary || retrievalStability]
    });
  } else if (retrievalStability && retrievalStability.status === "collect-more-runs") {
    recommendations.push({
      category: "retrieval-contract",
      severity: "medium",
      recommendation: "Keep v1 in calibration until enough clean golden runs exist.",
      nextAction: retrievalStability.nextAction,
      evidence: [retrievalStability.summary || retrievalStability]
    });
  } else if (retrievalStability && retrievalStability.status === "needs-calibration") {
    recommendations.push({
      category: "retrieval-contract",
      severity: "medium",
      recommendation: "Do not freeze v1 until calibration trends are clean.",
      nextAction: retrievalStability.nextAction,
      evidence: [retrievalStability.summary || retrievalStability]
    });
  }
  const answerWarnings = (findings.answerDiagnostics || []).filter((item) => item.warning);
  const answerTrends = findings.answerDiagnosticTrends || {};
  const answerCalibration = findings.answerDiagnosticCalibration || null;
  const repeatedUnsupportedAnswers = answerTrends.repeatedUnsupported || [];
  const repeatedWeakAnswers = answerTrends.repeatedWeak || [];
  const enforcementCandidateAnswers = answerTrends.enforcementCandidates || [];
  if (answerWarnings.length) {
    recommendations.push({
      category: "answer-diagnostics",
      severity: "medium",
      recommendation: "Repair unsupported or weakly grounded generated answers before broadening the v2 rubric.",
      nextAction: "Classify each v2 answer warning as unsupported claim, forbidden claim, missing answer evidence, answerability mismatch, or weak grounding; then repair prompts, selected evidence, or answer constraints.",
      evidence: answerWarnings.slice(0, 3)
    });
  }
  if (repeatedUnsupportedAnswers.length || repeatedWeakAnswers.length) {
    recommendations.push({
      category: "answer-diagnostic-trends",
      severity: "medium",
      recommendation: "Treat repeated answer grounding warnings as calibration data before enforcement.",
      nextAction: "Use repeatedUnsupported and repeatedWeak trends to tune claim splitting, evidence selection, and canonical answer constraints.",
      evidence: [...repeatedUnsupportedAnswers.slice(0, 2), ...repeatedWeakAnswers.slice(0, 2)].slice(0, 3)
    });
  }
  if (enforcementCandidateAnswers.length) {
    recommendations.push({
      category: "answer-diagnostic-enforcement",
      severity: "medium",
      recommendation: "Review forbidden-claim and answerability-mismatch cases as the first possible v2 enforcement candidates.",
      nextAction: "Promote only these statuses after calibration readiness is clean; keep unsupported, missing-required-evidence, and weak-grounding warning-only.",
      evidence: enforcementCandidateAnswers.slice(0, 3)
    });
  }
  if (answerCalibration?.readyForLimitedEnforcement) {
    recommendations.push({
      category: "answer-diagnostic-calibration",
      severity: "low",
      recommendation: "V2 answer diagnostics are ready for limited enforcement.",
      nextAction: answerCalibration.nextAction,
      evidence: [answerCalibration.summary || answerCalibration]
    });
  } else if (answerCalibration && answerCalibration.status === "collect-more-runs") {
    recommendations.push({
      category: "answer-diagnostic-calibration",
      severity: "low",
      recommendation: "Keep v2 answer diagnostics in report-only calibration.",
      nextAction: answerCalibration.nextAction,
      evidence: [answerCalibration.summary || answerCalibration]
    });
  } else if (answerCalibration && answerCalibration.status === "needs-calibration") {
    recommendations.push({
      category: "answer-diagnostic-calibration",
      severity: "medium",
      recommendation: "Do not enforce v2 answer diagnostics until golden fixture mismatches are repaired.",
      nextAction: answerCalibration.nextAction,
      evidence: [answerCalibration.summary || answerCalibration]
    });
  }
  const shadowSummary = findings.answerBuilderShadowSummary || null;
  const shadowTrends = findings.answerBuilderShadowTrends || {};
  const shadowCalibration = findings.answerBuilderShadowCalibration || null;
  const repeatedShadowIssues = [
    ...(shadowTrends.repeatedUnsupported || []),
    ...(shadowTrends.repeatedWeak || [])
  ];
  const newShadowIssues = [
    ...(shadowTrends.newlyBlocking || []),
    ...(shadowTrends.newlyWarning || [])
  ];
  if (repeatedShadowIssues.length || newShadowIssues.length || Number(shadowSummary?.blockingRuns || 0) > 0) {
    recommendations.push({
      category: "answer-builder-shadow",
      severity: Number(shadowSummary?.blockingRuns || 0) > 0 ? "medium" : "low",
      recommendation: "Calibrate generated-answer shadow failures before recording them as live answer diagnostics by default.",
      nextAction: "Review repeatedWeak, repeatedUnsupported, newlyWarning, and newlyBlocking shadow fixtures; then repair answer extraction, selected evidence, or expected shadow terms.",
      evidence: [...newShadowIssues.slice(0, 2), ...repeatedShadowIssues.slice(0, 2)].slice(0, 3)
    });
  }
  if (!shadowCalibration?.liveDiagnosticRecordingEnabled && shadowCalibration?.readyForLiveDiagnosticRecording) {
    recommendations.push({
      category: "answer-builder-shadow-calibration",
      severity: "low",
      recommendation: "Answer-builder shadow runs are ready for report-only live diagnostic recording.",
      nextAction: shadowCalibration.nextAction,
      evidence: [shadowCalibration.summary || shadowCalibration]
    });
  } else if (shadowCalibration && shadowCalibration.status === "collect-more-runs") {
    recommendations.push({
      category: "answer-builder-shadow-calibration",
      severity: "low",
      recommendation: "Keep collecting answer-builder shadow runs before live diagnostic recording.",
      nextAction: shadowCalibration.nextAction,
      evidence: [shadowCalibration.summary || shadowCalibration]
    });
  } else if (shadowCalibration && shadowCalibration.status === "needs-calibration") {
    recommendations.push({
      category: "answer-builder-shadow-calibration",
      severity: "medium",
      recommendation: "Do not record generated-answer shadow diagnostics by default until the calibration window is clean.",
      nextAction: shadowCalibration.nextAction,
      evidence: [shadowCalibration.summary || shadowCalibration]
    });
  }
  const codexSessionReview = findings.codexSessionReview || {};
  const codexFollowUps = codexSessionReview.followUps || [];
  const codexMissing = codexSessionReview.missingCapabilities || [];
  const codexAmbiguity = codexSessionReview.repeatedAmbiguity || [];
  if (codexFollowUps.length || codexMissing.length || codexAmbiguity.length) {
    recommendations.push({
      category: "codex-session-review",
      severity: codexMissing.length ? "medium" : "low",
      recommendation: "Review saved Codex JSONL sessions for repeated ambiguity, expensive backtracks, and missing skill/tool routes.",
      nextAction: "Hand the listed targets to Dream or the weekly skill-gap review; create the smallest matching skill, script, tool-surface note, or MCP proposal.",
      targets: codexFollowUps.slice(0, 8).map((item) => ({
        kind: item.kind,
        target: item.target,
        sessions: item.sessions,
        nextAction: item.nextAction
      })),
      evidence: codexFollowUps.slice(0, 3)
    });
  }
  if (serviceRepairLoops.length) {
    recommendations.push({
      category: "repair-loop",
      severity: "medium",
      recommendation: "Analyze repeated repair loops before adding more prompt text.",
      nextAction: "Classify the root cause as wrong context, wrong source, missing doctrine, bad tool choice, weak benchmark, or poor visual QA.",
      evidence: serviceRepairLoops.slice(0, 3).map(compactRecord)
    });
  }
  if (findings.contextWaste.length || findings.promptBloat.length || findings.promptFootprint.length) {
    recommendations.push({
      category: "context",
      severity: "medium",
      recommendation: "Convert repeated prompt/context bulk into skills, KG facts, or scripts.",
      nextAction: "Split always-needed rules from sometimes-needed doctrine and summarize old episodic records.",
      evidence: [...findings.contextWaste.slice(0, 3), ...findings.promptBloat.slice(0, 3), ...findings.promptFootprint.slice(0, 3)]
    });
  }
  if (findings.contextAuditIssues.length) {
    recommendations.push({
      category: "context-audit",
      severity: findings.contextAuditIssues.some((item) => item.recommendation?.severity === "high") ? "high" : "medium",
      recommendation: "Act on the prompt/context audit before adding more doctrine.",
      nextAction: "Move high-signal but task-specific guidance from always-loaded files into skills, wiki procedures, or context packets.",
      evidence: findings.contextAuditIssues.slice(0, 3)
    });
  }
  if (findings.contextAuditAdvisories.length) {
    recommendations.push({
      category: "context-audit-advisory",
      severity: "low",
      recommendation: "Report oversized memories owned by other automations without changing them here.",
      nextAction: "Let each owning automation back up and compact its own memory on its next run; no operator approval backlog is needed.",
      evidence: findings.contextAuditAdvisories.slice(0, 3)
    });
  }
  if (findings.traceGaps.length) {
    recommendations.push({
      category: "trace-observability",
      severity: "high",
      recommendation: "Record trace-grade run structure for Codex tasks.",
      nextAction: "Capture trace.steps, trace.toolTimeline, cache metrics, and verification evidence for each serious run.",
      evidence: findings.traceGaps.slice(0, 3)
    });
  }
  if (findings.cacheMissedOpportunities.length) {
    recommendations.push({
      category: "prompt-cache",
      severity: "medium",
      recommendation: "Make large agent runs prompt-cache aware.",
      nextAction: "Keep static instructions and tool schemas stable at the prompt start, move variable task data to the end, and record cached tokens/cache key.",
      evidence: findings.cacheMissedOpportunities.slice(0, 3)
    });
  }
  if (findings.weakVerification.length) {
    recommendations.push({
      category: "verification",
      severity: "medium",
      recommendation: "Require evidence before treating serious UI or agent-behavior work as done.",
      nextAction: "Attach screenshot/browser checks for UI work, test commands for code changes, and eval or trace-grade records when behavior changes.",
      evidence: findings.weakVerification.slice(0, 3)
    });
  }
  if (findings.toolSurfaceOverload.length) {
    recommendations.push({
      category: "tool-surface",
      severity: "medium",
      recommendation: "Shrink the default tool surface and enable media/orchestration/MCP tools only when the task needs them.",
      nextAction: "Keep core local tools and Shared Brain on by default; move media generation, delegation, MoA, messaging, cron, platform-specific computer use, and non-core MCPs to on-demand routes.",
      evidence: findings.toolSurfaceOverload.slice(0, 3)
    });
  }
  if (findings.mcpOveruse.length) {
    recommendations.push({
      category: "mcp-routing",
      severity: "medium",
      recommendation: "Do not use MCP for one-off local work.",
      nextAction: "Keep Shared Brain as the governed durable front door, but use filesystem, shell, browser, tests, and scripts for normal execution.",
      evidence: findings.mcpOveruse.slice(0, 3).map(compactRecord)
    });
  }
  if (findings.subagentObservability.length) {
    recommendations.push({
      category: "subagent-observability",
      severity: "medium",
      recommendation: "Require subagent handoffs to record purpose, input, output, and reason.",
      nextAction: "Use subagents only for parallel exploration, deep research, fresh independent review, or isolated expert reasoning.",
      evidence: findings.subagentObservability.slice(0, 3)
    });
  }
  if (findings.lowQuality.length) {
    recommendations.push({
      category: "quality",
      severity: "medium",
      recommendation: "Promote useful lessons from low-quality runs into Design Brain, KG, or benchmark regressions.",
      nextAction: "Record why the output failed and add a repair-case benchmark before changing prompts.",
      evidence: findings.lowQuality.slice(0, 3).map(compactRecord)
    });
  }
  return recommendations;
}

function tokenTotal(tokenUsage) {
  if (!tokenUsage) return null;
  if (typeof tokenUsage === "number") return tokenUsage;
  if (typeof tokenUsage !== "object") return null;
  const direct = numberOrNull(tokenUsage.total ?? tokenUsage.totalTokens ?? tokenUsage.total_tokens);
  if (direct !== null) return direct;
  const input = numberOrNull(tokenUsage.input ?? tokenUsage.prompt ?? tokenUsage.inputTokens ?? tokenUsage.prompt_tokens);
  const output = numberOrNull(tokenUsage.output ?? tokenUsage.completion ?? tokenUsage.outputTokens ?? tokenUsage.completion_tokens);
  return input !== null || output !== null ? (input || 0) + (output || 0) : null;
}

function costUsd(cost) {
  if (cost === undefined || cost === null || cost === "") return null;
  if (typeof cost === "number") return Number.isFinite(cost) ? cost : null;
  if (typeof cost === "object") {
    return numberOrNull(cost.usd ?? cost.totalUsd ?? cost.amountUsd ?? cost.total);
  }
  return numberOrNull(cost);
}

function numberOrNull(value) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function countBy(items, getter) {
  return items.reduce((counts, item) => {
    const key = getter(item);
    counts[key] = (counts[key] || 0) + 1;
    return counts;
  }, {});
}
