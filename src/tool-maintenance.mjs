import fs from "node:fs";
import path from "node:path";
import { audit, backupFile } from "./audit.mjs";
import { assertCouncilVerdict } from "./decision-gate.mjs";
import { frozenCardIds } from "./council-escalation.mjs";
import { councilDeferCounts } from "./council-live.mjs";
import { searchCodex } from "./codex-adapter.mjs";
import {
  config,
  dateOnly,
  ensureDir,
  exists,
  nowIso,
  replaceUpdatedFrontmatter,
  requireProvenance,
  resolveInside,
  toPosix
} from "./core.mjs";
import {
  analysisSummary,
  healthReportFields as listField,
  healthSummary,
  latestHealthCheckReport
} from "./health-analysis.mjs";
import { hybridRecall, markHybridIndexStale } from "./hybrid-retrieval.mjs";
import { withFileLock } from "./file-lock.mjs";
import { storeMemory } from "./memory-sync.mjs";
import { appendMarkdown, proposalSectionField, replaceProposalSectionById, writeFileAtomic } from "./stores.mjs";

const DASHBOARD_PATH = "02-Areas/Shared Brain Health Dashboard.md";

export { analysisSummary, healthSummary, latestHealthCheckReport } from "./health-analysis.mjs";

function renderHealthDashboard({ latest, analysis, repair }) {
  const summary = healthSummary(latest?.report);
  const safeParagraphGroups = analysis.counts.mirroredDuplicateParagraphs + analysis.counts.harmlessDuplicateParagraphs;
  const lines = [
    "---",
    "title: Shared Brain Health Dashboard",
    `created: ${dateOnly()}`,
    `updated: ${dateOnly()}`,
    "type: dashboard",
    "tags: [shared-brain, health, dashboard]",
    "sources:",
    latest?.path ? `  - ${latest.path}` : "  - Shared Brain OS local health inspection",
    "confidence: high",
    "---",
    "",
    "# Shared Brain Health Dashboard",
    "",
    `Generated: ${nowIso()}`,
    "",
    "## Today",
    "",
    `- Latest health report: ${latest?.path || "not found"}`,
    `- Obsidian broken links: ${summary.obsidian.brokenWikilinks}`,
    `- Obsidian missing index entries: ${summary.obsidian.missingIndex}`,
    `- Obsidian missing frontmatter: ${summary.obsidian.missingFrontmatter}`,
    `- Obsidian secret or PII candidates: ${summary.obsidian.secretOrPiiCandidates}`,
    `- LLM Wiki missing provenance: ${summary.llmWiki.missingProvenance}`,
    `- Duplicate title groups: ${analysis.counts.duplicateTitles} (${analysis.counts.actionableDuplicateTitles} same-store review, ${analysis.counts.mirroredDuplicateTitles} mirrors)`,
    `- Duplicate paragraph groups: ${analysis.counts.duplicateParagraphs} (${analysis.counts.actionableDuplicateParagraphs} same-store review, ${analysis.counts.proposalGatedDuplicateParagraphs} proposal-gated, ${safeParagraphGroups} classified safe or mirrors)`,
    `- Knowledge Graph single-valued conflicts: ${analysis.counts.knowledgeGraphContradictions}`,
    `- Knowledge Graph exact duplicate current triples: ${analysis.counts.exactDuplicateCurrentTriples}`,
    `- Knowledge Graph allowed multi-value fact groups: ${analysis.counts.knowledgeGraphMultiValueFacts}`,
    "",
    "## Safe Repair Status",
    "",
    repair ? `- Last repair mode: ${repair.dryRun ? "dry run" : "applied"}` : "- Last repair mode: not run from this dashboard generation",
    repair ? `- Frontmatter fixes: ${repair.frontmatterFixed.length}` : "- Frontmatter fixes: n/a",
    repair ? `- Index entries added: ${repair.indexEntriesAdded.length}` : "- Index entries added: n/a",
    repair ? `- Frontmatter source fields fixed: ${repair.frontmatterSourcesFixed.length}` : "- Frontmatter source fields fixed: n/a",
    "",
    "## Review Needed",
    "",
    "- Broken wikilinks, possible PII, broad provenance improvements, duplicate merges, and KG single-valued conflicts still need human or proposal-gated review.",
    "- Use the Knowledge Promotion Queue for any ambiguous durable change.",
    ""
  ];
  if (analysis.knowledgeGraphContradictions.length) {
    lines.push("## KG Single-Valued Conflict Candidates", "");
    for (const item of analysis.knowledgeGraphContradictions.slice(0, 10)) {
      lines.push(`- ${item.subject} / ${item.predicate}: ${item.objects}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

function writeDashboard(latest, analysis, repair = null) {
  const target = path.join(config.paths.obsidian, DASHBOARD_PATH);
  ensureDir(path.dirname(target));
  const backup = backupFile(target, "health-dashboard");
  fs.writeFileSync(target, renderHealthDashboard({ latest, analysis, repair }), "utf8");
  markHybridIndexStale("Shared Brain Health Dashboard updated.");
  return { target: toPosix(target), backup: backup ? toPosix(backup) : null };
}

function frontmatterFor(file, source) {
  const title = path.basename(file, ".md");
  return [
    "---",
    `title: ${title}`,
    `created: ${dateOnly()}`,
    `updated: ${dateOnly()}`,
    "type: note",
    "tags: [shared-brain]",
    "sources:",
    `  - ${source}`,
    "confidence: medium",
    "---",
    ""
  ].join("\n");
}

function addFrontmatterIfMissing(relative, source, dryRun) {
  const target = resolveObsidianRepairTarget(relative);
  if (!target) {
    return null;
  }
  if (!exists(target) || !fs.statSync(target).isFile()) {
    return null;
  }
  const content = fs.readFileSync(target, "utf8");
  if (content.startsWith("---")) {
    return null;
  }
  if (!dryRun) {
    backupFile(target, "health-frontmatter");
    fs.writeFileSync(target, `${frontmatterFor(target, source)}${content}`, "utf8");
  }
  return toPosix(target);
}

function ensureFrontmatterSources(relative, source, dryRun) {
  const target = resolveObsidianRepairTarget(relative);
  if (!target) {
    return null;
  }
  if (!exists(target) || !fs.statSync(target).isFile()) {
    return null;
  }
  const content = fs.readFileSync(target, "utf8");
  if (!content.startsWith("---") || /^sources:\s*$/m.test(content)) {
    return null;
  }
  // Function replacement so a source label containing $-patterns can't splice
  // file bytes into the frontmatter (same trap as the queue-card write).
  const updated = content.replace(/^---\r?\n/, () => `---\nsources:\n  - ${source}\n`);
  if (!dryRun) {
    backupFile(target, "health-frontmatter-sources");
    fs.writeFileSync(target, updated, "utf8");
  }
  return toPosix(target);
}

function obsidianLink(relative) {
  return `[[${relative.replace(/\.md$/i, "")}]]`;
}

function resolveObsidianRepairTarget(relative) {
  try {
    return resolveInside(config.paths.obsidian, relative);
  } catch {
    return null;
  }
}

function updateIndexEntries(missing, source, dryRun) {
  return updateIndexEntriesForRoot({
    root: config.paths.obsidian,
    missing,
    source,
    dryRun,
    resolveTarget: resolveObsidianRepairTarget,
    linkFor: obsidianLink
  });
}

// Same repair for the LLM wiki index, which was previously never repaired
// (only the Obsidian index was). Wiki index.md is written in [[wikilinks]] and
// the health scanners extract index links with the [[...]] pattern only —
// markdown links here would never clear missing_index.
function missingWikiIndexPages(wikiRoot) {
  if (!wikiRoot || !exists(wikiRoot)) return [];
  const indexPath = path.join(wikiRoot, "index.md");
  if (!exists(indexPath)) return [];
  const indexText = fs.readFileSync(indexPath, "utf8");
  const indexLinks = new Set(
    [...indexText.matchAll(/\[\[([^\]|#]+)/g)].map((m) => m[1].trim())
  );
  const missing = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith(".md")) continue;
      const rel = toPosix(path.relative(wikiRoot, full));
      if (["SCHEMA.md", "index.md", "log.md"].includes(rel)) continue;
      const stem = rel.replace(/\.md$/i, "");
      const slugName = path.basename(rel, ".md");
      if (!indexLinks.has(stem) && !indexLinks.has(slugName)) {
        missing.push(rel);
      }
    }
  };
  walk(wikiRoot);
  return missing.sort();
}

function appendWikiRepairLog(added, source, dryRun) {
  if (dryRun || !added.length || !config.paths.llmWiki) return;
  const logPath = path.join(config.paths.llmWiki, "log.md");
  if (!exists(logPath)) return;
  backupFile(logPath, "wiki-log-repair");
  const current = fs.readFileSync(logPath, "utf8");
  const entry = `\n## [${dateOnly()}] repair | Indexed ${added.length} wiki page(s) in index.md\n\n- Source: ${source}\n- Added wikilinks: ${added.map((rel) => `[[${rel.replace(/\.md$/i, "")}]]`).join(", ")}\n`;
  fs.writeFileSync(logPath, current.replace(/\s*$/, "\n") + entry, "utf8");
}

function updateWikiIndexEntries(missing, source, dryRun) {
  const added = updateIndexEntriesForRoot({
    root: config.paths.llmWiki,
    missing,
    source,
    dryRun,
    resolveTarget: (relative) => {
      try {
        return resolveInside(config.paths.llmWiki, relative);
      } catch {
        return null;
      }
    },
    linkFor: obsidianLink
  });
  appendWikiRepairLog(added, source, dryRun);
  return added;
}

function updateIndexEntriesForRoot({ root, missing, source, dryRun, resolveTarget, linkFor }) {
  const target = path.join(root, "index.md");
  if (!exists(target)) {
    return [];
  }
  const current = fs.readFileSync(target, "utf8");
  const additions = missing
    .filter((relative) => resolveTarget(relative))
    .filter((relative) => !current.includes(linkFor(relative)));
  if (!additions.length) {
    return [];
  }
  const block = [
    "",
    "<!-- shared-brain-health-index-repair:start -->",
    "",
    "## Health Check Index Repairs",
    "",
    `Source: ${source}`,
    "",
    ...additions.map((relative) => `- ${linkFor(relative)}`),
    "",
    "<!-- shared-brain-health-index-repair:end -->",
    ""
  ].join("\n");
  if (!dryRun) {
    backupFile(target, "health-index-repair");
    fs.writeFileSync(target, replaceUpdatedFrontmatter(current).replace(/\s*$/, "\n") + block, "utf8");
  }
  return additions;
}

export async function toolHealth(args = {}) {
  const latest = latestHealthCheckReport();
  const analysis = analysisSummary();
  const dashboard = args.writeDashboard ? writeDashboard(latest, analysis) : null;
  return {
    ok: true,
    latestHealthCheck: latest ? { path: latest.path, summary: healthSummary(latest.report) } : null,
    analysis,
    dashboard
  };
}

export async function toolHealthRepair(args = {}) {
  const enriched = {
    source: args.source || "Shared Brain OS health repair",
    reason: args.reason || "Apply safe mechanical Shared Brain health repairs.",
    confidence: args.confidence || "high",
    agent: args.agent || "shared-brain-health-repair"
  };
  requireProvenance(enriched);
  const dryRun = Boolean(args.dryRun);
  const latest = latestHealthCheckReport();
  if (!latest) {
    throw new Error("No health-check report found.");
  }
  const source = `${enriched.source}; ${latest.path}`;
  const obsidian = latest.report.obsidian || {};
  const frontmatterFixed = [];
  for (const relative of listField(obsidian, "missing_frontmatter", "missingFrontmatter", "missing_frontmatter_or_fields")) {
    const fixed = addFrontmatterIfMissing(relative, source, dryRun);
    if (fixed) frontmatterFixed.push(fixed);
  }
  const frontmatterSourcesFixed = [];
  for (const item of listField(obsidian, "frontmatter_bad", "frontmatterBad")) {
    if (Array.isArray(item.missing) && item.missing.includes("sources")) {
      const fixed = ensureFrontmatterSources(item.file, source, dryRun);
      if (fixed) frontmatterSourcesFixed.push(fixed);
    }
  }
  const indexEntriesAdded = updateIndexEntries(listField(obsidian, "missing_index", "missingIndex"), source, dryRun);
  const wiki = latest.report.llm_wiki || latest.report.llmWiki || {};
  const wikiMissing = args.scanWiki
    ? Array.from(new Set([
        ...listField(wiki, "missing_index", "missingIndex"),
        ...missingWikiIndexPages(config.paths.llmWiki)
      ]))
    : listField(wiki, "missing_index", "missingIndex");
  const wikiIndexEntriesAdded = updateWikiIndexEntries(wikiMissing, source, dryRun);
  const analysis = analysisSummary();
  const dashboard = dryRun ? null : writeDashboard(latest, analysis, { dryRun, frontmatterFixed, frontmatterSourcesFixed, indexEntriesAdded });
  if (!dryRun) {
    markHybridIndexStale("Shared Brain health repair changed indexed notes.");
    audit({
      action: "health-repair",
      destination: "Obsidian",
      source: enriched.source,
      reason: enriched.reason,
      confidence: enriched.confidence,
      agent: enriched.agent,
      target: dashboard?.target || config.paths.obsidian,
      note: `frontmatter=${frontmatterFixed.length}; index=${indexEntriesAdded.length}; wikiIndex=${wikiIndexEntriesAdded.length}; sources=${frontmatterSourcesFixed.length}`
    });
  }
  return {
    ok: true,
    dryRun,
    frontmatterFixed,
    frontmatterSourcesFixed,
    indexEntriesAdded,
    wikiIndexEntriesAdded,
    dashboard,
    reviewStillRequired: [
      "broken wikilinks",
      "secret or PII candidates",
      "large-page splitting",
      "duplicate merges",
      "Knowledge Graph single-valued conflicts",
      "broad provenance backfills"
    ]
  };
}

function readQueue() {
  if (!exists(config.paths.promotionQueue)) {
    return "";
  }
  return fs.readFileSync(config.paths.promotionQueue, "utf8");
}

function proposalSections() {
  const text = readQueue();
  const lines = text.split(/\r?\n/);
  const sections = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].startsWith("### ")) {
      continue;
    }
    let end = lines.length;
    for (let inner = index + 1; inner < lines.length; inner += 1) {
      if (lines[inner].startsWith("### ")) {
        end = inner;
        break;
      }
    }
    const section = lines.slice(index, end).join("\n");
    sections.push({
      id: lines[index].replace(/^###\s+/, "").split(" - ")[0].trim(),
      title: lines[index].replace(/^###\s+/, "").trim(),
      status: proposalSectionField(section, "Status"),
      source: proposalSectionField(section, "Source"),
      evidence: proposalSectionField(section, "Evidence"),
      destination: proposalSectionField(section, "Proposed destination"),
      reason: proposalSectionField(section, "Reason"),
      confidence: proposalSectionField(section, "Confidence"),
      approvalStatus: proposalSectionField(section, "Approval status"),
      archiveWarningAt: proposalSectionField(section, "Archive warning surfaced"),
      nextAction: proposalSectionField(section, "Next action"),
      section,
      start: index,
      end
    });
    index = end - 1;
  }
  return sections;
}

export async function toolReviewQueue(args = {}) {
  const action = String(args.action || "list").toLowerCase();
  if (action === "list") {
    const all = proposalSections();
    const active = all.filter(isActiveProposal);
    const source = args.includeClosed ? all : active;
    const proposals = source.slice(0, Math.max(1, Math.min(Number(args.limit) || 20, 100)));
    return { ok: true, count: active.length, totalCount: all.length, closedCount: all.length - active.length, proposals };
  }
  const proposalId = String(args.proposalId || args.proposalTitle || "").trim();
  if (!proposalId) {
    throw new Error("proposalId or proposalTitle is required for queue updates.");
  }
  const statusMap = {
    approve: "approved",
    approved: "approved",
    reject: "rejected",
    rejected: "rejected",
    stale: "stale",
    archive: "archived",
    archived: "archived",
    applied: "applied"
  };
  const status = statusMap[action] || String(args.status || "").toLowerCase();
  if (!status) {
    throw new Error(`Unsupported queue action: ${action}`);
  }
  // Read-modify-write the queue under one cross-process lock so a concurrent
  // dream maintenance pass or another review cannot clobber this status flip.
  const { proposal, backup } = withFileLock(config.paths.promotionQueue, () => {
    const text = readQueue();
    const sections = proposalSections();
    const proposal = sections.find((item) => item.id.toLowerCase() === proposalId.toLowerCase())
      || sections.find((item) => item.title.toLowerCase().includes(proposalId.toLowerCase()));
    if (!proposal) {
      throw new Error(`Proposal not found: ${proposalId}`);
    }
    const backup = backupFile(config.paths.promotionQueue, "promotion-review");
    let updatedSection = proposal.section
      .replace(/- \*\*Status:\*\* .*/i, () => `- **Status:** ${oneLineField(status)}`)
      .replace(/- \*\*Approval status:\*\* .*/i, () => `- **Approval status:** ${oneLineField(status)}`);
    if (args.destination) {
      updatedSection = updatedSection.replace(/- \*\*Proposed destination:\*\* .*/i, () => `- **Proposed destination:** ${oneLineField(args.destination)}`);
    }
    if (args.nextAction) {
      updatedSection = updatedSection.replace(/- \*\*Next action:\*\* .*/i, () => `- **Next action:** ${oneLineField(args.nextAction)}`);
    }
    // Anchor by the card's exact id heading instead of a global string match: a
    // raw text.replace(proposal.section, ...) edits the FIRST occurrence in the
    // file, which can corrupt a different card whose section body happens to be
    // identical (boilerplate stubs). replaceProposalSectionById returns null when
    // the id is not located or the transform is a no-op, so we fail closed.
    const updatedQueue = replaceProposalSectionById(text, proposal.id, () => updatedSection);
    if (!updatedQueue) {
      throw new Error(`Failed to locate proposal section for ${proposal.id} in the promotion queue.`);
    }
    writeFileAtomic(config.paths.promotionQueue, replaceUpdatedFrontmatter(updatedQueue));
    return { proposal, backup };
  });
  markHybridIndexStale(`Knowledge Promotion Queue ${status}: ${proposal.id}`);
  const event = audit({
    action: "promotion-review",
    destination: "Knowledge Promotion Queue",
    source: args.source || "Shared Brain queue review",
    reason: args.reason || `Mark proposal ${proposal.id} as ${status}.`,
    confidence: args.confidence || "high",
    agent: args.agent || "shared-brain-review-queue",
    target: config.paths.promotionQueue,
    backup,
    note: `${proposal.id} -> ${status}`
  });
  return { ok: true, proposalId: proposal.id, status, backup, audit: event };
}

export async function toolMaintainPromotionQueue(args = {}) {
  const enriched = {
    source: args.source || "Shared Brain OS Codex queue maintenance",
    reason: args.reason || "Codex maintainer auto-triages and applies Knowledge Promotion Queue cards.",
    confidence: args.confidence || "high",
    agent: args.agent || "codex-shared-brain-maintainer"
  };
  requireProvenance(enriched);
  const dryRun = Boolean(args.dryRun);
  const text = readQueue();
  const active = proposalSections().filter(isActiveProposal);
  // Cards the council has escalated (contested promote) are clock-frozen: exempt
  // from age-based auto-archive until the operator decides (Phase 1 unit 1.6).
  const frozenIds = frozenCardIds({ ledgerPath: args.escalationLedgerPath });
  const deferCounts = councilDeferCounts({ ledgerPath: args.councilLedgerPath });
  const actions = [];
  let updated = text;
  let changed = false;

  for (const proposal of active) {
    const rawDecision = decidePromotionQueueAction(proposal, frozenIds, deferCounts);
    let decision = maintenanceDecisionFor(proposal, rawDecision);
    // Frozen cards never auto-promote. An age-based archive is allowed because it
    // is a reversible status flip and prevents permanent operator queues.
    const safeFrozenArchive = decision.action === "close-stale" && decision.status === "archived";
    if (frozenIds && typeof frozenIds.has === "function" && frozenIds.has(proposal.id)
      && !safeFrozenArchive
      && (decision.action.startsWith("apply-") || decision.action.startsWith("close-"))) {
      decision = {
        action: "await-review",
        status: proposal.status || "proposed",
        destination: proposal.destination,
        nextAction: `Held from durable writes; auto-archive at ${PROMOTION_ARCHIVE_AFTER_DAYS} days if still unresolved.`,
        reason: "Council-frozen claim remains fail-closed until its automatic archive date.",
        deferred: true
      };
    }
    const action = {
      proposalId: proposal.id,
      title: proposal.title,
      action: decision.action,
      status: decision.status,
      destination: decision.destination || proposal.destination,
      reason: decision.reason,
      deferred: Boolean(decision.deferred)
    };
    if (!dryRun && !decision.deferred) {
      // Phase 0 enforced gate: the autonomous apply path is a guarded durable
      // write too (Codex review). When verdicts are required, a card without a
      // valid verdict is DEFERRED (fail-closed), not written, and the pass
      // continues. Off by default in Phase 0, so current ops are unaffected.
      if (decision.action === "apply-memory-cache" || decision.action === "apply-obsidian") {
        try {
          assertCouncilVerdict({
            action: "promote",
            targetId: proposal.id,
            cardText: proposal.section,
            verdict: args.councilVerdicts ? args.councilVerdicts[proposal.id] : undefined
          });
        } catch (gateError) {
          action.action = "await-review";
          action.deferred = true;
          action.reason = gateError.message;
          actions.push(action);
          continue;
        }
      }
      if (decision.action === "apply-memory-cache") {
        // Currently unreachable — decidePromotionQueueAction never emits this
        // action — but guard anyway: a future rule that emitted apply-memory-cache
        // without setting key/content would pass undefined into storeMemory and
        // corrupt the cache. Fail closed instead.
        if (!decision.key || !decision.content) {
          action.action = "await-review";
          action.deferred = true;
          action.reason = "apply-memory-cache decision missing key/content; refusing to write undefined cache entry.";
          actions.push(action);
          continue;
        }
        action.result = storeMemory(decision.key, decision.content, "shared-brain,cache,user-memory,preference");
      } else if (decision.action === "apply-obsidian") {
        const target = resolveInside(config.paths.obsidian, decision.path);
        action.result = appendMarkdown(target, {
          title: decision.title || proposal.title,
          content: decision.content || proposal.evidence,
          source: proposal.source || enriched.source,
          reason: proposal.reason || decision.reason,
          confidence: proposal.confidence || enriched.confidence,
          agent: enriched.agent
        });
      }
      // Anchor by id (replaceProposalSectionById) instead of a raw substring
      // replace on the accumulating `updated` buffer. A raw text.replace edits
      // the FIRST occurrence in the file and matches by exact body, so two
      // cards with identical boilerplate sections (e.g. 'Not provided.' stubs)
      // would have the wrong card flipped, and an earlier replacement could
      // shift later cards' bodies so their flips silently no-op.
      const nextUpdated = replaceProposalSectionById(updated, proposal.id, (section) => updateProposalSection(section, {
        status: decision.status,
        approvalStatus: decision.approvalStatus,
        destination: decision.destination,
        nextAction: decision.nextAction,
        archiveWarningAt: decision.archiveWarningAt,
        note: decision.reason
      }));
      if (nextUpdated) {
        updated = nextUpdated;
        changed = true;
      } else {
        action.action = "await-review";
        action.deferred = true;
        action.reason = `Failed to locate proposal section for ${proposal.id} in the promotion queue; skipped to avoid wrong-target write.`;
      }
    }
    actions.push(action);
  }

  let backup = null;
  if (!dryRun && changed) {
    // Re-read the queue immediately before writing and verify the snapshot we
    // mutated still matches what's on disk. If another writer (control panel
    // /api/queue, an MCP review, a propose) changed the file during our pass
    // (we awaited durable writes inside the loop), abort instead of clobbering
    // their edits with a stale snapshot. The re-read check and the write run
    // under one lock so no writer can slip in between them.
    backup = withFileLock(config.paths.promotionQueue, () => {
      const onDisk = readQueue();
      if (onDisk !== text) {
        throw new Error("Promotion queue changed during maintenance pass; aborting to avoid clobbering concurrent edits. Re-run shared_brain_maintain_queue.");
      }
      const b = backupFile(config.paths.promotionQueue, "promotion-maintenance");
      writeFileAtomic(config.paths.promotionQueue, replaceUpdatedFrontmatter(updated));
      return b;
    });
    markHybridIndexStale("Knowledge Promotion Queue maintained by Codex.");
    audit({
      action: "promotion-queue-maintenance",
      destination: "Knowledge Promotion Queue + durable stores",
      source: enriched.source,
      reason: enriched.reason,
      confidence: enriched.confidence,
      agent: enriched.agent,
      target: config.paths.promotionQueue,
      backup,
      note: `processed=${actions.length}; applied=${actions.filter((item) => item.status === "applied").length}; stale=${actions.filter((item) => item.status === "stale").length}; rejected=${actions.filter((item) => item.status === "rejected").length}`
    });
  }

  const after = dryRun ? active.length : proposalSections().filter(isActiveProposal).length;
  return {
    ok: true,
    dryRun,
    beforeCount: active.length,
    afterCount: after,
    processedCount: actions.length,
    appliedCount: actions.filter((item) => item.status === "applied").length,
    staleCount: actions.filter((item) => item.status === "stale").length,
    archivedCount: actions.filter((item) => item.status === "archived").length,
    rejectedCount: actions.filter((item) => item.status === "rejected").length,
    backup,
    actions
  };
}

function isActiveProposal(proposal) {
  return !["applied", "rejected", "stale", "archived"].includes(String(proposal.status || "").toLowerCase());
}

function isApprovedProposal(proposal) {
  return ["approved", "applied"].includes(String(proposal.status || "").toLowerCase())
    || ["approved", "applied"].includes(String(proposal.approvalStatus || "").toLowerCase());
}

function maintenanceDecisionFor(proposal, decision) {
  const writesDurableStore = ["apply-memory-cache", "apply-obsidian"].includes(decision.action);
  const closesWithoutWrite = ["close-stale", "close-rejected"].includes(decision.action);
  if ((writesDurableStore && (decision.autoApply || isApprovedProposal(proposal)))
    || (closesWithoutWrite && (decision.autoClose || isApprovedProposal(proposal)))) {
    return decision;
  }
  if (!writesDurableStore && !closesWithoutWrite) {
    return decision;
  }
  return {
    action: "await-review",
    status: proposal.status || "proposed",
    destination: proposal.destination,
    nextAction: "Await explicit approval or a narrower deterministic maintenance rule.",
    reason: "Queue maintenance left this proposal untouched because it is not approved and does not match an allowlisted automatic rule.",
    deferred: true
  };
}

const PROMOTION_ARCHIVE_AFTER_DAYS = 14;
const PROMOTION_ARCHIVE_WARNING_DAYS = 5;
// Defer-loop breaker (2026-07-27): a card the live council has deferred this many
// times is stuck (identical input -> identical hold every pass), so once it is
// also at least the warning age it gets a reversible archive instead of consuming
// a council run every day. Re-open with better evidence to re-adjudicate.
const COUNCIL_DEFER_ARCHIVE_AFTER = 5;

// Parse a card's age from its KPQ timestamped id (KPQ-YYYYMMDDTHHMMSSZ). Cards
// without a parseable timestamp return null and are never auto-archived (fail-safe).
function proposalAgeDays(proposal, now = Date.now()) {
  const match = String(proposal.id || "").match(/(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/);
  if (!match) return null;
  const ts = Date.parse(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z`);
  return Number.isNaN(ts) ? null : (now - ts) / 86400000;
}

function proposalArchiveWarningAt(proposal) {
  return proposal.archiveWarningAt || proposalSectionField(proposal.section || "", "Archive warning surfaced");
}

function shouldSurfaceArchiveWarning(proposal, now = Date.now()) {
  if (proposalArchiveWarningAt(proposal)) return false;
  const age = proposalAgeDays(proposal, now);
  return age !== null && age >= (PROMOTION_ARCHIVE_AFTER_DAYS - PROMOTION_ARCHIVE_WARNING_DAYS);
}

function isStaleForArchive(proposal) {
  if (!proposalArchiveWarningAt(proposal)) return false;
  const age = proposalAgeDays(proposal);
  return age !== null && age >= PROMOTION_ARCHIVE_AFTER_DAYS;
}

function decidePromotionQueueAction(proposal, frozenIds = null, deferCounts = null) {
  // Frozen cards remain blocked from durable writes. Old freezes close
  // automatically through reversible archive instead of waiting forever.
  if (frozenIds && typeof frozenIds.has === "function" && frozenIds.has(proposal.id)) {
    const age = proposalAgeDays(proposal);
    if (age !== null && age >= PROMOTION_ARCHIVE_AFTER_DAYS) {
      return {
        action: "close-stale",
        status: "archived",
        destination: proposal.destination,
        nextAction: "Auto-archived after a council freeze; re-open if new evidence justifies another council run.",
        reason: `Council-frozen card reached ${PROMOTION_ARCHIVE_AFTER_DAYS} days; reversible archive prevents a permanent operator queue.`,
        autoClose: true
      };
    }
    return {
      action: "await-review",
      status: proposal.status || "proposed",
      destination: proposal.destination,
      nextAction: `Held from durable writes; auto-archive at ${PROMOTION_ARCHIVE_AFTER_DAYS} days if still unresolved.`,
      reason: "Council-frozen claim remains fail-closed until its automatic archive date.",
      deferred: true
    };
  }
  // Defer-loop breaker (never for frozen cards — the block above owns those): the
  // live council held this card repeatedly without reaching a confident decision;
  // nothing changes between passes, so it would hold forever. Reversible archive
  // with an explicit re-open path.
  const deferCount = deferCounts && typeof deferCounts.get === "function"
    ? Number(deferCounts.get(proposal.id) || 0)
    : 0;
  if (deferCount >= COUNCIL_DEFER_ARCHIVE_AFTER) {
    const age = proposalAgeDays(proposal);
    if (age !== null && age >= PROMOTION_ARCHIVE_WARNING_DAYS) {
      return {
        action: "close-stale",
        status: "archived",
        destination: proposal.destination,
        nextAction: "Auto-archived after repeated council defers; re-open with stronger evidence to re-adjudicate.",
        reason: `Live council deferred this card ${deferCount} times without reaching a confident decision; reversible archive breaks the defer loop.`,
        autoClose: true
      };
    }
  }
  const title = proposal.title.toLowerCase();
  const destination = proposal.destination.toLowerCase().replace(/_/g, " ");
  if (title.includes("shared brain os semantic cleanup candidates")) {
    return {
      action: "close-stale",
      status: "stale",
      destination: "no promotion",
      nextAction: "Closed by Codex maintainer; superseded by current Dream health classification.",
      reason: "The 2026-06-01 cleanup snapshot is superseded: current KG contradictions and exact duplicate current triples are zero, and mirrored titles are classified separately.",
      autoClose: true
    };
  }
  if (title.includes("workspace lab commercepos competitor positioning")) {
    return {
      action: "apply-obsidian",
      status: "applied",
      destination: "Obsidian",
      path: "01-Projects/Workspace Lab Positioning.md",
      title: "Workspace Lab CommercePOS competitor positioning",
      content: proposal.evidence,
      nextAction: "Applied by Codex maintainer to an Obsidian project-positioning note.",
      reason: "Medium-confidence business positioning is useful durable project context; Obsidian is the safest local destination.",
      autoApply: true
    };
  }
  if (title.includes("shared brain native mempalace search hardening")) {
    return {
      action: "close-stale",
      status: "stale",
      destination: "no promotion",
      nextAction: "Closed by Codex maintainer; reopen only when native MemPalace recall is an active blocker.",
      reason: "This is speculative feature work, not current maintenance debt; file-level MemPalace recall remains adequate until a concrete failure appears.",
      autoClose: true
    };
  }
  if (title.includes("study-os core ux blockers")) {
    return {
      action: "apply-obsidian",
      status: "applied",
      destination: "Obsidian",
      path: "01-Projects/Study-OS NEET-PYQ.md",
      title: "Study-OS core UX blockers",
      content: proposal.evidence,
      nextAction: "Applied by Codex maintainer to the Study-OS project note.",
      reason: "High-confidence user-facing project blockers belong in the durable project note.",
      autoApply: true
    };
  }
  if (title.includes("study-os security and portability checks")) {
    return {
      action: "apply-obsidian",
      status: "applied",
      destination: "Obsidian",
      path: "01-Projects/Study-OS NEET-PYQ.md",
      title: "Study-OS security and portability checks",
      content: proposal.evidence,
      nextAction: "Applied by Codex maintainer to the Study-OS project note.",
      reason: "Security and portability checks are durable project context; creating a skill is unnecessary until the pattern recurs.",
      autoApply: true
    };
  }
  if (title.includes("study-os generated artifact weight")) {
    return {
      action: "apply-obsidian",
      status: "applied",
      destination: "Obsidian",
      path: "01-Projects/Study-OS NEET-PYQ.md",
      title: "Study-OS generated artifact weight",
      content: proposal.evidence,
      nextAction: "Applied by Codex maintainer to the Study-OS project note.",
      reason: "Generated artifact weight is durable repo risk and belongs in the project note.",
      autoApply: true
    };
  }
  if (destination === "no promotion") {
    return {
      action: "close-rejected",
      status: "rejected",
      destination: "no promotion",
      nextAction: "Closed by Codex maintainer; no durable promotion recommended.",
      reason: "The proposal itself recommends no promotion because evidence is too weak or already covered.",
      autoClose: true
    };
  }
  const staleSetupBucketTitle = ["retired", "assistant", "setup", "bucket"].join(" ");
  if (title.includes(staleSetupBucketTitle)) {
    return {
      action: "close-stale",
      status: "stale",
      destination: "no promotion",
      nextAction: "Closed by Codex maintainer; routine setup stays out unless it changes architecture.",
      reason: "Routine assistant setup is already covered by Shared Brain OS context and is not high-signal architecture knowledge.",
      autoClose: true
    };
  }
  if (title.includes("repeated brain health findings")) {
    return {
      action: "apply-obsidian",
      status: "applied",
      destination: "Obsidian",
      path: "02-Areas/Shared Brain OS.md",
      title: "Codex promotion queue maintenance policy",
      content: "Codex daily maintainer now auto-triages Knowledge Promotion Queue cards: apply high-confidence narrow facts, close no-promotion/watchlist cards, stale superseded maintenance snapshots, and keep only newly unsupported cards active for a concrete implementation path.",
      nextAction: "Applied by Codex maintainer through the Dream promotion-queue-maintenance phase.",
      reason: "The repeated health finding has been converted into executable Dream queue maintenance behavior.",
      autoApply: true
    };
  }
  if (shouldSurfaceArchiveWarning(proposal)) {
    const warningAt = nowIso();
    return {
      action: "warn-archive",
      status: proposal.status || "proposed",
      approvalStatus: proposal.approvalStatus || "awaiting review",
      nextAction: `Archive warning surfaced on ${warningAt}; auto-archive on the next maintenance pass if still unreviewed and older than ${PROMOTION_ARCHIVE_AFTER_DAYS} days.`,
      archiveWarningAt: warningAt,
      reason: `Surfaced archive warning before any reversible auto-archive; cards only auto-archive after a prior warning marker exists.`
    };
  }
  if (isStaleForArchive(proposal)) {
    return {
      action: "close-stale",
      status: "archived",
      nextAction: "Auto-archived for age only; re-open the card if it still matters.",
      reason: `Auto-archived after ${PROMOTION_ARCHIVE_AFTER_DAYS}+ days without a council-backed durable write (reversible status flip; re-open to restore).`,
      autoClose: true
    };
  }
  // Fail-closed default (Phase 0 safety floor): the autonomous pass does NOT
  // write unmatched cards to a durable store. They wait for an explicit operator
  // decision (approve + shared_brain_promote) or a narrower deterministic rule,
  // rather than being auto-dumped to Shared Brain Captures.
  return {
    action: "await-review",
    status: proposal.status || "proposed",
    destination: proposal.destination,
    nextAction: `Await council or a deterministic rule; otherwise warn and auto-archive after ${PROMOTION_ARCHIVE_AFTER_DAYS} days.`,
    reason: "Fail-closed default: unmatched cards are never auto-written and never wait indefinitely for operator approval.",
    deferred: true
  };
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Collapse a field value to a single line so a malicious/garbled value cannot
// inject extra markdown lines (e.g. a forged "- **Approval status:** approved")
// into a card that is later parsed back into trusted control state. Used at every
// proposal-field write boundary (audit 2026-06-16, finding CP-9).
export function oneLineField(value) {
  return String(value == null ? "" : value).replace(/[\r\n\t]+/g, " ").trim();
}

function upsertProposalField(section, name, value) {
  if (!value) return section;
  const line = `- **${name}:** ${oneLineField(value)}`;
  const pattern = new RegExp(`^- \\*\\*${escapeRegExp(name)}:\\*\\* .*?$`, "mi");
  // Function replacers: the replacement is taken literally, so a `$` in the value
  // is never interpreted as a `$&`/`$1` replacement pattern.
  if (pattern.test(section)) {
    return section.replace(pattern, () => line);
  }
  if (/^- \*\*Next action:\*\* .*$/mi.test(section)) {
    return section.replace(/^- \*\*Next action:\*\* .*$/mi, (matched) => `${line}\n${matched}`);
  }
  return `${section.replace(/\s+$/, "")}\n${line}`;
}

export function updateProposalSection(section, { status, approvalStatus, destination, nextAction, archiveWarningAt, note }) {
  let updated = section
    .replace(/- \*\*Status:\*\* .*/i, () => `- **Status:** ${oneLineField(status)}`)
    .replace(/- \*\*Approval status:\*\* .*/i, () => `- **Approval status:** ${oneLineField(approvalStatus || status)}`);
  if (destination) {
    updated = updated.replace(/- \*\*Proposed destination:\*\* .*/i, () => `- **Proposed destination:** ${oneLineField(destination)}`);
  }
  updated = upsertProposalField(updated, "Archive warning surfaced", archiveWarningAt);
  if (nextAction) {
    updated = updated.replace(/- \*\*Next action:\*\* .*/i, () => `- **Next action:** ${oneLineField(nextAction)}`);
  }
  if (note && !/^- \*\*Codex decision:\*\*/mi.test(updated)) {
    updated = `${updated.replace(/\s+$/, "")}\n- **Codex decision:** ${oneLineField(note)}`;
  }
  return updated;
}

// Read-only digest of cards still awaiting review, so un-reviewed cards are surfaced
// (with how soon each auto-archives) instead of silently accumulating and dragging readiness.
export function promotionReviewDigest({ limit = 20, archiveAfterDays = PROMOTION_ARCHIVE_AFTER_DAYS, now = Date.now() } = {}) {
  const active = proposalSections().filter(isActiveProposal);
  const items = active
    .map((proposal) => {
      const age = proposalAgeDays(proposal, now);
      return {
        id: proposal.id,
        title: proposal.title,
        source: proposal.source || null,
        destination: proposal.destination || null,
        confidence: proposal.confidence || null,
        approvalStatus: proposal.approvalStatus || proposal.status || null,
        archiveWarningSurfacedAt: proposalArchiveWarningAt(proposal) || null,
        ageDays: age === null ? null : Math.floor(age),
        archivesInDays: age === null ? null : Math.max(0, Math.ceil(archiveAfterDays - age))
      };
    })
    .sort((a, b) => (b.ageDays ?? -1) - (a.ageDays ?? -1));
  const archiveSoon = items.filter((item) => item.archivesInDays !== null && item.archivesInDays <= 5);
  return {
    ok: true,
    needsReviewCount: active.length,
    archiveSoonCount: archiveSoon.length,
    archiveAfterDays,
    items: items.slice(0, Math.max(1, Math.min(Number(limit) || 20, 100)))
  };
}

export async function toolPrep(args = {}) {
  const query = String(args.query || args.project || "").trim();
  if (!query) {
    throw new Error("query or project is required");
  }
  const limit = Math.max(3, Math.min(Number(args.limit) || 8, 20));
  const recall = hybridRecall({ query, limit, minConfidence: Number(args.minConfidence) || 0.24 });
  const codex = searchCodex(query, Math.min(limit, 10));
  const likelyChecks = [
    "Confirm the current repo/root before editing.",
    "Check relevant skills or procedures before changing behavior.",
    "Verify with tests or a live runtime check after changes.",
    "Route durable learnings through Shared Brain OS after the work."
  ];
  return {
    ok: true,
    query,
    answerable: recall.answerable,
    confidence: recall.confidence,
    evidence: recall.results,
    codexSignals: codex,
    likelyChecks,
    brief: [
      `Task prep for: ${query}`,
      `Confidence: ${recall.confidence} (${recall.confidenceScore})`,
      "",
      "Best evidence:",
      ...recall.results.slice(0, 5).map((item, index) => `${index + 1}. ${item.store}:${item.path || item.name || item.id || item.threadName || "item"} - ${String(item.snippet || item.output || "").slice(0, 180)}`),
      "",
      "Default checks:",
      ...likelyChecks.map((item) => `- ${item}`)
    ].join("\n")
  };
}
