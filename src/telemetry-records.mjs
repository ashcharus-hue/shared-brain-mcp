import { nowIso, slug } from "./core.mjs";

export function normalizeTelemetryRecord(record = {}) {
  const metrics = record.metrics && typeof record.metrics === "object" && !Array.isArray(record.metrics)
    ? { ...record.metrics }
    : {};
  if (!metrics.tokenUsage && (record.tokenUsage || record.tokens)) {
    metrics.tokenUsage = record.tokenUsage || record.tokens;
  }
  if (!metrics.cost && record.costUsd !== undefined) {
    metrics.cost = { usd: numberOrNull(record.costUsd) };
  }
  if (metrics.latencyMs === undefined && (record.latencyMs !== undefined || record.durationMs !== undefined)) {
    metrics.latencyMs = numberOrNull(record.latencyMs ?? record.durationMs);
  }
  const cache = normalizeCacheMetrics(metrics.cache || record.cache || record);
  if (cache) {
    metrics.cache = cache;
    metrics.cachedTokens = cache.cachedTokens ?? metrics.cachedTokens ?? null;
  }
  if (metrics.staticContextBytes === undefined && record.staticContextBytes !== undefined) {
    metrics.staticContextBytes = numberOrNull(record.staticContextBytes);
  }
  if (metrics.variableContextBytes === undefined && record.variableContextBytes !== undefined) {
    metrics.variableContextBytes = numberOrNull(record.variableContextBytes);
  }
  if (metrics.cacheablePrefixBytes === undefined && record.cacheablePrefixBytes !== undefined) {
    metrics.cacheablePrefixBytes = numberOrNull(record.cacheablePrefixBytes);
  }
  const trace = normalizeTrace(record.trace, metrics.cache);
  const verification = normalizeVerification(record.verification || trace?.verification || metrics.verification || record);
  return {
    id: record.id || `telemetry:${slug(record.runtime || "agent")}:${nowIso().replace(/[-:.]/g, "")}`,
    recordedAt: record.recordedAt || nowIso(),
    runtime: record.runtime || "unknown",
    source: record.source || "manual",
    granularity: record.granularity || "run",
    title: record.title || null,
    prompt: record.prompt || null,
    model: record.model || null,
    platform: record.platform || null,
    sessionId: record.sessionId || null,
    contextPacketId: record.contextPacketId || null,
    traceId: record.traceId || trace?.id || null,
    period: record.period || null,
    passed: record.passed ?? record.ok ?? null,
    failures: normalizeFailures(record.failures || []),
    toolSources: record.toolSources || record.sources || [],
    repairCount: Number(record.repairCount || record.revisionCount || 0),
    trace,
    verification,
    metrics,
    metadata: record.metadata || {}
  };
}

