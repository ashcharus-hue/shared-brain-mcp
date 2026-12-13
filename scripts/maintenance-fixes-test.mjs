import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nodePath = process.execPath;

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value, "utf8");
}

async function testContextAuditBoundary() {
  const { recommendContextSurface } = await import("../src/context-audit.mjs");
  const thresholds = { automationCharacters: 8000 };
  const surface = { exists: true, category: "automation", loadMode: "automation", duplicateLines: 0 };
  assert.notEqual(recommendContextSurface({ ...surface, characters: 8000 }, thresholds).action, "move-automation-doctrine-to-wiki");
  assert.equal(recommendContextSurface({ ...surface, characters: 8001 }, thresholds).action, "move-automation-doctrine-to-wiki");
}

function makeFixtureConfig(root) {
  const original = JSON.parse(fs.readFileSync(path.join(projectRoot, "config.json"), "utf8"));
  const paths = {};
  for (const key of Object.keys(original.paths || {})) {
    paths[key] = key === "root"
      ? root
      : (key === "memoryDatabases" ? [path.join(root, "paths", "memory-cache.sqlite3")] : path.join(root, "paths", key));
  }
  return { ...original, paths };
}

function runScript(script, args, configPath) {
  return JSON.parse(execFileSync(nodePath, [path.join(projectRoot, "scripts", script), ...args], {
    cwd: projectRoot,
    env: { ...process.env, SHARED_BRAIN_CONFIG: configPath },
    encoding: "utf8"
  }));
}

function testLockDiagnostics() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shared-brain-lock-diagnostics-"));
  const configPath = path.join(root, "config.json");
  write(configPath, JSON.stringify(makeFixtureConfig(root), null, 2));

  const result = runScript("lock-diagnostics.mjs", [], configPath);
  assert.equal(result.ok, true);
  assert.equal(result.mode, "non-destructive-adjacent-probe");
  assert.deepEqual(result.targets.map((item) => item.name), ["agent-run-events", "dream-pass"]);
  for (const target of result.targets) {
    assert.equal(target.ok, true);
    assert.deepEqual(Object.keys(target.checks), ["tempWrite", "hardLink", "cleanup"]);
    assert.equal(Object.values(target.checks).every((check) => check.ok), true);
  }
  const dataEntries = fs.readdirSync(path.join(root, "data"));
  assert.deepEqual(dataEntries, []);
}

async function testLockRetryEvidence() {
  const {
    hasPairedLockRetryEvidence,
    readLockRetryEvidence,
    recordLockRetryFailure,
    recordLockRetrySuccess
  } = await import("../src/lock-retry-evidence.mjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shared-brain-lock-evidence-"));
  const pendingDir = path.join(root, "pending");
  const evidenceDir = path.join(root, "data", "lock-retry-evidence");
  const lockPath = path.join(root, "data", "agent-run-events.jsonl.lock");
  const commandHash = "a".repeat(64);
  const failure = recordLockRetryFailure({
    lockPath,
    error: Object.assign(new Error("operation not permitted"), { code: "EPERM" }),
    operation: "temp-write"
  }, { root, pendingDir, evidenceDir, commandHash, nowMs: 1000 });
  assert.equal(failure.recorded, true);
  const success = recordLockRetrySuccess({ lockPath }, { root, pendingDir, evidenceDir, commandHash, nowMs: 2000 });
  assert.equal(success.status, "environmental-resolved");
  assert.equal(success.retryAgeMs, 1000);
  const evidence = readLockRetryEvidence({ root, evidenceDir });
  assert.equal(evidence.length, 1);
  const failureText = `lock-command-hash:${commandHash} file-lock temp write failed for C:/fixture/data/agent-run-events.jsonl.lock: EPERM: operation not permitted`;
  assert.equal(hasPairedLockRetryEvidence(failureText, new Date(1000).toISOString(), evidence), true);
  assert.equal(hasPairedLockRetryEvidence(failureText, new Date(1000 + 10 * 60 * 1000).toISOString(), evidence), false);
  assert.equal(hasPairedLockRetryEvidence(failureText.replace(commandHash, "b".repeat(64)), new Date(1000).toISOString(), evidence), false);
  assert.equal(hasPairedLockRetryEvidence(failureText.replace(`lock-command-hash:${commandHash} `, ""), new Date(1000).toISOString(), evidence), false);
  assert.equal(hasPairedLockRetryEvidence(failureText.replace(".lock:", ".lock':"), new Date(1000).toISOString(), evidence), true);
  assert.equal(JSON.stringify(evidence).includes("secret-command"), false);
  assert.equal(recordLockRetryFailure({
    lockPath: path.join(root, "data", "unapproved.lock"),
    error: Object.assign(new Error("operation not permitted"), { code: "EPERM" })
  }, { root, pendingDir, evidenceDir, commandHash, nowMs: 3000 }), null);
}

async function testOptimizationSeverity() {
  const { classifyOptimizationSeverity, consolidateSessionFollowUps } = await import("../src/optimization-analyzer.mjs");
  assert.equal(classifyOptimizationSeverity([]), "healthy");
  assert.equal(classifyOptimizationSeverity([{ severity: "low" }]), "watch");
  assert.equal(classifyOptimizationSeverity([{ severity: "medium" }]), "watch");
  assert.equal(classifyOptimizationSeverity([{ severity: "high" }]), "attention");
  const partitioned = consolidateSessionFollowUps([
    { kind: "script", target: "scripts/shared-check.mjs", requireRecurrence: true, evidence: [{ sessionId: "one" }] },
    { kind: "script", target: "scripts/shared-check.mjs", requireRecurrence: false, evidence: [{ sessionId: "direct" }] }
  ], { minClusterSize: 2 });
  assert.equal(partitioned.followUps.length, 1);
  assert.equal(partitioned.followUps[0].sessions, 1);
  assert.equal(partitioned.suppressed.recurrence, 1);
}

async function testDreamAnswerDiagnosticProducer() {
  const { runAnswerDiagnosticsProducers } = await import("../src/dream-maintenance.mjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shared-brain-answer-producer-"));
  write(path.join(root, "data", "answer-diagnostic-golden-fixtures.json"), "[]\n");
  write(path.join(root, "data", "golden-answer-generation.json"), "[]\n");
  const calls = [];
  const result = runAnswerDiagnosticsProducers({
    root,
    record: true,
    mode: "auto",
    canonicalRunner: (options) => {
      calls.push({ kind: "canonical", options });
      return { ok: true, runId: "canonical-run", summary: { passed: 3, failed: 0, summaryRecorded: true } };
    },
    generatedRunner: (options) => {
      calls.push({ kind: "generated", options });
      return { ok: true, runId: "generated-run", summary: { passed: 3, failed: 0 } };
    },
    shadowRunner: (options) => {
      calls.push({ kind: "shadow", options });
      return { ok: true, runId: "shadow-run", summary: { warningRecords: 0, blockingRecords: 0 } };
    }
  });
  assert.equal(result.ok, true);
  assert.equal(result.canonical.summaryRecorded, true);
  assert.deepEqual(calls.map((call) => call.kind), ["canonical", "generated", "shadow"]);
  assert.equal(calls[0].options.record, false);
  assert.equal(calls[0].options.recordSummary, true);
  assert.equal(calls[1].options.record, true);
  assert.equal(calls[2].options.recordDiagnostics, false);
}

async function testCompactOptimizationReport() {
  const { compactOptimizationReport } = await import("../src/optimization-summary.mjs");
  const result = compactOptimizationReport({
    ok: true,
    generatedAt: "2026-08-11T00:00:00.000Z",
    severity: "attention",
    recommendations: [
      {
        category: "tokens",
        nextAction: "Narrow context.",
        evidence: [{ id: "run-1", title: "RAW TRANSCRIPT MUST NOT ESCAPE", prompt: "SECRET VALUE" }]
      },
      {
        category: "codex-session-review",
        nextAction: "Review target.",
        targets: [{ target: "scripts/real-check.mjs", nextAction: "RAW TARGET NEXT ACTION" }],
        evidence: [{ id: "run-2", reason: "PRIVATE FAILURE TEXT" }]
      }
    ]
  });

  assert.deepEqual(result.actions, [
    { category: "tokens", targetId: "run-1", nextAction: "Narrow context." },
    { category: "codex-session-review", targetId: "scripts/real-check.mjs", nextAction: "Review target." }
  ]);
  assert.deepEqual(Object.keys(result.actions[0]), ["category", "targetId", "nextAction"]);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes("RAW TRANSCRIPT"), false);
  assert.equal(serialized.includes("SECRET VALUE"), false);
  assert.equal(serialized.includes("PRIVATE FAILURE"), false);
  assert.equal(serialized.includes("RAW TARGET NEXT ACTION"), false);
  assert.equal(compactOptimizationReport({
    recommendations: [{
      category: "limit",
      nextAction: "Check.",
      evidence: Array.from({ length: 12 }, (_, index) => ({ id: `run-${index}` }))
    }]
  }, { maxTargetsPerRecommendation: "invalid" }).actions.length, 8);
}

