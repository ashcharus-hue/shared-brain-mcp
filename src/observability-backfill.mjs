import crypto from "node:crypto";
import path from "node:path";
import { config, exists, fileStamp, nowIso, toPosix } from "./core.mjs";
import { normalizeTrace } from "./design-evidence.mjs";
import { readJsonl, replaceJsonl } from "./evidence-ledger.mjs";

const TARGETS = [
  {
    key: "sharedBrainBenchmark",
    label: "Shared Brain benchmarks",
    path: path.join(config.paths.root, "data", "shared-brain-benchmarks.jsonl")
  },
  {
    key: "designBenchmark",
    label: "Design benchmarks",
    path: path.join(config.paths.root, "data", "design-benchmark-results.jsonl")
  }
];

export function toolObservabilityBackfill(args = {}) {
  const action = String(args.action || "run").toLowerCase();
  if (!["run", "plan", "dry-run", "status"].includes(action)) {
    throw new Error(`Unknown observability backfill action: ${action}`);
  }
  return backfillObservability({
    ...args,
    dryRun: args.dryRun ?? (action === "plan" || action === "dry-run" || action === "status")
  });
}

export function backfillObservability(args = {}) {
  const dryRun = Boolean(args.dryRun);
  const force = Boolean(args.force);
  const targets = selectedTargets(args.targets || args.files || args.target);
  const generatedAt = nowIso();
  const backupDir = path.join(config.paths.backups, `observability-backfill-${fileStamp()}`);
  const files = [];

  for (const target of targets) {
    const result = processTarget(target, { dryRun, force, generatedAt, backupDir });
    files.push(result);
  }

  const summary = files.reduce((acc, file) => {
    acc.files += 1;
    if (file.exists) acc.existingFiles += 1;
    if (file.changedRecords > 0) acc.filesWithChanges += 1;
    acc.records += file.records;
    acc.changedRecords += file.changedRecords;
    acc.recordsNeedingTrace += file.recordsNeedingTrace;
    acc.recordsNeedingVerification += file.recordsNeedingVerification;
    acc.recordsNeedingCacheObject += file.recordsNeedingCacheObject;
    return acc;
  }, {
    files: 0,
    existingFiles: 0,
    filesWithChanges: 0,
    records: 0,
    changedRecords: 0,
    recordsNeedingTrace: 0,
    recordsNeedingVerification: 0,
    recordsNeedingCacheObject: 0
  });

  return {
    ok: true,
    generatedAt,
    dryRun,
    force,
    backupDir: dryRun || summary.filesWithChanges === 0 ? null : toPosix(backupDir),
    summary,
    files
  };
}

function processTarget(target, options) {
  const result = {
    key: target.key,
    label: target.label,
    path: toPosix(target.path),
    exists: exists(target.path),
    records: 0,
    changedRecords: 0,
    recordsNeedingTrace: 0,
    recordsNeedingVerification: 0,
    recordsNeedingCacheObject: 0,
    backup: null
  };
  if (!result.exists) {
    return result;
  }

  const records = readJsonl(target.path);
  result.records = records.length;

  for (const record of records) {
    const analysis = analyzeRecord(record);
    if (analysis.needsTrace) result.recordsNeedingTrace += 1;
    if (analysis.needsVerification) result.recordsNeedingVerification += 1;
    if (analysis.needsCacheObject) result.recordsNeedingCacheObject += 1;
    if (backfillRecord(record, target, analysis, options)) {
      result.changedRecords += 1;
    }
  }

  if (result.changedRecords > 0 && !options.dryRun) {
    const write = replaceJsonl(target.path, records, { backupDir: options.backupDir, backupName: path.basename(target.path) });
    result.backup = write.backup;
  }

  return result;
}

function backfillRecord(record, target, analysis, options) {
  if (!options.force && !analysis.needsTrace && !analysis.needsVerification && !analysis.needsMetricVerification && !analysis.needsCacheObject) {
    return false;
  }

  const verification = record.verification || record.metrics?.verification || inferVerification(record, target.key);
  const cache = inferCache(record);
  const metadata = record.metadata && typeof record.metadata === "object" && !Array.isArray(record.metadata)
    ? { ...record.metadata }
    : {};
  metadata.observabilityBackfill = {
    version: 1,
    backfilledAt: options.generatedAt,
    source: "legacy-record-fields",
    synthetic: true,
    note: "Synthetic trace and verification inferred from existing legacy benchmark fields; not a full runtime trace."
  };

  if (options.force || analysis.needsTrace) {
    record.trace = inferTrace(record, target, verification, cache, options.generatedAt);
    record.traceId = record.traceId || record.trace.id;
  }

  if (options.force || analysis.needsVerification) {
    record.verification = verification;
  }

  if (options.force || analysis.needsMetricVerification || analysis.needsCacheObject) {
    record.metrics = record.metrics && typeof record.metrics === "object" && !Array.isArray(record.metrics)
      ? { ...record.metrics }
      : {};
    if (options.force || analysis.needsMetricVerification) {
      record.metrics.verification = record.metrics.verification || verification;
    }
    if ((options.force || analysis.needsCacheObject) && cache) {
      record.metrics.cache = record.metrics.cache || cache;
    }
  }

  record.metadata = metadata;
  return true;
}

