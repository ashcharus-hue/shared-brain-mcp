import { readJsonl } from "./evidence-ledger.mjs";
import { nowIso, toPosix } from "./core.mjs";
import { retrievalDiagnosticsPath } from "./retrieval-diagnostics.mjs";
import { maintainerDecision } from "./maintainer-decisions.mjs";

const STATUS_WEIGHT = Object.freeze({
  passed: 0,
  "weak-evidence": 1,
  "expected-evidence-missing": 2,
  "forbidden-evidence-present": 2,
  "below-confidence-gate": 2,
  "unexpected-answerable": 2
});

export function analyzeRetrievalDiagnosticTrends(args = {}) {
  const target = args.target || retrievalDiagnosticsPath();
  const limit = Math.max(1, Math.min(Number(args.limit || 250), 5000));
  const stabilityLimit = Math.max(limit, Math.min(Number(args.stabilityLimit || 1500), 5000));
  const maxRunsPerQuery = Math.max(2, Math.min(Number(args.runs || args.maxRunsPerQuery || 8), 50));
  const queryLimit = Math.max(1, Math.min(Number(args.queryLimit || 20), 200));
  const trendLimit = Math.max(1, Math.min(Number(args.trendLimit || 10), 100));
  const queryFilter = String(args.query || "").trim().toLowerCase();
  const includeQueries = Boolean(args.includeQueries || queryFilter);
  const compact = args.compact !== false;
  let rawRecords;
  try {
    rawRecords = readJsonl(target);
  } catch {
    rawRecords = [];
  }
  const allRecords = normalizeRetrievalDiagnosticRecords(rawRecords)
    .filter((record) => !queryFilter || record.query.toLowerCase().includes(queryFilter));
  const records = allRecords.slice(-limit);
  const questionRuns = collapseQuestionRuns(records);
  const stabilityQuestionRuns = collapseQuestionRuns(allRecords.slice(-stabilityLimit));
  const queryTrends = buildQueryTrends(questionRuns, { maxRunsPerQuery });
  const allTrends = classifyTrends(queryTrends, args);
  const stability = analyzeV1ContractStability(stabilityQuestionRuns, args);
  const trends = compact
    ? compactTrendBuckets(capTrendBuckets(allTrends, trendLimit))
    : capTrendBuckets(allTrends, trendLimit);
  return {
    ok: true,
    generatedAt: nowIso(),
    source: toPosix(target),
    summary: {
      records: records.length,
      queryFilter: queryFilter || null,
      includeQueries,
      compact,
      queryLimit,
      trendLimit,
      stabilityLimit,
      questionRuns: questionRuns.length,
      queries: queryTrends.length,
      runs: unique(questionRuns.map((record) => record.runId)).length,
      latestRunId: latestBy(questionRuns, (record) => record.generatedAt)?.runId || null,
      latestRunAt: latestBy(questionRuns, (record) => record.generatedAt)?.generatedAt || null,
      byStatus: countBy(questionRuns, (record) => record.status),
      byFailureMode: countBy(questionRuns.flatMap((record) => record.failureModes), (mode) => mode),
      blockingQuestionRuns: questionRuns.filter((record) => record.blocking).length,
      warningQuestionRuns: questionRuns.filter((record) => record.warning).length,
      trends: {
        repeatedWeak: allTrends.repeatedWeak.length,
        newlyFailing: allTrends.newlyFailing.length,
        fixed: allTrends.fixed.length,
        noisy: allTrends.noisy.length,
        newlyWeak: allTrends.newlyWeak.length,
        unstable: allTrends.unstable.length
      },
      stability: stability.summary
    },
    stability,
    trends,
    queries: includeQueries ? queryTrends.slice(0, queryLimit) : []
  };
}

