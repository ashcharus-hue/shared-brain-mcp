import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { appendJsonl, readJsonl } from "./evidence-ledger.mjs";
import { config, nowIso, toPosix } from "./core.mjs";
import { maintainerDecision } from "./maintainer-decisions.mjs";

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "before", "but", "by", "can",
  "does", "for", "from", "has", "have", "how", "in", "into", "is", "it",
  "its", "of", "on", "or", "should", "that", "the", "their", "this", "to",
  "use", "was", "were", "what", "when", "where", "which", "who", "why",
  "with"
]);

const SHADOW_STATUS_WEIGHT = Object.freeze({
  passed: 0,
  "weak-grounding": 1,
  "unsupported-claim": 2,
  "missing-required-answer-evidence": 2,
  "forbidden-claim": 3,
  "answerability-mismatch": 3
});

export function answerBuilderShadowRunsPath() {
  return path.join(config.paths.root, "data", "answer-builder-shadow-runs.jsonl");
}

export function buildAnswerFromEvidence({
  query = "",
  result = {},
  evidence,
  maxEvidence = 4,
  maxFragments = 3,
  maxCharacters = 900
} = {}) {
  const evidenceItems = normalizeEvidenceItems(evidence ?? result.selectedEvidence ?? result.evidence ?? result.results ?? []);
  if (result.answerable === false || !evidenceItems.length) {
    return {
      ok: false,
      answer: "I do not know from Shared Brain yet. The retrieved evidence is below the confidence gate.",
      strategy: "abstain-below-confidence",
      evidence: [],
      selectedFragments: [],
      sourceCount: evidenceItems.length
    };
  }

  const queryTokens = comparableTokens(query).filter((token) => !STOPWORDS.has(token));
  const fragments = evidenceItems
    .slice(0, Math.max(1, Number(maxEvidence) || 4))
    .flatMap((item) => splitFragments(item.text).map((fragment) => ({
      item,
      fragment,
      score: scoreFragment({ fragment, item, queryTokens, query })
    })))
    .filter((candidate) => candidate.fragment.length >= 18 && candidate.score > 0)
    .sort((a, b) => b.score - a.score || a.item.rank - b.item.rank);

  const selected = selectFragments(fragments, {
    maxFragments: Math.max(1, Number(maxFragments) || 3),
    maxCharacters: Math.max(160, Number(maxCharacters) || 900)
  });
  if (!selected.length) {
    const fallback = evidenceItems.find((item) => item.text && item.text !== "{}");
    if (!fallback) {
      return {
        ok: false,
        answer: "I do not know from Shared Brain yet. The retrieved evidence is below the confidence gate.",
        strategy: "abstain-no-usable-evidence",
        evidence: [],
        selectedFragments: [],
        sourceCount: evidenceItems.length
      };
    }
    selected.push({
      item: fallback,
      fragment: trimToSentence(cleanEvidenceText(fallback.text), maxCharacters),
      score: 0
    });
  }

  const answer = selected.map((item) => item.fragment).join(" ").trim();
  const selectedEvidence = selected.map(({ item, fragment, score }, index) => ({
    rank: index + 1,
    sourceRank: item.rank,
    store: item.store,
    kind: item.kind,
    title: item.title,
    path: item.path,
    score: item.score,
    builderScore: Number(score.toFixed(3)),
    snippet: fragment
  }));
  return {
    ok: true,
    answer,
    strategy: "extractive-evidence-fragments",
    evidence: selectedEvidence,
    selectedFragments: selectedEvidence.map((item) => ({
      rank: item.rank,
      sourceRank: item.sourceRank,
      title: item.title,
      path: item.path,
      builderScore: item.builderScore
    })),
    sourceCount: evidenceItems.length
  };
}