function analyzeRecord(record) {
  const trace = normalizeTrace(record.trace);
  const verification = record.verification || record.metrics?.verification || null;
  const tokenUsage = record.metrics?.tokenUsage || record.tokenUsage || record.tokens || null;
  const needsTrace = !trace || !Array.isArray(trace.steps) || trace.steps.length === 0;
  const needsVerification = !verification || typeof verification !== "object" || Array.isArray(verification);
  const needsMetricVerification = !record.metrics?.verification;
  const needsCacheObject = tokenTotal(tokenUsage) > 0 && !record.metrics?.cache && !record.cache && !record.trace?.cache;
  return { needsTrace, needsVerification, needsMetricVerification, needsCacheObject };
}

function inferTrace(record, target, verification, cache, generatedAt) {
  const timestamp = record.recordedAt || record.generatedAt || generatedAt;
  const steps = [];
  const toolTimeline = [];
  const addStep = (type, details = {}) => {
    steps.push({
      timestamp,
      type,
      status: details.status || statusFromRecord(record),
      tool: details.tool || null,
      synthetic: true,
      evidence: details.evidence || null
    });
  };
  const addTool = (tool, details = {}) => {
    toolTimeline.push({
      timestamp,
      tool,
      status: details.status || statusFromRecord(record),
      synthetic: true,
      evidence: details.evidence || null
    });
  };

  addStep("legacy-record-loaded", { evidence: target.key });
  addStep(target.key === "designBenchmark" ? "design-benchmark-recorded" : "benchmark-recorded");

  if (record.contextPacketId) {
    addStep("context-packet-linked", { tool: "shared_brain_context_packet", evidence: record.contextPacketId });
    addTool("shared_brain_context_packet", { evidence: record.contextPacketId });
  }
  if (record.registrySummary) {
    addStep("registry-check", { tool: "shared_brain_registry" });
    addTool("shared_brain_registry");
  }
  if (hasItems(record.sourceResources) || hasItems(record.toolSources) || hasItems(record.sources)) {
    addStep("source-provenance-reviewed", { tool: "shared_brain_source_ingest" });
  }
  if (hasItems(record.screenshots)) {
    addStep("screenshot-evidence", { tool: "browser-or-playwright", evidence: record.screenshots.length });
    addTool("browser-or-playwright", { evidence: "screenshots" });
  }
  if (hasItems(record.viewportMatrix) || hasItems(record.browserEvidence) || hasItems(record.renderEvidence?.responsiveChecks)) {
    addStep("viewport-browser-check", { tool: "browser-or-playwright" });
    addTool("browser-or-playwright", { evidence: "viewport checks" });
  }
  if (record.accessibility && Object.keys(record.accessibility || {}).length) {
    addStep("accessibility-check", { tool: "accessibility-review" });
  }
  if (hasItems(record.visualDiffs)) {
    addStep("visual-diff-check", { tool: "visual-qa" });
  }
  if (hasItems(record.judgeResults)) {
    addStep("judge-eval", { tool: "shared_brain_design_gate", evidence: record.judgeResults.length });
  }
  if (record.repairLoop && Object.keys(record.repairLoop || {}).length) {
    addStep("repair-loop-recorded", { evidence: record.repairLoop.status || record.repairLoop.resolved || null });
  }
  if (hasItems(record.failures) || hasItems(record.hardFails) || record.ok === false || record.passed === false) {
    addStep("failure-outcome-recorded", { status: "error" });
  }

  return {
    id: record.traceId || `legacy:${target.key}:${record.id || stableHash(record)}`,
    synthetic: true,
    source: "observability-backfill",
    startedAt: timestamp,
    endedAt: timestamp,
    steps,
    toolTimeline,
    cache,
    verification,
    note: "Synthetic trace inferred from legacy benchmark fields; not a full runtime trace."
  };
}

