import fs from "node:fs";
import path from "node:path";
import {
  analyzeAnswerDiagnostics,
  answerDiagnosticGoldenRunsPath,
  compactAnswerDiagnostic,
  recordAnswerDiagnostic,
  recordAnswerDiagnosticGoldenRun,
  recordAnswerDiagnostics
} from "./answer-diagnostics.mjs";
import {
  analyzeAnswerBuilderShadowRuns,
  answerBuilderShadowRunsPath,
  buildAnswerFromEvidence,
  createAnswerBuilderShadowRun,
  recordAnswerBuilderShadowRun
} from "./answer-builder.mjs";
import { toPosix } from "./core.mjs";
import { buildHybridIndex, hybridIndexState, hybridRecall, hybridRecallBatch } from "./hybrid-retrieval.mjs";
import {
  createAnswerDiagnosticForRun,
  summarizeAnswerDiagnosticRun,
  validateAnswerDiagnosticFixture
} from "./answer-diagnostics-v2.mjs";

export function runCanonicalAnswerGoldens(options = {}, context = {}) {
  const fixturesPath = resolveWorkspacePath(options.fixtures || context.defaultFixturesPath, context);
  const fixtures = readFixtures(fixturesPath, "Answer diagnostic golden fixtures");
  const generatedAt = options.generatedAt || new Date().toISOString();
  const runId = options.runId || `answer-diagnostics-golden:${generatedAt}`;
  const reportOnly = options.reportOnly !== false;
  const results = fixtures.map((fixture, index) => evaluateCanonicalAnswerGolden({
    fixture,
    index,
    runId,
    generatedAt,
    reportOnly
  }));
  const diagnostics = results.map((result) => result.record);
  const failures = results.filter((result) => !result.ok);
  const target = options.target ? resolveWorkspacePath(options.target, context) : undefined;
  const recorded = options.record ? recordAnswerDiagnostics(diagnostics, { target }) : [];
  const summaryTarget = options.summaryTarget
    ? resolveWorkspacePath(options.summaryTarget, context)
    : answerDiagnosticGoldenRunsPath();
  const summaryRecord = summarizeAnswerDiagnosticRun({
    runType: "canonicalGolden",
    runId,
    generatedAt,
    fixtureSource: toPosix(fixturesPath),
    results,
    diagnostics,
    failures,
    recorded,
    reportOnly,
    summary: { byKind: countBy(results, (result) => result.kind) }
  });
  const summaryRecorded = options.recordSummary !== false
    ? recordAnswerDiagnosticGoldenRun(summaryRecord, { target: summaryTarget })
    : null;
  return {
    ok: failures.length === 0,
    generatedAt,
    source: toPosix(fixturesPath),
    runId,
    summary: {
      fixtures: results.length,
      passed: results.filter((result) => result.ok).length,
      failed: failures.length,
      byKind: countBy(results, (result) => result.kind),
      byExpectedStatus: countBy(results, (result) => result.expectedStatus),
      byStatus: countBy(diagnostics, (record) => record.status),
      warningRecords: diagnostics.filter((record) => record.warning).length,
      blockingRecords: diagnostics.filter((record) => record.blocking).length,
      reportOnly,
      recorded: recorded.length,
      target: target ? toPosix(target) : null,
      summaryRecorded: Boolean(summaryRecorded),
      summaryTarget: options.recordSummary !== false ? toPosix(summaryTarget) : null
    },
    failures: failures.map(({ record, fixtureId, expectedStatus, errors }) => ({
      id: fixtureId,
      expectedStatus,
      actualStatus: record.status,
      errors,
      diagnostic: compactAnswerDiagnostic(record)
    })),
    records: options.includeRecords ? results.map(({ record, fixtureId, kind, description, ok, expectedStatus, errors, recall }) => ({
      id: fixtureId,
      kind,
      description,
      ok,
      expectedStatus,
      actualStatus: record.status,
      errors,
      recall,
      diagnostic: compactAnswerDiagnostic(record)
    })) : []
  };
}

