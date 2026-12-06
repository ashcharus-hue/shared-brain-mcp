import { readJsonl } from "./evidence-ledger.mjs";
import { nowIso, toPosix } from "./core.mjs";
import {
  ANSWER_DIAGNOSTIC_LIMITED_ENFORCEMENT_STATUSES,
  ANSWER_DIAGNOSTIC_WARNING_ONLY_STATUSES,
  answerDiagnosticGoldenRunsPath,
  answerDiagnosticsPath,
  compactAnswerDiagnostic,
  normalizeAnswerDiagnosticRecords
} from "./answer-diagnostics.mjs";
import {
  ANSWER_DIAGNOSTIC_SOURCE_GROUPS,
  answerDiagnosticSourceGroup
} from "./answer-diagnostics-v2.mjs";

const STATUS_WEIGHT = Object.freeze({
  passed: 0,
  "weak-grounding": 1,
  "unsupported-claim": 2,
  "missing-required-answer-evidence": 2,
  "forbidden-claim": 3,
  "answerability-mismatch": 3
});

export function analyzeAnswerDiagnosticTrends(args = {}) {
  const target = args.target || answerDiagnosticsPath();
  const goldenTarget = args.goldenTarget || answerDiagnosticGoldenRunsPath();
  const limit = Math.max(1, Math.min(Number(args.limit || 250), 5000));
  const goldenLimit = Math.max(1, Math.min(Number(args.goldenLimit || 250), 5000));
  const maxRunsPerQuery = Math.max(2, Math.min(Number(args.runs || args.maxRunsPerQuery || 8), 50));
  const queryLimit = Math.max(1, Math.min(Number(args.queryLimit || 20), 200));
  const trendLimit = Math.max(1, Math.min(Number(args.trendLimit || 10), 100));
  const queryFilter = String(args.query || "").trim().toLowerCase();
  const includeQueries = Boolean(args.includeQueries || queryFilter);
  const includeGoldenDiagnostics = Boolean(args.includeGoldenDiagnostics || args.includeGolden);
  const includeExpectedControls = Boolean(args.includeExpectedControls || args.includeControls);
  const compact = args.compact !== false;
  const records = normalizeAnswerDiagnosticRecords(readJsonl(target))
    .filter((record) => includeGoldenDiagnostics || record.source !== "answer-diagnostics-golden")
    .filter((record) => includeExpectedControls || !record.expectedControl)
    .filter((record) => !queryFilter || record.query.toLowerCase().includes(queryFilter))
    .slice(-limit);
  const answerRuns = collapseAnswerRuns(records);
  const queryTrends = buildQueryTrends(answerRuns, { maxRunsPerQuery });
  const allTrends = classifyTrends(queryTrends, args);
  const sourceReports = buildSourceReports(records, args, {
    maxRunsPerQuery,
    trendLimit,
    compact,
    includeGoldenDiagnostics
  });
  const goldenRuns = normalizeAnswerGoldenRunRecords(readJsonl(goldenTarget)).slice(-goldenLimit);
  const calibration = analyzeV2Calibration(goldenRuns, args);
  const trends = compact
    ? compactTrendBuckets(capTrendBuckets(allTrends, trendLimit))
    : capTrendBuckets(allTrends, trendLimit);
  return {
    ok: true,
    generatedAt: nowIso(),
    source: toPosix(target),
    goldenSource: toPosix(goldenTarget),
    summary: {
      records: records.length,
      queryFilter: queryFilter || null,
      includeQueries,
      includeGoldenDiagnostics,
      includeExpectedControls,
      compact,
      queryLimit,
      trendLimit,
      goldenLimit,
      answerRuns: answerRuns.length,
      queries: queryTrends.length,
      runs: unique(answerRuns.map((record) => record.runId)).length,
      latestRunId: latestBy(answerRuns, (record) => record.generatedAt)?.runId || null,
      latestRunAt: latestBy(answerRuns, (record) => record.generatedAt)?.generatedAt || null,
      bySource: countBy(records, (record) => answerDiagnosticSourceGroup(record)),
      byRawSource: countBy(records, (record) => record.source),
      byStatus: countBy(answerRuns, (record) => record.status),
      byFailureMode: countBy(answerRuns.flatMap((record) => record.failureModes), (mode) => mode),
      blockingAnswerRuns: answerRuns.filter((record) => record.blocking).length,
      warningAnswerRuns: answerRuns.filter((record) => record.warning).length,
      sourceReports: Object.fromEntries(Object.entries(sourceReports).map(([key, report]) => [key, report.summary])),
      trends: {
        repeatedUnsupported: allTrends.repeatedUnsupported.length,
        repeatedWeak: allTrends.repeatedWeak.length,
        newlyWarning: allTrends.newlyWarning.length,
        newlyBlocking: allTrends.newlyBlocking.length,
        fixed: allTrends.fixed.length,
        noisy: allTrends.noisy.length,
        unstable: allTrends.unstable.length,
        enforcementCandidates: allTrends.enforcementCandidates.length
      },
      calibration: calibration.summary
    },
    calibration,
    trends,
    sourceReports,
    queries: includeQueries ? queryTrends.slice(0, queryLimit) : []
  };
}