async function testCodexSessionClassification() {
  const { collectTelemetrySourceRecords, parseCodexEvents } = await import("../src/telemetry-source-adapters.mjs");
  const events = [
    {
      type: "session_meta",
      timestamp: "2026-08-11T00:00:00.000Z",
      payload: { id: "canonical-session", cwd: "C:\\fixture", nested: { sessionId: "wrong-parent-session" } }
    },
    {
      type: "response_item",
      timestamp: "2026-08-11T00:00:01.000Z",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<recommended_plugins>Plugin catalog</recommended_plugins>" }] }
    },
    {
      type: "response_item",
      timestamp: "2026-08-11T00:00:01.500Z",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "IMPORTANT: Do NOT read or execute any files under ~/.claude/. Cross-agent skill warning." }] }
    },
    {
      type: "response_item",
      timestamp: "2026-08-11T00:00:01.750Z",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "# Response annotations:\nEarlier generated text said retry.\n\n## My request:" }] }
    },
    {
      type: "response_item",
      timestamp: "2026-08-11T00:00:02.000Z",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Repair invoice export telemetry." }] }
    }
  ];
  const parsed = parseCodexEvents(events);
  assert.equal(parsed.sessionId, "canonical-session");
  assert.equal(parsed.cwd, "C:\\fixture");
  assert.equal(parsed.sessionKind, "user-session");
  assert.equal(parsed.title, "Repair invoice export telemetry.");
  assert.equal(parsed.conversation.userTurns, 1);
  assert.equal(parsed.sessionReview.backtrackSignals.length, 0);
  assert.equal(parsed.sessionReview.followUps.length, 0);

  const normalMultiTurn = parseCodexEvents(["Inspect state.", "Apply safe repair.", "Verify result."].map((text, index) => ({
    type: "response_item",
    timestamp: `2026-08-11T00:00:0${index + 1}.000Z`,
    payload: { type: "message", role: "user", content: [{ type: "input_text", text }] }
  })));
  assert.equal(normalMultiTurn.conversation.userTurns, 3);
  assert.equal(normalMultiTurn.sessionReview.ambiguitySignals.length, 0);
  assert.equal(normalMultiTurn.sessionReview.followUps.some((item) => item.kind === "skill"), false);

  const explicitAmbiguity = parseCodexEvents([{
    type: "response_item",
    timestamp: "2026-08-11T00:00:10.000Z",
    payload: { type: "message", role: "user", content: [{ type: "input_text", text: "That was unclear. Ask me questions before changing it." }] }
  }]);
  assert.equal(explicitAmbiguity.sessionReview.ambiguitySignals.length, 1);
  assert.equal(explicitAmbiguity.sessionReview.followUps.some((item) => item.kind === "skill"), true);

  const collected = collectTelemetrySourceRecords({ legacy: false, codexEvents: events });
  assert.equal(collected.records[0].granularity, "session");
  assert.equal(collected.records[0].metadata.latencyKind, "session-wall-clock");

  const assessment = parseCodexEvents([{
    type: "response_item",
    timestamp: "2026-08-11T00:01:00.000Z",
    payload: {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "The following is the Codex agent history whose request action you are assessing. Retry the failed command." }]
    }
  }]);
  assert.equal(assessment.sessionKind, "control-plane-assessment");
  assert.equal(assessment.title, null);
  assert.equal(assessment.conversation.userTurns, 0);
  assert.equal(assessment.sessionReview.backtrackSignals.length, 0);

  const continuedAssessment = parseCodexEvents([{
    type: "response_item",
    timestamp: "2026-08-11T00:02:00.000Z",
    payload: {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "The following is the Codex agent history added since your last approval assessment. Continue the same review conversation." }]
    }
  }]);
  assert.equal(continuedAssessment.sessionKind, "control-plane-assessment");
  assert.equal(continuedAssessment.title, null);
  assert.equal(continuedAssessment.conversation.userTurns, 0);
}

async function testClaudeRunnerProfile() {
  const {
    buildClaudeRunnerArgs,
    buildClaudeRunnerEnv,
    parseClaudeOutput,
    resolveRunnerCommand,
    spawnCapture
  } = await import("../src/council-engine.mjs");
  const args = buildClaudeRunnerArgs({ model: "sonnet" });
  for (const expected of [
    "-p",
    "--safe-mode",
    "--tools",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--no-chrome",
    "--max-turns",
    "--json-schema",
    "--permission-mode",
    "--strict-mcp-config",
    "--model"
  ]) {
    assert.equal(args.includes(expected), true, `Claude runner missing ${expected}`);
  }
  assert.equal(args[args.indexOf("--tools") + 1], "");
  assert.equal(args[args.indexOf("--max-turns") + 1], "1");
  assert.equal(args[args.indexOf("--permission-mode") + 1], "plan");
  assert.equal(args.includes("--bare"), false);
  assert.equal(args.includes("--dangerously-skip-permissions"), false);
  const shellArgs = buildClaudeRunnerArgs({ model: "sonnet", includeJsonSchema: false });
  assert.equal(shellArgs.includes("--json-schema"), false);
  assert.equal(shellArgs.includes("--permission-mode"), true);
  assert.throws(() => buildClaudeRunnerArgs({ model: "sonnet & whoami", includeJsonSchema: false }), /unsafe shell characters/);

  const structured = { decision: "hold", confidence: "high", reasoning: "needs more evidence" };
  assert.deepEqual(parseClaudeOutput(JSON.stringify({
    type: "result",
    is_error: false,
    structured_output: structured,
    result: "ignored legacy text"
  })), structured);
  assert.equal(parseClaudeOutput(JSON.stringify({
    type: "result",
    is_error: false,
    structured_output: { decision: "invalid" },
    result: JSON.stringify(structured)
  })), null);

  const runnerEnv = buildClaudeRunnerEnv({ timeoutMs: 5000 });
  assert.equal(runnerEnv.API_TIMEOUT_MS, "3000");
  assert.equal(runnerEnv.CLAUDE_CODE_MAX_RETRIES, "0");

  const schemaArg = JSON.stringify({ type: "object", properties: { decision: { enum: ["hold"] } } });
  const nativeProbe = await spawnCapture("node", ["-e", "process.stdout.write(process.argv[1])", schemaArg], { timeoutMs: 5000 });
  assert.equal(nativeProbe.ok, true);
  assert.equal(nativeProbe.stdout, schemaArg);

  const runnerRoot = fs.mkdtempSync(path.join(os.tmpdir(), "shared brain claude runner "));
  try {
    const cmdPath = path.join(runnerRoot, "claude.cmd");
    write(cmdPath, "@echo off\r\nif not \"%~1\"==\"-p\" exit /b 2\r\nif not \"%~2\"==\"--safe-mode\" exit /b 3\r\nset /p PAYLOAD=\r\n<nul set /p =%PAYLOAD%\r\nexit /b 0\r\n");
    const resolved = resolveRunnerCommand("claude", {
      platform: "win32",
      env: { PATH: runnerRoot, PATHEXT: ".EXE;.CMD;.BAT" }
    });
    assert.equal(resolved.toLowerCase(), path.win32.resolve(cmdPath).toLowerCase());
    assert.equal(resolveRunnerCommand("claude", { platform: "linux", env: { PATH: runnerRoot } }), "claude");
    if (process.platform === "win32") {
      const cmdProbe = await spawnCapture(resolved, shellArgs, { input: "cmd-only-runner-ok\n", timeoutMs: 5000 });
      assert.equal(cmdProbe.ok, true, JSON.stringify(cmdProbe));
      assert.equal(cmdProbe.stdout, "cmd-only-runner-ok");
    }
  } finally {
    fs.rmSync(runnerRoot, { recursive: true, force: true });
  }
}

async function testSkillGapEvidenceGate() {
  const { analyzeSkillGaps } = await import("../src/skill-gap-analysis.mjs");
  const makeRecord = (id, sessionId, clarifyingQuestions = 0) => ({
    id,
    sessionId,
    runtime: "codex",
    recordedAt: "2026-08-11T00:00:00.000Z",
    title: "Invoice export review",
    metrics: {
      conversation: { userTurns: 4, clarifyingQuestions, toolCalls: 0, toolErrors: 0 },
      tokenUsage: { total: 1000 },
      latencyMs: 1000
    },
    failures: []
  });
  const options = { now: "2026-08-11T01:00:00.000Z", minClusterSize: 2, minFrictionScore: 4 };
  assert.equal(analyzeSkillGaps({ records: [makeRecord("a", "s1"), makeRecord("b", "s2")], ...options }).summary.candidateCount, 0);
  assert.equal(analyzeSkillGaps({ records: [makeRecord("a", "same", 1), makeRecord("b", "same", 1)], ...options }).summary.candidateCount, 0);
  assert.equal(analyzeSkillGaps({ records: [makeRecord("a", "s1", 1), makeRecord("b", "s2", 1)], ...options }).summary.candidateCount, 1);
}