export function summarizeTelemetryRecords(records = []) {
  const summary = {
    records: records.length,
    byRuntime: {},
    tokenUsage: { input: 0, output: 0, total: 0 },
    costUsd: 0,
    toolCalls: 0,
    failures: 0,
    cachedTokens: 0,
    promptFootprintBytes: 0,
    enabledToolsets: 0,
    enabledMcpServers: 0,
    latestRecordAt: null,
    coverage: {
      tokenUsageInput: 0,
      tokenUsageOutput: 0,
      tokenUsageTotal: 0,
      cost: 0,
      cachedTokens: 0
    }
  };
  for (const record of records) {
    const runtime = record.runtime || "unknown";
    summary.byRuntime[runtime] = (summary.byRuntime[runtime] || 0) + 1;
    const tokenUsage = record.metrics?.tokenUsage || {};
    const inputRaw = firstDefined(tokenUsage.input, tokenUsage.inputTokens, tokenUsage.prompt_tokens);
    const outputRaw = firstDefined(tokenUsage.output, tokenUsage.outputTokens, tokenUsage.completion_tokens);
    const totalRaw = firstDefined(tokenUsage.total, tokenUsage.totalTokens, tokenUsage.total_tokens);
    if (inputRaw !== null) { summary.tokenUsage.input += Number(inputRaw) || 0; summary.coverage.tokenUsageInput += 1; }
    if (outputRaw !== null) { summary.tokenUsage.output += Number(outputRaw) || 0; summary.coverage.tokenUsageOutput += 1; }
    if (totalRaw !== null) { summary.tokenUsage.total += Number(totalRaw) || 0; summary.coverage.tokenUsageTotal += 1; }
    const costRaw = firstDefined(record.metrics?.cost?.usd, record.metrics?.costUsd);
    if (costRaw !== null) { summary.costUsd += Number(costRaw) || 0; summary.coverage.cost += 1; }
    summary.toolCalls += Number(record.metrics?.toolCalls || 0);
    summary.failures += Array.isArray(record.failures) ? record.failures.length : 0;
    const cachedRaw = firstDefined(record.metrics?.cache?.cachedTokens, record.metrics?.cachedTokens);
    if (cachedRaw !== null) { summary.cachedTokens += Number(cachedRaw) || 0; summary.coverage.cachedTokens += 1; }
    summary.promptFootprintBytes = Math.max(summary.promptFootprintBytes, Number(record.metrics?.promptFootprint?.totalBytes || 0));
    summary.enabledToolsets = Math.max(summary.enabledToolsets, Number(record.metrics?.toolSurface?.enabledToolsets || 0));
    summary.enabledMcpServers = Math.max(summary.enabledMcpServers, Number(record.metrics?.toolSurface?.enabledMcpServers || 0));
    if (!summary.latestRecordAt || String(record.recordedAt || "") > summary.latestRecordAt) {
      summary.latestRecordAt = record.recordedAt || null;
    }
  }
  // If no record contributed real numbers, mark the bucket null to distinguish missing data from real zero.
  if (summary.coverage.tokenUsageInput === 0) summary.tokenUsage.input = null;
  if (summary.coverage.tokenUsageOutput === 0) summary.tokenUsage.output = null;
  if (summary.coverage.tokenUsageTotal === 0) summary.tokenUsage.total = null;
  if (summary.coverage.cost === 0) summary.costUsd = null;
  if (summary.coverage.cachedTokens === 0) summary.cachedTokens = null;
  return summary;
}

function firstDefined(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return null;
}

export function normalizeCacheMetrics(value = {}) {
  if (!value || typeof value !== "object") return null;
  const cache = {
    cachedTokens: findFirstNumberByKeys(value, ["cachedTokens", "cached_tokens", "cachedInputTokens", "cached_input_tokens", "input_cached_tokens", "promptCachedTokens", "prompt_cached_tokens", "cache_read_input_tokens"]),
    cacheHitRate: findFirstNumberByKeys(value, ["cacheHitRate", "cache_hit_rate"]),
    promptCacheKey: findFirstStringByKeys(value, ["promptCacheKey", "prompt_cache_key", "cacheKey", "cache_key"]),
    staticContextBytes: findFirstNumberByKeys(value, ["staticContextBytes", "static_context_bytes"]),
    variableContextBytes: findFirstNumberByKeys(value, ["variableContextBytes", "variable_context_bytes"]),
    cacheablePrefixBytes: findFirstNumberByKeys(value, ["cacheablePrefixBytes", "cacheable_prefix_bytes"])
  };
  return Object.values(cache).some((item) => item !== null && item !== undefined) ? cache : null;
}