export function normalizeAnswerGoldenRunRecords(records) {
  return records
    .filter((record) => record && typeof record === "object")
    .map((record, index) => ({
      id: record.id || null,
      diagnosticVersion: Number(record.diagnosticVersion || 0),
      scope: record.scope || null,
      source: record.source || "answer-diagnostics-golden",
      runId: record.runId || `unknown-golden-run:${index}`,
      generatedAt: record.generatedAt || record.recordedAt || null,
      ok: Boolean(record.ok),
      status: record.status || (record.ok ? "passed" : "failed"),
      fixtureCount: Number(record.fixtureCount ?? record.summary?.fixtures ?? 0),
      passed: Number(record.passed ?? record.summary?.passed ?? 0),
      failed: Number(record.failed ?? record.summary?.failed ?? 0),
      byKind: record.byKind || record.summary?.byKind || {},
      byExpectedStatus: record.byExpectedStatus || record.summary?.byExpectedStatus || {},
      byActualStatus: record.byActualStatus || record.summary?.byStatus || {},
      warningRecords: Number(record.warningRecords ?? record.summary?.warningRecords ?? 0),
      blockingRecords: Number(record.blockingRecords ?? record.summary?.blockingRecords ?? 0),
      reportOnly: record.reportOnly !== false,
      liveDiagnosticsRecorded: Number(record.liveDiagnosticsRecorded ?? record.summary?.recorded ?? 0),
      failures: Array.isArray(record.failures) ? record.failures : [],
      rawIndex: index
    }))
    .filter((record) => record.runId)
    .sort(compareRecords);
}

function collapseAnswerRuns(records) {
  const byQueryRun = new Map();
  for (const record of records) {
    const key = `${record.source}\n${record.query}\n${record.runId}`;
    const existing = byQueryRun.get(key);
    if (!existing || statusWeight(record.status) > statusWeight(existing.status)) {
      byQueryRun.set(key, { ...record, duplicateRecords: existing ? existing.duplicateRecords + 1 : 1 });
    } else {
      existing.duplicateRecords += 1;
      existing.failureModes = unique([...existing.failureModes, ...record.failureModes]);
    }
  }
  return [...byQueryRun.values()].sort(compareRecords);
}