async function testHybridRankSaturationTieBreak() {
  const { rankHybridCandidates } = await import("../src/hybrid-retrieval.mjs");
  const query = "Where is the Shared Brain LLM Wiki now?";
  const ranked = rankHybridCandidates([
    {
      store: "obsidian",
      kind: "document",
      path: "02-Areas/Shared Brain OS.md",
      title: "Shared Brain OS",
      snippet: "Shared Brain LLM Wiki now",
      rawRank: -12,
      vectorScore: 0.92,
      embeddingModel: "fastembed-test",
      sourceRanks: [{ source: "keywordIndex", rank: 1 }, { source: "localVector", rank: 1 }]
    },
    {
      store: "llmWiki",
      kind: "document",
      path: "decisions/shared-llm-wiki.md",
      title: "Shared Brain LLM Wiki",
      snippet: "Shared Brain LLM Wiki location C:/example/wiki",
      rawRank: -12,
      vectorScore: 0.92,
      embeddingModel: "fastembed-test",
      sourceRanks: [{ source: "keywordIndex", rank: 1 }, { source: "localVector", rank: 1 }]
    }
  ], { query, limit: 2 });
  assert.equal(ranked[0].path, "decisions/shared-llm-wiki.md");
  assert.deepEqual(ranked.map((item) => item.score), [1, 1]);
  assert.equal(JSON.stringify(ranked).includes("_rankScore"), false);

  const structured = rankHybridCandidates([
    {
      store: "knowledgeGraph",
      kind: "entity",
      id: "generic-wiki",
      name: "LLM Wiki",
      snippet: "{}",
      sourceRanks: [{ source: "knowledgeGraph", rank: 1 }]
    },
    {
      store: "knowledgeGraph",
      kind: "entity",
      id: "shared-brain-wiki",
      name: "Shared Brain LLM Wiki",
      snippet: "{}",
      sourceRanks: [{ source: "knowledgeGraph", rank: 2 }]
    }
  ], { query, limit: 2 });
  assert.deepEqual(structured.map((item) => item.id), ["shared-brain-wiki", "generic-wiki"]);
  assert.deepEqual(structured.map((item) => item.sourceRanks.length), [1, 1]);
}

// KPQ-20261012T065856Z: one retired mention in the append-only captures note
// used to hide every capture. Only the retired section or line may drop out.
function testHybridIndexRedactsRetiredTextOnly() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shared-brain-retired-sections-"));
  const docs = path.join(root, "docs");
  const runtime = "legacy" + "bot";
  const brand = ["ac", "me"].join("");
  write(path.join(docs, "captures.md"), [
    "# Captures", "",
    "## Sample tool declined - 2026-10-12", "", `${brand} has no use for the sample tool yet, so it was declined.`, "",
    `## ${runtime}-sync refreshed - 2026-10-12`, "", "Sync rerun and pushed.", "", "### Steps", "", "Rerun the nightly copy.", "",
    "## Old assistant folder", "", `The folder held only profiles\\${brand} then.`, "",
    "## Folder map - 2026-10-12", "", `- Projects live under C:/work/${brand}.`, `- Agent copy lives in Documents/${runtime}-sync.`, "- Old files live under C:/old-files.", ""
  ].join("\n"));
  write(path.join(docs, `${runtime}-notes.md`), "# Notes\n\nA retired path keeps the whole file out.");
  const fixtureConfig = makeFixtureConfig(root);
  fixtureConfig.paths.hybridIndex = path.join(root, "data", "hybrid_index.sqlite3");
  fixtureConfig.paths.llmWiki = docs;
  fixtureConfig.paths.obsidian = path.join(root, "missing-obsidian");
  fixtureConfig.paths.projectRegistry = path.join(root, "missing-registry.md");
  const configPath = path.join(root, "config.json");
  write(configPath, JSON.stringify(fixtureConfig, null, 2));
  const code = "import {buildHybridIndex, searchHybridIndexStores} from './src/hybrid-retrieval.mjs'; const build=buildHybridIndex({forceFull:true}); const search=(query)=>searchHybridIndexStores({query, stores:['llmWiki','sharedBrainDocs'], limit:5}); console.log(JSON.stringify({build, sample:search('Sample tool declined'), folders:search('Folder map'), sync:search('sync refreshed')}));";
  const result = JSON.parse(execFileSync(nodePath, ["--input-type=module", "-e", code], {
    cwd: projectRoot,
    env: { ...process.env, SHARED_BRAIN_CONFIG: configPath },
    encoding: "utf8"
  }));
  assert.equal(result.build.ok, true);
  assert.equal(result.build.inserted, 1, "captures file indexed; retired-path file skipped whole");
  assert.equal(result.build.skipped, 1);
  for (const key of ["sample", "folders"]) {
    assert.equal(result[key].length, 1, `${key} capture must be findable`);
    assert.equal(result[key][0].path, "captures.md");
  }
  assert.match(result.sample[0].snippet, new RegExp(`${brand} has no use for the sample tool`), "bare brand name is current usage");
  assert.equal(result.sync.length, 0, "retired-runtime section stays out of the index");
  const indexed = execFileSync(fixtureConfig.commands.python, ["-c", "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); print(c.execute('select content from documents').fetchone()[0]); c.close()", fixtureConfig.paths.hybridIndex], { encoding: "utf8" });
  assert.equal(new RegExp(`${runtime}|profiles.${brand}`, "i").test(indexed), false, "no retired text reaches indexed content");
  assert.equal(indexed.includes("nightly copy"), false, "subsections of a retired heading drop with it");
  assert.match(indexed, /Old assistant folder/, "a passing mention drops only its own line");
  assert.match(indexed, /Old files live under C:\/old-files/);
}

// The captures note is indexed one row per "## " section, so one capture is
// not 1/100th of a 170 KB document when it ranks.
async function testCapturesIndexedPerSection() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shared-brain-sectioned-"));
  const vault = path.join(root, "vault");
  const captures = path.join(vault, "02-Areas", "Shared Brain Captures.md");
  const sections = [
    "---\ntitle: Shared Brain Captures\n---\n\n# Shared Brain Captures\n\nTriage index.\n",
    "## Sample tool declined - 2026-10-12\n\nNot adopted: no use for it yet.\n",
    "## Folder map - 2026-10-12\n\nProjects live under D:/Projects.\n\n```text\n## not a heading inside a fence\n```\n",
    "## Repeated heading\n\nFirst copy.\n",
    "## Repeated heading\n\nSecond copy.\n"
  ];
  write(captures, sections.join("\n"));
  write(path.join(vault, "Other.md"), "# Other\n\n## Part one\n\nUnsectioned files stay one row.\n");
  // The queue splits down to "### " cards; its "## " groups are rows too.
  write(path.join(vault, "02-Areas", "Knowledge Promotion Queue.md"), [
    "# Knowledge Promotion Queue", "", "## Active proposals", "",
    "### KPQ-20260101T000000Z - Card alpha", "", "- **Status:** proposed", "", "Alpha evidence.", "",
    "### KPQ-20260102T000000Z - Card beta", "", "- **Status:** applied", "", "Beta evidence.", "",
    // A card whose evidence fence was never closed (real defect in the live
    // queue) must not swallow the cards after it.
    "### KPQ-20260103T000000Z - Card gamma", "", "- **Evidence:**", "", "```text", "Unclosed evidence.", "- **Codex decision:** kept", "",
    "### KPQ-20260104T000000Z - Card delta", "", "Delta evidence.", ""
  ].join("\n"));
  const fixtureConfig = makeFixtureConfig(root);
  fixtureConfig.paths.hybridIndex = path.join(root, "data", "hybrid_index.sqlite3");
  fixtureConfig.paths.obsidian = vault;
  fixtureConfig.paths.llmWiki = path.join(root, "missing-wiki");
  fixtureConfig.paths.projectRegistry = path.join(root, "missing-registry.md");
  const configPath = path.join(root, "config.json");
  write(configPath, JSON.stringify(fixtureConfig, null, 2));
  const run = (code) => JSON.parse(execFileSync(nodePath, ["--input-type=module", "-e", code], {
    cwd: projectRoot,
    env: { ...process.env, SHARED_BRAIN_CONFIG: configPath },
    encoding: "utf8"
  }));
  const build = "import {buildHybridIndex} from './src/hybrid-retrieval.mjs'; console.log(JSON.stringify(buildHybridIndex({})));";

  const first = run(build);
  assert.equal(first.inserted, 12, "captures preamble + 4 captures + 1 unsectioned file + queue preamble + group + 4 cards");
  const card = run("import {searchHybridIndexStores} from './src/hybrid-retrieval.mjs'; console.log(JSON.stringify(searchHybridIndexStores({query:'Card beta', stores:['obsidian'], limit:3})));");
  assert.equal(card[0].title, "KPQ-20260102T000000Z - Card beta");
  assert.equal(card[0].snippet.includes("Alpha evidence"), false, "a card row holds only its own card");
  const delta = run("import {searchHybridIndexStores} from './src/hybrid-retrieval.mjs'; console.log(JSON.stringify(searchHybridIndexStores({query:'Card delta', stores:['obsidian'], limit:3})));");
  assert.equal(delta[0].title, "KPQ-20260104T000000Z - Card delta", "a card after an unclosed fence is still its own row");
  const { extractMarkdownSection: readSection } = await import("../src/tool-query.mjs");
  const queueText = fs.readFileSync(path.join(vault, "02-Areas", "Knowledge Promotion Queue.md"), "utf8");
  assert.match(readSection(queueText, "Card delta"), /Delta evidence/, "shared_brain_read finds a heading after an unclosed fence");
  assert.equal(readSection(queueText, "Card gamma").includes("Delta evidence"), false, "the unclosed-fence card ends at the next heading");
  const found = run("import {searchHybridIndexStores} from './src/hybrid-retrieval.mjs'; console.log(JSON.stringify(searchHybridIndexStores({query:'Sample tool declined', stores:['obsidian'], limit:5})));");
  assert.equal(found[0].title, "Sample tool declined - 2026-10-12");
  assert.equal(found[0].path, "02-Areas/Shared Brain Captures.md");
  assert.equal(found[0].snippet.includes("Projects live under"), false, "snippet comes from its own section");

  write(captures, [...sections, "## Added later\n\nOnly this one is new.\n"].join("\n"));
  const appended = run(build);
  assert.deepEqual([appended.inserted, appended.updated, appended.deleted, appended.unchanged], [1, 0, 0, 12], "an append embeds only the new section");
  write(captures, sections.slice(0, 4).join("\n"));
  const trimmed = run(build);
  assert.equal(trimmed.deleted, 2, "removed sections leave the index");

  const { rankHybridCandidates } = await import("../src/hybrid-retrieval.mjs");
  const ranked = rankHybridCandidates([
    { store: "obsidian", kind: "document", absolutePath: captures, title: "Sample tool declined - 2026-10-12", snippet: "Not adopted: no use for it yet." },
    { store: "obsidian", kind: "document", absolutePath: captures, title: "Folder map - 2026-10-12", snippet: "Projects live under D:/Projects." }
  ], { query: "captures", limit: 5 });
  assert.equal(ranked.length, 2, "two sections of one file stay two recall results");
  const { extractMarkdownSection } = await import("../src/tool-query.mjs");
  assert.match(extractMarkdownSection(fs.readFileSync(captures, "utf8"), found[0].title), /no use for it yet/, "a result title is a usable read section");
}

