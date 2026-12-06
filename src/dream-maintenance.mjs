import fs from "node:fs";
import path from "node:path";
import { config, exists, nowIso, toPosix } from "./core.mjs";
import { appendJsonl, readLatestJsonl } from "./evidence-ledger.mjs";
import { syncProjectRegistry } from "./project-registry.mjs";
import { toolContextAudit } from "./context-audit.mjs";
import { promotionReviewDigest, toolHealth, toolHealthRepair, toolMaintainPromotionQueue, toolReviewQueue } from "./tool-maintenance.mjs";
import { analyzeOptimization } from "./optimization-analyzer.mjs";
import { toolReindex } from "./tool-retrieval.mjs";
import { runAnswerBuilderShadowHarness, runCanonicalAnswerGoldens, runGoldenAnswerGeneration } from "./answer-diagnostics-v2-runs.mjs";
import { automationKillSwitchEngaged, killSwitchReason } from "./automation-guard.mjs";
import { acquireDreamLock, releaseDreamLock } from "./dream-lock.mjs";
import { councilShadowEnabled, runCouncilShadowPass } from "./council-shadow.mjs";
import { councilEnforceEnabled, runCouncilLivePass } from "./council-live.mjs";
import { collectPanelVotes } from "./council-panel.mjs";
import { consolidateMemoryCache, refreshMemoryCacheFromIndex } from "./memory-sync.mjs";
import { runOptimizerHygiene } from "./optimizer-hygiene.mjs";
import { rotateAgentRunEvents } from "./telemetry-rotation.mjs";
import { runBackupRestoreDrill } from "./restore-drill.mjs";
import { toolProposeTrusted } from "./tool-write.mjs";

const DREAM_RUNS = path.join(config.paths.root, "data", "dream-runs.jsonl");
const RESEARCH_INTAKE = path.join(config.paths.root, "data", "maintainer-research.json");

function councilVoteOpts() {
  const opts = {};
  const claudeModel = config.policy?.claudeCouncilModel;
  const codexModel = config.policy?.codexCouncilModel;
  const antigravityModel = config.policy?.antigravityCouncilModel;
  const secondVoice = config.policy?.councilSecondVoice;
  if (typeof claudeModel === "string" && claudeModel.trim()) opts.claudeModel = claudeModel.trim();
  if (typeof codexModel === "string" && codexModel.trim()) opts.codexModel = codexModel.trim();
  if (typeof antigravityModel === "string" && antigravityModel.trim()) opts.antigravityModel = antigravityModel.trim();
  if (typeof secondVoice === "string" && secondVoice.trim()) opts.secondVoice = secondVoice.trim().toLowerCase();
  return opts;
}

export function dreamRunsPath() {
  return DREAM_RUNS;
}

export function readDreamRuns({ limit = 10 } = {}) {
  return readLatestJsonl(DREAM_RUNS, Math.max(1, Math.min(Number(limit) || 10, 100))).reverse();
}

export function readAutomationStatus() {
  return {
    codexAutomations: readCodexAutomations(),
    retiredCronJobs: [],
    dreamRuns: readDreamRuns({ limit: 5 })
  };
}