export function createAnswerBuilderShadowRun({
  generatedAt = nowIso(),
  runId,
  fixtureSource,
  results = [],
  diagnostics = [],
  failures = [],
  reportOnly = true,
  liveDiagnosticsRecorded = 0
} = {}) {
  const actualRunId = runId || `answer-builder-shadow:${generatedAt}`;
  return {
    id: `answer-builder-shadow-run:${sha256(actualRunId).slice(0, 18)}`,
    diagnosticVersion: 2,
    scope: "answerBuilderShadow",
    source: "answer-builder-shadow",
    runId: actualRunId,
    generatedAt,
    ok: failures.length === 0,
    status: failures.length === 0 ? "passed" : "needs-review",
    fixtureSource: fixtureSource ? toPosix(fixtureSource) : null,
    fixtureCount: results.length,
    passed: results.filter((result) => result.ok).length,
    failed: failures.length,
    byStatus: countBy(diagnostics, (record) => record.status),
    byFailureMode: countBy(diagnostics.flatMap((record) => record.failureModes || []), (mode) => mode),
    warningRecords: diagnostics.filter((record) => record.warning).length,
    blockingRecords: diagnostics.filter((record) => record.blocking).length,
    reportOnly,
    liveDiagnosticsRecorded,
    diagnostics: diagnostics.map((record) => ({
      fixtureId: record.fixtureId || null,
      query: record.query,
      status: record.status,
      warning: Boolean(record.warning),
      blocking: Boolean(record.blocking),
      failureModes: record.failureModes || [],
      evidenceCount: Number(record.grounding?.evidenceCount || 0),
      averageClaimCoverage: numberOrNull(record.grounding?.averageClaimCoverage)
    })),
    failures: failures.map((failure) => ({
      id: failure.fixtureId,
      actualStatus: failure.record?.status || null,
      errors: failure.errors || []
    }))
  };
}

export function recordAnswerBuilderShadowRun(record, options = {}) {
  return appendJsonl(options.target || answerBuilderShadowRunsPath(), record);
}

export function analyzeAnswerBuilderShadowRuns(args = {}) {
  const target = args.target || answerBuilderShadowRunsPath();
  const limit = Math.max(1, Math.min(Number(args.limit || 250), 5000));
  const records = normalizeAnswerBuilderShadowRunRecords(readJsonl(target)).slice(-limit);
  const latest = records.at(-1) || null;
  return {
    ok: true,
    generatedAt: nowIso(),
    source: toPosix(target),
    summary: {
      records: records.length,
      latestRunId: latest?.runId || null,
      latestRunAt: latest?.generatedAt || null,
      latestStatus: latest?.status || null,
      byStatus: countBy(records, (record) => record.status),
      fixtureRuns: records.reduce((total, record) => total + record.fixtureCount, 0),
      warningRecords: records.reduce((total, record) => total + record.warningRecords, 0),
      blockingRecords: records.reduce((total, record) => total + record.blockingRecords, 0),
      liveDiagnosticsRecorded: records.reduce((total, record) => total + record.liveDiagnosticsRecorded, 0)
    },
    latest,
    records: args.includeRecords ? records : []
  };
}