export function normalizeTrace(trace, fallbackCache = null) {
  if (!trace || typeof trace !== "object" || Array.isArray(trace)) {
    return null;
  }
  const steps = normalizeArray(trace.steps || trace.events || trace.items).slice(0, 500).map((step) => ({
    timestamp: step?.timestamp || step?.time || step?.createdAt || null,
    type: step?.type || step?.event || step?.name || null,
    tool: step?.tool || step?.toolName || step?.tool_name || null,
    status: step?.status || step?.state || (step?.error ? "error" : null),
    inputTokens: numberOrNull(step?.inputTokens ?? step?.input_tokens),
    outputTokens: numberOrNull(step?.outputTokens ?? step?.output_tokens),
    cachedTokens: numberOrNull(step?.cachedTokens ?? step?.cached_tokens),
    durationMs: numberOrNull(step?.durationMs ?? step?.duration_ms ?? step?.elapsedMs ?? step?.elapsed_ms)
  }));
  const toolTimeline = normalizeArray(trace.toolTimeline || trace.toolCalls || trace.tools).slice(0, 500);
  return {
    id: trace.id || trace.traceId || null,
    startedAt: trace.startedAt || trace.startTime || null,
    endedAt: trace.endedAt || trace.endTime || null,
    steps,
    toolTimeline,
    cache: normalizeCacheMetrics(trace.cache || trace) || fallbackCache,
    verification: normalizeVerification(trace.verification || trace)
  };
}

export function normalizeVerification(value = {}) {
  if (!value || typeof value !== "object") {
    return { screenshots: 0, browserChecks: 0, testCommands: 0, consoleChecks: 0, evals: 0 };
  }
  return {
    screenshots: evidenceCount(value.screenshots ?? value.screenshotEvidence ?? value.visualEvidence),
    browserChecks: evidenceCount(value.browserChecks ?? value.browserEvidence ?? value.viewportMatrix ?? value.responsiveChecks),
    testCommands: evidenceCount(value.testCommands ?? value.tests ?? value.testEvidence ?? value.verificationCommand),
    consoleChecks: Object.prototype.hasOwnProperty.call(value, "consoleErrors")
      ? 1
      : evidenceCount(value.consoleChecks ?? value.consoleEvidence),
    evals: evidenceCount(value.evals ?? value.evalRecordId ?? value.benchmarks ?? value.judgeResults),
    ok: value.ok ?? value.passed ?? null
  };
}

export function normalizeFailures(failures) {
  return normalizeArray(failures).map((failure) => {
    if (typeof failure === "string") return failure;
    return failure?.message || failure?.reason || failure?.name || JSON.stringify(failure);
  }).filter(Boolean);
}

function evidenceCount(value) {
  if (Array.isArray(value)) return value.length;
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string") return value.trim() ? 1 : 0;
  if (value && typeof value === "object") {
    if (typeof value.count === "number") return value.count;
    if (value.ok === false || value.passed === false) return 0;
    return Object.keys(value).length ? 1 : 0;
  }
  if (value === true) return 1;
  return 0;
}

function findNumberInObject(value, keys) {
  if (!value || typeof value !== "object") return null;
  for (const key of keys) {
    if (value[key] !== undefined && value[key] !== null && value[key] !== "") {
      const number = Number(String(value[key]).replace(/,/g, ""));
      if (Number.isFinite(number)) return number;
    }
  }
  return null;
}

function findFirstNumberByKeys(value, keys, seen = new Set()) {
  if (!value || typeof value !== "object" || seen.has(value)) return null;
  seen.add(value);
  const direct = findNumberInObject(value, keys);
  if (direct !== null) return direct;
  for (const child of Object.values(value)) {
    if (child && typeof child === "object") {
      const found = findFirstNumberByKeys(child, keys, seen);
      if (found !== null) return found;
    }
  }
  return null;
}

function findFirstStringByKeys(value, keys, seen = new Set()) {
  if (!value || typeof value !== "object" || seen.has(value)) return null;
  seen.add(value);
  for (const key of keys) {
    if (typeof value[key] === "string" && value[key].trim()) return value[key].trim();
  }
  for (const child of Object.values(value)) {
    if (child && typeof child === "object") {
      const found = findFirstStringByKeys(child, keys, seen);
      if (found) return found;
    }
  }
  return null;
}

function normalizeArray(value) {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

function numberOrNull(value) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}
