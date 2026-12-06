import fs from "node:fs";
import path from "node:path";
import { config, fileStamp, nowIso, requireProvenance, slug } from "./core.mjs";
import { backupFile } from "./audit.mjs";
import { markHybridIndexStale } from "./hybrid-retrieval.mjs";
import { governanceDecision } from "./knowledge-governance.mjs";
import { toolPropose, toolWrite } from "./tool-write.mjs";
export {
  applySubNoteRetraction,
  executeForgetRetraction,
  extractProposalForgetTarget,
  locateMarkdownSection,
  parseForgetTarget
} from "./forget-retraction.mjs";

function isHighConfidence(value) {
  const text = String(value ?? "").trim().toLowerCase();
  if (!text) return false;
  if (["high", "approved", "verified", "trusted"].includes(text)) return true;
  const numeric = Number(text);
  return Number.isFinite(numeric) && numeric >= 0.8;
}

export async function remember(args = {}) {
  requireProvenance(args);
  const content = String(args.content || "").trim();
  if (!content) {
    throw new Error("content is required");
  }
  const governance = governanceDecision(args);
  // A procedural instruction belongs in the curated doctrine layer, not in the
  // capture pile. governanceDecision already works this out; before 2026-09-03
  // the answer was computed and then thrown away, so every procedure landed in
  // Obsidian and the wiki went unwritten for two months (KPQ-20260902T164139Z).
  // The wiki is curated, so this routes to REVIEW rather than writing straight
  // in: the card carries destination "LLM Wiki" and promote lands it there.
  const wikiBound = !args.destination
    && !args.entity
    && !args.triple
    && governance.memoryType === "procedural_instruction";
  const destination = args.destination
    || (args.entity || args.triple ? "Knowledge Graph" : wikiBound ? "LLM Wiki" : "Obsidian");
  if (!isHighConfidence(args.confidence) || args.proposeOnly || governance.requiresExplicitType || wikiBound) {
    const proposal = await toolPropose({
      title: args.title || "Remember candidate",
      content: governance.requiresExplicitType
        ? [
            content,
            "",
            "Classification review required:",
            `- Matches: ${governance.classification.matches.map((match) => match.type).join(", ") || "none"}`,
            `- Rejected: ${governance.classification.rejected.join("; ") || "n/a"}`
          ].join("\n")
        : content,
      source: args.source,
      proposedDestination: destination,
      reason: args.reason || (governance.requiresExplicitType
        ? "Candidate memory needs an explicit semantic/episodic/procedural/current/historical classification before durable promotion."
        : "Candidate memory should be reviewed before durable promotion."),
      confidence: args.confidence || "medium",
      nextAction: governance.requiresExplicitType
        ? "Choose memoryType explicitly, then approve/promote if this should become durable Shared Brain knowledge."
        : "Review and promote if this should become durable Shared Brain knowledge.",
      agent: args.agent || "shared-brain-remember"
    });
    // stored:false + notice make the not-a-durable-write outcome impossible to
    // miss: ok:true alone reads as "saved" to callers, but proposal mode only
    // files a review card.
    return {
      ok: true,
      operation: "remember",
      mode: "proposal",
      stored: false,
      // The remedy must name the actually-missing field: in the
      // requiresExplicitType branch, high confidence alone can never store, and
      // in the wikiBound branch NO argument stores directly — the curated layer
      // is review-gated by design, so telling the caller to raise confidence
      // would be a lie that sends them round the same loop.
      notice: `NOT STORED as durable memory. Filed as promotion-queue proposal ${proposal.id} awaiting review. ${wikiBound
        ? 'Procedural instructions route to the LLM Wiki, which is review-gated: promote the card to write it. Pass destination explicitly to target another store.'
        : governance.requiresExplicitType
          ? 'To store directly, pass an explicit memoryType (semantic/episodic/procedural/current/historical) AND confidence "high" (or >= 0.8) with full provenance.'
          : 'To store directly, pass confidence "high" (or >= 0.8) with full provenance.'}`,
      governance,
      proposal
    };
  }
  const write = await toolWrite({
    ...args,
    destination,
    memoryType: args.memoryType || args.memory_type || governance.memoryType || undefined,
    knowledgeType: args.knowledgeType || args.knowledge_type || governance.memoryType || undefined,
    path: args.path || (String(destination).toLowerCase() === "obsidian" ? "02-Areas/Shared Brain Captures.md" : args.path),
    title: args.title || "Remembered Knowledge",
    content
  });
  return { ok: true, operation: "remember", mode: "write", stored: true, governance, write };
}

