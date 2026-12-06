import crypto from "node:crypto";
import path from "node:path";
import { appendJsonl } from "./evidence-ledger.mjs";
import { config, nowIso, toPosix } from "./core.mjs";

export const RETRIEVAL_DIAGNOSTIC_VERSION = 1;
export const RETRIEVAL_DIAGNOSTIC_SCOPE = "retrievalEvidence";
export const RETRIEVAL_DIAGNOSTIC_CONTRACT = Object.freeze({
  diagnosticVersion: RETRIEVAL_DIAGNOSTIC_VERSION,
  scope: RETRIEVAL_DIAGNOSTIC_SCOPE,
  status: "frozen",
  frozenAt: "2026-06-09T10:20:52.404Z",
  freezeBasis: "10 clean post-calibration golden runs with no blocking, warning, repeated-weak, noisy, newly failing, newly weak, or unstable retrieval diagnostics.",
  v2Boundary: "Answer/prose grading must use diagnosticVersion 2 and must not reuse v1 retrieval-evidence status history."
});
export const RETRIEVAL_DIAGNOSTIC_STATUSES = Object.freeze([
  "passed",
  "expected-evidence-missing",
  "forbidden-evidence-present",
  "below-confidence-gate",
  "unexpected-answerable",
  "weak-evidence"
]);

export function retrievalDiagnosticsPath() {
  return path.join(config.paths.root, "data", "retrieval-diagnostics.jsonl");
}

