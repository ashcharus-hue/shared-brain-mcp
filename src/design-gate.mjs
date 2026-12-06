import fs from "node:fs";
import path from "node:path";
import { config, ensureDir, exists, nowIso, slug, toPosix } from "./core.mjs";
import {
  evaluateDesignRulebook,
  isSeriousVisualTask,
  screenshotReference,
  validateToolSurface
} from "./design-rulebook.mjs";
import { exemplarCoverage } from "./design-exemplars.mjs";
import { appendJsonl, readJsonl } from "./evidence-ledger.mjs";
import { hybridRecall } from "./hybrid-retrieval.mjs";

const BENCHMARK_RESULTS = path.join(config.paths.root, "data", "design-benchmark-results.jsonl");

export {
  nextDesignGateActions,
  reviewAccessibility,
  reviewAgentEfficiencyEvidence,
  reviewBenchmarkTrace,
  reviewDesignBrief,
  reviewDesignRecall,
  reviewExemplarComparison,
  reviewIndependentCritique,
  reviewJudgeResults,
  reviewRenderEvidence,
  reviewScores,
  reviewSourceResources,
  reviewVisualRepair,
  SLOP_MARKERS,
  validateToolSurface
} from "./design-rulebook.mjs";

export function runDesignGate(args = {}) {
  const mode = String(args.mode || "preflight").toLowerCase();
  const prompt = String(args.prompt || args.query || "").trim();
  if (!prompt) {
    throw new Error("prompt is required for the design gate.");
  }
  const artifactType = String(args.artifactType || "visual-artifact");
  const project = args.project ? String(args.project) : null;
  const seriousVisual = isSeriousVisualTask({ mode, prompt, artifactType });
  const recallQuery = [
    "Design Quality Gate AI design slop avoidance Impeccable 21st.dev component/resource source rendered screenshot QA",
    artifactType,
    project,
    prompt
  ].filter(Boolean).join(" ");
  const recall = hybridRecall({
    query: recallQuery,
    limit: Math.max(6, Math.min(Number(args.limit) || 10, 20)),
    minConfidence: Number(args.minConfidence ?? 0.2),
    rebuildIndex: Boolean(args.rebuildIndex)
  });
  const toolSurface = args.checkToolSurface === false ? null : validateToolSurface({ write: Boolean(args.writeToolSurface) });
  const category = String(args.category || artifactType);
  const exemplars = {
    coverage: exemplarCoverage(category),
    enforceComparison: Boolean(args.enforceExemplarComparison ?? config.design?.enforceExemplarComparison ?? false)
  };
  const rulebook = evaluateDesignRulebook({ args, mode, seriousVisual, recall, toolSurface, exemplars });
  const {
    recallReview,
    briefReview,
    resourceReview,
    renderReview,
    scoreReview,
    accessibilityReview,
    visualRepairReview,
    critiqueReview,
    exemplarReview,
    benchmarkReview,
    judgeReview,
    agentEfficiencyReview
  } = rulebook;
  const ok = rulebook.hardFails.length === 0 && rulebook.averageScore >= Number(args.passScore ?? 4);
  const result = {
    ok,
    mode,
    prompt,
    artifactType,
    category,
    project,
    model: args.model || null,
    contextPacketId: args.contextPacketId || null,
    seriousVisual,
    generatedAt: nowIso(),
    averageScore: rulebook.averageScore,
    dimensionScores: rulebook.dimensionScores,
    hardFails: rulebook.hardFails,
    warnings: rulebook.warnings,
    checks: rulebook.checks,
    requiredNextActions: rulebook.requiredNextActions,
    recall: {
      answerable: recall.answerable,
      matchedDoctrine: recallReview.matchedDoctrine,
      missingDoctrine: recallReview.missingDoctrine,
      topResults: (recall.results || []).slice(0, 6).map((result) => ({
        store: result.store,
        path: result.path,
        title: result.title,
        score: result.score,
        retrievalSignals: result.retrievalSignals
      })),
      retrieval: recall.retrieval
    },
    briefReview,
    resourceReview,
    renderReview,
    scoreReview,
    accessibilityReview,
    visualRepairReview,
    critiqueReview,
    exemplarReview,
    benchmarkReview,
    judgeReview,
    agentEfficiencyReview,
    metrics: args.metrics || {
      qualityScore: rulebook.averageScore,
      latencyMs: args.latencyMs ?? null,
      tokenUsage: args.tokenUsage || args.tokens || null,
      cost: args.cost || (args.costUsd !== undefined ? { usd: Number(args.costUsd) } : null)
    },
    toolSurface
  };
  if (args.recordBenchmark) {
    result.benchmarkRecord = recordBenchmarkResult({
      ...result,
      benchmarkTitle: args.benchmarkTitle,
      screenshots: renderReview.screenshots,
      winningExample: Boolean(args.winningExample),
      model: args.model,
      contextPacketId: args.contextPacketId,
      visualDiffs: visualRepairReview.visualDiffs,
      accessibility: accessibilityReview.evidence,
      viewportMatrix: renderReview.viewportMatrix,
      judgeResults: judgeReview.results,
      trace: args.trace || null,
      verification: agentEfficiencyReview.verification,
      behaviorChanged: Boolean(args.behaviorChanged),
      repairLoop: visualRepairReview.repairLoop,
      licenseEvidence: args.licenseEvidence || {},
      passReason: args.passReason,
      metrics: result.metrics,
      latencyMs: args.latencyMs,
      tokenUsage: args.tokenUsage || args.tokens,
      cost: args.cost,
      costUsd: args.costUsd,
      revisionCount: args.revisionCount ?? args.repairCount,
      designBrief: args.designBrief || args.brief || null,
      independentCritique: args.independentCritique || args.critique || null,
      exemplarComparison: args.exemplarComparison || []
    });
  }
  return result;
}