export function runGoldenAnswerGeneration(options = {}, context = {}) {
  const reportOnly = options.strict ? false : options.reportOnly !== false;
  const generatedAt = options.generatedAt || new Date().toISOString();
  const runId = options.runId || `golden-answer-generation:${generatedAt}`;
  const fixturesPath = resolveWorkspacePath(options.fixtures || context.defaultFixturesPath, context);
  const fixtures = readFixtures(fixturesPath, "Golden answer generation fixtures");
  ensureAnswerDiagnosticsV2Index(options);
  const recalls = hybridRecallBatch(fixtures.map((fixture) => ({
    query: fixture.query,
    limit: fixture.recallLimit || fixture.limit || 8,
    minConfidence: fixture.minConfidence ?? 0.28,
    rebuildIndex: false
  })));
  const results = fixtures.map((fixture, index) => evaluateGoldenAnswerGeneration({
    fixture,
    index,
    recall: recalls[index],
    runId,
    generatedAt,
    reportOnly
  }));
  const diagnostics = results.map((result) => result.record);
  const failures = results.filter((result) => !result.ok);
  const target = options.target ? resolveWorkspacePath(options.target, context) : undefined;
  const recorded = options.record ? recordAnswerDiagnostics(diagnostics, { target }) : [];
  return {
    ok: failures.length === 0 && (!options.strict || diagnostics.every((record) => !record.blocking)),
    generatedAt,
    source: toPosix(fixturesPath),
    runId,
    summary: {
      fixtures: results.length,
      passed: results.filter((result) => result.ok).length,
      failed: failures.length,
      byStatus: countBy(diagnostics, (record) => record.status),
      controlRecords: diagnostics.filter((record) => record.expectedControl).length,
      warningRecords: diagnostics.filter((record) => record.warning).length,
      blockingRecords: diagnostics.filter((record) => record.blocking).length,
      strict: Boolean(options.strict),
      reportOnly,
      recorded: recorded.length,
      target: target ? toPosix(target) : null
    },
    failures: failures.map(({ fixtureId, expectedStatus, record, errors }) => ({
      id: fixtureId,
      expectedStatus,
      actualStatus: record.status,
      errors,
      diagnostic: compactAnswerDiagnostic(record)
    })),
    records: options.includeRecords ? results.map(({ fixtureId, ok, expectedStatus, errors, recall, record }) => ({
      id: fixtureId,
      control: record.expectedControl,
      ok,
      expectedStatus,
      actualStatus: record.status,
      errors,
      recall,
      diagnostic: compactAnswerDiagnostic(record)
    })) : []
  };
}

export function runAnswerBuilderShadowHarness(options = {}, context = {}) {
  if (String(options.action || "").toLowerCase() === "summary") {
    return analyzeAnswerBuilderShadowRuns(options);
  }

  const fixturesPath = resolveWorkspacePath(options.fixtures || context.defaultFixturesPath, context);
  const allFixtures = readFixtures(fixturesPath, "Answer builder shadow fixtures");
  const fixtures = allFixtures.filter((fixture) =>
    options.includeControls || !(fixture.control || fixture.expectedControl)
  );
  if (!fixtures.length) {
    throw new Error("Answer builder shadow run has no fixtures after filtering controls.");
  }

  ensureAnswerDiagnosticsV2Index(options);
  const generatedAt = options.generatedAt || new Date().toISOString();
  const runId = options.runId || `answer-builder-shadow:${generatedAt}`;
  const reportOnly = options.reportOnly !== false;
  const recalls = hybridRecallBatch(fixtures.map((fixture) => ({
    query: fixture.query,
    limit: fixture.recallLimit || fixture.limit || 8,
    minConfidence: fixture.minConfidence ?? 0.28,
    rebuildIndex: false
  })));
  const results = fixtures.map((fixture, index) => evaluateAnswerBuilderShadowFixture({
    fixture,
    index,
    recall: recalls[index],
    runId,
    generatedAt,
    reportOnly,
    options
  }));
  const diagnostics = results.map((result) => result.record);
  const failures = results.filter((result) => !result.ok);
  const diagnosticsTarget = options.target ? resolveWorkspacePath(options.target, context) : undefined;
  const recordedDiagnostics = options.recordDiagnostics
    ? recordAnswerDiagnostics(diagnostics, { target: diagnosticsTarget })
    : [];
  const summaryTarget = options.summaryTarget
    ? resolveWorkspacePath(options.summaryTarget, context)
    : answerBuilderShadowRunsPath();
  const summaryRecord = createAnswerBuilderShadowRun({
    generatedAt,
    runId,
    fixtureSource: fixturesPath,
    results,
    diagnostics,
    failures,
    reportOnly,
    liveDiagnosticsRecorded: recordedDiagnostics.length
  });
  const recordedSummary = options.recordSummary !== false
    ? recordAnswerBuilderShadowRun(summaryRecord, { target: summaryTarget })
    : null;
  return {
    ok: failures.length === 0,
    generatedAt,
    source: toPosix(fixturesPath),
    runId,
    summary: {
      fixtures: results.length,
      controlsSkipped: allFixtures.length - fixtures.length,
      passed: results.filter((result) => result.ok).length,
      failed: failures.length,
      byStatus: countBy(diagnostics, (record) => record.status),
      byFailureMode: countBy(diagnostics.flatMap((record) => record.failureModes), (mode) => mode),
      warningRecords: diagnostics.filter((record) => record.warning).length,
      blockingRecords: diagnostics.filter((record) => record.blocking).length,
      reportOnly,
      enforceExpected: Boolean(options.enforceExpected),
      failOnWarnings: Boolean(options.failOnWarnings),
      liveDiagnosticsRecorded: recordedDiagnostics.length,
      diagnosticsTarget: diagnosticsTarget && options.recordDiagnostics ? toPosix(diagnosticsTarget) : null,
      summaryRecorded: Boolean(recordedSummary),
      summaryTarget: options.recordSummary !== false ? toPosix(summaryTarget) : null
    },
    failures: failures.map(({ fixtureId, record, errors, generated }) => ({
      id: fixtureId,
      actualStatus: record.status,
      errors,
      answer: generated.answer,
      diagnostic: compactAnswerDiagnostic(record)
    })),
    records: options.includeRecords ? results.map(({ fixtureId, ok, errors, recall, generated, record }) => ({
      id: fixtureId,
      ok,
      errors,
      recall,
      generated,
      diagnostic: compactAnswerDiagnostic(record)
    })) : []
  };
}

