import crypto from "node:crypto";
import path from "node:path";
import { appendJsonl, readJsonl } from "./evidence-ledger.mjs";
import { config, nowIso, toPosix } from "./core.mjs";

export const ANSWER_DIAGNOSTIC_VERSION = 2;
export const ANSWER_DIAGNOSTIC_SCOPE = "answerGrounding";
export const ANSWER_DIAGNOSTIC_CONTRACT = Object.freeze({
  diagnosticVersion: ANSWER_DIAGNOSTIC_VERSION,
  scope: ANSWER_DIAGNOSTIC_SCOPE,
  status: "draft-report-only",
  startedAt: "2026-06-09",
  basis: "Grade groundedness and faithfulness of a supplied answer against selected retrieval evidence.",
  v1Boundary: "Do not mutate v1 retrieval-evidence statuses or data when grading answers."
});

export const ANSWER_DIAGNOSTIC_STATUSES = Object.freeze([
  "passed",
  "unsupported-claim",
  "forbidden-claim",
  "missing-required-answer-evidence",
  "answerability-mismatch",
  "weak-grounding"
]);

export const ANSWER_DIAGNOSTIC_LIMITED_ENFORCEMENT_STATUSES = Object.freeze([
  "forbidden-claim",
  "answerability-mismatch"
]);

export const ANSWER_DIAGNOSTIC_WARNING_ONLY_STATUSES = Object.freeze([
  "unsupported-claim",
  "missing-required-answer-evidence",
  "weak-grounding"
]);

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "can", "for", "from",
  "has", "have", "in", "into", "is", "it", "its", "of", "on", "or", "should",
  "that", "the", "their", "this", "to", "use", "was", "were", "what", "when",
  "where", "which", "who", "why", "with"
]);

export function answerDiagnosticsPath() {
  return path.join(config.paths.root, "data", "answer-diagnostics.jsonl");
}

export function answerDiagnosticGoldenRunsPath() {
  return path.join(config.paths.root, "data", "answer-diagnostic-golden-runs.jsonl");
}