function buildSourceReports(records, args = {}, {
  maxRunsPerQuery,
  trendLimit,
  compact,
  includeGoldenDiagnostics
}) {
  const groups = groupBy(records, (record) => answerDiagnosticSourceGroup(record));
  const sourceKeys = unique([
    ...(includeGoldenDiagnostics ? ["answer-diagnostics-golden"] : []),
    ...ANSWER_DIAGNOSTIC_SOURCE_GROUPS,
    ...groups.keys()
  ]);
  return Object.fromEntries(sourceKeys.map((sourceGroup) => {
    const groupRecords = groups.get(sourceGroup) || [];
    const answerRuns = collapseAnswerRuns(groupRecords);
    const queryTrends = buildQueryTrends(answerRuns, { maxRunsPerQuery });
    const allTrends = classifyTrends(queryTrends, args);
    const latest = latestBy(answerRuns, (record) => record.generatedAt);
    const trends = compact
      ? compactTrendBuckets(capTrendBuckets(allTrends, trendLimit))
      : capTrendBuckets(allTrends, trendLimit);
    return [sourceGroup, {
      sourceGroup,
      sources: countBy(groupRecords, (record) => record.source),
      summary: {
        sourceGroup,
        records: groupRecords.length,
        answerRuns: answerRuns.length,
        queries: queryTrends.length,
        runs: unique(answerRuns.map((record) => record.runId)).length,
        latestRunId: latest?.runId || null,
        latestRunAt: latest?.generatedAt || null,
        byStatus: countBy(answerRuns, (record) => record.status),
        byFailureMode: countBy(answerRuns.flatMap((record) => record.failureModes), (mode) => mode),
        warningAnswerRuns: answerRuns.filter((record) => record.warning).length,
        blockingAnswerRuns: answerRuns.filter((record) => record.blocking).length,
        trends: {
          repeatedUnsupported: allTrends.repeatedUnsupported.length,
          repeatedWeak: allTrends.repeatedWeak.length,
          newlyWarning: allTrends.newlyWarning.length,
          newlyBlocking: allTrends.newlyBlocking.length,
          fixed: allTrends.fixed.length,
          noisy: allTrends.noisy.length,
          unstable: allTrends.unstable.length,
          enforcementCandidates: allTrends.enforcementCandidates.length
        }
      },
      trends
    }];
  }));
}

function buildQueryTrends(records, { maxRunsPerQuery }) {
  const byQuery = groupBy(records, (record) => record.query);
  return [...byQuery.entries()].map(([query, queryRecords]) => {
    const sorted = queryRecords.sort(compareRecords);
    const runs = sorted.slice(-maxRunsPerQuery);
    const latest = runs.at(-1) || null;
    const previous = runs.at(-2) || null;
    const statuses = runs.map((record) => record.status);
    const failureModes = runs.flatMap((record) => record.failureModes);
    const unsupportedStreak = trailingCount(runs, (record) => record.status === "unsupported-claim");
    const weakStreak = trailingCount(runs, (record) => record.status === "weak-grounding");
    const warningStreak = trailingCount(runs, (record) => record.warning);
    const blockingStreak = trailingCount(runs, (record) => record.blocking);
    const passedStreak = trailingCount(runs, (record) => record.status === "passed");
    return {
      query,
      runCount: runs.length,
      firstSeenAt: sorted[0]?.generatedAt || null,
      latestSeenAt: latest?.generatedAt || null,
      latest: latest ? compactAnswerDiagnostic(latest) : null,
      previous: previous ? compactAnswerDiagnostic(previous) : null,
      statusCounts: countBy(runs, (record) => record.status),
      failureModeCounts: countBy(failureModes, (mode) => mode),
      statuses,
      transitions: countTransitions(statuses),
      unsupportedStreak,
      weakStreak,
      warningStreak,
      blockingStreak,
      passedStreak,
      duplicateRecords: runs.reduce((count, record) => count + Math.max(0, Number(record.duplicateRecords || 1) - 1), 0)
    };
  }).sort((a, b) => String(b.latestSeenAt || "").localeCompare(String(a.latestSeenAt || "")));
}

function classifyTrends(queryTrends, args = {}) {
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
    unstable: [],
    enforcementCandidates: []
  };
  for (const trend of queryTrends) {
    const latest = trend.latest;
    const previous = trend.previous;
    if (!latest) continue;
    const unsupportedOccurrences = Number(trend.statusCounts["unsupported-claim"] || 0);
    const weakOccurrences = Number(trend.statusCounts["weak-grounding"] || 0);
    const statusVariety = Object.keys(trend.statusCounts).length;

    if (latest.status === "unsupported-claim" && (trend.unsupportedStreak >= minUnsupportedStreak || unsupportedOccurrences >= minUnsupportedOccurrences)) {
      result.repeatedUnsupported.push(withReason(trend, "unsupported claim repeated across runs"));
    }
    if (latest.status === "weak-grounding" && (trend.weakStreak >= minWeakStreak || weakOccurrences >= minWeakOccurrences)) {
      result.repeatedWeak.push(withReason(trend, "weak answer grounding repeated across runs"));
    }
    if (latest.warning && (!previous || !previous.warning)) {
      result.newlyWarning.push(withReason(trend, "latest run produced a warning after a clean or unseen previous run"));
    }
    if (latest.blocking && (!previous || !previous.blocking)) {
      result.newlyBlocking.push(withReason(trend, "latest run became blocking after a nonblocking or unseen previous run"));
    }
    if (latest.status === "passed" && previous && previous.status !== "passed") {
      result.fixed.push(withReason(trend, "latest run passed after a prior non-passing status"));
    }
    if (trend.transitions >= 2 || trend.duplicateRecords > 0) {
      result.noisy.push(withReason(trend, "status changed repeatedly or duplicate records appeared"));
    }
    if (statusVariety > 1 && trend.transitions >= 1) {
      result.unstable.push(withReason(trend, "query has multiple answer statuses across recent runs"));
    }
    if (ANSWER_DIAGNOSTIC_LIMITED_ENFORCEMENT_STATUSES.includes(latest.status)) {
      result.enforcementCandidates.push(withReason(trend, `${latest.status} is eligible for limited enforcement after calibration`));
    }
  }
  return Object.fromEntries(Object.entries(result).map(([key, items]) => [
    key,
    items.sort(compareTrendPriority)
  ]));
}