export function createRetrievalDiagnostic({
  check = {},
  result = {},
  runId = `retrieval:${nowIso()}`,
  source = "shared-brain-recall",
  generatedAt = nowIso(),
  warningOnlyWeakEvidence = true
} = {}) {
  const expectedAny = normalizeTerms(check.expected);
  const expectedAll = normalizeTerms(check.expectedAll);
  const forbiddenTerms = normalizeTerms(check.mustNotContain);
  const rejected = Array.isArray(result.rejected) ? result.rejected : [];
  const candidates = Array.isArray(result.results) ? result.results : [];
  const fullText = normalizeSearchText(result);
  const expectedAnyMatches = expectedAny.filter((term) => includesTerm(fullText, term));
  const expectedAllMatches = expectedAll.filter((term) => includesTerm(fullText, term));
  const expectedAllMissing = expectedAll.filter((term) => !includesTerm(fullText, term));
  const expectedAnyMissing = expectedAny.length && expectedAnyMatches.length === 0 ? expectedAny : [];
  const forbiddenMatches = forbiddenTerms.filter((term) => includesTerm(fullText, term));
  const candidateEvidence = candidates.map((candidate, index) => summarizeCandidate(candidate, index + 1, {
    expectedTerms: [...expectedAny, ...expectedAll],
    forbiddenTerms
  }));
  const matchedEvidence = candidateEvidence.filter((candidate) =>
    candidate.matchedExpectedTerms.length || candidate.matchedForbiddenTerms.length
  );
  const expectedMatchedEvidence = candidateEvidence.filter((candidate) => candidate.matchedExpectedTerms.length);
  const bestExpectedRank = expectedMatchedEvidence.length
    ? Math.min(...expectedMatchedEvidence.map((candidate) => candidate.rank))
    : null;

  const expectedAnswerable = check.answerable !== false;
  const actualAnswerable = Boolean(result.answerable);
  const threshold = Number(result.threshold ?? check.minConfidence ?? 0.28);
  const confidenceScore = Number(result.confidenceScore ?? 0);
  const failureModes = [];
  const weakSignals = [];

  let status = "passed";
  if (!expectedAnswerable && actualAnswerable) {
    status = "unexpected-answerable";
    failureModes.push("selected");
  } else if (expectedAnswerable && !actualAnswerable) {
    status = "below-confidence-gate";
    failureModes.push("missing");
  } else if (forbiddenMatches.length) {
    status = "forbidden-evidence-present";
    failureModes.push(...forbiddenMatches.some((term) => /stale|expired|superseded|historical/i.test(term)) ? ["stale"] : ["selected"]);
  } else if (expectedAnyMissing.length || expectedAllMissing.length) {
    status = "expected-evidence-missing";
    failureModes.push("missing");
    if (candidates.length) failureModes.push("noisy");
  }

  const hasExpectations = expectedAny.length > 0 || expectedAll.length > 0;
  if (status === "passed" && expectedAnswerable && actualAnswerable && hasExpectations) {
    if (bestExpectedRank !== null && bestExpectedRank > Number(check.maxStrongRank || 3)) {
      weakSignals.push({ type: "rankedTooLow", bestExpectedRank, thresholdRank: Number(check.maxStrongRank || 3) });
    }
    if (expectedMatchedEvidence.length === 1 && candidates.length > 3 && !isStrongSingleEvidence(expectedMatchedEvidence[0], {
      expectedAny,
      expectedAll,
      check
    })) {
      weakSignals.push({
        type: "thinEvidence",
        matchedEvidenceCount: 1,
        candidateCount: candidates.length,
        matchedTerms: expectedMatchedEvidence[0].matchedExpectedTerms.length,
        rank: expectedMatchedEvidence[0].rank,
        score: expectedMatchedEvidence[0].score,
        snippetLength: expectedMatchedEvidence[0].snippetLength
      });
    }
    if (Number.isFinite(confidenceScore) && Number.isFinite(threshold) && confidenceScore < threshold + Number(check.weakConfidenceMargin || 0.08)) {
      weakSignals.push({ type: "lowConfidenceMargin", confidenceScore, threshold });
    }
    if (weakSignals.length) {
      status = "weak-evidence";
      failureModes.push(...weakSignals.map((signal) => signal.type === "rankedTooLow" ? "rankedTooLow" : signal.type));
      if (expectedMatchedEvidence.length) failureModes.push("selected");
    }
  }

  for (const rejectedItem of rejected) {
    const rejectedText = normalizeSearchText(rejectedItem);
    if ([...expectedAny, ...expectedAll].some((term) => includesTerm(rejectedText, term))) {
      failureModes.push("rejected");
      break;
    }
  }

  const blocking = !["passed", "weak-evidence"].includes(status);
  return {
    id: `retrieval-diagnostic:${sha256(`${runId}\n${check.query || result.query || ""}`).slice(0, 18)}`,
    diagnosticVersion: RETRIEVAL_DIAGNOSTIC_VERSION,
    scope: RETRIEVAL_DIAGNOSTIC_SCOPE,
    source,
    runId,
    generatedAt,
    query: String(check.query || result.query || ""),
    status,
    blocking,
    warning: status === "weak-evidence" && warningOnlyWeakEvidence,
    answerable: {
      expected: expectedAnswerable,
      actual: actualAnswerable
    },
    confidence: {
      label: result.confidence || null,
      score: numberOrNull(confidenceScore),
      threshold: numberOrNull(threshold)
    },
    expectations: {
      anyOf: expectedAny,
      allOf: expectedAll,
      mustNotContain: forbiddenTerms,
      matchedAnyOf: expectedAnyMatches,
      matchedAllOf: expectedAllMatches,
      missingAnyOf: expectedAnyMissing,
      missingAllOf: expectedAllMissing,
      forbiddenMatches
    },
    failureModes: unique(failureModes),
    weakSignals,
    evidence: candidateEvidence,
    resultSummary: summarizeResult(result, candidateEvidence),
    message: diagnosticMessage({
      status,
      query: check.query || result.query,
      expectedAnyMissing,
      expectedAllMissing,
      forbiddenMatches,
      confidenceScore,
      threshold,
      weakSignals
    })
  };
}

export function recordRetrievalDiagnostic(record, options = {}) {
  return appendJsonl(options.target || retrievalDiagnosticsPath(), record);
}

export function recordRetrievalDiagnostics(records, options = {}) {
  const target = options.target || retrievalDiagnosticsPath();
  return records.map((record) => recordRetrievalDiagnostic(record, { target }));
}

export function assertRetrievalDiagnostic(record) {
  if (record?.blocking) {
    throw new Error(record.message || `Retrieval diagnostic failed: ${record.status}`);
  }
}