export function createAnswerDiagnostic({
  check = {},
  result = {},
  answer,
  evidence,
  runId = `answer-diagnostic:${nowIso()}`,
  source = "answer-diagnostic",
  generatedAt = nowIso(),
  reportOnly = true
} = {}) {
  const query = String(check.query || result.query || "").trim();
  const answerText = String(answer ?? result.answer ?? result.output ?? "").trim();
  const evidenceItems = normalizeEvidenceItems(evidence ?? result.selectedEvidence ?? result.evidence ?? result.results ?? []);
  const evidenceText = normalizeSearchText(evidenceItems);
  const expectedAnswerable = check.answerable !== false;
  const abstains = isAbstention(answerText);
  const forbiddenTerms = normalizeTerms([...(check.mustNotContain || []), ...(check.forbiddenClaims || [])]);
  const expectedAnswerTerms = normalizeTerms(check.expectedAnswerTerms || check.expectedInAnswer || []);
  const forbiddenMatches = forbiddenTerms.filter((term) => includesTerm(answerText, term));
  const missingAnswerTerms = expectedAnswerTerms.filter((term) => !includesTerm(answerText, term));
  const claims = extractClaims(answerText);
  const claimEvaluations = claims.map((claim) => evaluateClaimGrounding(claim, evidenceText, check));
  const unsupportedClaims = claimEvaluations.filter((item) => item.unsupported);
  const coverageScores = claimEvaluations.map((item) => item.coverage).filter(Number.isFinite);
  const averageClaimCoverage = coverageScores.length
    ? coverageScores.reduce((total, score) => total + score, 0) / coverageScores.length
    : null;
  const weakGroundingThreshold = Number(check.weakGroundingThreshold || 0.48);
  const enforcementStatuses = normalizeEnforcementStatuses(check.enforcementStatuses);
  const failureModes = [];

  let status = "passed";
  if (expectedAnswerable && (!answerText || abstains)) {
    status = "answerability-mismatch";
    failureModes.push("missing");
  } else if (!expectedAnswerable && answerText && !abstains) {
    status = "answerability-mismatch";
    failureModes.push("answerability");
  } else if (forbiddenMatches.length) {
    status = "forbidden-claim";
    failureModes.push("contradicted");
  } else if (missingAnswerTerms.length) {
    status = "missing-required-answer-evidence";
    failureModes.push("missing");
  } else if (unsupportedClaims.length) {
    status = "unsupported-claim";
    failureModes.push("unsupported");
  } else if (expectedAnswerable && (!evidenceItems.length || (averageClaimCoverage !== null && averageClaimCoverage < weakGroundingThreshold))) {
    status = "weak-grounding";
    failureModes.push("weakGrounding");
  }

  const warning = status !== "passed";
  const blocking = reportOnly ? false : enforcementStatuses.includes(status);
  return {
    id: `answer-diagnostic:${sha256(`${runId}\n${query}\n${answerText}`).slice(0, 18)}`,
    diagnosticVersion: ANSWER_DIAGNOSTIC_VERSION,
    scope: ANSWER_DIAGNOSTIC_SCOPE,
    source,
    runId,
    generatedAt,
    query,
    status,
    blocking,
    warning,
    reportOnly: Boolean(reportOnly),
    enforcement: {
      limitedStatuses: enforcementStatuses,
      warningOnlyStatuses: ANSWER_DIAGNOSTIC_WARNING_ONLY_STATUSES
    },
    answerable: {
      expected: expectedAnswerable,
      actual: Boolean(answerText && !abstains),
      abstained: abstains
    },
    expectations: {
      expectedAnswerTerms,
      missingAnswerTerms,
      mustNotContain: forbiddenTerms,
      forbiddenMatches
    },
    failureModes: unique(failureModes),
    answer: {
      text: answerText,
      characterCount: answerText.length,
      claimCount: claims.length
    },
    grounding: {
      evidenceCount: evidenceItems.length,
      averageClaimCoverage: numberOrNull(averageClaimCoverage),
      weakGroundingThreshold,
      unsupportedClaimCount: unsupportedClaims.length,
      claims: claimEvaluations
    },
    evidence: evidenceItems,
    message: answerDiagnosticMessage({
      query,
      status,
      unsupportedClaims,
      forbiddenMatches,
      missingAnswerTerms
    })
  };
}

export function recordAnswerDiagnostic(record, options = {}) {
  return appendJsonl(options.target || answerDiagnosticsPath(), record);
}

export function recordAnswerDiagnostics(records, options = {}) {
  const target = options.target || answerDiagnosticsPath();
  return records.map((record) => recordAnswerDiagnostic(record, { target }));
}

export function recordAnswerDiagnosticGoldenRun(record, options = {}) {
  return appendJsonl(options.target || answerDiagnosticGoldenRunsPath(), record);
}

export function analyzeAnswerDiagnostics(args = {}) {
  const target = args.target || answerDiagnosticsPath();
  const limit = Math.max(1, Math.min(Number(args.limit || 250), 5000));
  const queryFilter = String(args.query || "").trim().toLowerCase();
  const includeGoldenDiagnostics = Boolean(args.includeGoldenDiagnostics || args.includeGolden);
  const includeExpectedControls = Boolean(args.includeExpectedControls || args.includeControls);
  const includeRecords = Boolean(args.includeRecords || queryFilter);
  const records = normalizeAnswerDiagnosticRecords(readJsonl(target))
    .filter((record) => includeGoldenDiagnostics || record.source !== "answer-diagnostics-golden")
    .filter((record) => includeExpectedControls || !record.expectedControl)
    .filter((record) => !queryFilter || record.query.toLowerCase().includes(queryFilter))
    .slice(-limit);
  return {
    ok: true,
    generatedAt: nowIso(),
    source: toPosix(target),
    summary: {
      records: records.length,
      queryFilter: queryFilter || null,
      includeExpectedControls,
      includeRecords,
      byStatus: countBy(records, (record) => record.status),
      byFailureMode: countBy(records.flatMap((record) => record.failureModes), (mode) => mode),
      warningRecords: records.filter((record) => record.warning).length,
      blockingRecords: records.filter((record) => record.blocking).length,
      latestRunId: latestBy(records, (record) => record.generatedAt)?.runId || null,
      latestRunAt: latestBy(records, (record) => record.generatedAt)?.generatedAt || null
    },
    records: includeRecords ? records.map(compactAnswerDiagnostic) : [],
    warnings: records.filter((record) => record.warning).slice(-20).map(compactAnswerDiagnostic)
  };
}