function analyzeV2Calibration(goldenRuns, args = {}) {
  const minCalibrationRuns = Math.max(1, Math.min(Number(args.minCalibrationRuns || args.minStableRuns || 15), 25));
  const windowRuns = Math.max(minCalibrationRuns, Math.min(Number(args.calibrationWindowRuns || args.stabilityWindowRuns || minCalibrationRuns), 25));
  const v2Runs = goldenRuns.filter((record) =>
    record.source === "answer-diagnostics-golden" && record.diagnosticVersion === 2
  );
  const runGroups = [...groupBy(v2Runs, (record) => record.runId).entries()]
    .map(([runId, records]) => {
      const latest = latestBy(records, (record) => record.generatedAt) || records.at(-1);
      const failed = records.reduce((count, record) => count + Number(record.failed || 0), 0);
      return {
        runId,
        latestSeenAt: latest?.generatedAt || null,
        ok: failed === 0 && records.every((record) => record.ok),
        failed,
        records
      };
    })
    .sort((a, b) => String(a.latestSeenAt || "").localeCompare(String(b.latestSeenAt || "")));
  const windowRunGroups = runGroups.slice(-windowRuns);
  const windowRecords = windowRunGroups.flatMap((run) => run.records);
  const failedRuns = windowRunGroups.filter((run) => !run.ok).length;
  const failedFixtures = windowRecords.reduce((count, record) => count + Number(record.failed || 0), 0);
  const liveDiagnosticsRecorded = windowRecords.reduce((count, record) => count + Number(record.liveDiagnosticsRecorded || 0), 0);
  const reasons = [];
  if (windowRunGroups.length < minCalibrationRuns) {
    reasons.push(`needs ${minCalibrationRuns - windowRunGroups.length} more clean v2 golden run(s)`);
  }
  if (failedRuns) {
    reasons.push(`${failedRuns} v2 golden run(s) failed in calibration window`);
  }
  if (failedFixtures) {
    reasons.push(`${failedFixtures} v2 fixture mismatch(es) in calibration window`);
  }
  const readyForLimitedEnforcement = reasons.length === 0;
  const status = readyForLimitedEnforcement
    ? "ready-for-limited-enforcement"
    : (windowRunGroups.length < minCalibrationRuns ? "collect-more-runs" : "needs-calibration");
  const nextAction = readyForLimitedEnforcement
    ? "Promote only forbidden-claim and answerability-mismatch toward enforcement; keep unsupported-claim, missing-required-answer-evidence, and weak-grounding warning-only."
    : (windowRunGroups.length < minCalibrationRuns
      ? `Run ${minCalibrationRuns - windowRunGroups.length} more v2 answer diagnostic golden pass(es), then re-check calibration.`
      : "Repair v2 fixture mismatches before promoting any answer status to enforcement.");
  return {
    diagnosticVersion: 2,
    status,
    readyForLimitedEnforcement,
    generatedAt: nowIso(),
    minCalibrationRuns,
    windowRuns,
    observedGoldenRuns: runGroups.length,
    windowRunCount: windowRunGroups.length,
    latestRunId: windowRunGroups.at(-1)?.runId || null,
    latestRunAt: windowRunGroups.at(-1)?.latestSeenAt || null,
    failedRuns,
    failedFixtures,
    liveDiagnosticsRecorded,
    statusCounts: countBy(windowRecords, (record) => record.status),
    fixtureStatusCounts: mergeCounts(windowRecords.map((record) => record.byActualStatus)),
    fixtureKindCounts: mergeCounts(windowRecords.map((record) => record.byKind)),
    limitedEnforcementStatuses: [...ANSWER_DIAGNOSTIC_LIMITED_ENFORCEMENT_STATUSES],
    warningOnlyStatuses: [...ANSWER_DIAGNOSTIC_WARNING_ONLY_STATUSES],
    reasons,
    nextAction,
    summary: {
      diagnosticVersion: 2,
      status,
      readyForLimitedEnforcement,
      observedGoldenRuns: runGroups.length,
      windowRunCount: windowRunGroups.length,
      minCalibrationRuns,
      latestRunId: windowRunGroups.at(-1)?.runId || null,
      failedRuns,
      failedFixtures,
      liveDiagnosticsRecorded,
      limitedEnforcementStatuses: [...ANSWER_DIAGNOSTIC_LIMITED_ENFORCEMENT_STATUSES],
      warningOnlyStatuses: [...ANSWER_DIAGNOSTIC_WARNING_ONLY_STATUSES],
      nextAction
    }
  };
}