export async function runDreamMaintenance(args = {}) {
  const mode = String(args.mode || (args.auto ? "auto" : "safe")).toLowerCase();
  const autonomous = Boolean(args.decide || args.maintain || mode === "auto");
  const includeProjectSync = args.noProjectSync ? false : Boolean(args.includeProjectSync || args.projectSync || autonomous);
  const applyRepairs = Boolean(args.applyRepairs);
  const writeDashboard = Boolean(args.writeDashboard);
  const record = args.record !== false;
  // Run attribution. Defaults to the long-standing "Codex" maintainer for the
  // scheduled nightly pass; an operator-directed failover run (e.g. Claude
  // covering while Codex is unavailable) passes args.maintainer so the dream-runs
  // record and every durable write are honestly attributed, not stamped "Codex".
  const maintainer = String(args.maintainer || "Codex").trim() || "Codex";
  const maintainerAgent = maintainer === "Codex"
    ? "codex-shared-brain-maintainer"
    : `${maintainer.toLowerCase()}-shared-brain-maintainer`;
  const startedAt = nowIso();
  const phases = [];
  const decisions = [];

  // Phase 0 safety floor: an engaged operator kill switch hard-stops the
  // autonomous (decision-making/writing) pass before any phase runs. Read-only
  // safe/preview passes are unaffected.
  if (autonomous && automationKillSwitchEngaged()) {
    const killResult = {
      ok: true,
      skipped: "kill-switch",
      killSwitch: { engaged: true, reason: killSwitchReason() },
      mode,
      autonomous,
      startedAt,
      finishedAt: nowIso(),
      phases: []
    };
    if (record) {
      try { appendJsonl(DREAM_RUNS, killResult); } catch { /* best-effort run record */ }
    }
    return killResult;
  }

  // Non-overlap run lock (autonomous only): if another autonomous pass already
  // holds it, SKIP rather than race the daily council-run cap and the promotion
  // queue. Released in the finally below. Read-only safe/preview passes never lock.
  let dreamLock = null;
  if (autonomous) {
    dreamLock = acquireDreamLock();
    if (!dreamLock.ok) {
      // Deliberately NOT recorded to DREAM_RUNS: a locked-skip is a non-event
      // (another pass is running). Recording a finishedAt here would let a
      // permanently held/broken lock keep refreshing the liveness watchdog and
      // mask a wedged pass. The watchdog SHOULD alert if real passes stop landing.
      return {
        ok: true,
        skipped: "dream-pass-locked",
        lock: { reason: dreamLock.reason, heldBy: dreamLock.heldBy || null },
        mode,
        autonomous,
        startedAt,
        phases: []
      };
    }
  }

  try {
  async function phase(name, fn) {
    try {
      const result = await fn();
      phases.push({ name, ok: result?.ok !== false, result: compactPhaseResult(result) });
      return result;
    } catch (error) {
      phases.push({ name, ok: false, error: error.message });
      return { ok: false, error: error.message };
    }
  }

  const status = await phase("automation-status", () => readAutomationStatus());
  const health = await phase("health", () => toolHealth({ writeDashboard }));
  const queue = await phase("promotion-queue", () => toolReviewQueue({ action: "list", limit: 12 }));
  let queueAfterMaintenance = queue;
  let queueMaintenance = null;
  if (autonomous) {
    queueMaintenance = await phase("promotion-queue-maintenance", () => toolMaintainPromotionQueue({
      source: "Shared Brain OS dream maintenance",
      reason: "Auto dream pass lets Codex maintain the Knowledge Promotion Queue without human review.",
      confidence: "high",
      agent: maintainerAgent
    }));
    queueAfterMaintenance = await phase("promotion-queue-after-maintenance", () => toolReviewQueue({ action: "list", limit: 12 }));
    // Phase 1 council. Three states, default OFF:
    //   councilMode === "enforce"  -> LIVE pass: adjudicate the active queue and
    //     APPLY the council's decision (promote/archive) or escalate/defer (1.7).
    //   councilShadowMode === true -> SHADOW pass: adjudicate and LOG only, apply
    //     nothing (1.5) — the observe-only precursor that proved the council works.
    // Both are bounded by the daily council-run cap; a failure here never breaks
    // the dream pass. Enforce wins if somehow both are set.
    const councilCards = Array.isArray(queueAfterMaintenance?.proposals) ? queueAfterMaintenance.proposals : [];
    if (councilEnforceEnabled()) {
      await phase("council-enforce", async () => {
        // config.policy.councilPanel === true -> each model votes through the
        // 8-voice panel (base + Skeptic/Critic/Pragmatist) instead of one vote;
        // otherwise the 2-voice council. Both reduce to one position per model for
        // the unchanged consensus/gate path.
        const usePanel = (() => { try { return Boolean(config.policy && config.policy.councilPanel === true); } catch { return false; } })();
        const summary = await runCouncilLivePass({
          cards: councilCards,
          runId: `dream-enforce-${startedAt}`,
          voteOpts: councilVoteOpts(),
          ...(usePanel ? { collectVotes: collectPanelVotes } : {})
        });
        // Wrap so compactPhaseResult keeps the tally (it preserves result.summary).
        return { ok: true, summary };
      });
    } else if (councilShadowEnabled()) {
      await phase("council-shadow", async () => {
        const summary = await runCouncilShadowPass({
          cards: councilCards,
          runId: `dream-shadow-${startedAt}`,
          voteOpts: councilVoteOpts()
        });
        return { ok: true, summary };
      });
    }
  }
  if (autonomous) {
    await phase("answer-diagnostics", () => runAnswerDiagnosticsProducers({ record, mode }));
  }
  const optimization = await phase("optimization", () => analyzeOptimization({ limit: Number(args.limit) || 80 }));
  const contextAudit = await phase("context-audit", () => toolContextAudit({ action: "run", write: mode !== "preview" }));
  // Archive agent-run telemetry older than 45 days once the ledger passes 64 MB.
  const telemetryRotation = await phase("telemetry-rotation", () => rotateAgentRunEvents({ dryRun: mode === "preview" }));
  let contextHygiene = null;
  if (autonomous) {
    const contextHygieneDryRun = await phase("context-hygiene-dry-run", () => runOptimizerHygiene({ dryRun: true, contextPackets: true, designBenchmarks: false }));
    if (Number(contextHygieneDryRun.summary?.changed || 0) > 0) {
      contextHygiene = await phase("context-hygiene", () => runOptimizerHygiene({ dryRun: false, contextPackets: true, designBenchmarks: false }));
      decisions.push({
        action: "compact-context-packets",
        outcome: "executed",
        reason: `Compacted or rotated ${contextHygiene.summary?.compactedRecords || 0} context packet record(s) with backup and archive.`
      });
    } else {
      decisions.push({ action: "compact-context-packets", outcome: "skipped", reason: "Dry run found no context packet compaction work." });
    }
  }
  const researchIntake = await phase("research-intake", () => readResearchIntake());
  if (researchIntake?.stale && mode !== "preview") {
    await phase("research-intake-card", () => fileStaleResearchCard(researchIntake, maintainerAgent));
  }

  let projectSync = null;
  if (includeProjectSync) {
    projectSync = await phase("project-registry-sync", () => syncProjectRegistry({
      source: "Shared Brain OS unified Codex maintenance",
      reason: "Daily merged automation keeps the Codex project registry and typed project facts current.",
      confidence: "high",
      agent: maintainerAgent
    }));
  }

  let repair = null;
  let repairDryRun = null;
  if (autonomous || applyRepairs) {
    repairDryRun = await phase("safe-health-repair-dry-run", () => toolHealthRepair({
      dryRun: true,
      source: "Shared Brain OS dream maintenance",
      reason: "Auto dream pass inspected safe mechanical Shared Brain health repairs before applying anything.",
      confidence: "high",
      agent: maintainerAgent
    }));
    const dryRunChangeCount = repairChangeCount(repairDryRun);
    if (dryRunChangeCount > 0) {
      decisions.push({
        action: "apply-safe-health-repair",
        outcome: "approved-by-maintainer-policy",
        reason: `Dry run found ${dryRunChangeCount} safe mechanical repairs.`
      });
      repair = await phase("safe-health-repair", () => toolHealthRepair({
        dryRun: false,
        source: "Shared Brain OS dream maintenance",
        reason: "Auto dream pass applied safe mechanical Shared Brain health repairs after a positive dry run.",
        confidence: "high",
        agent: maintainerAgent
      }));
    } else {
      decisions.push({
        action: "apply-safe-health-repair",
        outcome: "skipped",
        reason: "Dry run found no mechanical repairs to apply."
      });
    }
  }
  let cacheConsolidation = null;
  let cacheRefresh = null;
  if (autonomous || applyRepairs) {
    // Cache-only tidy: dedupe identical content + (opt-in) age stale rows, as
    // reversible status flips. Dry-run first; apply only when there is work and
    // repairs are enabled - same gate as the health repair above. maxAgeDays
    // comes from policy (off by default) so aging is never a surprise.
    const maxAgeDays = Number(config.policy?.memoryCacheMaxAgeDays) || null;
    // Refresh before tidying: without a producer the age step had archived
    // every row by June 2026 and the channel was dead.
    cacheRefresh = await phase("memory-cache-refresh", () => refreshMemoryCacheFromIndex({ maxAgeDays: maxAgeDays || 30 }));
    decisions.push({
      action: "refresh-memory-cache",
      outcome: cacheRefresh.ok === false ? "failed" : "executed",
      reason: cacheRefresh.ok === false
        ? `Cache refresh failed: ${cacheRefresh.error || cacheRefresh.skipped}`
        : `Refreshed ${cacheRefresh.stored} cache row(s) from ${cacheRefresh.candidates} index section(s) dated within ${maxAgeDays || 30} days.`
    });
    const cacheDryRun = await phase("memory-cache-consolidate-dry-run", () => consolidateMemoryCache({ dryRun: true, maxAgeDays }));
    const cacheChangeCount = (cacheDryRun.totals?.deduped || 0) + (cacheDryRun.totals?.aged || 0);
    if (cacheChangeCount > 0) {
      cacheConsolidation = await phase("memory-cache-consolidate", () => consolidateMemoryCache({ dryRun: false, maxAgeDays }));
      decisions.push({
        action: "consolidate-memory-cache",
        outcome: "executed",
        reason: `Tidied ${cacheChangeCount} cache row(s): ${cacheDryRun.totals.deduped} duplicate, ${cacheDryRun.totals.aged} aged (reversible status flips; durable stores untouched).`
      });
    } else {
      decisions.push({
        action: "consolidate-memory-cache",
        outcome: "skipped",
        reason: "Dry run found no duplicate or stale cache rows to consolidate."
      });
    }
  }
  let restoreDrill = null;
  if (includeProjectSync) {
    restoreDrill = await phase("backup-restore-drill", () => runBackupRestoreDrill());
    await phase("hybrid-reindex", () => toolReindex({ forceFull: Boolean(args.fullReindex) }));
    decisions.push({
      action: "project-sync-and-reindex",
      outcome: projectSync?.ok === false ? "failed" : "executed",
      reason: autonomous
        ? "Autonomous maintainer mode keeps project facts and retrieval fresh by default; reindex runs last so the pass ends with a fresh hybrid index after queue/repair writes."
        : "Project sync was explicitly requested."
    });
  } else {
    decisions.push({
      action: "project-sync-and-reindex",
      outcome: "skipped",
      reason: "Not requested and maintainer auto-decision mode was not active."
    });
  }

  const reviewDigest = promotionReviewDigest();
  const recommendations = buildDreamRecommendations({
    status,
    health,
    queue: queueAfterMaintenance,
    optimization,
    contextAudit,
    researchIntake,
    projectSync,
    repair,
    repairDryRun,
    includeProjectSync,
    applyRepairs,
    autonomous,
    reviewDigest
  });
  const failed = phases.filter((item) => item.ok === false);
  const result = {
    ok: failed.length === 0,
    id: `dream-${startedAt.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")}`,
    mode,
    generatedAt: nowIso(),
    startedAt,
    primaryMaintainer: maintainer,
    maintainerDecisionMode: autonomous,
    includeProjectSync,
    applyRepairs: Boolean(repair),
    writeDashboard,
    summary: {
      phaseCount: phases.length,
      failedPhases: failed.length,
      activeCodexAutomations: (status.codexAutomations || []).filter((item) => item.status === "ACTIVE").length,
      // The weekly health scan is back, started by src/catch-up.mjs when 7+ days old.
      retiredWeeklyHealthCheck: false,
      healthDashboardWritten: Boolean(health.dashboard),
      promotionQueueCount: queueAfterMaintenance.count || 0,
      promotionReviewNeeded: reviewDigest.needsReviewCount,
      promotionArchiveSoon: reviewDigest.archiveSoonCount,
      promotionArchivedThisPass: queueMaintenance?.archivedCount || 0,
      memoryCacheConsolidated: cacheConsolidation ? cacheConsolidation.totals : null,
      memoryCacheRefreshed: cacheRefresh ? { candidates: cacheRefresh.candidates, stored: cacheRefresh.stored } : null,
      contextHygieneApplied: contextHygiene ? contextHygiene.summary : null,
      telemetryRotation: telemetryRotation ? { archived: telemetryRotation.archived || 0, bytesAfter: telemetryRotation.bytesAfter || telemetryRotation.bytes || null } : null,
      restoreDrillFiles: restoreDrill?.summary?.filesChecked || 0,
      optimizationSeverity: optimization.severity || "unknown",
      contextAuditSurfaces: contextAudit.summary?.surfaceCount || 0,
      researchFresh: researchIntake.fresh,
      focusedResearchNotebooks: Array.isArray(researchIntake.latest?.focusedNotebooks) ? researchIntake.latest.focusedNotebooks.length : 0,
      projectCount: projectSync?.projectCount || null
    },
    phases,
    decisions,
    recommendations,
    promotionReviewDigest: reviewDigest
  };

  if (record) {
    appendJsonl(DREAM_RUNS, result);
  }
  return result;
  } finally {
    // Always release the non-overlap lock, even if result-building threw.
    if (dreamLock && dreamLock.ok) releaseDreamLock(dreamLock);
  }
}