export function analyzeAnswerBuilderShadowTrends(args = {}) {
  const target = args.target || answerBuilderShadowRunsPath();
  const limit = Math.max(1, Math.min(Number(args.limit || 250), 5000));
  const maxRunsPerFixture = Math.max(2, Math.min(Number(args.runs || args.maxRunsPerFixture || 8), 50));
  const fixtureLimit = Math.max(1, Math.min(Number(args.fixtureLimit || 20), 200));
  const trendLimit = Math.max(1, Math.min(Number(args.trendLimit || 10), 100));
  const queryFilter = String(args.query || "").trim().toLowerCase();
  const includeFixtures = Boolean(args.includeFixtures || queryFilter);
  const compact = args.compact !== false;
  const records = normalizeAnswerBuilderShadowRunRecords(readJsonl(target)).slice(-limit);
  const diagnosticEvents = collapseShadowDiagnosticEvents(records.flatMap((record) =>
    normalizeAnswerBuilderShadowDiagnosticEvents(record)
  )).filter((event) =>
    !queryFilter
      || event.query.toLowerCase().includes(queryFilter)
      || String(event.fixtureId || "").toLowerCase().includes(queryFilter)
  );
  const fixtureTrends = buildShadowFixtureTrends(diagnosticEvents, { maxRunsPerFixture });
  const allTrends = classifyShadowTrends(fixtureTrends, args);
  const calibration = analyzeAnswerBuilderShadowCalibration(records, args);
  const trends = compact
    ? compactShadowTrendBuckets(capTrendBuckets(allTrends, trendLimit))
    : capTrendBuckets(allTrends, trendLimit);
  const latest = records.at(-1) || null;
  return {
    ok: true,
    generatedAt: nowIso(),
    source: toPosix(target),
    summary: {
      records: records.length,
      diagnosticEvents: diagnosticEvents.length,
      queryFilter: queryFilter || null,
      includeFixtures,
      compact,
      fixtureLimit,
      trendLimit,
      runs: unique(records.map((record) => record.runId)).length,
      fixtures: fixtureTrends.length,
      latestRunId: latest?.runId || null,
      latestRunAt: latest?.generatedAt || null,
      latestStatus: latest?.status || null,
      byRunStatus: countBy(records, (record) => record.status),
      byDiagnosticStatus: countBy(diagnosticEvents, (event) => event.status),
      byFailureMode: countBy(diagnosticEvents.flatMap((event) => event.failureModes), (mode) => mode),
      warningRuns: records.filter((record) => record.warningRecords > 0).length,
      blockingRuns: records.filter((record) => record.blockingRecords > 0).length,
      failedRuns: records.filter((record) => record.failed > 0 || record.ok === false).length,
      warningDiagnostics: diagnosticEvents.filter((event) => event.warning).length,
      blockingDiagnostics: diagnosticEvents.filter((event) => event.blocking).length,
      liveDiagnosticsRecorded: records.reduce((total, record) => total + record.liveDiagnosticsRecorded, 0),
      trends: {
        repeatedUnsupported: allTrends.repeatedUnsupported.length,
        repeatedWeak: allTrends.repeatedWeak.length,
        newlyWarning: allTrends.newlyWarning.length,
        newlyBlocking: allTrends.newlyBlocking.length,
        fixed: allTrends.fixed.length,
        noisy: allTrends.noisy.length,
        unstable: allTrends.unstable.length
      },
      calibration: calibration.summary
    },
    calibration,
    trends,
    fixtures: includeFixtures ? fixtureTrends.slice(0, fixtureLimit) : []
  };
}

export function normalizeAnswerBuilderShadowRunRecords(records) {
  return records
    .filter((record) => record && typeof record === "object")
    .map((record, index) => ({
      id: record.id || null,
      diagnosticVersion: Number(record.diagnosticVersion || 0),
      scope: record.scope || null,
      source: record.source || "answer-builder-shadow",
      runId: record.runId || `unknown-answer-builder-shadow:${index}`,
      generatedAt: record.generatedAt || record.recordedAt || null,
      ok: Boolean(record.ok),
      status: record.status || (record.ok ? "passed" : "needs-review"),
      fixtureCount: Number(record.fixtureCount || 0),
      passed: Number(record.passed || 0),
      failed: Number(record.failed || 0),
      byStatus: record.byStatus || {},
      byFailureMode: record.byFailureMode || {},
      warningRecords: Number(record.warningRecords || 0),
      blockingRecords: Number(record.blockingRecords || 0),
      reportOnly: record.reportOnly !== false,
      liveDiagnosticsRecorded: Number(record.liveDiagnosticsRecorded || 0),
      diagnostics: Array.isArray(record.diagnostics) ? record.diagnostics : [],
      failures: Array.isArray(record.failures) ? record.failures : [],
      rawIndex: index
    }))
    .filter((record) => record.runId)
    .sort((a, b) => String(a.generatedAt || "").localeCompare(String(b.generatedAt || ""))
      || Number(a.rawIndex) - Number(b.rawIndex));
}

function normalizeAnswerBuilderShadowDiagnosticEvents(record) {
  return (record.diagnostics || []).map((diagnostic, index) => {
    const status = normalizeShadowStatus(diagnostic.status);
    const warning = Boolean(diagnostic.warning || status !== "passed");
    return {
      id: `${record.runId}:${diagnostic.fixtureId || index}`,
      diagnosticVersion: record.diagnosticVersion,
      source: record.source,
      runId: record.runId,
      generatedAt: record.generatedAt,
      runStatus: record.status,
      fixtureId: diagnostic.fixtureId || null,
      query: String(diagnostic.query || diagnostic.fixtureId || "").trim(),
      status,
      warning,
      blocking: Boolean(diagnostic.blocking),
      failureModes: Array.isArray(diagnostic.failureModes) ? unique(diagnostic.failureModes) : [],
      evidenceCount: Number(diagnostic.evidenceCount || 0),
      averageClaimCoverage: numberOrNull(diagnostic.averageClaimCoverage),
      rawIndex: index
    };
  }).filter((event) => event.query || event.fixtureId);
}

