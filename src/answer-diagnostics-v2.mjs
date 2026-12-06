import {
  ANSWER_DIAGNOSTIC_LIMITED_ENFORCEMENT_STATUSES,
  ANSWER_DIAGNOSTIC_WARNING_ONLY_STATUSES,
  ANSWER_DIAGNOSTIC_VERSION,
  createAnswerDiagnostic
} from "./answer-diagnostics.mjs";

export const ANSWER_DIAGNOSTIC_RUN_TYPES = Object.freeze({
  canonicalGolden: {
    source: "answer-diagnostics-golden",
    sourceGroup: "answer-diagnostics-golden",
    fixtureKind: "status-contract",
    scope: "answerGroundingGolden"
  },
  goldenAnswerGeneration: {
    source: "golden-answer-generation",
    sourceGroup: "golden-answer-generation",
    fixtureKind: "answer-generation-golden",
    scope: "answerGrounding"
  },
  answerBuilderShadow: {
    source: "answer-builder-shadow",
    sourceGroup: "answer-builder-shadow",
    fixtureKind: "answer-builder-shadow",
    scope: "answerBuilderShadow"
  },
  adHocLive: {
    source: "shared_brain_answer_diagnostic",
    sourceGroup: "ad-hoc-live",
    scope: "answerGrounding"
  }
});

export const ANSWER_DIAGNOSTIC_SOURCE_GROUPS = Object.freeze([
  "golden-answer-generation",
  "answer-builder-shadow",
  "ad-hoc-live"
]);

export function answerDiagnosticSourceGroup(record = {}) {
  const source = String(record.source || "").trim();
  for (const runType of Object.values(ANSWER_DIAGNOSTIC_RUN_TYPES)) {
    if (source === runType.source) {
      return runType.sourceGroup;
    }
  }
  return "ad-hoc-live";
}

export function createAnswerDiagnosticForRun({
  runType,
  check = {},
  result = {},
  answer,
  evidence,
  runId,
  generatedAt,
  reportOnly = true,
  fixtureId,
  fixtureKind,
  expectedStatus,
  expectedControl,
  extra = {}
} = {}) {
  const definition = resolveRunType(runType);
  const record = createAnswerDiagnostic({
    check,
    result,
    answer,
    evidence,
    runId,
    source: definition.source,
    generatedAt,
    reportOnly
  });
  if (fixtureId) {
    record.id = `${record.id}:${fixtureId}`;
    record.fixtureId = fixtureId;
  }
  record.fixtureKind = fixtureKind || definition.fixtureKind || record.fixtureKind || null;
  if (expectedStatus) {
    record.expectedStatus = expectedStatus;
  }
  if (expectedControl !== undefined) {
    record.expectedControl = Boolean(expectedControl);
  }
  Object.assign(record, extra);
  return record;
}

export function summarizeAnswerDiagnosticRun({
  runType,
  runId,
  generatedAt,
  fixtureSource,
  results = [],
  diagnostics = [],
  failures = [],
  recorded = [],
  reportOnly = true,
  summary = {}
} = {}) {
  const definition = resolveRunType(runType);
  return {
    id: `${definition.source}-run:${runId}`,
    diagnosticVersion: ANSWER_DIAGNOSTIC_VERSION,
    scope: definition.scope,
    source: definition.source,
    sourceGroup: definition.sourceGroup,
    runId,
    generatedAt,
    ok: failures.length === 0,
    status: failures.length === 0 ? "passed" : "failed",
    fixtureSource,
    fixtureCount: results.length,
    passed: results.filter((result) => result.ok).length,
    failed: failures.length,
    byKind: countBy(results, (result) => result.kind || result.record?.fixtureKind),
    byExpectedStatus: countBy(results, (result) => result.expectedStatus || result.record?.expectedStatus),
    byActualStatus: countBy(diagnostics, (record) => record.status),
    warningRecords: diagnostics.filter((record) => record.warning).length,
    blockingRecords: diagnostics.filter((record) => record.blocking).length,
    reportOnly,
    liveDiagnosticsRecorded: recorded.length,
    enforcement: {
      limitedStatuses: [...ANSWER_DIAGNOSTIC_LIMITED_ENFORCEMENT_STATUSES],
      warningOnlyStatuses: [...ANSWER_DIAGNOSTIC_WARNING_ONLY_STATUSES]
    },
    failures: failures.map(({ fixtureId, expectedStatus, record, errors }) => ({
      id: fixtureId,
      expectedStatus,
      actualStatus: record?.status || null,
      errors: errors || []
    })),
    ...summary
  };
}

export function validateAnswerDiagnosticFixture(record, fixture = {}) {
  const expectedStatus = fixture.expectedStatus || record.expectedStatus || "passed";
  const errors = [];
  if (record.status !== expectedStatus) {
    errors.push(`expected status ${expectedStatus}, got ${record.status}`);
  }
  for (const mode of fixture.expectedFailureModes || []) {
    if (!record.failureModes.includes(mode)) {
      errors.push(`missing failureMode ${mode}`);
    }
  }
  if (fixture.expectedWarning !== undefined && Boolean(record.warning) !== Boolean(fixture.expectedWarning)) {
    errors.push(`expected warning ${Boolean(fixture.expectedWarning)}, got ${Boolean(record.warning)}`);
  }
  if (fixture.expectedBlocking !== undefined && Boolean(record.blocking) !== Boolean(fixture.expectedBlocking)) {
    errors.push(`expected blocking ${Boolean(fixture.expectedBlocking)}, got ${Boolean(record.blocking)}`);
  }
  return { expectedStatus, errors, ok: errors.length === 0 };
}

function resolveRunType(runType) {
  if (typeof runType === "string" && ANSWER_DIAGNOSTIC_RUN_TYPES[runType]) {
    return ANSWER_DIAGNOSTIC_RUN_TYPES[runType];
  }
  if (runType && typeof runType === "object") {
    return runType;
  }
  throw new Error(`Unknown Answer Diagnostics V2 run type: ${runType}`);
}

function countBy(items, getter) {
  return items.reduce((counts, item) => {
    const key = getter(item);
    if (!key) return counts;
    counts[key] = (counts[key] || 0) + 1;
    return counts;
  }, {});
}