export async function improve(args = {}) {
  requireProvenance(args);
  const target = String(args.target || args.path || args.id || "").trim();
  const content = String(args.content || "").trim();
  if (!target) {
    throw new Error("target is required");
  }
  if (!content) {
    throw new Error("content is required");
  }
  const proposal = await toolPropose({
    title: args.title || `Improve ${target}`,
    content: [
      `Target: ${target}`,
      "",
      "Proposed improvement:",
      content
    ].join("\n"),
    source: args.source,
    proposedDestination: args.destination || "Obsidian",
    reason: args.reason || "Improvement should be reviewed before replacing durable knowledge.",
    confidence: args.confidence || "medium",
    nextAction: args.nextAction || "Review, then promote or reject this improvement.",
    agent: args.agent || "shared-brain-improve"
  });
  return { ok: true, operation: "improve", mode: "proposal", proposal };
}

export async function supersede(args = {}) {
  requireProvenance(args);
  const oldId = String(args.oldId || args.supersedes || "").trim();
  const content = String(args.content || args.replacement || "").trim();
  if (!oldId) {
    throw new Error("oldId is required");
  }
  if (!content && !args.replacementId) {
    throw new Error("content or replacementId is required");
  }
  const replacementId = args.replacementId || `memory:${slug(args.title || content)}:${fileStamp()}`;
  const write = await toolWrite({
    destination: "Knowledge Graph",
    title: args.title || `Supersede ${oldId}`,
    content: content || `${replacementId} supersedes ${oldId}`,
    source: args.source,
    reason: args.reason,
    confidence: args.confidence,
    agent: args.agent || "shared-brain-supersede",
    triple: {
      id: args.tripleId || `${replacementId}::supersedes::${oldId}`,
      subject: replacementId,
      predicate: "supersedes",
      object: oldId,
      valid_from: args.valid_from || args.validFrom || nowIso(),
      valid_to: args.valid_to || args.validTo || null,
      observed_at: args.observed_at || args.observedAt || nowIso(),
      supersedes: oldId
    }
  });
  // Writing the supersedes triple was, until 2026-09-03, the whole of this
  // operation - and ForgetEval measured the consequence: the superseded fact
  // stayed retrievable in 184 of 184 attempts, because the markdown note
  // carrying it was never touched (KPQ-20260903T065219Z).
  //
  // Marking rather than deleting, per TEPA (arxiv 2608.07429): revoke the
  // precedent, keep the revoked history for audit. The note stays on disk with
  // its content intact; the indexer skips anything marked superseded, so the
  // fact leaves the retrieval surface without leaving the record.
  //
  // RETRACTION IS WHOLE-NOTE, AND THAT IS A HAZARD ON MULTI-FACT NOTES.
  // ForgetEval's compound-fact family fails 40/40 against this: given "User
  // owns a dog named Max and drives a Tesla", superseding only the car marks
  // the whole note superseded and takes Max out of retrieval with it. We fail
  // those cases by erasing too much, not too little.
  //
  // Real vault notes are usually multi-fact, so passing targetPath for a fact
  // that shares a note with unrelated still-true facts will hide all of them.
  // Nothing in production passes targetPath today - only the ForgetEval bridge
  // does - so live behaviour is unchanged. Before wiring this into any
  // automatic path, either scope retraction below note level or restrict it to
  // notes known to carry a single fact (KPQ-20260903T065219Z).
  let retraction = null;
  const targetPath = String(args.targetPath || args.oldPath || "").trim();
  if (targetPath) {
    retraction = markSuperseded(targetPath, { replacementId, oldId });
  }
  return { ok: true, operation: "supersede", replacementId, oldId, write, retraction };
}