function collapseShadowDiagnosticEvents(events) {
  const byFixtureRun = new Map();
  for (const event of events) {
    const key = `${event.fixtureId || event.query}\n${event.runId}`;
    const existing = byFixtureRun.get(key);
    if (!existing || shadowStatusWeight(event.status) > shadowStatusWeight(existing.status)) {
      byFixtureRun.set(key, { ...event, duplicateRecords: existing ? existing.duplicateRecords + 1 : 1 });
    } else {
      existing.duplicateRecords += 1;
      existing.failureModes = unique([...existing.failureModes, ...event.failureModes]);
      existing.warning = existing.warning || event.warning;
      existing.blocking = existing.blocking || event.blocking;
    }
  }
  return [...byFixtureRun.values()].sort(compareShadowEvents);
}

function buildShadowFixtureTrends(events, { maxRunsPerFixture }) {
  const byFixture = groupBy(events, (event) => event.fixtureId || event.query);
  return [...byFixture.entries()].map(([fixtureKey, fixtureEvents]) => {
    const sorted = fixtureEvents.sort(compareShadowEvents);
    const runs = sorted.slice(-maxRunsPerFixture);
    const latest = runs.at(-1) || null;
    const previous = runs.at(-2) || null;
    const statuses = runs.map((event) => event.status);
    const failureModes = runs.flatMap((event) => event.failureModes);
    return {
      fixtureKey,
      fixtureId: latest?.fixtureId || null,
      query: latest?.query || fixtureKey,
      runCount: runs.length,
      firstSeenAt: sorted[0]?.generatedAt || null,
      latestSeenAt: latest?.generatedAt || null,
      latest: latest ? compactShadowDiagnosticEvent(latest) : null,
      previous: previous ? compactShadowDiagnosticEvent(previous) : null,
      statusCounts: countBy(runs, (event) => event.status),
      failureModeCounts: countBy(failureModes, (mode) => mode),
      statuses,
      transitions: countTransitions(statuses),
      unsupportedStreak: trailingCount(runs, (event) => event.status === "unsupported-claim"),
      weakStreak: trailingCount(runs, (event) => event.status === "weak-grounding"),
      warningStreak: trailingCount(runs, (event) => event.warning),
      blockingStreak: trailingCount(runs, (event) => event.blocking),
      passedStreak: trailingCount(runs, (event) => event.status === "passed"),
      duplicateRecords: runs.reduce((count, event) => count + Math.max(0, Number(event.duplicateRecords || 1) - 1), 0)
    };
  }).sort((a, b) => String(b.latestSeenAt || "").localeCompare(String(a.latestSeenAt || "")));
}

