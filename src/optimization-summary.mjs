export function compactOptimizationReport(report, options = {}) {
  const requestedMaxTargets = Number(options.maxTargetsPerRecommendation ?? 8);
  const maxTargets = Number.isFinite(requestedMaxTargets)
    ? Math.max(1, Math.min(requestedMaxTargets, 25))
    : 8;
  const actions = [];
  const seen = new Set();

  for (const recommendation of report?.recommendations || []) {
    const nextAction = compactText(recommendation.nextAction);
    const explicitTargets = compactTargets(recommendation.targets, nextAction, maxTargets);
    const targets = explicitTargets.length
      ? explicitTargets
      : compactTargets(recommendation.evidence, nextAction, maxTargets);
    const resolvedTargets = targets.length ? targets : [{ targetId: null, nextAction }];

    for (const target of resolvedTargets) {
      const action = {
        category: compactText(recommendation.category) || "uncategorized",
        targetId: target.targetId,
        nextAction: target.nextAction
      };
      const key = JSON.stringify(action);
      if (seen.has(key)) continue;
      seen.add(key);
      actions.push(action);
    }
  }

  return {
    ok: report?.ok !== false,
    generatedAt: report?.generatedAt || null,
    severity: report?.severity || "unknown",
    recommendationCount: Array.isArray(report?.recommendations) ? report.recommendations.length : 0,
    actionCount: actions.length,
    actions
  };
}

function compactTargets(items, nextAction, limit) {
  const targets = [];
  const seen = new Set();
  for (const item of Array.isArray(items) ? items : []) {
    const targetId = targetIdOf(item);
    if (!targetId || seen.has(targetId)) continue;
    seen.add(targetId);
    targets.push({
      targetId,
      nextAction
    });
    if (targets.length >= limit) break;
  }
  return targets;
}

function targetIdOf(item) {
  if (!item || typeof item !== "object") return null;
  for (const key of ["id", "target", "path", "recordId", "sessionId", "runId", "latestRunId", "questionId", "diagnosticId", "label"]) {
    const value = compactText(item[key]);
    if (value) return value;
  }
  return null;
}

function compactText(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).replace(/\s+/g, " ").trim();
  return text ? text.slice(0, 320) : null;
}