export function recordBenchmarkResult(result) {
  ensureDir(path.dirname(BENCHMARK_RESULTS));
  const id = `${new Date().toISOString().replace(/[-:.]/g, "").replace("T", "-").slice(0, 16)}-${slug(result.benchmarkTitle || result.artifactType || "design")}`;
  const record = {
    id,
    recordedAt: nowIso(),
    benchmarkTitle: result.benchmarkTitle || result.artifactType,
    prompt: result.prompt,
    artifactType: result.artifactType,
    project: result.project,
    model: result.model || null,
    contextPacketId: result.contextPacketId || null,
    ok: result.ok,
    averageScore: result.averageScore,
    dimensionScores: result.dimensionScores,
    screenshots: (result.screenshots || []).map(screenshotReference).filter(Boolean),
    visualDiffs: result.visualDiffs || [],
    accessibility: result.accessibility || null,
    viewportMatrix: result.viewportMatrix || [],
    judgeResults: result.judgeResults || [],
    trace: result.trace || null,
    verification: result.verification || null,
    behaviorChanged: Boolean(result.behaviorChanged),
    metrics: result.metrics || null,
    repairLoop: result.repairLoop || null,
    revisionCount: Number(result.revisionCount || 0),
    category: result.category || null,
    designBrief: result.designBrief || null,
    independentCritique: result.independentCritique || null,
    exemplarComparison: result.exemplarComparison || [],
    passReason: result.passReason || (result.ok ? "Design gate passed." : "Design gate failed."),
    licenseEvidence: result.licenseEvidence || {},
    winningExample: Boolean(result.winningExample),
    hardFails: result.hardFails,
    warnings: result.warnings,
    sourceResources: result.resourceReview?.resources || []
  };
  appendJsonl(BENCHMARK_RESULTS, record);
  return { id, path: toPosix(BENCHMARK_RESULTS), record };
}

export function benchmarkReport() {
  if (!exists(BENCHMARK_RESULTS)) {
    return { count: 0, winners: 0, averageScore: 0, results: [] };
  }
  const results = readJsonl(BENCHMARK_RESULTS);
  const winners = results.filter((result) => result.winningExample);
  return {
    count: results.length,
    winners: winners.length,
    averageScore: results.length ? round2(results.reduce((sum, result) => sum + (Number(result.averageScore) || 0), 0) / results.length) : 0,
    latest: results.at(-1) || null,
    topWinners: winners.slice(-10)
  };
}

export function runDesignMemoryEval({ file } = {}) {
  const evalPath = file || path.join(config.paths.root, "data", "design-memory-evals.json");
  const cases = JSON.parse(fs.readFileSync(evalPath, "utf8"));
  const results = [];
  for (const testCase of cases) {
    const recall = hybridRecall({
      query: testCase.query,
      limit: testCase.limit || 8,
      minConfidence: testCase.minConfidence ?? 0.25
    });
    const haystack = JSON.stringify(recall).toLowerCase();
    const expectedAll = testCase.expectedAll || [];
    const forbidden = testCase.mustNotContain || [];
    const matched = expectedAll.filter((term) => haystack.includes(String(term).toLowerCase()));
    const forbiddenHits = forbidden.filter((term) => haystack.includes(String(term).toLowerCase()));
    const expectedAnswerable = testCase.answerable !== false;
    const answerableOk = expectedAnswerable ? recall.answerable === true : recall.answerable === false;
    const contextRecall = expectedAll.length ? matched.length / expectedAll.length : 1;
    const factualPrecision = forbidden.length ? (forbiddenHits.length ? 0 : 1) : 1;
    const calibratedAbstention = expectedAnswerable ? 1 : (answerableOk ? 1 : 0);
    const provenance = (recall.results || []).some((result) => result.path && result.store) ? 1 : 0;
    const score = round2(((answerableOk ? 1 : 0) + contextRecall + factualPrecision + calibratedAbstention + provenance) / 5);
    results.push({
      id: testCase.id || slug(testCase.query),
      query: testCase.query,
      ok: score >= (testCase.threshold ?? 0.8),
      score,
      metrics: {
        answerableOk,
        contextRecall: round2(contextRecall),
        factualPrecision: round2(factualPrecision),
        calibratedAbstention: round2(calibratedAbstention),
        provenance: round2(provenance)
      },
      matched,
      missing: expectedAll.filter((term) => !matched.includes(term)),
      forbiddenHits,
      answerable: recall.answerable
    });
  }
  return {
    ok: results.every((result) => result.ok),
    count: results.length,
    passed: results.filter((result) => result.ok).length,
    averageScore: results.length ? round2(results.reduce((sum, result) => sum + result.score, 0) / results.length) : 0,
    results
  };
}

function round2(value) {
  return Math.round(Number(value) * 100) / 100;
}