// Deterministic, local fixture harnesses that keep the Answer subsystem's golden +
// shadow data fresh. The daily Codex maintenance previously had no scheduled producer
// for answer diagnostics, so the score could never self-heal. Report-only by design:
// a fixture warning or harness error must never fail the maintenance pass.
export function runAnswerDiagnosticsProducers({
  record,
  mode,
  root = config.paths.root,
  canonicalRunner = runCanonicalAnswerGoldens,
  generatedRunner = runGoldenAnswerGeneration,
  shadowRunner = runAnswerBuilderShadowHarness
} = {}) {
  const canonicalFixturesPath = path.join(root, "data", "answer-diagnostic-golden-fixtures.json");
  const generatedFixturesPath = path.join(root, "data", "golden-answer-generation.json");
  if (!exists(canonicalFixturesPath) && !exists(generatedFixturesPath)) {
    return { ok: true, skipped: true, reason: "No answer-diagnostic fixtures present." };
  }
  const write = record !== false && mode !== "preview";
  try {
    const canonical = exists(canonicalFixturesPath)
      ? canonicalRunner(
        { fixtures: canonicalFixturesPath, includeRecords: false, record: false, recordSummary: write, reportOnly: true },
        { projectRoot: root, defaultFixturesPath: canonicalFixturesPath }
      )
      : null;
    const generatedContext = { projectRoot: root, defaultFixturesPath: generatedFixturesPath };
    const golden = exists(generatedFixturesPath)
      ? generatedRunner(
        { fixtures: generatedFixturesPath, includeRecords: false, record: write, strict: false, reportOnly: true },
        generatedContext
      )
      : null;
    const shadow = exists(generatedFixturesPath)
      ? shadowRunner(
        {
          fixtures: generatedFixturesPath,
          includeRecords: false,
          includeControls: false,
          recordSummary: write,
          recordDiagnostics: false,
          reportOnly: true,
          enforceExpected: false,
          failOnWarnings: false,
          maxEvidence: 8,
          maxFragments: 3
        },
        generatedContext
      )
      : null;
    return {
      ok: true,
      recorded: write,
      reportOnly: true,
      canonical: canonical ? { diagnosticsOk: canonical.ok, runId: canonical.runId, passed: canonical.summary?.passed, failed: canonical.summary?.failed, summaryRecorded: canonical.summary?.summaryRecorded } : null,
      golden: golden ? { diagnosticsOk: golden.ok, runId: golden.runId, passed: golden.summary?.passed, failed: golden.summary?.failed } : null,
      shadow: shadow ? { diagnosticsOk: shadow.ok, runId: shadow.runId, warningDiagnostics: shadow.summary?.warningRecords, blockingDiagnostics: shadow.summary?.blockingRecords } : null
    };
  } catch (error) {
    return { ok: true, recorded: false, reportOnly: true, error: error.message };
  }
}

