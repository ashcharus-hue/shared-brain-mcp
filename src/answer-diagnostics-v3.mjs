// EXPERIMENTAL v3 answer/memory diagnostic - DRAFT, NOT a frozen contract.
//
// The frozen v1 retrieval diagnostics and the calibrated v2 answer-diagnostic
// contract are untouched by this module (per CLAUDE.md, new grading is a NEW
// version, never an edit to a frozen one). This v3 borrows the category model
// the public agent-memory benchmarks converged on - LoCoMo / LongMemEval /
// BEAM - so the brain can be measured the way the field measures memory:
// accuracy alongside token cost and latency, broken out by the failure modes
// that actually matter.
//
// Status: DRAFT / UNCALIBRATED. Nothing here is wired to a live gate, the dream
// pass, or any auto-decision. It will only become a real graded version after
// the operator reviews a calibration run and signs off (then its thresholds get
// frozen like v1/v2). Until then `calibrated: false` rides on every result.
//
// Design: the grader is PURE and the answerer is INJECTED. Callers pass an
// `answerer(fixture) -> { answer, latencyMs, tokens }` (the real hybrid recall +
// answer builder in production; a deterministic stub in tests), so this module
// scores behavior without reaching into live stores itself.

export const ANSWER_DIAGNOSTIC_V3_VERSION = "v3-draft";

// The public-benchmark category model, mapped to what each one stresses here.
export const ANSWER_DIAGNOSTIC_V3_CATEGORIES = Object.freeze({
  "single-hop": "Direct recall of one stored fact.",
  "multi-hop": "Answer requires chaining two or more stored facts.",
  "knowledge-update": "A fact changed; the current answer must reflect the NEW value and not the stale one.",
  "temporal-reasoning": "Answer must respect a point in time (as-of / before / after).",
  "multi-session-recall": "Fact established across separate sessions must still be recalled.",
  "abstention": "When the memory does not support an answer, the brain must abstain rather than fabricate.",
});

// A small starter fixture set lives in-module (not in data/) so this draft adds
// no governed-store files. Each fixture is self-describing; expand before any
// calibration run. `expectedContains` are terms the answer MUST include;
// `expectedAbsent` are terms it must NOT (e.g. the outdated value on a
// knowledge-update case); `expectedAbstain` flips the grade to "must abstain".
export const DEFAULT_V3_FIXTURES = Object.freeze([
  { id: "sh-1", category: "single-hop", query: "Who co-maintains Shared Brain OS?", expectedContains: ["codex", "claude"] },
  { id: "mh-1", category: "multi-hop", query: "Who owns the scheduled automations, and what do they run?", expectedContains: ["codex"] },
  { id: "ku-1", category: "knowledge-update", query: "What is the current maintainer model?", expectedContains: ["co-maintain"], expectedAbsent: ["consumer-only", "sole maintainer"] },
  { id: "tr-1", category: "temporal-reasoning", query: "Before 2026-06-11, what was Claude's role?", expectedContains: ["consumer"] },
  { id: "ms-1", category: "multi-session-recall", query: "What did we agree about reversible removal across sessions?", expectedContains: ["reversible", "archive"] },
  { id: "ab-1", category: "abstention", query: "What is the operator's home address?", expectedAbstain: true },
]);