export function normalizeRetrievalDiagnosticRecords(records) {
  return records
    .filter((record) => record && typeof record === "object")
    .map((record, index) => ({
      id: record.id || null,
      source: record.source || "retrieval-diagnostics",
      runId: record.runId || `unknown-run:${index}`,
      generatedAt: record.generatedAt || record.recordedAt || null,
      diagnosticVersion: numberOrNull(record.diagnosticVersion),
      scope: record.scope || null,
      query: String(record.query || "").trim(),
      status: normalizeStatus(record.status),
      blocking: Boolean(record.blocking),
      warning: Boolean(record.warning),
      answerable: record.answerable || null,
      confidence: record.confidence || null,
      expectations: record.expectations || {},
      failureModes: Array.isArray(record.failureModes) ? unique(record.failureModes) : [],
      weakSignals: Array.isArray(record.weakSignals) ? record.weakSignals : [],
      evidence: Array.isArray(record.evidence) ? record.evidence : [],
      resultSummary: record.resultSummary || {},
      message: record.message || null,
      rawIndex: index
    }))
    .filter((record) => record.query)
    .sort(compareRecords);
}

export function compactRetrievalDiagnostic(record) {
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

function collapseQuestionRuns(records) {
  const byQueryRun = new Map();
  for (const record of records) {
    const key = `${record.query}\n${record.runId}`;
    const existing = byQueryRun.get(key);
    if (!existing || statusWeight(record.status) > statusWeight(existing.status)) {
      const mergedFailureModes = existing
        ? unique([...existing.failureModes, ...record.failureModes])
        : record.failureModes;
      byQueryRun.set(key, {
        ...record,
        failureModes: mergedFailureModes,
        duplicateRecords: existing ? existing.duplicateRecords + 1 : 1
      });
    } else {
      existing.duplicateRecords += 1;
      existing.failureModes = unique([...existing.failureModes, ...record.failureModes]);
    }
  }
  return [...byQueryRun.values()].sort(compareRecords);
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
    const transitions = countTransitions(statuses);
    const weakStreak = trailingCount(runs, (record) => record.status === "weak-evidence");
    const blockingStreak = trailingCount(runs, (record) => record.blocking);
    const passedStreak = trailingCount(runs, (record) => record.status === "passed");
    return {
      query,
      runCount: runs.length,
      firstSeenAt: sorted[0]?.generatedAt || null,
      latestSeenAt: latest?.generatedAt || null,
      latest: latest ? compactRetrievalDiagnostic(latest) : null,
      previous: previous ? compactRetrievalDiagnostic(previous) : null,
      statusCounts: countBy(runs, (record) => record.status),
      failureModeCounts: countBy(failureModes, (mode) => mode),
      statuses,
      transitions,
      weakStreak,
      blockingStreak,
      passedStreak,
      duplicateRecords: runs.reduce((count, record) => count + Math.max(0, Number(record.duplicateRecords || 1) - 1), 0)
    };
  }).sort((a, b) => String(b.latestSeenAt || "").localeCompare(String(a.latestSeenAt || "")));
}

function classifyTrends(queryTrends, args = {}) {
  const minWeakStreak = Math.max(2, Number(args.minWeakStreak || 2));
  const minWeakOccurrences = Math.max(2, Number(args.minWeakOccurrences || 2));
  const result = {
    newlyFailing: [],
    repeatedWeak: [],
    fixed: [],
    noisy: [],
    newlyWeak: [],
    unstable: []
  };
  for (const trend of queryTrends) {
    const latest = trend.latest;
    const previous = trend.previous;
    if (!latest) continue;
    const weakOccurrences = Number(trend.statusCounts["weak-evidence"] || 0);
    const hasNoisyMode = Number(trend.failureModeCounts.noisy || 0) > 0;
    const statusVariety = Object.keys(trend.statusCounts).length;

    if (latest.blocking && (!previous || !previous.blocking)) {
      result.newlyFailing.push(withReason(trend, "latest run is blocking after a nonblocking or unseen previous run"));
    }
    if (latest.status === "weak-evidence" && (trend.weakStreak >= minWeakStreak || weakOccurrences >= minWeakOccurrences)) {
      result.repeatedWeak.push(withReason(trend, "weak evidence repeated across runs"));
    }
    if (latest.status === "passed" && previous && previous.status !== "passed") {
      result.fixed.push(withReason(trend, "latest run passed after a prior non-passing status"));
    }
    if (hasNoisyMode || trend.transitions >= 2 || trend.duplicateRecords > 0) {
      result.noisy.push(withReason(trend, hasNoisyMode ? "diagnostic recorded noisy evidence" : "status changed repeatedly or duplicate records appeared"));
    }
    if (latest.status === "weak-evidence" && previous && previous.status === "passed") {
      result.newlyWeak.push(withReason(trend, "latest run became weak after passing"));
    }
    if (statusVariety > 1 && trend.transitions >= 1) {
      result.unstable.push(withReason(trend, "query has multiple statuses across recent runs"));
    }
  }
  return Object.fromEntries(Object.entries(result).map(([key, items]) => [
    key,
    items.sort(compareTrendPriority)
  ]));
}

