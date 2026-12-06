import fs from "node:fs";
import path from "node:path";
import { parseArgvOptions } from "../src/command-payload.mjs";
import { config, nowIso, toPosix } from "../src/core.mjs";
import { appendJsonl } from "../src/evidence-ledger.mjs";
import { analyzeSkillGaps } from "../src/skill-gap-analysis.mjs";
import { ingestRecentClaudeSessions } from "../src/claude-session-telemetry.mjs";
import { ingestRecentCodexSessions } from "../src/codex-session-telemetry.mjs";
import { toolProposeTrusted } from "../src/tool-write.mjs";

// Weekly self-review job: score friction across the recent telemetry ledger and
// surface candidate skill/tool/MCP gaps. Report-only by default; ingestion,
// audit-log recording, and promotion-queue proposals are explicit opt-ins so the
// scheduler/operator stays in control (the optimizer never auto-applies).
const SKILL_GAP_REVIEWS = path.join(config.paths.root, "data", "skill-gap-reviews.jsonl");

async function main() {
  const args = parseArgvOptions(process.argv.slice(2), {
    windowDays: 7,
    minAgeMinutes: 10,
    maxFiles: 200
  }, {
    aliases: {
      "--ingest": { ingest: true },
      "--record": { record: true },
      "--emit-proposals": { emitProposals: true },
      "--dry-run": { dryRun: true },
      "ingest=true": { ingest: true },
      "record=true": { record: true },
      "emitProposals=true": { emitProposals: true }
    }
  });

  let ingest = null;
  if (args.ingest) {
    const lookbackHours = Math.max(1, Number(args.windowDays || 7) * 24);
    // Honor --dry-run through ingestion too, so the full scheduled command can be
    // validated with --dry-run without writing to the ledger (the ingest functions
    // discover but record nothing when dryRun is set).
    const claude = ingestRecentClaudeSessions({ lookbackHours, minAgeMinutes: args.minAgeMinutes, maxFiles: args.maxFiles, dryRun: args.dryRun });
    const codex = ingestRecentCodexSessions({ lookbackHours, minAgeMinutes: args.minAgeMinutes, maxFiles: args.maxFiles, dryRun: args.dryRun });
    ingest = {
      claude: { recorded: claude.recorded, skipped: claude.skipped, selectedCount: claude.selectedCount },
      codex: { recorded: codex.recorded, skipped: codex.skipped, selectedCount: codex.selectedCount }
    };
  }

  const analysis = analyzeSkillGaps({
    now: args.now,
    windowDays: args.windowDays,
    limit: args.limit,
    minFrictionScore: args.minFrictionScore,
    minClusterSize: args.minClusterSize
  });

  let recorded = null;
  if (args.record && !args.dryRun) {
    const summaryRecord = {
      id: `skill-gap-review:${nowIso().replace(/[-:.]/g, "")}`,
      recordedAt: nowIso(),
      kind: "skill-gap-review",
      window: analysis.window,
      summary: analysis.summary,
      candidates: analysis.candidates
    };
    appendJsonl(SKILL_GAP_REVIEWS, summaryRecord);
    recorded = { path: toPosix(SKILL_GAP_REVIEWS), id: summaryRecord.id };
  }

  let proposals = null;
  let skipped = null;
  if (args.emitProposals && !args.dryRun) {
    proposals = [];
    skipped = [];
    // Dedup: never re-file a candidate that already has a skill-gap card in the
    // promotion queue (any status). Once a theme's card is filed, applied, or
    // rejected, it is "decided" and the weekly run must not re-propose it — this is
    // what makes a recurring --emit-proposals cron safe from duplicate noise.
    const filedGapTitles = existingGapCardTitles();
    for (const candidate of analysis.candidates) {
      const marker = candidate.theme ? `"${String(candidate.theme).toLowerCase()}"` : null;
      if (marker && filedGapTitles.some((title) => title.includes(marker))) {
        skipped.push({ candidate: candidate.candidate, theme: candidate.theme, reason: "already in promotion queue" });
        continue;
      }
      const result = await toolProposeTrusted({
        title: `Skill/tool gap: ${candidate.candidate}`,
        content: proposalEvidence(candidate, analysis.window),
        source: `Shared Brain OS skill-gap weekly review ${analysis.generatedAt}`,
        reason: candidate.expectedDelta,
        confidence: "medium",
        agent: "shared-brain-skill-gap-review",
        proposedDestination: "Skill or MCP (operator decision)",
        nextAction: candidate.nextAction
      }, { authorId: "shared-brain-skill-gap-review", authorityClass: "internal-maintainer" });
      proposals.push({ id: result.id, candidate: candidate.candidate, kind: candidate.kind });
    }
  }

  const result = {
    ok: analysis.ok,
    generatedAt: analysis.generatedAt,
    reportOnly: !args.emitProposals && !args.record && !args.ingest,
    window: analysis.window,
    thresholds: analysis.thresholds,
    summary: analysis.summary,
    candidates: analysis.candidates,
    frictionTasks: analysis.frictionTasks.slice(0, 15),
    ingest,
    recorded,
    proposals,
    skipped
  };
  console.log(JSON.stringify(result, null, 2));
}

// Titles of skill-gap cards already in the promotion queue, any status — used to
// dedup the emit path so a recurring weekly run does not re-file the same gaps.
function existingGapCardTitles() {
  const queue = config.paths.promotionQueue;
  if (!queue || !fs.existsSync(queue)) return [];
  try {
    return fs.readFileSync(queue, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.startsWith("### ") && /skill\/tool gap/i.test(line))
      .map((line) => line.toLowerCase());
  } catch {
    return [];
  }
}

function proposalEvidence(candidate, window) {
  const lines = [
    `Candidate ${candidate.kind} gap: ${candidate.candidate}`,
    `Tell: ${candidate.tell}; recurring across ${candidate.sessions} high-friction sessions (window ${window.days}d).`,
    `Cluster friction score: ${candidate.frictionScoreTotal} (avg ${candidate.frictionScoreAvg}).`,
    `Expected delta: ${candidate.expectedDelta}`,
    "Evidence:"
  ];
  for (const item of candidate.evidence) {
    lines.push(`- [${item.runtime || "?"}] ${item.title || item.recordId || "(untitled)"} (score ${item.score}): ${(item.reasons || []).join("; ")}`);
  }
  lines.push(`Next action: ${candidate.nextAction}`);
  return lines.join("\n");
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