function summarizeCandidate(candidate, rank, { expectedTerms = [], forbiddenTerms = [] } = {}) {
  const text = normalizeSearchText(candidate);
  const matchedExpectedTerms = expectedTerms.filter((term) => includesTerm(text, term));
  const matchedForbiddenTerms = forbiddenTerms.filter((term) => includesTerm(text, term));
  return {
    rank,
    store: candidate.store || null,
    kind: candidate.kind || null,
    id: candidate.id || null,
    title: candidate.title || candidate.name || candidate.threadName || null,
    path: toPosix(String(candidate.absolutePath || candidate.path || candidate.root || candidate.workspaceRoot || "")) || null,
    score: numberOrNull(candidate.score),
    confidence: candidate.confidence || null,
    retrievalSignals: Array.isArray(candidate.retrievalSignals) ? candidate.retrievalSignals : [],
    sourceRanks: Array.isArray(candidate.sourceRanks) ? candidate.sourceRanks : [],
    matchedExpectedTerms,
    matchedForbiddenTerms,
    snippetLength: String(candidate.snippet || candidate.output || "").length
  };
}

function summarizeResult(result, evidence) {
  const signals = unique(evidence.flatMap((item) => item.retrievalSignals || []));
  const stores = unique(evidence.map((item) => item.store).filter(Boolean));
  return {
    candidateCount: evidence.length,
    matchedCandidateCount: evidence.filter((item) => item.matchedExpectedTerms.length || item.matchedForbiddenTerms.length).length,
    retrievalSignals: signals,
    stores,
    topScore: numberOrNull(evidence[0]?.score),
    message: result.message || null
  };
}

function isStrongSingleEvidence(evidence, { expectedAny = [], expectedAll = [], check = {} } = {}) {
  if (!evidence) return false;
  const rank = Number(evidence.rank);
  const score = Number(evidence.score);
  const snippetLength = Number(evidence.snippetLength || 0);
  const matchedTerms = Array.isArray(evidence.matchedExpectedTerms) ? evidence.matchedExpectedTerms.length : 0;
  const strongRank = Number(check.maxStrongRank || 3);
  const strongScore = Number(check.minStrongEvidenceScore || 0.75);
  const strongSnippetLength = Number(check.minStrongSnippetLength || 240);
  const structuredEvidence = ["codex", "knowledgeGraph", "memoryCache"].includes(String(evidence.store || ""));
  const requiredTerms = expectedAll.length
    ? expectedAll.length
    : Math.min(expectedAny.length || 1, Number(check.minStrongMatchedTerms || 2));
  return rank <= strongRank
    && score >= strongScore
    && (structuredEvidence || snippetLength >= strongSnippetLength)
    && matchedTerms >= requiredTerms;
}

function diagnosticMessage({
  status,
  query,
  expectedAnyMissing,
  expectedAllMissing,
  forbiddenMatches,
  confidenceScore,
  threshold,
  weakSignals
}) {
  if (status === "expected-evidence-missing") {
    const missing = [...expectedAnyMissing, ...expectedAllMissing].join(", ");
    return `${query} did not retrieve expected evidence: ${missing}`;
  }
  if (status === "forbidden-evidence-present") {
    return `${query} retrieved forbidden evidence term: ${forbiddenMatches.join(", ")}`;
  }
  if (status === "below-confidence-gate") {
    return `${query} was below confidence gate (${confidenceScore} < ${threshold})`;
  }
  if (status === "unexpected-answerable") {
    return `${query} should be rejected by confidence gate`;
  }
  if (status === "weak-evidence") {
    return `${query} passed with weak evidence: ${weakSignals.map((signal) => signal.type).join(", ")}`;
  }
  return `${query} passed retrieval diagnostics.`;
}

function normalizeTerms(value) {
  if (!Array.isArray(value)) return [];
  return value.map((term) => String(term || "").trim()).filter(Boolean);
}

function normalizeSearchText(value) {
  return JSON.stringify(value || {}).toLowerCase();
}

function includesTerm(text, term) {
  const rawHaystack = String(text || "").toLowerCase();
  const rawNeedle = String(term || "").toLowerCase();
  if (!rawNeedle) return false;
  if (rawHaystack.includes(rawNeedle)) return true;
  const normalizedNeedle = comparableText(rawNeedle);
  if (!normalizedNeedle) return false;
  const normalizedHaystack = comparableText(rawHaystack);
  if (normalizedHaystack.includes(normalizedNeedle)) return true;
  // Order-preserving multi-word match only: never fall through to an unordered
  // bag-of-tokens subset test, which would treat 'old password' as present when
  // 'old' and 'password' merely appear in unrelated fields, producing false
  // forbidden-evidence-present hits on the frozen v1 status surface.
  return false;
}

function unique(items) {
  return [...new Set(items.filter(Boolean))];
}

function numberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function sha256(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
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