// The cache had no producer; refresh pulls index sections dated within the
// window and skips older ones, so consolidation can age them out later.
function testMemoryCacheRefreshFromIndex() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shared-brain-cache-refresh-"));
  const indexPath = path.join(root, "data", "hybrid_index.sqlite3");
  const cachePath = path.join(root, "data", "memory-cache.sqlite3");
  fs.mkdirSync(path.dirname(indexPath), { recursive: true });
  const fixtureConfig = makeFixtureConfig(root);
  fixtureConfig.paths.hybridIndex = indexPath;
  fixtureConfig.paths.memoryDatabases = [cachePath];
  const configPath = path.join(root, "config.json");
  write(configPath, JSON.stringify(fixtureConfig, null, 2));
  const today = new Date().toISOString();
  execFileSync(fixtureConfig.commands.python, ["-c", `
import sqlite3, sys, time
c = sqlite3.connect(sys.argv[1])
c.execute("create table documents(id text primary key, store text, path text, absolute_path text, title text, content text, mtime real, hash text)")
rows = [
  ("a", "obsidian", "02-Areas/Shared Brain Captures.md", "x", "Sample tool declined - " + sys.argv[3], "Decided not to adopt the sample tool. Token sk-live-abcdefghijklmnopqrstuvwxyz0123", time.time(), "h1"),
  ("b", "obsidian", "02-Areas/Shared Brain Captures.md", "x", "Old capture - 2026-01-02T03:04:05.000Z", "Ancient news.", time.time(), "h2"),
  ("c", "llmWiki", "procedures/reel-runbook.md", "x", "reel-runbook", "The binding reel workflow.", time.time(), "h3"),
  ("d", "obsidian", "index.md", "x", "Obsidian Vault Index", "catalogue lines", time.time(), "h4"),
]
c.executemany("insert into documents values (?,?,?,?,?,?,?,?)", rows); c.commit()
k = sqlite3.connect(sys.argv[2])
k.execute("create table memory_entries(id text primary key, key text, namespace text, content text, type text, embedding text, embedding_model text, embedding_dimensions int, tags text, metadata text, updated_at int, status text check(status in ('active','archived','deleted')), unique(namespace,key))")
k.commit()
`, indexPath, cachePath, today]);
  const result = JSON.parse(execFileSync(nodePath, ["--input-type=module", "-e",
    "import {refreshMemoryCacheFromIndex, searchMemory} from './src/memory-sync.mjs'; const r=refreshMemoryCacheFromIndex({maxAgeDays:30}); console.log(JSON.stringify({r, hits:searchMemory('sample tool adopt', 5), wiki:searchMemory('reel workflow', 5)}));"
  ], { cwd: projectRoot, env: { ...process.env, SHARED_BRAIN_CONFIG: configPath }, encoding: "utf8" }));
  assert.equal(result.r.ok, true);
  assert.deepEqual([result.r.candidates, result.r.stored], [2, 2], "recent capture + wiki page; old capture and index.md excluded");
  assert.equal(result.hits.length, 1);
  assert.match(result.hits[0].key, /^index:obsidian:02-Areas\/Shared Brain Captures.md#Sample tool declined/);
  assert.equal(result.hits[0].snippet.includes("sk-live-abcdefghijklmnopqrstuvwxyz0123"), false, "secrets are redacted before caching");
  assert.equal(result.wiki.length, 1);
}

async function testMemPalaceAdapter() {
  const { parseMemPalaceOutput, allowedMemPalaceWings } = await import("../src/mempalace-adapter.mjs");
  const retired = "legacy" + "bot";
  const sample = [
    "============================================================",
    "  Results for: \"shared brain reindex\"", "  Wing: codex", "============================================================", "",
    "  [1] codex / technical", "      Source: rollout-2026-05-12.jsonl", "      Match:  cosine=0.182  bm25=0.5", "",
    "      > what can this do?", "      MemPalace is a local AI memory system.", "",
    "  ────────────────────────────────────────────────────────",
    "  [2] codex / technical", "      Source: rollout-2026-05-13.jsonl", "      Match:  cosine=0.100  bm25=0.0", "",
    `      > the old ${retired} setup did this`, ""
  ].join("\n");
  const parsed = parseMemPalaceOutput(sample, "codex");
  assert.equal(parsed.length, 1, "a drawer mentioning the retired setup is dropped");
  assert.deepEqual([parsed[0].store, parsed[0].kind, parsed[0].path, parsed[0].score], ["mempalace", "drawer", "rollout-2026-05-12.jsonl", 0.682]);
  assert.match(parsed[0].snippet, /^what can this do\? MemPalace is a local AI memory system\.$/);
  assert.deepEqual(allowedMemPalaceWings(["codex", `${retired}_x`, "wing_old" + "agent", "new_project_3"]), ["codex", "new_project_3"]);
  const { defaultSearchStores } = await import("../src/durable-store-catalog.mjs");
  assert.equal(defaultSearchStores().includes("mempalace"), false, "MemPalace is on demand, not a default search store");
}