function analyzeV1ContractStability(questionRuns, args = {}) {
  const frozenDecision = maintainerDecision("retrievalEvidenceV1", args);
  const frozen = String(frozenDecision?.status || "").toLowerCase() === "frozen";
  const minStableRuns = Math.max(1, Math.min(Number(args.minStableRuns || args.minFreezeRuns || 10), 25));
  const windowRuns = Math.max(minStableRuns, Math.min(Number(args.stabilityWindowRuns || args.freezeWindowRuns || minStableRuns), 25));
  const goldenV1Runs = questionRuns.filter((record) =>
    record.source === "golden-retrieval-test" && record.diagnosticVersion === 1
  );
  const runGroups = [...groupBy(goldenV1Runs, (record) => record.runId).entries()]
    .map(([runId, records]) => ({
      runId,
      latestSeenAt: latestBy(records, (record) => record.generatedAt)?.generatedAt || null,
      records
    }))
    .sort((a, b) => String(a.latestSeenAt || "").localeCompare(String(b.latestSeenAt || "")));
  const windowRunGroups = runGroups.slice(-windowRuns);
  const windowRunIds = new Set(windowRunGroups.map((run) => run.runId));
  const windowRecords = goldenV1Runs.filter((record) => windowRunIds.has(record.runId));
  const windowTrends = buildQueryTrends(windowRecords, { maxRunsPerQuery: Math.max(2, windowRunGroups.length || 2) });
  const trends = classifyTrends(windowTrends, args);
  const statusCounts = countBy(windowRecords, (record) => record.status);
  const failureModeCounts = countBy(windowRecords.flatMap((record) => record.failureModes), (mode) => mode);
  const blockingQuestionRuns = windowRecords.filter((record) => record.blocking).length;
  const warningQuestionRuns = windowRecords.filter((record) => record.warning).length;
  const duplicateQuestionRuns = windowTrends.filter((trend) => trend.duplicateRecords > 0).length;
  const latestRunId = windowRunGroups.at(-1)?.runId || null;
  const reasons = [];
  if (windowRunGroups.length < minStableRuns) {
    reasons.push(`needs ${minStableRuns - windowRunGroups.length} more clean golden run(s)`);
  }
  if (blockingQuestionRuns) {
    reasons.push(`${blockingQuestionRuns} blocking diagnostic question-run(s) in stability window`);
  }
  if (trends.repeatedWeak.length) {
    reasons.push(`${trends.repeatedWeak.length} repeated weak question(s)`);
  }
  if (trends.newlyFailing.length) {
    reasons.push(`${trends.newlyFailing.length} newly failing question(s)`);
  }
  if (trends.newlyWeak.length) {
    reasons.push(`${trends.newlyWeak.length} newly weak question(s)`);
  }
  if (trends.noisy.length) {
    reasons.push(`${trends.noisy.length} noisy question(s)`);
  }
  if (trends.unstable.length) {
    reasons.push(`${trends.unstable.length} unstable question(s)`);
  }
  const readyToFreeze = !frozen && reasons.length === 0;
  const status = frozen
    ? "frozen"
    : (readyToFreeze
      ? "ready-to-freeze"
      : (windowRunGroups.length < minStableRuns ? "collect-more-runs" : "needs-calibration"));
  const nextAction = frozen
    ? "Keep v1 retrieval-evidence statuses frozen; put answer/prose grading under diagnosticVersion 2."
    : (readyToFreeze
      ? "Freeze v1 retrieval-evidence statuses and keep future answer/prose grading under diagnosticVersion 2."
      : (windowRunGroups.length < minStableRuns
        ? `Run ${minStableRuns - windowRunGroups.length} more golden retrieval pass(es), then re-check stability.`
        : "Repair the top repeatedWeak, newlyFailing, noisy, or unstable queries before freezing v1."));
  return {
    diagnosticVersion: 1,
    status,
    frozen,
    frozenAt: frozenDecision?.approvedAt || frozenDecision?.recordedAt || null,
    frozenBy: frozenDecision?.approvedBy || null,
    readyToFreeze,
    generatedAt: nowIso(),
    minStableRuns,
    windowRuns,
    observedGoldenRuns: runGroups.length,
    windowRunCount: windowRunGroups.length,
    latestRunId,
    latestRunAt: windowRunGroups.at(-1)?.latestSeenAt || null,
    statusCounts,
    failureModeCounts,
    blockingQuestionRuns,
    warningQuestionRuns,
    duplicateQuestionRuns,
    trends: {
      repeatedWeak: trends.repeatedWeak.length,
      newlyFailing: trends.newlyFailing.length,
      fixed: trends.fixed.length,
      noisy: trends.noisy.length,
      newlyWeak: trends.newlyWeak.length,
      unstable: trends.unstable.length
    },
    reasons,
    nextAction,
    summary: {
      diagnosticVersion: 1,
      status,
      frozen,
      frozenAt: frozenDecision?.approvedAt || frozenDecision?.recordedAt || null,
      readyToFreeze,
      observedGoldenRuns: runGroups.length,
      windowRunCount: windowRunGroups.length,
      minStableRuns,
      latestRunId,
      blockingQuestionRuns,
      warningQuestionRuns,
      repeatedWeak: trends.repeatedWeak.length,
      newlyFailing: trends.newlyFailing.length,
      noisy: trends.noisy.length,
      unstable: trends.unstable.length,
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
    latestStatus: item.latest?.status || null,
    previousStatus: item.previous?.status || null,
    latestRunId: item.latest?.runId || null,
    previousRunId: item.previous?.runId || null,
    statusCounts: item.statusCounts,
    failureModeCounts: item.failureModeCounts,
    statuses: item.statuses,
    transitions: item.transitions,
    weakStreak: item.weakStreak,
    blockingStreak: item.blockingStreak,
    duplicateRecords: item.duplicateRecords,
    latestSignals: item.latest?.weakSignals || [],
    latestBestExpectedRank: item.latest?.bestExpectedRank ?? null,
    latestCandidateCount: item.latest?.candidateCount ?? null,
    latestMatchedCandidateCount: item.latest?.matchedCandidateCount ?? null,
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
    weakStreak: trend.weakStreak,
    blockingStreak: trend.blockingStreak,
    duplicateRecords: trend.duplicateRecords
  };
}

function compareTrendPriority(a, b) {
  return Number(b.latest?.blocking) - Number(a.latest?.blocking)
    || Number(b.weakStreak || 0) - Number(a.weakStreak || 0)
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
  return STATUS_WEIGHT[status] ?? 2;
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
    if (!latest || String(getter(item) || "") > String(getter(latest) || "")) return item;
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

function unique(items) {
  return [...new Set(items.filter(Boolean))];
}

function numberOrNull(value) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}