// Drops the store index.md catalogue line that points at a now-retracted note.
// Only lines naming that exact relative path are touched, so a curated section
// mentioning the topic in prose survives. Curated lines are Obsidian wikilinks
// with no extension ([[dir/Note]], [[dir/Note|label]], [[dir/Note#heading]]);
// matching only "dir/Note.md" left them behind on 2026-10-15.
function removeCatalogueLine(noteAbsPath) {
  const roots = [config.paths.obsidian, config.paths.llmWiki].filter(Boolean);
  const root = roots.find((candidate) => path.resolve(noteAbsPath).startsWith(path.resolve(candidate)));
  if (!root) return null;
  const indexPath = path.join(root, "index.md");
  if (!fs.existsSync(indexPath)) return null;
  const rel = path.relative(root, noteAbsPath).replace(/\\/g, "/");
  const stem = rel.replace(/\.md$/i, "");
  // The closing ]] | or # stops "[[dir/Note" from matching "[[dir/Note Extra]]".
  const needles = [rel, `[[${stem}]]`, `[[${stem}|`, `[[${stem}#`];
  const current = fs.readFileSync(indexPath, "utf8");
  const kept = current.split(/\r?\n/).filter((line) => !needles.some((needle) => line.includes(needle)));
  if (kept.length === current.split(/\r?\n/).length) return { indexPath, removed: 0 };
  const backup = backupFile(indexPath, "supersede-catalogue");
  fs.writeFileSync(indexPath, kept.join("\n"), "utf8");
  return { indexPath, backup, removed: current.split(/\r?\n/).length - kept.length };
}

// Adds `superseded: true` to a note's frontmatter (creating the block if the
// note has none). Returns null rather than throwing when the note is missing or
// already marked: a supersede whose retraction cannot be applied should still
// record the triple, and the caller can see retraction:null and act.
function markSuperseded(relOrAbsPath, { replacementId, oldId }) {
  const candidates = [
    path.resolve(relOrAbsPath),
    path.join(config.paths.obsidian, relOrAbsPath),
    path.join(config.paths.llmWiki, relOrAbsPath)
  ];
  const target = candidates.find((candidate) => fs.existsSync(candidate));
  if (!target) return null;
  const current = fs.readFileSync(target, "utf8");
  if (/^superseded:\s*true\s*$/m.test(current)) {
    // Re-running supersede on a marked note still clears catalogue lines an
    // earlier pass missed, so a leftover can be repaired through the front door.
    const catalogue = removeCatalogueLine(target);
    if (catalogue?.removed) markHybridIndexStale(`supersede catalogue repair: ${path.basename(target)}`);
    return { target, alreadyMarked: true, catalogue };
  }
  const backup = backupFile(target, "supersede-retraction");
  const stamp = nowIso();
  const marker = [
    `superseded: true`,
    `superseded_by: ${replacementId}`,
    `superseded_at: ${stamp}`,
    `supersedes_id: ${oldId}`
  ].join("\n");
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(current);
  const updated = fm
    ? `${current.slice(0, fm.index)}---\n${fm[1]}\n${marker}\n---${current.slice(fm.index + fm[0].length)}`
    : `---\n${marker}\n---\n${current}`;
  fs.writeFileSync(target, updated, "utf8");
  // The note itself is now excluded from retrieval, but index.md still carries
  // a catalogue line quoting its content, and one hit on the catalogue returns
  // the superseded and superseding facts together. That is MemLeak's
  // correlated-text leak, and it is why retracting the note alone did not move
  // the ForgetEval score. A catalogue must not advertise a retracted note.
  const catalogue = removeCatalogueLine(target);
  markHybridIndexStale(`supersede retraction: ${path.basename(target)}`);
  return { target, backup, markedAt: stamp, catalogue };
}

export async function requestForget(args = {}) {
  requireProvenance(args);
  const target = String(args.target || args.path || args.id || "").trim();
  if (!target) {
    throw new Error("target is required");
  }
  const proposal = await toolPropose({
    title: args.title || `Forget request: ${target}`,
    content: [
      `Target: ${target}`,
      "",
      args.content || "Request review for deletion, redaction, or stale marking. No destructive delete is performed automatically."
    ].join("\n"),
    source: args.source,
    proposedDestination: "forget/request-delete",
    reason: args.reason || "Forgetting requires explicit review because Shared Brain OS avoids destructive deletion.",
    confidence: args.confidence || "medium",
    nextAction: args.nextAction || "Review the target and decide whether to delete, redact, reject, or mark stale.",
    agent: args.agent || "shared-brain-forget-request"
  });
  return { ok: true, operation: "forget/request-delete", mode: "proposal", proposal };
}