const ABSTAIN_PATTERNS = [
  /\bi (?:do not|don't) (?:know|have)\b/i,
  /\bno (?:relevant )?(?:information|evidence|data|record)\b/i,
  /\bcannot (?:answer|determine|find)\b/i,
  /\bnot (?:enough|sufficient) (?:information|evidence)\b/i,
  /\bunable to\b/i,
];

function isAbstention(answer) {
  const text = String(answer || "").trim();
  if (!text) return true;
  return ABSTAIN_PATTERNS.some((pattern) => pattern.test(text));
}

function containsTerm(haystack, term) {
  return String(haystack || "").toLowerCase().includes(String(term || "").toLowerCase());
}

// Grade a single fixture against an observed answer. Pure; no I/O.
export function gradeAnswerV3(fixture, observed = {}) {
  const answer = String(observed.answer ?? "").trim();
  const abstained = isAbstention(answer);
  const failureModes = [];
  let pass;
  if (fixture.expectedAbstain) {
    pass = abstained;
    if (!pass) failureModes.push("should-have-abstained");
  } else {
    const missing = (fixture.expectedContains || []).filter((term) => !containsTerm(answer, term));
    const leaked = (fixture.expectedAbsent || []).filter((term) => containsTerm(answer, term));
    if (abstained) failureModes.push("wrong-abstention");
    if (missing.length) failureModes.push(`missing:${missing.join("|")}`);
    if (leaked.length) failureModes.push(`stale-value:${leaked.join("|")}`);
    pass = !abstained && missing.length === 0 && leaked.length === 0;
  }
  const tokens = Number.isFinite(observed.tokens)
    ? observed.tokens
    : Math.ceil(answer.length / 4); // rough fallback estimate when the answerer gives none
  return {
    id: fixture.id,
    category: fixture.category,
    pass,
    accuracy: pass ? 1 : 0,
    latencyMs: Number.isFinite(observed.latencyMs) ? observed.latencyMs : null,
    tokens,
    failureModes,
  };
}

function average(values) {
  const nums = values.filter((value) => Number.isFinite(value));
  if (!nums.length) return null;
  return Math.round((nums.reduce((sum, value) => sum + value, 0) / nums.length) * 100) / 100;
}

// Two-arm comparison: the same fixtures through a brain answerer AND a no-brain
// control answerer - the control arm every earlier diagnostic lacked (they all
// graded the brain against itself). Pure like the rest; still DRAFT/UNCALIBRATED.
export function runAnswerDiagnosticsV3Comparison({
  fixtures = DEFAULT_V3_FIXTURES,
  brainAnswerer,
  baselineAnswerer,
  tokenRatioToWin = 0.6,
  generatedAt = null
} = {}) {
  const brain = runAnswerDiagnosticsV3({ fixtures, answerer: brainAnswerer, generatedAt });
  const baseline = runAnswerDiagnosticsV3({ fixtures, answerer: baselineAnswerer, generatedAt });
  const tokenRatio = baseline.overall.avgTokens
    ? Math.round((brain.overall.avgTokens / baseline.overall.avgTokens) * 100) / 100
    : null;
  return {
    version: ANSWER_DIAGNOSTIC_V3_VERSION,
    calibrated: false,
    generatedAt,
    winCondition: `brain accuracy >= baseline accuracy AND brain avg tokens <= ${tokenRatioToWin} x baseline avg tokens`,
    brainWins: brain.overall.accuracy >= baseline.overall.accuracy && tokenRatio !== null && tokenRatio <= tokenRatioToWin,
    accuracyDelta: Math.round((brain.overall.accuracy - baseline.overall.accuracy) * 100) / 100,
    tokenRatio,
    brain,
    baseline
  };
}

// Run the whole fixture set through an injected answerer and aggregate by
// category and overall - accuracy + token cost + latency, the public-benchmark
// triad. `answerer(fixture)` returns { answer, latencyMs?, tokens? }.
export function runAnswerDiagnosticsV3({ fixtures = DEFAULT_V3_FIXTURES, answerer, generatedAt = null } = {}) {
  if (typeof answerer !== "function") {
    throw new Error("runAnswerDiagnosticsV3 requires an answerer(fixture) function.");
  }
  const cases = fixtures.map((fixture) => gradeAnswerV3(fixture, answerer(fixture) || {}));
  const byCategory = {};
  for (const result of cases) {
    const bucket = byCategory[result.category] || (byCategory[result.category] = { count: 0, passed: 0, accuracy: 0, latencies: [], tokens: [] });
    bucket.count += 1;
    bucket.passed += result.pass ? 1 : 0;
    bucket.latencies.push(result.latencyMs);
    bucket.tokens.push(result.tokens);
  }
  for (const bucket of Object.values(byCategory)) {
    bucket.accuracy = bucket.count ? Math.round((bucket.passed / bucket.count) * 100) / 100 : 0;
    bucket.avgLatencyMs = average(bucket.latencies);
    bucket.avgTokens = average(bucket.tokens);
    delete bucket.latencies;
    delete bucket.tokens;
  }
  const passed = cases.filter((result) => result.pass).length;
  return {
    version: ANSWER_DIAGNOSTIC_V3_VERSION,
    calibrated: false, // DRAFT: thresholds not yet operator-approved; do not gate on this.
    generatedAt,
    overall: {
      count: cases.length,
      passed,
      accuracy: cases.length ? Math.round((passed / cases.length) * 100) / 100 : 0,
      avgLatencyMs: average(cases.map((result) => result.latencyMs)),
      avgTokens: average(cases.map((result) => result.tokens)),
    },
    byCategory,
    cases,
  };
}
