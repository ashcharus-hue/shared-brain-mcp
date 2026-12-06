// Brain-vs-baseline comparison harness (first version, 2026-07-06).
//
// Arm A (brain) is measured here automatically: real recall per golden question,
// wall-clock ms, evidence size, and expected-term coverage, plus the extractive
// cited answer. Arm B (a fresh default session with no brain) cannot be run by
// plain code, so this script emits a paste-ready prompt pack for the operator
// (or an agent session) and records both arms through the governed benchmark
// recorder so deltas live in data/shared-brain-benchmarks.jsonl.
//
// Win condition (the "keep optimising until it wins" line, previously undefined):
//   brain wins when coverage >= baseline correctness AND the brain session's
//   /context tokens <= 60% of the fresh-session baseline on the same questions.
//
// Usage:
//   node scripts/brain-vs-baseline.mjs                 report-only brain arm (default 10 questions)
//   node scripts/brain-vs-baseline.mjs --limit 20      bigger sample
//   node scripts/brain-vs-baseline.mjs --offset 3      shift the deterministic sample (held-out questions)
//   node scripts/brain-vs-baseline.mjs --record        also append a brain-arm benchmark record
//   node scripts/brain-vs-baseline.mjs --pack          print the operator prompt pack and exit
//   node scripts/brain-vs-baseline.mjs --record-baseline <file.json>
//       append an operator/session-measured arm record; file: { "arm": "baseline"|"brain-session",
//       "tokens": 123456, "wallMs": 60000, "correct": 8, "total": 10, "notes": "..." }
//       (the ledger also holds utility records with arm "session-overhead" and
//       "verdict-marginal"; the automatic mode below records arm "brain")

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

// Re-based to MARGINAL tokens 2026-07-06 (operator-directed, Codex concurred):
// both arms pay the same fixed session overhead (measured ONCE, 46,869 tokens,
// via a null do-nothing session — remeasure when the harness/runtime/tool
// loadout changes), so the raw ratio mispriced the brain. Marginal = measured
// tokens minus that overhead. Caveats recorded in the playbook: 60%-of-marginal
// is a weaker bar than 60%-of-raw, and the overhead constant treats the brain's
// own tool-schema load as arm-neutral.
//
// Correctness must be the SAME metric on BOTH arms (strict grading by one
// grader over both transcripts). Verdict runs must use questions NOT used for
// tuning: tune on the default sample, judge on a fresh --offset sample.
const WIN_CONDITION = "Brain wins when strict correctness (same grader, same rules, both arms) >= the baseline session's AND the brain session's MARGINAL context tokens (measured minus the recorded null-session overhead) are <= 60% of the baseline's marginal tokens on the same question set. Verdict runs use questions not previously used for tuning (--offset).";

function args() {
  const argv = process.argv.slice(2);
  const get = (flag) => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : null;
  };
  return {
    limit: Math.max(1, Number(get("--limit")) || 10),
    offset: Math.max(0, Number(get("--offset")) || 0),
    record: argv.includes("--record"),
    pack: argv.includes("--pack"),
    recordBaseline: get("--record-baseline")
  };
}

// The documented tuning protocol always uses the default 10-question sample;
// held-out verdict samples exclude THESE indexes regardless of the verdict
// run's own --limit (a complement computed against the verdict limit let
// tuning questions re-enter when limits differed).
const TUNING_SAMPLE_LIMIT = 10;

// Deterministic spread over the whole set (every k-th), so reruns compare like
// with like without any randomness. Any offset > 0 samples ONLY from the
// complement of the fixed tuning sample, so a held-out verdict run can never
// include tuning questions no matter which offset OR limit is picked (a plain
// stride shift overlapped on 4-6/10 questions for some offsets).
export function sampleQuestions(all, limit, offset = 0) {
  if (!offset) {
    if (all.length <= limit) return all;
    const step = all.length / limit;
    return Array.from({ length: limit }, (_, index) => all[Math.floor(index * step)]);
  }
  const tuningCount = Math.min(TUNING_SAMPLE_LIMIT, all.length);
  if (all.length <= tuningCount) {
    // Every question is a tuning question — a held-out run is impossible and
    // silently returning tuned questions would fake a clean verdict.
    throw new Error(`Held-out sample impossible: the question set (${all.length}) is not larger than the tuning sample (${tuningCount}). Add questions or run without --offset (tuning mode).`);
  }
  const tuningStep = all.length / tuningCount;
  const tuningSet = new Set(Array.from({ length: tuningCount }, (_, index) => Math.floor(index * tuningStep)));
  const rest = all.map((_, index) => index).filter((index) => !tuningSet.has(index));
  if (rest.length <= limit) return rest.map((index) => all[index]);
  const restStep = rest.length / limit;
  return Array.from({ length: limit }, (_, index) => all[rest[(Math.floor(index * restStep) + offset - 1) % rest.length]]);
}

// Coverage for one question: questions with no expected terms are UNGRADEABLE,
// not automatically covered (expected:[] previously counted as a pass and
// inflated the coverage rate).
export function questionCoverage(expected, evidenceText) {
  const haystack = String(evidenceText || "").toLowerCase();
  const terms = (expected || []).map(String);
  const found = terms.filter((term) => haystack.includes(term.toLowerCase()));
  return {
    expectedTerms: terms.length,
    foundTerms: found.length,
    gradeable: terms.length > 0,
    covered: terms.length > 0 && found.length === terms.length
  };
}