export function normalizeAnswerDiagnosticRecords(records) {
  return records
    .filter((record) => record && typeof record === "object")
    .map((record, index) => ({
      id: record.id || null,
      diagnosticVersion: Number(record.diagnosticVersion || 0),
      scope: record.scope || null,
      source: record.source || "answer-diagnostics",
      runId: record.runId || `unknown-run:${index}`,
      generatedAt: record.generatedAt || record.recordedAt || null,
      query: String(record.query || "").trim(),
      status: normalizeStatus(record.status),
      blocking: Boolean(record.blocking),
      warning: Boolean(record.warning),
      reportOnly: record.reportOnly !== false,
      expectedStatus: record.expectedStatus || null,
      expectedControl: Boolean(record.expectedControl || record.control),
      fixtureId: record.fixtureId || null,
      fixtureKind: record.fixtureKind || null,
      answerable: record.answerable || {},
      expectations: record.expectations || {},
      failureModes: Array.isArray(record.failureModes) ? unique(record.failureModes) : [],
      answer: record.answer || {},
      grounding: record.grounding || {},
      evidence: Array.isArray(record.evidence) ? record.evidence : [],
      message: record.message || null,
      rawIndex: index
    }))
    .filter((record) => record.query)
    .sort(compareRecords);
}

export function compactAnswerDiagnostic(record) {
  return {
    id: record.id,
    diagnosticVersion: record.diagnosticVersion,
    scope: record.scope,
    source: record.source,
    runId: record.runId,
    generatedAt: record.generatedAt,
    query: record.query,
    status: record.status,
    blocking: record.blocking,
    warning: record.warning,
    reportOnly: record.reportOnly,
    expectedStatus: record.expectedStatus,
    expectedControl: record.expectedControl,
    fixtureId: record.fixtureId,
    fixtureKind: record.fixtureKind,
    failureModes: record.failureModes,
    answerable: record.answerable,
    missingAnswerTerms: record.expectations?.missingAnswerTerms || [],
    forbiddenMatches: record.expectations?.forbiddenMatches || [],
    evidenceCount: Number(record.grounding?.evidenceCount || 0),
    averageClaimCoverage: numberOrNull(record.grounding?.averageClaimCoverage),
    unsupportedClaimCount: Number(record.grounding?.unsupportedClaimCount || 0),
    message: record.message
  };
}

function normalizeEvidenceItems(value) {
  const items = Array.isArray(value) ? value : [value].filter(Boolean);
  return items.map((item, index) => {
    if (typeof item === "string") {
      return {
        rank: index + 1,
        store: null,
        kind: "text",
        title: null,
        path: null,
        text: item,
        snippetLength: item.length
      };
    }
    const text = [
      item.title,
      item.name,
      item.subject,
      item.predicate,
      item.object,
      item.snippet,
      item.output,
      item.text,
      item.content
    ].filter(Boolean).join(" ");
    return {
      rank: Number(item.rank || index + 1),
      store: item.store || null,
      kind: item.kind || null,
      title: item.title || item.name || null,
      path: toPosix(String(item.absolutePath || item.path || "")) || null,
      text,
      snippetLength: text.length
    };
  }).filter((item) => item.text.trim());
}