function inferVerification(record, targetKey) {
  const text = evidenceText(record);
  const screenshots = evidenceCount(record.screenshots) + evidenceCount(record.renderEvidence?.screenshots);
  const browserChecks = evidenceCount(record.viewportMatrix)
    + evidenceCount(record.browserEvidence)
    + evidenceCount(record.renderEvidence?.responsiveChecks)
    + regexCount(text, /\bbrowser\b|playwright|viewport|responsive|mobile|desktop|overflow|interaction/g);
  const consoleChecks = Object.prototype.hasOwnProperty.call(record.renderEvidence || {}, "consoleErrors")
    || Object.prototype.hasOwnProperty.call(record.accessibility || {}, "consoleErrors")
    || /console (was clean|errors?|issues?)|no js errors|zero js errors/i.test(text)
    ? 1
    : 0;
  const evals = evidenceCount(record.judgeResults)
    + (Number.isFinite(Number(record.score ?? record.averageScore)) ? 1 : 0)
    + regexCount(text, /\beval\b|benchmark|golden|judge|score|design gate/g);
  const explicitTests = evidenceCount(record.testEvidence)
    + evidenceCount(record.verificationCommand)
    + regexCount(text, /npm(\.cmd)?\s+test|pytest|vitest|playwright test|package verified|build and package checks|verification command|golden retrieval|design eval|tests?\b/g);
  const hasRenderedQa = screenshots > 0 || browserChecks > 0 || consoleChecks > 0 || evidenceCount(record.visualDiffs) > 0;
  const testCommands = explicitTests > 0 || hasRenderedQa || targetKey === "sharedBrainBenchmark" && record.type === "local-bakeoff"
    ? Math.max(1, explicitTests)
    : 0;

  return {
    screenshots,
    browserChecks,
    testCommands,
    consoleChecks,
    evals,
    ok: record.ok ?? record.passed ?? null,
    synthetic: true,
    source: "observability-backfill"
  };
}

function inferCache(record) {
  const existing = record.metrics?.cache || record.cache || record.trace?.cache || null;
  if (existing) return existing;
  const tokenUsage = record.metrics?.tokenUsage || record.tokenUsage || record.tokens || null;
  if (tokenTotal(tokenUsage) <= 0) return null;
  return {
    status: "not-recorded",
    cachedTokens: null,
    cacheHitRate: null,
    promptCacheKey: null,
    staticContextBytes: null,
    variableContextBytes: null,
    cacheablePrefixBytes: null,
    synthetic: true,
    source: "observability-backfill"
  };
}

function selectedTargets(value) {
  if (!value) return TARGETS;
  const requested = Array.isArray(value) ? value : String(value).split(/[,\s]+/).filter(Boolean);
  const normalized = new Set(requested.map((item) => String(item).toLowerCase()));
  return TARGETS.filter((target) => (
    normalized.has(target.key.toLowerCase())
    || normalized.has(target.label.toLowerCase())
    || normalized.has(path.basename(target.path).toLowerCase())
  ));
}

function evidenceText(record) {
  return JSON.stringify({
    type: record.type || record.artifactType,
    title: record.title || record.benchmarkTitle,
    prompt: record.prompt,
    passReason: record.passReason,
    accessibility: record.accessibility,
    viewportMatrix: record.viewportMatrix,
    judgeResults: record.judgeResults,
    repairLoop: record.repairLoop,
    warnings: record.warnings
  }).toLowerCase();
}

function regexCount(text, regex) {
  return (text.match(regex) || []).length;
}

function evidenceCount(value) {
  if (Array.isArray(value)) return value.length;
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string") return value.trim() ? 1 : 0;
  if (value && typeof value === "object") {
    if (typeof value.count === "number") return value.count;
    return Object.keys(value).length ? 1 : 0;
  }
  if (value === true) return 1;
  return 0;
}

function hasItems(value) {
  return evidenceCount(value) > 0;
}

function statusFromRecord(record) {
  if (record.ok === false || record.passed === false) return "error";
  if (record.ok === true || record.passed === true) return "ok";
  return null;
}

function tokenTotal(tokenUsage) {
  if (!tokenUsage) return 0;
  if (typeof tokenUsage === "number") return Number.isFinite(tokenUsage) ? tokenUsage : 0;
  if (typeof tokenUsage !== "object") return 0;
  const direct = Number(tokenUsage.total ?? tokenUsage.totalTokens ?? tokenUsage.total_tokens);
  if (Number.isFinite(direct)) return direct;
  return [tokenUsage.input, tokenUsage.inputTokens, tokenUsage.prompt_tokens, tokenUsage.output, tokenUsage.outputTokens, tokenUsage.completion_tokens]
    .map(Number)
    .filter(Number.isFinite)
    .reduce((sum, value) => sum + value, 0);
}

function stableHash(value) {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
}