export function runAdHocAnswerDiagnostic(args = {}) {
  const action = String(args.action || (args.answer ? "grade" : "analyze")).toLowerCase();
  if (action === "analyze" || action === "report" || action === "summary") {
    return analyzeAnswerDiagnostics(args);
  }
  if (!["grade", "record"].includes(action)) {
    throw new Error(`Unknown answer diagnostic action: ${action}`);
  }
  const recall = needsRecall(args)
    ? hybridRecall({
      query: args.query,
      limit: args.limit || 6,
      minConfidence: args.minConfidence ?? 0.28,
      rebuildIndex: args.rebuildIndex
    })
    : null;
  const runId = args.diagnosticRunId || args.runId || `ad-hoc-answer:${new Date().toISOString()}`;
  const diagnostic = createAnswerDiagnosticForRun({
    runType: "adHocLive",
    check: args,
    result: recall || {},
    answer: args.answer,
    evidence: args.evidence || args.results || recall?.results || [],
    runId,
    reportOnly: args.reportOnly !== false
  });
  const recorded = Boolean(args.recordDiagnostics || args.record || action === "record")
    ? recordAnswerDiagnostic(diagnostic)
    : null;
  return {
    ok: true,
    diagnostic,
    recorded,
    recall: recall ? {
      answerable: recall.answerable,
      confidence: recall.confidence,
      confidenceScore: recall.confidenceScore,
      resultCount: recall.results?.length || 0
    } : null
  };
}

function evaluateCanonicalAnswerGolden({ fixture, index, runId, generatedAt, reportOnly }) {
  const fixtureId = fixture.id || `fixture-${index + 1}`;
  const recall = fixture.useRecall
    ? hybridRecall({
      query: fixture.query,
      limit: fixture.recallLimit || fixture.limit || 8,
      minConfidence: fixture.minConfidence ?? 0.28,
      rebuildIndex: fixture.rebuildIndex
    })
    : null;
  const kind = fixture.kind || (fixture.useRecall ? "end-to-end-answer" : "status-contract");
  const expectedStatus = fixture.expectedStatus || "passed";
  const record = createAnswerDiagnosticForRun({
    runType: "canonicalGolden",
    check: fixture.check || fixture,
    result: fixture.result || recall || {},
    answer: fixture.answer,
    evidence: fixture.evidence || recall?.results || [],
    runId,
    generatedAt,
    reportOnly,
    fixtureId,
    fixtureKind: kind,
    expectedStatus
  });
  const { errors } = validateAnswerDiagnosticFixture(record, fixture);
  return {
    fixtureId,
    kind,
    description: fixture.description || null,
    expectedStatus,
    ok: errors.length === 0,
    errors,
    recall: recall ? recallSummary(recall) : null,
    record
  };
}

