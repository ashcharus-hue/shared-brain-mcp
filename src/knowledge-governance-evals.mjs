import fs from "node:fs";
import path from "node:path";
import {
  applyConflictPolicy,
  authorityPolicy,
  destinationForType,
  governanceDecision,
  normalizeMemoryType,
  suggestMemoryType
} from "./knowledge-governance.mjs";
import { toPosix } from "./core.mjs";

// Deterministic, vault-free benchmark for the knowledge-governance classification
// and policy layer. Every case exercises a pure function, so the suite needs no
// hybrid index, no durable stores, and writes nothing. New cases here are the
// "memory classification positives, negatives, and ambiguous cases" called for in
// docs/shared-brain-os-growth-research-2026-06-03.md.

const EVAL_KINDS = Object.freeze([
  "classification",
  "governance",
  "destination",
  "normalize",
  "authority",
  "conflict-policy"
]);

export function knowledgeGovernanceEvalsPath(projectRoot) {
  return path.join(projectRoot || process.cwd(), "data", "knowledge-governance-evals.json");
}

export function runKnowledgeGovernanceEvals(options = {}, context = {}) {
  const fixturesPath = options.fixtures || knowledgeGovernanceEvalsPath(context.projectRoot);
  const fixtures = readFixtures(fixturesPath);
  const generatedAt = options.generatedAt || new Date().toISOString();
  const results = fixtures.map((fixture, index) => evaluateCase(fixture, index));
  const failures = results.filter((result) => !result.ok);
  return {
    ok: failures.length === 0,
    generatedAt,
    source: toPosix(fixturesPath),
    summary: {
      fixtures: results.length,
      passed: results.filter((result) => result.ok).length,
      failed: failures.length,
      byKind: countBy(results, (result) => result.kind),
      byExpectedType: countBy(
        results.filter((result) => result.expectedMemoryType !== undefined),
        (result) => String(result.expectedMemoryType)
      )
    },
    failures: failures.map((failure) => ({
      id: failure.id,
      kind: failure.kind,
      mismatches: failure.mismatches
    })),
    results
  };
}

function readFixtures(fixturesPath) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(fixturesPath, "utf8"));
  } catch (error) {
    throw new Error(`Unable to read knowledge governance eval fixtures (${fixturesPath}): ${error.message}`);
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(`Knowledge governance eval fixtures must be a non-empty array: ${fixturesPath}`);
  }
  return parsed;
}

function evaluateCase(fixture, index) {
  const id = fixture.id || `governance-eval-${index + 1}`;
  const kind = fixture.kind;
  if (!EVAL_KINDS.includes(kind)) {
    return failure(id, kind, [{ field: "kind", expected: EVAL_KINDS.join("|"), actual: kind }]);
  }
  const expect = fixture.expect || {};
  const actual = projectActual(fixture);
  const mismatches = diffExpectations(expect, actual);
  return {
    id,
    kind,
    ok: mismatches.length === 0,
    expectedMemoryType: kindCarriesMemoryType(kind) ? expect.memoryType : undefined,
    expected: expect,
    actual,
    mismatches
  };
}

function projectActual(fixture) {
  switch (fixture.kind) {
    case "classification": {
      const result = suggestMemoryType(fixture.content, fixture.args || {});
      return {
        memoryType: result.memoryType,
        ambiguous: result.ambiguous,
        confidence: result.confidence,
        matchedTypes: result.matches.map((match) => match.type)
      };
    }
    case "governance": {
      const decision = governanceDecision({ content: fixture.content, ...(fixture.args || {}) });
      return {
        memoryType: decision.memoryType,
        reviewRequired: decision.reviewRequired,
        requiresExplicitType: decision.requiresExplicitType,
        recommendedAction: decision.recommendedAction,
        recommendedDestination: decision.recommendedDestination
      };
    }
    case "destination":
      return { recommendedDestination: destinationForType(fixture.memoryType, fixture.content || "") };
    case "normalize":
      return { normalized: normalizeMemoryType(fixture.value) };
    case "authority": {
      const policy = authorityPolicy();
      return {
        topLayer: policy.order[0]?.layer ?? null,
        layerCount: policy.order.length,
        rulesInclude: policy.rules
      };
    }
    case "conflict-policy": {
      const policy = applyConflictPolicy(fixture.args || {});
      return {
        quarantined: policy.quarantined,
        reviewStatus: policy.reviewStatus,
        conflictCount: Array.isArray(policy.conflicts) ? policy.conflicts.length : 0
      };
    }
    default:
      return {};
  }
}

function diffExpectations(expect, actual) {
  const mismatches = [];
  for (const [field, expected] of Object.entries(expect)) {
    if (field === "rulesInclude") {
      const haystack = Array.isArray(actual.rulesInclude) ? actual.rulesInclude.join("\n").toLowerCase() : "";
      const missing = asArray(expected).filter((needle) => !haystack.includes(String(needle).toLowerCase()));
      if (missing.length) {
        mismatches.push({ field, expected, actual: `missing: ${missing.join(", ")}` });
      }
      continue;
    }
    if (field === "matchedTypes" || field === "matchedTypesInclude") {
      const present = Array.isArray(actual.matchedTypes) ? actual.matchedTypes : [];
      const missing = asArray(expected).filter((type) => !present.includes(type));
      if (missing.length) {
        mismatches.push({ field, expected, actual: present });
      }
      continue;
    }
    if (!Object.is(expected, actual[field])) {
      mismatches.push({ field, expected, actual: actual[field] });
    }
  }
  return mismatches;
}

function kindCarriesMemoryType(kind) {
  return kind === "classification" || kind === "governance";
}

function asArray(value) {
  return Array.isArray(value) ? value : [value];
}

function failure(id, kind, mismatches) {
  return { id, kind, ok: false, expected: {}, actual: {}, mismatches };
}

function countBy(items, keyFn) {
  const counts = {};
  for (const item of items) {
    const key = keyFn(item);
    if (key === undefined || key === null) continue;
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}