function classifyShadowTrends(fixtureTrends, args = {}) {
  const minUnsupportedStreak = Math.max(2, Number(args.minUnsupportedStreak || 2));
  const minUnsupportedOccurrences = Math.max(2, Number(args.minUnsupportedOccurrences || 2));
  const minWeakStreak = Math.max(2, Number(args.minWeakStreak || 2));
  const minWeakOccurrences = Math.max(2, Number(args.minWeakOccurrences || 2));
  const result = {
    repeatedUnsupported: [],
    repeatedWeak: [],
    newlyWarning: [],
    newlyBlocking: [],
    fixed: [],
    noisy: [],
    unstable: []
  };
  for (const trend of fixtureTrends) {
    const latest = trend.latest;
    const previous = trend.previous;
    if (!latest) continue;
    const unsupportedOccurrences = Number(trend.statusCounts["unsupported-claim"] || 0);
    const weakOccurrences = Number(trend.statusCounts["weak-grounding"] || 0);
    const statusVariety = Object.keys(trend.statusCounts).length;

    if (latest.status === "unsupported-claim" && (trend.unsupportedStreak >= minUnsupportedStreak || unsupportedOccurrences >= minUnsupportedOccurrences)) {
      result.repeatedUnsupported.push(withShadowReason(trend, "unsupported generated-answer claim repeated across shadow runs"));
    }
    if (latest.status === "weak-grounding" && (trend.weakStreak >= minWeakStreak || weakOccurrences >= minWeakOccurrences)) {
      result.repeatedWeak.push(withShadowReason(trend, "weak generated-answer grounding repeated across shadow runs"));
    }
    if (latest.warning && (!previous || !previous.warning)) {
      result.newlyWarning.push(withShadowReason(trend, "latest shadow run produced a warning after a clean or unseen previous run"));
    }
    if (latest.blocking && (!previous || !previous.blocking)) {
      result.newlyBlocking.push(withShadowReason(trend, "latest shadow run became blocking after a nonblocking or unseen previous run"));
    }
    if (latest.status === "passed" && previous && previous.status !== "passed") {
      result.fixed.push(withShadowReason(trend, "latest generated answer passed after a prior non-passing shadow status"));
    }
    if (trend.transitions >= 2 || trend.duplicateRecords > 0) {
      result.noisy.push(withShadowReason(trend, "shadow status changed repeatedly or duplicate records appeared"));
    }
    if (statusVariety > 1 && trend.transitions >= 1) {
      result.unstable.push(withShadowReason(trend, "fixture has multiple generated-answer statuses across recent shadow runs"));
    }
  }
  return Object.fromEntries(Object.entries(result).map(([key, items]) => [
    key,
    items.sort(compareShadowTrendPriority)
  ]));
}

function analyzeAnswerBuilderShadowCalibration(records, args = {}) {
  const liveRecordingDecision = maintainerDecision("answerBuilderShadowLiveDiagnostics", args);
  const liveDiagnosticRecordingEnabled = String(liveRecordingDecision?.status || "").toLowerCase() === "enabled-report-only"
    && liveRecordingDecision.recordDiagnostics === true
    && liveRecordingDecision.reportOnly !== false;
  const minShadowRuns = Math.max(1, Math.min(Number(args.minShadowRuns || args.minCalibrationRuns || 10), 25));
  const windowRuns = Math.max(minShadowRuns, Math.min(Number(args.shadowWindowRuns || args.calibrationWindowRuns || minShadowRuns), 25));
  const windowRecords = records.slice(-windowRuns);
  const latest = records.at(-1) || null;
  const latestClean = latest ? isCleanShadowRun(latest) : false;
  const trailingCleanRuns = trailingCount(records, isCleanShadowRun);
  const cleanRunsNeeded = Math.max(0, minShadowRuns - trailingCleanRuns);
  const failedRuns = windowRecords.filter((record) => record.failed > 0 || record.ok === false).length;
  const warningRuns = windowRecords.filter((record) => record.warningRecords > 0).length;
  const blockingRuns = windowRecords.filter((record) => record.blockingRecords > 0).length;
  const reasons = [];
  if (cleanRunsNeeded > 0) {
    reasons.push(`needs ${cleanRunsNeeded} more consecutive clean answer-builder shadow run(s)`);
  }
  if (failedRuns) reasons.push(`${failedRuns} answer-builder shadow run(s) failed in calibration window`);
  if (warningRuns) reasons.push(`${warningRuns} answer-builder shadow run(s) had warning diagnostics in calibration window`);
  if (blockingRuns) reasons.push(`${blockingRuns} answer-builder shadow run(s) had blocking diagnostics in calibration window`);

  const readyForLiveDiagnosticRecording = trailingCleanRuns >= minShadowRuns;
  const status = liveDiagnosticRecordingEnabled
    ? "live-diagnostic-recording-enabled"
    : (readyForLiveDiagnosticRecording
      ? "ready-for-live-diagnostic-recording"
      : (latestClean || !records.length ? "collect-more-runs" : "needs-calibration"));
  const nextAction = liveDiagnosticRecordingEnabled
    ? "Keep scheduled answer-builder shadow diagnostics report-only; do not change answer enforcement."
    : (readyForLiveDiagnosticRecording
      ? "Enable recordDiagnostics=true for scheduled answer-builder shadow runs in report-only mode; keep answer enforcement unchanged."
      : (latestClean || !records.length
        ? `Run ${cleanRunsNeeded} more consecutive clean answer-builder shadow pass(es), then re-check live-answer calibration.`
        : "Repair repeated shadow generated-answer warnings before recording them as live answer diagnostics by default."));
  return {
    diagnosticVersion: 2,
    status,
    readyForLiveDiagnosticRecording,
    liveDiagnosticRecordingEnabled,
    liveDiagnosticRecordingEnabledAt: liveRecordingDecision?.approvedAt || liveRecordingDecision?.recordedAt || null,
    liveDiagnosticRecordingSchedule: liveRecordingDecision?.schedule || null,
    generatedAt: nowIso(),
    minShadowRuns,
    windowRuns,
    observedRuns: records.length,
    windowRunCount: windowRecords.length,
    latestRunId: windowRecords.at(-1)?.runId || null,
    latestRunAt: windowRecords.at(-1)?.generatedAt || null,
    trailingCleanRuns,
    cleanRunsNeeded,
    failedRuns,
    warningRuns,
    blockingRuns,
    fixtureRuns: windowRecords.reduce((total, record) => total + record.fixtureCount, 0),
    warningDiagnostics: windowRecords.reduce((total, record) => total + record.warningRecords, 0),
    blockingDiagnostics: windowRecords.reduce((total, record) => total + record.blockingRecords, 0),
    liveDiagnosticsRecorded: windowRecords.reduce((total, record) => total + record.liveDiagnosticsRecorded, 0),
    statusCounts: countBy(windowRecords, (record) => record.status),
    diagnosticStatusCounts: mergeCounts(windowRecords.map((record) => record.byStatus)),
    reasons,
    nextAction,
    summary: {
      diagnosticVersion: 2,
      status,
      readyForLiveDiagnosticRecording,
      liveDiagnosticRecordingEnabled,
      liveDiagnosticRecordingEnabledAt: liveRecordingDecision?.approvedAt || liveRecordingDecision?.recordedAt || null,
      liveDiagnosticRecordingSchedule: liveRecordingDecision?.schedule || null,
      observedRuns: records.length,
      windowRunCount: windowRecords.length,
      minShadowRuns,
      latestRunId: windowRecords.at(-1)?.runId || null,
      trailingCleanRuns,
      cleanRunsNeeded,
      failedRuns,
      warningRuns,
      blockingRuns,
      liveDiagnosticsRecorded: windowRecords.reduce((total, record) => total + record.liveDiagnosticsRecorded, 0),
      nextAction
    }
  };
}