function readCodexAutomations() {
  const root = path.join(config.paths.codexHome || "", "automations");
  if (!exists(root)) {
    return [];
  }
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(root, entry.name, "automation.toml"))
    .filter(exists)
    .map((file) => {
      const text = fs.readFileSync(file, "utf8");
      return {
        id: tomlString(text, "id") || path.basename(path.dirname(file)),
        name: tomlString(text, "name") || path.basename(path.dirname(file)),
        status: (tomlString(text, "status") || "UNKNOWN").toUpperCase(),
        schedule: tomlString(text, "rrule"),
        model: tomlString(text, "model"),
        path: toPosix(file)
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

// A stale research intake used to produce only a repeating log-line nag; file
// it as ONE actionable promotion-queue card instead (skipped while an active
// card exists), so a missed sweep becomes a tracked work item.
export async function fileStaleResearchCard(researchIntake, agent) {
  try {
    const queue = config.paths.promotionQueue;
    const text = exists(queue) ? fs.readFileSync(queue, "utf8") : "";
    // Dedupe on the card TITLE line only: matching anywhere in a section body
    // let any card that merely MENTIONED the phrase (e.g. a changelog card)
    // suppress filing forever. Corollary rule: never quote this matcher phrase
    // in other queue cards' titles.
    const active = text.split(/^###\s+/m).some((section) => {
      const heading = (section.split(/\r?\n/, 1)[0] || "");
      return heading.includes("Research intake stale") && /- \*\*Status:\*\* proposed/i.test(section);
    });
    if (active) {
      return { ok: true, skipped: "active stale-research card already filed" };
    }
    const proposal = await toolProposeTrusted({
      title: "Research intake stale - run the research sweep",
      content: `Maintainer research intake is ${researchIntake.ageDays ?? "unrecorded"} days old (cadence ${researchIntake.refreshCadenceDays ?? 7} days). Run the NotebookLM deep-research refresh AND the community-pulse pass (last30days skill), then record source-backed improvements before changing doctrine.`,
      source: "dream-maintenance research-intake phase",
      proposedDestination: "no promotion",
      reason: "A missed research sweep should be a tracked work item, not a log line repeated every run.",
      confidence: "high",
      nextAction: "Codex: run the research refresh, then mark this card applied or archive it.",
      agent
    }, { authorId: "shared-brain-dream-maintainer", authorityClass: "internal-maintainer" });
    return { ok: true, proposal: proposal.id };
  } catch (error) {
    return { ok: false, error: String(error.message || error) };
  }
}

function readResearchIntake() {
  if (!exists(RESEARCH_INTAKE)) {
    return {
      ok: true,
      fresh: false,
      stale: true,
      path: toPosix(RESEARCH_INTAKE),
      latest: null,
      recommendation: "No maintainer research intake has been recorded yet."
    };
  }
  const payload = JSON.parse(fs.readFileSync(RESEARCH_INTAKE, "utf8"));
  const latest = payload.latest || null;
  const updatedAt = latest?.updatedAt || payload.updatedAt || null;
  const ageDays = updatedAt ? (Date.now() - Date.parse(updatedAt)) / 86400000 : Infinity;
  const complete = String(latest?.status || "").toLowerCase() === "complete";
  return {
    ok: true,
    fresh: complete && Number.isFinite(ageDays) && ageDays <= Number(payload.refreshCadenceDays || 7),
    stale: !complete || !Number.isFinite(ageDays) || ageDays > Number(payload.refreshCadenceDays || 7),
    complete,
    path: toPosix(RESEARCH_INTAKE),
    refreshCadenceDays: Number(payload.refreshCadenceDays || 7),
    ageDays: Number.isFinite(ageDays) ? Number(ageDays.toFixed(2)) : null,
    latest
  };
}

function tomlString(text, key) {
  const match = text.match(new RegExp(`^${key}\\s*=\\s*"([^"]*)"`, "m"));
  return match ? match[1] : null;
}

function compactPhaseResult(result) {
  if (!result || typeof result !== "object") {
    return result;
  }
  const compact = {};
  for (const key of ["ok", "fresh", "stale", "complete", "count", "totalCount", "closedCount", "beforeCount", "afterCount", "processedCount", "appliedCount", "staleCount", "rejectedCount", "projectCount", "durableProjectCount", "documentCount", "vectorCount", "updated", "unchanged", "embeddingModel", "severity", "generatedAt", "path", "ageDays", "refreshCadenceDays", "recommendation"]) {
    if (result[key] !== undefined) compact[key] = result[key];
  }
  if (Array.isArray(result.codexAutomations)) {
    compact.codexAutomations = result.codexAutomations.map((item) => ({
      id: item.id,
      status: item.status,
      schedule: item.schedule
    }));
  }
  if (Array.isArray(result.retiredCronJobs)) {
    compact.retiredCronJobs = result.retiredCronJobs.map((job) => ({
      name: job.name,
      enabled: job.enabled,
      state: job.state,
      nextRunAt: job.nextRunAt
    }));
  }
  if (result.latestHealthCheck) compact.latestHealthCheck = result.latestHealthCheck;
  if (result.analysis?.counts) compact.analysisCounts = result.analysis.counts;
  if (result.summary) compact.summary = result.summary;
  if (result.latest) compact.latest = result.latest;
  if (result.recommendations) compact.recommendations = result.recommendations.slice(0, 8).map((item) => ({
    category: item.category,
    severity: item.severity,
    recommendation: item.recommendation,
    nextAction: item.nextAction
  }));
  if (result.registry) compact.registry = result.registry;
  if (result.knowledgeGraph) compact.knowledgeGraph = result.knowledgeGraph;
  if (result.dashboard) compact.dashboard = result.dashboard;
  return compact;
}

function repairChangeCount(repair) {
  if (!repair || repair.ok === false) return 0;
  return Number(repair.frontmatterFixed?.length || 0)
    + Number(repair.frontmatterSourcesFixed?.length || 0)
    + Number(repair.indexEntriesAdded?.length || 0);
}

function buildDreamRecommendations({ status, health, queue, optimization, contextAudit, researchIntake, includeProjectSync, applyRepairs, autonomous, reviewDigest }) {
  const recommendations = [];
  const activeRegistryAutomation = (status.codexAutomations || []).find((item) => item.id === "shared-brain-os-project-registry-sync" && item.status === "ACTIVE");
  if (activeRegistryAutomation) {
    recommendations.push({
      severity: "high",
      category: "automation-merge",
      message: "Retire the old registry-only Codex automation so the daily maintainer is the single source of recurring Shared Brain OS maintenance."
    });
  }
  if (!includeProjectSync) {
    recommendations.push({
      severity: "info",
      category: "registry",
      message: autonomous
        ? "Maintainer mode skipped project sync because noProjectSync was set."
        : "This dream pass did not sync the project registry. Run maintainer mode or pass project sync when fresh project facts are needed."
    });
  }
  if (!applyRepairs && health.analysis?.counts) {
    const counts = health.analysis.counts;
    const repairSignals = Number(counts.actionableDuplicateTitles || 0) + Number(counts.knowledgeGraphContradictions || 0) + Number(counts.exactDuplicateCurrentTriples || 0);
    if (repairSignals > 0) {
      recommendations.push({
        severity: "medium",
        category: "review",
        message: "Health analysis found actionable review-gated items. Codex should not auto-merge same-store duplicates, KG conflicts, or broad provenance changes without a narrower safe repair path."
      });
    }
  }
  for (const item of optimization.recommendations || []) {
    recommendations.push({
      severity: item.severity || "medium",
      category: `optimizer:${item.category}`,
      message: item.recommendation,
      nextAction: item.nextAction || null,
      targets: Array.isArray(item.targets) ? item.targets.slice(0, 8) : []
    });
  }
  const highContext = (contextAudit.surfaces || []).filter((surface) => surface.recommendation?.severity === "high").length;
  if (highContext) {
    recommendations.push({
      severity: "high",
      category: "context-audit",
      message: `${highContext} context surfaces are large enough to need pruning or routing into on-demand doctrine.`
    });
  }
  if (researchIntake?.stale) {
    recommendations.push({
      severity: "medium",
      category: "research-intake",
      message: "Maintainer research intake is stale or missing. Codex should run NotebookLM deep research and record source-backed improvements before changing doctrine."
    });
  }
  if (queue.count > 0) {
    const archiveSoon = Number(reviewDigest?.archiveSoonCount || 0);
    recommendations.push({
      severity: archiveSoon > 0 ? "medium" : "info",
      category: "promotion-queue",
      message: archiveSoon > 0
        ? `${queue.count} promotion proposals awaiting review; ${archiveSoon} auto-archive within ~5 days if not reviewed.`
        : `${queue.count} promotion proposals awaiting review.`
    });
  }
  return recommendations.slice(0, 12);
}