function evaluateGoldenAnswerGeneration({ fixture, index, recall, runId, generatedAt, reportOnly }) {
  const fixtureId = fixture.id || `golden-answer-${index + 1}`;
  const answer = fixture.canonicalAnswer || fixture.answer || "";
  const expectedStatus = fixture.expectedStatus || "passed";
  const record = createAnswerDiagnosticForRun({
    runType: "goldenAnswerGeneration",
    check: fixture,
    result: recall || {},
    answer,
    evidence: fixture.evidence ?? (fixture.useRetrievedEvidence === false ? [] : recall?.results || []),
    runId,
    generatedAt,
    reportOnly,
    fixtureId,
    expectedStatus,
    expectedControl: Boolean(fixture.control || fixture.expectedControl)
  });
  const { errors } = validateAnswerDiagnosticFixture(record, fixture);
  return {
    fixtureId,
    expectedStatus,
    ok: errors.length === 0,
    errors,
    recall: recallSummary(recall),
    record
  };
}

function evaluateAnswerBuilderShadowFixture({ fixture, index, recall, runId, generatedAt, reportOnly, options }) {
  const fixtureId = fixture.id || `answer-builder-shadow-${index + 1}`;
  const generated = buildAnswerFromEvidence({
    query: fixture.query,
    result: recall || {},
    evidence: recall?.results || [],
    maxEvidence: options.maxEvidence || fixture.recallLimit || fixture.limit || 8,
    maxFragments: options.maxFragments || 3,
    maxCharacters: options.maxCharacters || 900
  });
  const record = createAnswerDiagnosticForRun({
    runType: "answerBuilderShadow",
    check: {
      ...fixture,
      expectedAnswerTerms: fixture.shadowExpectedAnswerTerms || fixture.expectedAnswerTerms
    },
    result: recall || {},
    answer: generated.answer,
    evidence: generated.evidence,
    runId,
    generatedAt,
    reportOnly,
    fixtureId,
    expectedStatus: fixture.expectedStatus || "passed",
    expectedControl: false
  });
  record.builder = {
    strategy: generated.strategy,
    sourceCount: generated.sourceCount,
    selectedFragments: generated.selectedFragments
  };

  const errors = [];
  if (options.enforceExpected && record.status !== record.expectedStatus) {
    errors.push(`expected status ${record.expectedStatus}, got ${record.status}`);
  }
  if (options.failOnWarnings && record.warning) {
    errors.push(`answer builder shadow warning: ${record.status}`);
  }
  if (record.blocking) {
    errors.push(`answer builder shadow blocking diagnostic: ${record.status}`);
  }
  return {
    fixtureId,
    ok: errors.length === 0,
    errors,
    recall: recallSummary(recall),
    generated: {
      ok: generated.ok,
      strategy: generated.strategy,
      answer: generated.answer,
      sourceCount: generated.sourceCount,
      selectedFragments: generated.selectedFragments
    },
    record
  };
}

function ensureAnswerDiagnosticsV2Index(options = {}) {
  const state = hybridIndexState();
  if (options.rebuildIndex || options.rebuild || options.full || !state.exists || state.stale) {
    buildHybridIndex({ forceFull: Boolean(options.full) });
  }
}

function readFixtures(fixturesPath, label) {
  const fixtures = JSON.parse(fs.readFileSync(fixturesPath, "utf8"));
  if (!Array.isArray(fixtures) || !fixtures.length) {
    throw new Error(`${label} must be a non-empty JSON array.`);
  }
  return fixtures;
}

function resolveWorkspacePath(value, { projectRoot, defaultFixturesPath } = {}) {
  const candidate = String(value || "").trim();
  if (!candidate) {
    if (!defaultFixturesPath) {
      throw new Error("A default fixtures path is required.");
    }
    return defaultFixturesPath;
  }
  return path.isAbsolute(candidate) ? candidate : path.join(projectRoot || process.cwd(), candidate);
}

function recallSummary(recall) {
  return {
    answerable: Boolean(recall?.answerable),
    confidence: recall?.confidence || null,
    confidenceScore: recall?.confidenceScore ?? null,
    candidateCount: Array.isArray(recall?.results) ? recall.results.length : 0
  };
}

function needsRecall(args = {}) {
  return Boolean(args.query && !args.evidence && !args.results && args.useRecall !== false);
}

function countBy(items, getter) {
  return items.reduce((counts, item) => {
    const key = getter(item);
    if (!key) return counts;
    counts[key] = (counts[key] || 0) + 1;
    return counts;
  }, {});
}