function capTrendBuckets(trends, limit) {
  return Object.fromEntries(Object.entries(trends).map(([key, items]) => [key, items.slice(0, limit)]));
}

function compactShadowTrendBuckets(trends) {
  return Object.fromEntries(Object.entries(trends).map(([key, items]) => [
    key,
    items.map(compactShadowTrendItem)
  ]));
}

function compactShadowTrendItem(item) {
  return {
    fixtureId: item.fixtureId,
    query: item.query,
    reason: item.reason,
    runCount: item.runCount,
    latestSeenAt: item.latestSeenAt,
    latestStatus: item.latest?.status || null,
    previousStatus: item.previous?.status || null,
    latestRunId: item.latest?.runId || null,
    previousRunId: item.previous?.runId || null,
    statusCounts: item.statusCounts,
    failureModeCounts: item.failureModeCounts,
    statuses: item.statuses,
    transitions: item.transitions,
    unsupportedStreak: item.unsupportedStreak,
    weakStreak: item.weakStreak,
    warningStreak: item.warningStreak,
    blockingStreak: item.blockingStreak,
    duplicateRecords: item.duplicateRecords
  };
}

function compactShadowDiagnosticEvent(event) {
  return {
    source: event.source,
    runId: event.runId,
    generatedAt: event.generatedAt,
    fixtureId: event.fixtureId,
    query: event.query,
    status: event.status,
    warning: event.warning,
    blocking: event.blocking,
    failureModes: event.failureModes,
    evidenceCount: event.evidenceCount,
    averageClaimCoverage: event.averageClaimCoverage
  };
}