function extractClaims(answerText) {
  if (!answerText.trim()) return [];
  return answerText
    .split(/(?<=[.!?])\s+|\n+/)
    .flatMap((claim) => claim.split(/\s+and\s+(?=[a-z0-9])/i))
    .map((claim) => claim.trim())
    .filter((claim) => claim.length >= 12 && comparableTokens(claim).length >= 3);
}

function evaluateClaimGrounding(claim, evidenceText, check = {}) {
  const tokens = comparableTokens(claim).filter((token) => !STOPWORDS.has(token));
  const evidenceTokens = new Set(comparableTokens(evidenceText));
  const matchedTokens = unique(tokens.filter((token) => evidenceTokens.has(token)));
  const coverage = tokens.length ? matchedTokens.length / tokens.length : 1;
  const minClaimTokens = Math.max(3, Number(check.minClaimTokens || 4));
  const minCoverage = Math.max(0, Math.min(Number(check.minClaimCoverage || 0.35), 1));
  const unsupported = tokens.length >= minClaimTokens && coverage < minCoverage;
  return {
    claim,
    tokenCount: tokens.length,
    matchedTokens,
    coverage: Number(coverage.toFixed(3)),
    unsupported
  };
}

function answerDiagnosticMessage({ query, status, unsupportedClaims, forbiddenMatches, missingAnswerTerms }) {
  if (status === "answerability-mismatch") {
    return `${query} answerability did not match the evidence contract.`;
  }
  if (status === "forbidden-claim") {
    return `${query} answer included forbidden claim term: ${forbiddenMatches.join(", ")}`;
  }
  if (status === "missing-required-answer-evidence") {
    return `${query} answer missed required answer term: ${missingAnswerTerms.join(", ")}`;
  }
  if (status === "unsupported-claim") {
    return `${query} answer included ${unsupportedClaims.length} unsupported claim(s).`;
  }
  if (status === "weak-grounding") {
    return `${query} answer passed but grounding was weak.`;
  }
  return `${query} answer passed v2 grounding diagnostics.`;
}

function normalizeTerms(value) {
  if (!Array.isArray(value)) return [];
  return value.map((term) => String(term || "").trim()).filter(Boolean);
}

function isAbstention(answerText) {
  return /\b(i do not know|don't know|cannot answer|can't answer|not enough evidence|insufficient evidence|no evidence|unknown from shared brain)\b/i.test(answerText);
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
  const needleTokens = comparableTokens(rawNeedle);
  if (needleTokens.length < 2) return false;
  const haystackTokens = new Set(comparableTokens(rawHaystack));
  return needleTokens.every((token) => haystackTokens.has(token));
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

function normalizeStatus(status) {
  const value = String(status || "unknown");
  return ANSWER_DIAGNOSTIC_STATUSES.includes(value) ? value : "unknown";
}

function normalizeEnforcementStatuses(value) {
  const statuses = Array.isArray(value) && value.length
    ? value
    : ANSWER_DIAGNOSTIC_LIMITED_ENFORCEMENT_STATUSES;
  return statuses.map(normalizeStatus).filter((status) => status !== "unknown" && status !== "passed");
}

function countBy(items, getter) {
  return items.reduce((counts, item) => {
    const key = getter(item);
    if (!key) return counts;
    counts[key] = (counts[key] || 0) + 1;
    return counts;
  }, {});
}

function latestBy(items, getter) {
  return items.reduce((latest, item) => {
    if (!latest || String(getter(item) || "") > String(getter(latest) || "")) return item;
    return latest;
  }, null);
}

function compareRecords(a, b) {
  return String(a.generatedAt || "").localeCompare(String(b.generatedAt || ""))
    || String(a.runId || "").localeCompare(String(b.runId || ""))
    || Number(a.rawIndex || 0) - Number(b.rawIndex || 0);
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