function capTrendBuckets(trends, limit) {
  return Object.fromEntries(Object.entries(trends).map(([key, items]) => [key, items.slice(0, limit)]));
}

function compactTrendBuckets(trends) {
  return Object.fromEntries(Object.entries(trends).map(([key, items]) => [
    key,
    items.map(compactTrendItem)
  ]));
}

function compactTrendItem(item) {
  return {
    query: item.query,
    reason: item.reason,
    runCount: item.runCount,
    latestSeenAt: item.latestSeenAt,
    latestSource: item.latest?.source || null,
    previousSource: item.previous?.source || null,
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
    duplicateRecords: item.duplicateRecords,
    message: item.latest?.message || null
  };
}

function withReason(trend, reason) {
  return {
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

function compareTrendPriority(a, b) {
  return Number(b.latest?.blocking) - Number(a.latest?.blocking)
    || statusWeight(b.latest?.status) - statusWeight(a.latest?.status)
    || Number(b.warningStreak || 0) - Number(a.warningStreak || 0)
    || Number(b.transitions || 0) - Number(a.transitions || 0)
    || String(b.latestSeenAt || "").localeCompare(String(a.latestSeenAt || ""));
}

function compareRecords(a, b) {
  return String(a.generatedAt || "").localeCompare(String(b.generatedAt || ""))
    || String(a.runId || "").localeCompare(String(b.runId || ""))
    || Number(a.rawIndex || 0) - Number(b.rawIndex || 0);
}

function normalizeStatus(status) {
  const value = String(status || "unknown");
  return Object.hasOwn(STATUS_WEIGHT, value) ? value : "unknown";
}

function statusWeight(status) {
  return STATUS_WEIGHT[normalizeStatus(status)] ?? 2;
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

function latestBy(items, getter) {
  return items.reduce((latest, item) => {
    if (!latest) return item;
    const currentRaw = getter(item);
    const latestRaw = getter(latest);
    const currentValue = currentRaw == null ? "" : String(currentRaw);
    const latestValue = latestRaw == null ? "" : String(latestRaw);
    const currentTime = currentValue ? Date.parse(currentValue) : NaN;
    const latestTime = latestValue ? Date.parse(latestValue) : NaN;
    if (Number.isFinite(currentTime) && Number.isFinite(latestTime)) {
      // Prefer later timestamp; on tie, prefer later-positioned item (append-only order).
      if (currentTime >= latestTime) return item;
      return latest;
    }
    if (Number.isFinite(currentTime)) return item;
    if (Number.isFinite(latestTime)) return latest;
    // Neither parseable: fall back to lexicographic compare, preferring later-positioned item on tie.
    if (currentValue >= latestValue) return item;
    return latest;
  }, null);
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

function unique(items) {
  return [...new Set(items.filter(Boolean))];
}