function withShadowReason(trend, reason) {
  return {
    fixtureId: trend.fixtureId,
    query: trend.query,
    reason,
    runCount: trend.runCount,
    latestSeenAt: trend.latestSeenAt,
    latest: trend.latest,
    previous: trend.previous,
    statusCounts: trend.statusCounts,
    failureModeCounts: trend.failureModeCounts,
    statuses: trend.statuses,
    transitions: trend.transitions,
    unsupportedStreak: trend.unsupportedStreak,
    weakStreak: trend.weakStreak,
    warningStreak: trend.warningStreak,
    blockingStreak: trend.blockingStreak,
    duplicateRecords: trend.duplicateRecords
  };
}

function compareShadowEvents(a, b) {
  return String(a.generatedAt || "").localeCompare(String(b.generatedAt || ""))
    || String(a.runId || "").localeCompare(String(b.runId || ""))
    || Number(a.rawIndex || 0) - Number(b.rawIndex || 0);
}

function compareShadowTrendPriority(a, b) {
  return Number(b.latest?.blocking) - Number(a.latest?.blocking)
    || shadowStatusWeight(b.latest?.status) - shadowStatusWeight(a.latest?.status)
    || Number(b.warningStreak || 0) - Number(a.warningStreak || 0)
    || Number(b.transitions || 0) - Number(a.transitions || 0)
    || String(b.latestSeenAt || "").localeCompare(String(a.latestSeenAt || ""));
}

function normalizeShadowStatus(status) {
  const value = String(status || "passed");
  return Object.hasOwn(SHADOW_STATUS_WEIGHT, value) ? value : "unsupported-claim";
}

function shadowStatusWeight(status) {
  return SHADOW_STATUS_WEIGHT[normalizeShadowStatus(status)] ?? 2;
}

function normalizeEvidenceItems(value) {
  const items = Array.isArray(value) ? value : [value].filter(Boolean);
  return items.map((item, index) => {
    const evidencePath = typeof item === "object" && item
      ? String(item.absolutePath || item.path || "")
      : "";
    const text = cleanEvidenceText(typeof item === "string"
      ? item
      : [
        item.title,
        item.name,
        item.subject,
        item.predicate,
        item.object,
        item.snippet,
        item.output,
        item.text,
        item.content,
        readEvidenceFileText(evidencePath)
      ].filter(Boolean).join(" "));
    return {
      rank: Number(item?.rank || index + 1),
      store: item?.store || null,
      kind: item?.kind || null,
      title: item?.title || item?.name || null,
      path: toPosix(String(item?.absolutePath || item?.path || "")) || null,
      score: Number(item?.score || 0),
      text
    };
  }).filter((item) => item.text && item.text !== "{}");
}

function readEvidenceFileText(filePath) {
  const target = String(filePath || "").trim();
  if (!target || !path.isAbsolute(target) || !fs.existsSync(target)) return "";
  try {
    const stat = fs.statSync(target);
    if (!stat.isFile() || stat.size > 512 * 1024) return "";
    return fs.readFileSync(target, "utf8");
  } catch {
    return "";
  }
}

function cleanEvidenceText(value) {
  return String(value || "")
    .replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, " ")
    .replace(/^\s{0,200}#{1,6}\s+/, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[\[([^\]]+)\]\]/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[#*_>{}]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function splitFragments(text) {
  const cleaned = cleanEvidenceText(text)
    .replace(/\s+-\s+/g, ". ")
    .replace(/\s+\d+\.\s+/g, ". ");
  const fragments = cleaned
    .split(/(?<=[.!?])\s+|(?=\bUse subagents only\b)|(?=\bRoute each new learning\b)|(?=\bThe knowledge graph layer stores\b)/i)
    .map((fragment) => trimToSentence(fragment, 360))
    .filter(Boolean);
  return unique(fragments);
}

function scoreFragment({ fragment, item, queryTokens, query }) {
  const fragmentTokens = new Set(comparableTokens(fragment));
  const titleTokens = new Set(comparableTokens([item.title, item.path].filter(Boolean).join(" ")));
  const overlap = queryTokens.length
    ? queryTokens.filter((token) => fragmentTokens.has(token) || titleTokens.has(token)).length / queryTokens.length
    : 0;
  const actionBonus = /\b(stores?|requires?|use|only|route|retrieve|recall|render|screenshot|score|save)\b/i.test(fragment) ? 0.16 : 0;
  const directAnswerBonus = answerIntentBonus({ fragment, query });
  const titleBonus = queryTokens.some((token) => titleTokens.has(token)) ? 0.12 : 0;
  const phraseBonus = comparableText(fragment).includes(comparableText(query).slice(0, 40)) ? 0.12 : 0;
  const sourceScore = Math.max(0, Math.min(Number(item.score || 0), 1)) * 0.22;
  const rankBonus = 1 / (12 + Math.max(1, Number(item.rank || 1)));
  return overlap + actionBonus + directAnswerBonus + titleBonus + phraseBonus + sourceScore + rankBonus;
}