function estimateTokens(text) {
  return Math.round(String(text || "").length / 4);
}

async function main() {
  const options = args();
  const golden = JSON.parse(fs.readFileSync(path.join(projectRoot, "data", "golden-questions.json"), "utf8"));
  const questions = sampleQuestions(golden, options.limit, options.offset);

  if (options.pack) {
    printPack(questions);
    return;
  }

  const { toolBenchmark } = await import("../src/intelligence-registry.mjs");

  if (options.recordBaseline) {
    const payload = JSON.parse(fs.readFileSync(options.recordBaseline, "utf8"));
    const record = toolBenchmark({
      action: "record",
      type: "brain-vs-baseline",
      title: `brain-vs-baseline ${payload.arm || "baseline"} arm (operator-measured)`,
      prompt: `Golden sample of ${payload.total ?? questions.length} questions`,
      tokenUsage: { contextTokens: Number(payload.tokens) || null },
      latencyMs: Number(payload.wallMs) || null,
      qualityScore: payload.total ? Number(payload.correct) / Number(payload.total) : null,
      metrics: { arm: payload.arm || "baseline", correct: payload.correct ?? null, total: payload.total ?? null, winCondition: WIN_CONDITION },
      notes: payload.notes || ""
    });
    console.log(JSON.stringify({ recorded: record.id || true, arm: payload.arm || "baseline" }, null, 2));
    return;
  }

  const { hybridRecall } = await import("../src/hybrid-retrieval.mjs");
  const { buildAnswerFromEvidence } = await import("../src/answer-builder.mjs");

  const rows = [];
  for (const question of questions) {
    const startedAt = process.hrtime.bigint();
    const recall = hybridRecall({ query: question.query, limit: 5 });
    const wallMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    const evidenceText = (recall.results || [])
      .map((item) => [item.title, item.snippet, item.path, item.absolutePath].filter(Boolean).join(" "))
      .join("\n");
    const expected = question.expected || question.expectedAll || [];
    const coverage = questionCoverage(expected, evidenceText);
    let answered = false;
    try {
      const built = buildAnswerFromEvidence({ query: question.query, result: recall, evidence: recall.results || [] });
      answered = Boolean(built && built.ok !== false && built.answer);
    } catch {
      answered = false;
    }
    rows.push({
      query: question.query,
      wallMs: Math.round(wallMs),
      evidenceTokensEst: estimateTokens(evidenceText),
      ...coverage,
      composedAnswer: answered
    });
  }

  // Coverage rate over GRADEABLE questions only (those with expected terms).
  const gradeable = rows.filter((row) => row.gradeable);
  const covered = gradeable.filter((row) => row.covered).length;
  const medianMs = rows.map((row) => row.wallMs).sort((a, b) => a - b)[Math.floor(rows.length / 2)] || 0;
  const meanTokens = Math.round(rows.reduce((sum, row) => sum + row.evidenceTokensEst, 0) / (rows.length || 1));
  const summary = {
    arm: "brain",
    questions: rows.length,
    gradeableQuestions: gradeable.length,
    coverage: `${covered}/${gradeable.length}`,
    coverageRate: Number((covered / (gradeable.length || 1)).toFixed(3)),
    medianWallMs: medianMs,
    meanEvidenceTokensEst: meanTokens,
    winCondition: WIN_CONDITION,
    note: "Baseline arm is session-measured: run --pack in a fresh default session and a brain session, then --record-baseline both."
  };

  console.log("question | wallMs | evidenceTokens~ | expected found | composed answer");
  for (const row of rows) {
    console.log(`${row.query.slice(0, 60).padEnd(60)} | ${String(row.wallMs).padStart(6)} | ${String(row.evidenceTokensEst).padStart(6)} | ${row.foundTerms}/${row.expectedTerms} | ${row.composedAnswer ? "yes" : "no"}`);
  }
  console.log("\n" + JSON.stringify(summary, null, 2));

  if (options.record) {
    const record = toolBenchmark({
      action: "record",
      type: "brain-vs-baseline",
      title: "brain-vs-baseline brain arm (deterministic recall measurement)",
      prompt: `Golden sample of ${rows.length} questions`,
      tokenUsage: { evidenceTokensEstimated: meanTokens },
      latencyMs: medianMs,
      qualityScore: summary.coverageRate,
      metrics: { arm: "brain", perQuestion: rows, winCondition: WIN_CONDITION }
    });
    console.log(`\nRecorded brain arm: ${record.id || "ok"}`);
  }
}

function printPack(questions) {
  console.log("# Brain vs fresh-session prompt pack");
  console.log("");
  console.log("Run these IDENTICAL questions twice: (A) a fresh default session with no Shared Brain tools, (B) a session answering only via shared_brain_recall/read.");
  console.log("After each arm: note /context tokens, total wall time, and how many answers were actually correct.");
  console.log("Then record both arms: node scripts/brain-vs-baseline.mjs --record-baseline <file.json>");
  console.log("");
  console.log(`Win condition: ${WIN_CONDITION}`);
  console.log("");
  questions.forEach((question, index) => {
    console.log(`${index + 1}. ${question.query}`);
    console.log(`   expected in a correct answer: ${(question.expected || question.expectedAll || []).join("; ")}`);
  });
}

// Import-safe: tests import sampleQuestions/questionCoverage without running
// the harness; main only fires when the script is executed directly.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.stack || String(error));
    process.exit(1);
  });
}