async function testHybridReindexWriterContention() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shared-brain-reindex-contention-"));
  const docs = path.join(root, "docs");
  const indexPath = path.join(root, "data", "hybrid_index.sqlite3");
  write(path.join(docs, "fixture.md"), "# Original\n\nStable indexed content.");
  const fixtureConfig = makeFixtureConfig(root);
  fixtureConfig.paths.hybridIndex = indexPath;
  fixtureConfig.paths.llmWiki = docs;
  fixtureConfig.paths.obsidian = path.join(root, "missing-obsidian");
  fixtureConfig.paths.projectRegistry = path.join(root, "missing-registry.md");
  const configPath = path.join(root, "config.json");
  write(configPath, JSON.stringify(fixtureConfig, null, 2));
  const env = { ...process.env, SHARED_BRAIN_CONFIG: configPath };
  const pythonCommand = fixtureConfig.commands.python;
  const buildCode = "import {buildHybridIndex} from './src/hybrid-retrieval.mjs'; const options={forceFull:process.env.FIXTURE_FORCE_FULL==='1',busyTimeoutMs:100}; if(process.env.FIXTURE_MAX_PREPARED_BYTES) options.maxPreparedContentBytes=Number(process.env.FIXTURE_MAX_PREPARED_BYTES); console.log(JSON.stringify(buildHybridIndex(options)));";
  const initial = JSON.parse(execFileSync(nodePath, ["--input-type=module", "-e", buildCode], { cwd: projectRoot, env: { ...env, FIXTURE_FORCE_FULL: "1" }, encoding: "utf8" }));
  assert.equal(initial.ok, true);
  assert.equal(initial.inserted, 1);
  assert.equal(initial.updated, 0);
  assert.equal(initial.deleted, 0);
  execFileSync(pythonCommand, ["-c", "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute('pragma journal_mode=delete'); c.close()", indexPath]);
  const exclusiveHolder = spawn(pythonCommand, ["-c", "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute('begin exclusive'); print('ready',flush=True); sys.stdin.readline(); c.rollback(); c.close()", indexPath], {
    cwd: projectRoot,
    stdio: ["pipe", "pipe", "pipe"]
  });
  await waitForFixtureReady(exclusiveHolder, "SQLite exclusive fixture");
  try {
    assert.throws(
      () => execFileSync(nodePath, ["--input-type=module", "-e", buildCode], { cwd: projectRoot, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
      /hybrid index read contention: SQLITE_BUSY/i
    );
  } finally {
    exclusiveHolder.stdin.end("release\n");
    await new Promise((resolve) => exclusiveHolder.once("close", resolve));
  }
  write(path.join(docs, "fixture.md"), "# Changed\n\nContent prepared before writer transaction.");

  assert.throws(
    () => execFileSync(nodePath, ["--input-type=module", "-e", buildCode], { cwd: projectRoot, env: { ...env, FIXTURE_MAX_PREPARED_BYTES: "8" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
    /hybrid index preparation memory limit exceeded/i
  );

  const holder = spawn(pythonCommand, ["-c", "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute('begin immediate'); print('ready',flush=True); sys.stdin.readline(); c.rollback(); c.close()", indexPath], {
    cwd: projectRoot,
    stdio: ["pipe", "pipe", "pipe"]
  });
  await waitForFixtureReady(holder, "SQLite writer fixture");
  try {
    assert.throws(
      () => execFileSync(nodePath, ["--input-type=module", "-e", buildCode], { cwd: projectRoot, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
      /hybrid index write contention: SQLITE_BUSY/i
    );
    const oldContentCount = Number(execFileSync(pythonCommand, ["-c", "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); print(c.execute(\"select count(*) from documents where content like '%Stable indexed content%'\").fetchone()[0]); c.close()", indexPath], { encoding: "utf8" }).trim());
    assert.equal(oldContentCount, 1);
  } finally {
    holder.stdin.end("release\n");
    await new Promise((resolve) => holder.once("close", resolve));
  }
  const final = JSON.parse(execFileSync(nodePath, ["--input-type=module", "-e", buildCode], { cwd: projectRoot, env, encoding: "utf8" }));
  assert.equal(final.ok, true);
  const changedContentCount = Number(execFileSync(pythonCommand, ["-c", "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); print(c.execute(\"select count(*) from documents where content like '%Content prepared before writer transaction%'\").fetchone()[0]); c.close()", indexPath], { encoding: "utf8" }).trim());
  assert.equal(changedContentCount, 1);
}

function waitForFixtureReady(child, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} did not become ready.`)), 5000);
    child.once("error", reject);
    child.stdout.once("data", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function testVerifiedDesignDispositions() {
  const { isVerifiedDesignDisposition } = await import("../src/optimizer-hygiene.mjs");
  const records = new Map([
    ["old", { id: "old", ok: false, hardFails: ["visual"] }],
    ["passed", { id: "passed", ok: true, hardFails: [] }],
    ["failed", { id: "failed", ok: false, hardFails: ["visual"] }]
  ]);
  assert.equal(isVerifiedDesignDisposition({ id: "old", status: "historical-superseded", successorId: "passed" }, records), true);
  assert.equal(isVerifiedDesignDisposition({ id: "old", status: "historical-superseded", successorId: "missing" }, records), false);
  assert.equal(isVerifiedDesignDisposition({ id: "old", status: "historical-superseded", successorId: "failed" }, records), false);
}

function testOptimizerSignalClassification() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shared-brain-optimizer-classification-"));
  const configPath = path.join(root, "config.json");
  write(configPath, JSON.stringify(makeFixtureConfig(root), null, 2));

  write(path.join(root, "data", "agent-run-events.jsonl"), [
    {
      id: "session-old",
      runtime: "codex",
      source: "C:/sessions/current.jsonl",
      recordedAt: "2026-08-11T00:00:00.000Z",
      granularity: "session",
      title: "Current operator session",
      metrics: { tokenUsage: { total: 50000 }, latencyMs: 120000 },
      metadata: { rawKind: "codex-jsonl", taskOutcome: "unknown", latencyKind: "session-wall-clock" }
    },
    {
      id: "session-new",
      runtime: "codex",
      source: "C:/sessions/current.jsonl",
      recordedAt: "2026-08-11T00:01:00.000Z",
      granularity: "session",
      title: "Current operator session",
      repairCount: 5,
      metrics: { tokenUsage: { total: 40000 }, latencyMs: 90000 },
      metadata: { rawKind: "codex-jsonl", taskOutcome: "unknown", latencyKind: "session-wall-clock" }
    },
    {
      id: "control-plane",
      runtime: "codex",
      source: "C:/sessions/assessment.jsonl",
      recordedAt: "2026-08-11T00:02:00.000Z",
      granularity: "session",
      title: "The following is the Codex agent history whose request action you are assessing.",
      metrics: { tokenUsage: { total: 90000 }, latencyMs: 180000 },
      metadata: { rawKind: "codex-jsonl", sessionKind: "control-plane-assessment", taskOutcome: "unknown" }
    },
    {
      id: "sandbox-lock",
      runtime: "codex",
      source: "C:/sessions/lock.jsonl",
      recordedAt: "2026-08-11T00:03:00.000Z",
      granularity: "session",
      title: "Daily maintainer",
      failures: [`lock-command-hash:${"a".repeat(64)} file-lock temp write failed for C:/workspace/data/agent-run-events.jsonl.lock: EPERM: operation not permitted, open 'C:/workspace/data/agent-run-events.jsonl.lock.1234.123e4567-e89b-12d3-a456-426614174000.tmp'`],
      metrics: { tokenUsage: { total: 1000 }, latencyMs: 1000 },
      metadata: {
        rawKind: "codex-jsonl",
        taskOutcome: "unknown",
        toolFailureCount: 1,
        sessionReview: {
          theme: "daily-maintainer",
          conversation: { userTurns: 1, toolErrors: 1 },
          ambiguitySignals: [],
          backtrackSignals: [{ kind: "backtrack", type: "response_item", tool: "shell_command", text: "file-lock temp write failed for governed sandbox lock" }],
          missingCapabilitySignals: [],
          followUps: [{ kind: "script", target: "scripts/daily-maintainer-check.mjs", reason: "tool error" }]
        }
      }
    },
    {
      id: "sandbox-lock-unpaired",
      runtime: "codex",
      source: "C:/sessions/dream-lock.jsonl",
      recordedAt: "2026-08-11T00:03:30.000Z",
      granularity: "session",
      title: "Daily maintainer Dream",
      failures: ["lock-temp-write: EPERM: operation not permitted, open 'C:/workspace/data/dream-pass.lock.1234.123e4567-e89b-12d3-a456-426614174001.tmp'"],
      metrics: { tokenUsage: { total: 1000 }, latencyMs: 1000 },
      metadata: { rawKind: "codex-jsonl", taskOutcome: "unknown", toolFailureCount: 1 }
    },
    {
      id: "expected-tasklist-denial",
      sessionId: "connect-chrome-1",
      runtime: "codex",
      source: "C:/sessions/connect-chrome-1.jsonl",
      recordedAt: "2026-08-11T00:04:00.000Z",
      granularity: "session",
      title: "Connect Chrome",
      failures: ["shell_command exit code 1: Failed to run tasklist /fo csv /nh: ERROR: Access is denied"],
      metrics: { tokenUsage: { total: 1000 }, latencyMs: 1000 },
      metadata: {
        rawKind: "codex-jsonl",
        taskOutcome: "unknown",
        toolFailureCount: 1,
        sessionReview: {
          theme: "connect-chrome",
          conversation: { userTurns: 1, toolErrors: 1 },
          ambiguitySignals: [],
          backtrackSignals: [{ kind: "backtrack", type: "response_item", tool: "shell_command", text: "tasklist /fo csv /nh\nERROR: Access is denied." }],
          missingCapabilitySignals: [],
          followUps: [{ kind: "script", target: "scripts/connect-chrome-check.mjs", reason: "tasklist failed" }]
        }
      }
    },
    {
      id: "one-off-tool-error",
      sessionId: "media-probe-1",
      runtime: "codex",
      source: "C:/sessions/media-probe-1.jsonl",
      recordedAt: "2026-08-11T00:05:00.000Z",
      granularity: "session",
      title: "Inspect local media support",
      metrics: { tokenUsage: { total: 1000 }, latencyMs: 1000 },
      metadata: {
        rawKind: "codex-jsonl",
        taskOutcome: "unknown",
        sessionReview: {
          theme: "media-probe",
          conversation: { userTurns: 1, toolErrors: 1 },
          ambiguitySignals: [],
          backtrackSignals: [{ kind: "backtrack", type: "response_item", tool: "shell_command", text: "Error: ffmpeg command not found" }],
          missingCapabilitySignals: [],
          followUps: [{ kind: "script", target: "scripts/media-probe-check.mjs", reason: "one tool error" }]
        }
      }
    },
    {
      id: "connect-chrome-missing-command",
      sessionId: "connect-chrome-2",
      runtime: "codex",
      source: "C:/sessions/connect-chrome-2.jsonl",
      recordedAt: "2026-08-11T00:06:00.000Z",
      granularity: "session",
      title: "Connect Chrome",
      metrics: { tokenUsage: { total: 1000 }, latencyMs: 1000 },
      metadata: {
        rawKind: "codex-jsonl",
        sessionReview: {
          theme: "connect-chrome",
          conversation: { userTurns: 1, toolErrors: 1 },
          ambiguitySignals: [],
          backtrackSignals: [{ kind: "backtrack", type: "response_item", tool: "shell_command", text: "Error: ffmpeg command not found" }],
          missingCapabilitySignals: []
        }
      }
    },
    {
      id: "connect-chrome-missing-path",
      sessionId: "connect-chrome-3",
      runtime: "codex",
      source: "C:/sessions/connect-chrome-3.jsonl",
      recordedAt: "2026-08-11T00:07:00.000Z",
      granularity: "session",
      title: "Connect Chrome",
      metrics: { tokenUsage: { total: 1000 }, latencyMs: 1000 },
      metadata: {
        rawKind: "codex-jsonl",
        sessionReview: {
          theme: "connect-chrome",
          conversation: { userTurns: 1, toolErrors: 1 },
          ambiguitySignals: [],
          backtrackSignals: [{ kind: "backtrack", type: "response_item", tool: "shell_command", text: "File does not exist: expected capture output" }],
          missingCapabilitySignals: []
        }
      }
    },
    {
      id: "ambient-browser-context-noise",
      sessionId: "ambient-browser-context",
      runtime: "codex",
      source: "C:/sessions/ambient-browser-context.jsonl",
      recordedAt: "2026-08-11T00:08:00.000Z",
      granularity: "session",
      title: "<in-app-browser-context source=\"ambient-ui-state\"> Not user request.",
      repairCount: 5,
      metrics: { tokenUsage: { total: 30000 }, latencyMs: 1000 },
      metadata: { rawKind: "codex-jsonl" }
    },
    ...["direct-session-1", "direct-session-2"].map((sessionId, index) => ({
      id: `direct-record-${index + 1}`,
      sessionId,
      runtime: "codex",
      source: "provided-events",
      recordedAt: `2026-08-11T00:1${index}:00.000Z`,
      granularity: "session",
      title: "Direct friction",
      metrics: { tokenUsage: { total: 30000 }, latencyMs: 1000 },
      metadata: {
        rawKind: "codex-jsonl",
        sessionReview: {
          theme: "direct-friction",
          conversation: { userTurns: 1, toolErrors: 1 },
          backtrackSignals: [{ kind: "backtrack", tool: "shell_command", text: "Error: operation timed out" }]
        }
      }
    })),
    ...["duplicate-snapshot-a", "duplicate-snapshot-b"].map((source, index) => ({
      id: `duplicate-record-${index + 1}`,
      sessionId: "same-session-id",
      runtime: "codex",
      source,
      recordedAt: `2026-08-11T00:2${index}:00.000Z`,
      granularity: "session",
      title: "Duplicate session friction",
      metrics: { tokenUsage: { total: 30000 }, latencyMs: 1000 },
      metadata: {
        rawKind: "codex-jsonl",
        sessionReview: {
          theme: "duplicate-session-friction",
          conversation: { userTurns: 1, toolErrors: 1 },
          backtrackSignals: [{ kind: "backtrack", tool: "shell_command", text: "Error: operation timed out" }]
        }
      }
    }))
  ].map((record) => JSON.stringify(record)).join("\n") + "\n");

  write(path.join(root, "data", "design-benchmark-results.jsonl"), [
    {
      id: "historical-failure",
      generatedAt: "2026-08-10T00:00:00.000Z",
      type: "web-app",
      title: "Superseded web app",
      passed: false,
      repairCount: 4,
      metadata: { optimizerDisposition: { status: "historical-superseded", successorId: "later-pass" } }
    },
    {
      id: "static-document",
      generatedAt: "2026-08-10T01:00:00.000Z",
      type: "document",
      title: "Bistro print document",
      prompt: "QA the generated HTML sales document.",
      passed: true,
      repairCount: 3,
      verification: { screenshots: 1 }
    },
    {
      id: "interactive-app",
      generatedAt: "2026-08-10T02:00:00.000Z",
      type: "web-app",
      title: "Owner dashboard app",
      passed: true,
      repairCount: 3,
      verification: { screenshots: 1 }
    }
  ].map((record) => JSON.stringify(record)).join("\n") + "\n");

  write(path.join(root, "data", "retrieval-diagnostics.jsonl"), [0, 1, 2].map((index) => JSON.stringify({
    id: `retrieval-${index}`,
    diagnosticVersion: 1,
    scope: "golden-retrieval",
    query: "Where is the Shared Brain LLM Wiki now?",
    generatedAt: `2026-08-1${index}T00:00:00.000Z`,
    status: "weak-evidence",
    warning: true,
    blocking: false
  })).join("\n") + "\n");

  write(path.join(root, "data", "context-audit-report.json"), JSON.stringify({
    surfaces: [{
      label: "External automation memory",
      path: "C:/Users/dev/.codex/automations/external/memory.md",
      loadMode: "automation",
      category: "automation",
      characters: 9000,
      roughTokens: 2250,
      duplicateLines: 0,
      recommendation: { action: "compact", severity: "medium" }
    }]
  }, null, 2));

  write(path.join(root, "data", "lock-retry-evidence", "paired-agent-run-lock.json"), JSON.stringify({
    version: 1,
    type: "lock-retry-evidence",
    status: "environmental-resolved",
    lockName: "agent-run-events.jsonl.lock",
    lockPath: "data/agent-run-events.jsonl.lock",
    commandHash: "a".repeat(64),
    failure: { at: "2026-08-11T00:03:00.000Z", operation: "temp-write", errorCode: "EPERM" },
    success: { at: "2026-08-11T00:03:05.000Z", operation: "lock-acquired" }
  }, null, 2));

  const result = runScript("optimize.mjs", [JSON.stringify({ limit: 50, tokenThreshold: 24000, latencyThresholdMs: 60000 })], configPath);
  assert.equal(result.summary.highTokenTasks, 0);
  assert.equal(result.summary.slowTasks, 0);
  assert.equal(result.summary.highTokenSessions, 4);
  assert.equal(result.summary.longRunningSessions, 1);
  assert.equal(result.summary.failureCases, 0);
  assert.equal(result.summary.toolFailureCases, 0);
  assert.equal(result.summary.resolvedToolFailureCases, 2);
  assert.equal(result.summary.sandboxSuspectedToolFailureCases, 1);
  assert.equal(result.findings.resolvedToolFailureCases.some((item) => item.toolFailureGuardrails.some((guardrail) => guardrail.kind === "sandbox-lock-temp")), true);
  assert.equal(result.findings.sandboxSuspectedToolFailureCases[0].toolFailureGuardrails[0].kind, "sandbox-lock-temp");
  assert.equal(result.summary.codexSessionExpensiveBacktracks >= 4, true);
  assert.equal(result.summary.codexSessionFollowUps, 1);
  assert.equal(result.summary.codexSessionSuppressedFollowUps.total > 0, true);
  assert.equal(Number.isInteger(result.summary.codexSessionSuppressedFollowUps.recurrence), true);
  assert.equal(result.findings.codexSessionReview.followUps.some((item) => item.target === "scripts/direct-friction-check.mjs" && item.sessions === 2), true);
  assert.equal(result.findings.codexSessionReview.followUps.some((item) => item.target === "scripts/duplicate-session-friction-check.mjs"), false);
  assert.equal(result.findings.codexSessionReview.followUps.some((item) => item.target === "scripts/connect-chrome-check.mjs"), false);
  assert.equal(result.summary.repairLoops, 0);
  assert.deepEqual(result.findings.weakVerification.map((item) => item.id), ["interactive-app"]);
  assert.equal(result.summary.contextAuditIssues, 0);
  assert.equal(result.summary.contextAuditAdvisories, 1);
  assert.equal(result.summary.retrievalDiagnosticWarnings, 1);
  const retrievalRecommendation = result.recommendations.find((item) => item.category === "retrieval-diagnostics");
  assert.equal(retrievalRecommendation.evidence.length, 1);
  assert.equal(result.recommendations.some((item) => item.category === "session-volume"), true);
  assert.equal(result.recommendations.some((item) => item.category === "context-audit"), false);
  assert.equal(result.recommendations.some((item) => item.category === "context-audit-advisory"), true);
  assert.equal(result.recommendations.some((item) => item.category === "codex-session-review"), true);
}

function testOptimizerWrapperFiltering() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shared-brain-optimizer-summary-"));
  const configPath = path.join(root, "config.json");
  write(configPath, JSON.stringify(makeFixtureConfig(root), null, 2));
  write(path.join(root, "data", "agent-run-events.jsonl"), [
    {
      id: "telemetry:codex-jsonl:wrapper",
      runtime: "codex",
      recordedAt: "2026-08-10T00:00:00.000Z",
      title: "<recommended_plugins> Here is a list of plugins that are available but not installed.",
      metrics: { tokenUsage: { total: 1000 }, conversation: { userTurns: 6 } },
      metadata: {
        rawKind: "codex-jsonl",
        sessionReview: {
          conversation: { userTurns: 6 },
          followUps: [{ kind: "script", target: "scripts/recommended-plugins-check.mjs", reason: "expensive backtrack or tool-error loop" }]
        }
      }
    },
    {
      id: "telemetry:codex-jsonl:real",
      sessionId: "invoice-session-1",
      runtime: "codex",
      source: "C:/sessions/invoice-1.jsonl",
      recordedAt: "2026-08-10T01:00:00.000Z",
      title: "Invoice export repair",
      metrics: { tokenUsage: { total: 1000 }, conversation: { userTurns: 6 }, cache: { cachedTokens: 10 } },
      trace: { steps: [{ type: "tool.call", status: "ok" }], toolTimeline: [{ tool: "shell", status: "ok" }] },
      verification: { commands: ["npm.cmd test"] },
      metadata: {
        rawKind: "codex-jsonl",
        sessionReview: {
          theme: "invoice-export",
          conversation: { userTurns: 6 },
          backtrackSignals: [{ kind: "backtrack", type: "response_item", tool: null, text: "Retry invoice export after failed verification." }],
          followUps: [{ kind: "script", target: "scripts/invoice-export-check.mjs", reason: "expensive backtrack or tool-error loop" }]
        }
      }
    },
    {
      id: "telemetry:codex-jsonl:real-2",
      sessionId: "invoice-session-2",
      runtime: "codex",
      source: "C:/sessions/invoice-2.jsonl",
      recordedAt: "2026-08-10T02:00:00.000Z",
      title: "Invoice export repair",
      metrics: { tokenUsage: { total: 1000 }, conversation: { userTurns: 2 }, cache: { cachedTokens: 10 } },
      metadata: {
        rawKind: "codex-jsonl",
        sessionReview: {
          theme: "invoice-export",
          conversation: { userTurns: 2 },
          backtrackSignals: [{ kind: "backtrack", type: "response_item", tool: null, text: "Retry invoice export after failed verification." }]
        }
      }
    }
  ].map((record) => JSON.stringify(record)).join("\n") + "\n");

  const result = runScript("optimization-summary.mjs", ["--limit=10"], configPath);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes("recommended-plugins-check"), false);
  assert.equal(serialized.includes("scripts/invoice-export-check.mjs"), true);
}

async function testDuplicateAnalysisSkipsSupersededNotes() {
  const { duplicateTextAnalysis } = await import("../src/health-analysis.mjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shared-brain-superseded-dup-"));
  const sharedParagraph = "Workspace Lab should treat CommercePOS as an adjacent competitor and benchmark in packaged SMB commerce, especially for restaurant/retail POS, online stores, QR ordering, payments, and delivery integrations.";
  write(path.join(root, "02-Areas", "Workspace Lab Positioning.md"), [
    "---",
    "title: Workspace Lab Positioning",
    "---",
    "",
    sharedParagraph
  ].join("\n"));
  write(path.join(root, "01-Projects", "Workspace Lab Positioning.md"), [
    "---",
    "title: Workspace Lab Positioning",
    "superseded: true",
    "superseded_by: obsidian:02-Areas/Workspace Lab Positioning.md",
    "---",
    "",
    sharedParagraph
  ].join("\n"));
  const result = duplicateTextAnalysis([["obsidian", root]]);
  assert.deepEqual(result.duplicateTitles, []);
  assert.deepEqual(result.duplicateParagraphs, []);
}

async function testMcpToolAnnotationsCoverageAndAgyTelemetry() {
  const { advertisedTools } = await import("../src/tools.mjs");
  const fullTools = advertisedTools("full");
  const consumerTools = advertisedTools("consumer");
  assert.equal(fullTools.length, 35);
  assert.equal(consumerTools.length, 12);
  for (const tool of fullTools) {
    assert.ok(tool.annotations && typeof tool.annotations === "object", `${tool.name} missing MCP ToolAnnotations`);
    assert.equal(tool.annotations.destructiveHint, false, `${tool.name} must advertise destructiveHint=false`);
    assert.equal(tool.annotations.openWorldHint, false, `${tool.name} must advertise openWorldHint=false`);
  }
  const searchTool = fullTools.find((t) => t.name === "shared_brain_search");
  const recallTool = fullTools.find((t) => t.name === "shared_brain_recall");
  const rememberTool = fullTools.find((t) => t.name === "shared_brain_remember");
  const reindexTool = fullTools.find((t) => t.name === "shared_brain_reindex");
  assert.equal(searchTool.annotations.readOnlyHint, true);
  assert.equal(searchTool.annotations.idempotentHint, true);
  assert.equal(recallTool.annotations.readOnlyHint, false, "shared_brain_recall supports opt-in recordDiagnostics writes");
  assert.equal(rememberTool.annotations.readOnlyHint, false);
  assert.equal(rememberTool.annotations.idempotentHint, false);
  assert.equal(reindexTool.annotations.readOnlyHint, false);
  assert.equal(reindexTool.annotations.idempotentHint, true);

  // RRF duplicate-channel deduplication + multi-term low-coverage damping
  const { rankHybridCandidates } = await import("../src/hybrid-retrieval.mjs");
  const noisy = rankHybridCandidates([
    {
      store: "llmWiki",
      kind: "document",
      path: "procedures/unrelated.md",
      title: "Unrelated note",
      snippet: "private status links still work here.",
      rawRank: -3.6,
      sourceRanks: [
        { source: "keywordIndex", rank: 1 },
        { source: "keywordIndex", rank: 2 }
      ]
    }
  ], { query: "zelphor blintrax nimbledoof private axiom", limit: 5 });
  assert.ok(noisy[0].score < 0.34, `1-of-5 single-token coincidence must fall below confidence gate, got ${noisy[0].score}`);

  // Antigravity session telemetry parser + discovery
  const { parseAntigravityEvents } = await import("../src/telemetry-source-adapters.mjs");
  const { discoverRecentAntigravitySessionJsonl } = await import("../src/antigravity-session-telemetry.mjs");
  const parsed = parseAntigravityEvents([
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: "2026-12-03T06:00:00Z",
      content: "<USER_REQUEST>\nAudit Bistro sk-1234567890abcdefghijklmnop\n</USER_REQUEST>"
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-03T06:01:00Z",
      model: "gemini-4-carbon-high",
      input_tokens: 2000,
      cache_read_tokens: 18000,
      output_tokens: 500,
      tool_calls: [{ name: "run_command", args: { CommandLine: "npm test" } }]
    }
  ], { sessionId: "agy-session-1" });
  assert.equal(parsed.model, "gemini-4-carbon-high");
  assert.equal(parsed.sessionId, "agy-session-1");
  assert.doesNotMatch(parsed.title || "", /sk-123456/, "secrets in agy telemetry title must be redacted");
  assert.deepEqual(parsed.tokenUsage, { input: 2000, output: 500, total: 2500 });
  assert.equal(parsed.cache.cachedTokens, 18000);
  assert.equal(parsed.cache.cacheHitRate, 0.9);
  assert.equal(parsed.verification.testCommands, 1);
  assert.equal(parsed.latencyMs, 60000);

  const agyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-telemetry-fixture-"));
  const nowMs = Date.parse("2026-12-03T12:00:00Z");
  const mainTranscript = path.join(agyRoot, "aaaa1111-1111-4111-8111-111111111111", ".system_generated", "logs", "transcript.jsonl");
  const subTranscript = path.join(agyRoot, "bbbb2222-2222-4222-8222-222222222222", ".system_generated", "logs", "transcript.jsonl");
  write(mainTranscript, JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", content: "<USER_REQUEST>\nHello\n</USER_REQUEST>" }) + "\n");
  write(subTranscript, JSON.stringify({ step_index: 0, source: "SYSTEM", content: "[Message] sender=parent content=Subtask" }) + "\n");
  const stamp = new Date(nowMs - 30 * 60 * 1000);
  fs.utimesSync(mainTranscript, stamp, stamp);
  fs.utimesSync(subTranscript, stamp, stamp);
  const discovered = discoverRecentAntigravitySessionJsonl({ roots: [agyRoot], now: new Date(nowMs).toISOString(), lookbackHours: 24, minAgeMinutes: 5 });
  assert.equal(discovered.selectedCount, 1, "subagent transcripts must be excluded by default");
}

async function testSubNoteForgetRetractionAndPromote() {
  const { applySubNoteRetraction } = await import("../src/forget-retraction.mjs");
  const sample = [
    "---",
    "title: Shared Brain Captures",
    "updated: 2026-11-01",
    "---",
    "",
    "# Shared Brain Captures",
    "",
    "## Keep before - 2026-11-05",
    "",
    "Before fact stays untouched.",
    "",
    "```text",
    "## Temporary routing - 2026-11-07",
    "Fenced heading must never match.",
    "```",
    "",
    "## Temporary routing - 2026-11-07",
    "",
    "- **Source:** test",
    "",
    "Outdated temporary routing rule.",
    "",
    "## Compound capture; temporary clause - 2026-11-07",
    "",
    "- **Source:** test",
    "",
    "1) Permanent clarification stays.",
    "2) Temporary stand-in rule goes away.",
    "",
    "## Keep after - 2026-11-10",
    "",
    "After fact stays untouched.",
    ""
  ].join("\n");

  assert.throws(
    () => applySubNoteRetraction(sample, {}),
    /sectionHeading/i,
    "multi-section note must refuse retraction without sectionHeading"
  );

  const removedSection = applySubNoteRetraction(sample, {
    sectionHeading: "Temporary routing - 2026-11-07"
  });
  assert.equal(removedSection.mode, "remove-section");
  assert.equal(removedSection.updated.includes("Outdated temporary routing rule."), false);
  assert.equal(removedSection.updated.includes("Fenced heading must never match."), true, "fenced heading must remain untouched");
  assert.equal(removedSection.updated.includes("Before fact stays untouched."), true);
  assert.equal(removedSection.updated.includes("After fact stays untouched."), true);

  const redactedSnippet = applySubNoteRetraction(removedSection.updated, {
    sectionHeading: "Compound capture; temporary clause - 2026-11-07",
    removeText: "\n2) Temporary stand-in rule goes away.",
    newSectionHeading: "Compound capture - 2026-11-07"
  });
  assert.equal(redactedSnippet.mode, "redact-snippet");
  assert.equal(redactedSnippet.updated.includes("1) Permanent clarification stays."), true);
  assert.equal(redactedSnippet.updated.includes("Temporary stand-in rule goes away"), false);
  assert.equal(redactedSnippet.updated.includes("## Compound capture - 2026-11-07"), true);

  assert.throws(
    () => applySubNoteRetraction(redactedSnippet.updated, {
      sectionHeading: "Compound capture - 2026-11-07",
      removeText: "1) Permanent clarification stays."
    }),
    /no prose body/i,
    "snippet retraction that empties prose body must fail closed"
  );

  // End-to-end governed toolPromote("forget/request-delete") + memory-cache key archival
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shared-brain-forget-promote-"));
  const fixtureConfig = makeFixtureConfig(root);
  const vault = path.join(root, "vault");
  const cacheDb = path.join(root, "data", "memory-cache.sqlite3");
  fixtureConfig.paths.obsidian = vault;
  fixtureConfig.paths.promotionQueue = path.join(vault, "02-Areas", "Knowledge Promotion Queue.md");
  fixtureConfig.paths.backups = path.join(root, "backups");
  fixtureConfig.paths.auditLog = path.join(root, "logs", "audit.jsonl");
  fixtureConfig.paths.memoryDatabases = [cacheDb];
  fixtureConfig.policy = { ...(fixtureConfig.policy || {}), requireCouncilVerdict: false, councilMode: "off" };
  const configPath = path.join(root, "config.json");
  write(configPath, JSON.stringify(fixtureConfig, null, 2));
  write(path.join(vault, "02-Areas", "Shared Brain Captures.md"), sample);
  write(path.join(vault, "index.md"), [
    "---",
    "title: Obsidian Vault Index",
    "updated: 2026-11-07",
    "---",
    "",
    "## Recent writes (auto)",
    "- 2026-11-07 [Temporary routing](02-Areas/Shared Brain Captures.md) — Outdated temporary routing rule.",
    "- 2026-11-05 [Temporary routing](02-Areas/Shared Brain Captures.md) — Sibling entry on another date must survive.",
    "- 2026-11-05 [Keep before](02-Areas/Shared Brain Captures.md) — Before fact stays untouched.",
    ""
  ].join("\n"));
  write(fixtureConfig.paths.promotionQueue, [
    "---",
    "title: Knowledge Promotion Queue",
    "updated: 2026-11-10",
    "---",
    "",
    "# Knowledge Promotion Queue",
    "",
    "## Active proposals",
    "",
    "### KPQ-20261110T000001Z - Retire temporary routing",
    "",
    "- **Status:** archived",
    "- **Source:** test session",
    "- **Evidence:**",
    "",
    "```text",
    "Target: obsidian:02-Areas/Shared Brain Captures.md#Temporary routing - 2026-11-07",
    "",
    "Temporary routing expired.",
    "```",
    "- **Proposed destination:** forget/request-delete",
    "- **Reason:** Expired temporary routing.",
    "- **Confidence:** high",
    "- **Approval status:** archived",
    "- **Next action:** Auto-archived.",
    ""
  ].join("\n"));

  fs.mkdirSync(path.dirname(cacheDb), { recursive: true });
  execFileSync(fixtureConfig.commands.python, ["-c", `
import sqlite3, sys, time
k = sqlite3.connect(sys.argv[1])
k.execute("create table memory_entries(id text primary key, key text, namespace text, content text, type text, embedding text, embedding_model text, embedding_dimensions int, tags text, metadata text, updated_at int, status text check(status in ('active','archived','deleted')), unique(namespace,key))")
k.execute("insert into memory_entries values ('id1', 'index:obsidian:02-Areas/Shared Brain Captures.md#Temporary routing - 2026-11-07', 'user-memory', 'Outdated temporary routing rule.', 'semantic', null, 'direct-sqlite', null, '[]', '{}', ?, 'active')", (int(time.time()*1000),))
k.commit()
k.close()
`, cacheDb]);

  const promoted = JSON.parse(execFileSync(nodePath, ["--input-type=module", "-e", `
    import { toolPromote } from "./src/tool-write.mjs";
    import { searchMemory } from "./src/memory-sync.mjs";
    const res = await toolPromote({
      proposalId: "KPQ-20261110T000001Z",
      allowUnapproved: true,
      operatorOverride: true,
      overrideReason: "Operator approved retirement in fixture test",
      agent: "test-agent"
    });
    const hits = searchMemory("Outdated temporary routing", 5);
    console.log(JSON.stringify({ res, hits }));
  `], { cwd: projectRoot, env: { ...process.env, SHARED_BRAIN_CONFIG: configPath }, encoding: "utf8" }));

  assert.equal(promoted.res.ok, true);
  assert.equal(promoted.res.writeResult.mode, "remove-section");
  assert.equal(promoted.res.writeResult.catalogue.removed, 1, "store index.md catalogue line must be removed on section forget");
  const updatedIndexText = fs.readFileSync(path.join(vault, "index.md"), "utf8");
  assert.equal(updatedIndexText.includes("Outdated temporary routing rule"), false);
  assert.equal(updatedIndexText.includes("Sibling entry on another date must survive"), true, "sibling dated catalogue line must survive");
  assert.equal(promoted.res.writeResult.cacheArchived, 1, "stale active cache key must be archived on forget");
  assert.equal(promoted.hits.length, 0, "retired section must not leak from memory cache");
  const updatedCaptures = fs.readFileSync(path.join(vault, "02-Areas", "Shared Brain Captures.md"), "utf8");
  assert.equal(updatedCaptures.includes("Outdated temporary routing rule."), false);
  assert.equal(updatedCaptures.includes("Before fact stays untouched."), true);
  const updatedQueue = fs.readFileSync(fixtureConfig.paths.promotionQueue, "utf8");
  assert.match(updatedQueue, /- \*\*Status:\*\* applied/);
  assert.ok(promoted.res.writeResult.backup && fs.existsSync(promoted.res.writeResult.backup), "rollback backup must exist");
  assert.match(fs.readFileSync(promoted.res.writeResult.backup, "utf8"), /Outdated temporary routing rule\./, "rollback backup must preserve original pre-forget content");
}

testLockDiagnostics();
await testContextAuditBoundary();
await testLockRetryEvidence();
await testCompactOptimizationReport();
await testOptimizationSeverity();
await testDreamAnswerDiagnosticProducer();
await testCodexSessionClassification();
await testClaudeRunnerProfile();
await testSkillGapEvidenceGate();
await testHybridRankSaturationTieBreak();
await testHybridReindexWriterContention();
testHybridIndexRedactsRetiredTextOnly();
await testCapturesIndexedPerSection();
testMemoryCacheRefreshFromIndex();
await testMemPalaceAdapter();
await testVerifiedDesignDispositions();
testOptimizerWrapperFiltering();
testOptimizerSignalClassification();
await testDuplicateAnalysisSkipsSupersededNotes();
await testMcpToolAnnotationsCoverageAndAgyTelemetry();
await testSubNoteForgetRetractionAndPromote();
console.log("Maintenance fix tests passed.");