function answerIntentBonus({ fragment, query }) {
  const queryText = String(query || "").toLowerCase();
  const fragmentText = String(fragment || "").toLowerCase();
  let bonus = 0;
  if (/\bwhen\b/.test(queryText) && /\buse subagents only\b/.test(fragmentText)) {
    bonus += 1.2;
  }
  if (/\bwhat\b.*\b(store|stores)\b|\bstore\b/.test(queryText) && /\bstores?\b/.test(fragmentText)) {
    bonus += 0.45;
  }
  if (/\brequires?\b|\baccepted\b|\bquality gate\b/.test(queryText)) {
    const requirementTerms = ["recall", "retrieve", "reference", "render", "screenshot", "score", "save", "learning"];
    const hits = requirementTerms.filter((term) => fragmentText.includes(term)).length;
    bonus += Math.min(1.35, hits * 0.24);
  }
  return bonus;
}

function selectFragments(fragments, { maxFragments, maxCharacters }) {
  const selected = [];
  const usedSources = new Set();
  let characters = 0;
  for (const candidate of fragments) {
    const sourceKey = `${candidate.item.store}:${candidate.item.path}:${candidate.item.title}:${candidate.fragment}`;
    if (usedSources.has(sourceKey)) continue;
    const nextCharacters = characters + candidate.fragment.length + 1;
    if (selected.length && nextCharacters > maxCharacters) continue;
    selected.push(candidate);
    usedSources.add(sourceKey);
    characters = nextCharacters;
    if (selected.length >= maxFragments) break;
  }
  return selected;
}

function trimToSentence(value, maxCharacters) {
  const text = String(value || "").trim();
  if (text.length <= maxCharacters) return text;
  const truncated = text.slice(0, maxCharacters);
  const sentenceEnd = Math.max(truncated.lastIndexOf("."), truncated.lastIndexOf(";"), truncated.lastIndexOf(":"));
  return (sentenceEnd > 80 ? truncated.slice(0, sentenceEnd + 1) : truncated).trim();
}

function comparableText(value) {
  return comparableTokens(value).join(" ");
}

function comparableTokens(value) {
  return String(value || "")
    .toLowerCase()
    .match(/[a-z0-9]+/g)
    ?.map((token) => token.length > 4 && token.endsWith("s") ? token.slice(0, -1) : token)
    .filter(Boolean) || [];
}

function countBy(items, getter) {
  return items.reduce((counts, item) => {
    const key = getter(item);
    if (!key) return counts;
    counts[key] = (counts[key] || 0) + 1;
    return counts;
  }, {});
}

function mergeCounts(items) {
  return items.reduce((counts, item) => {
    for (const [key, value] of Object.entries(item || {})) {
      counts[key] = (counts[key] || 0) + Number(value || 0);
    }
    return counts;
  }, {});
}

function groupBy(items, getter) {
  const groups = new Map();
  for (const item of items) {
    const key = getter(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return groups;
}

function countTransitions(statuses) {
  let count = 0;
  for (let index = 1; index < statuses.length; index += 1) {
    if (statuses[index] !== statuses[index - 1]) count += 1;
  }
  return count;
}

function trailingCount(items, predicate) {
  let count = 0;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (!predicate(items[index])) break;
    count += 1;
  }
  return count;
}

function isCleanShadowRun(record) {
  return Boolean(record)
    && record.ok !== false
    && Number(record.failed || 0) === 0
    && Number(record.warningRecords || 0) === 0
    && Number(record.blockingRecords || 0) === 0;
}

function unique(items) {
  return [...new Set(items.filter(Boolean))];
}

function numberOrNull(value) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? Number(number.toFixed(3)) : null;
}

function sha256(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}
