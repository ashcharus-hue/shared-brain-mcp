import fs from "node:fs";
import path from "node:path";
import { audit, backupFile } from "./audit.mjs";
import { appendJsonl, readLatestJsonl } from "./evidence-ledger.mjs";
import {
  config,
  fileStamp,
  replaceUpdatedFrontmatter,
  requireProvenance,
  resolveInside,
  slug
} from "./core.mjs";
import { markHybridIndexStale } from "./hybrid-retrieval.mjs";
import { withFileLock } from "./file-lock.mjs";
import { applyConflictPolicy, governanceDecision } from "./knowledge-governance.mjs";
import { storeMemory } from "./memory-sync.mjs";
import { redactSensitiveText, sanitizeKnowledgeArgs, scanPromptInjection, scanSensitive } from "./safety.mjs";
import { assertCouncilVerdict } from "./decision-gate.mjs";
import { hashCard } from "./council-verdict.mjs";
import { sealProposalCard } from "./approval-authority.mjs";
import { executeForgetRetraction } from "./forget-retraction.mjs";
import {
  appendIndexCatalogueLine,
  appendMarkdown,
  buildProposalCard,
  defaultWikiRawPath,
  parseProposalSection,
  replaceProposalSectionById,
  updateQueueFile,
  writeFileAtomic,
  writeKnowledgeGraph
} from "./stores.mjs";

export async function toolWrite(args) {
  const sanitized = sanitizeKnowledgeArgs(args);
  args = sanitized.args;
  requireProvenance(args);
  const destination = String(args.destination || "").trim().toLowerCase();
  let result;
  if (["obsidian", "vault"].includes(destination)) {
    const relPath = args.path || "02-Areas/Shared Brain Captures.md";
    const target = resolveInside(config.paths.obsidian, relPath);
    result = appendMarkdown(target, args);
    result.indexLine = appendIndexCatalogueLine(config.paths.obsidian, {
      title: args.title,
      relPath,
      description: args.content
    });
    markHybridIndexStale(`Obsidian write: ${relPath}`);
  } else if (["llm wiki", "llm-wiki", "llmwiki", "wiki"].includes(destination)) {
    const relPath = args.path || defaultWikiRawPath(args.title);
    const target = resolveInside(config.paths.llmWiki, relPath);
    // sanitizeKnowledgeArgs scans title/content/source but NOT frontmatter, so a
    // caller-built frontmatter block could carry an unredacted copy of a value
    // that was redacted everywhere else on the page. Re-derive the fields that
    // mirror scanned ones from the sanitized args.
    if (args.frontmatter) {
      args.frontmatter = { ...args.frontmatter, title: args.title, sources: [args.source] };
    }
    result = appendMarkdown(target, args);
    result.indexLine = appendIndexCatalogueLine(config.paths.llmWiki, {
      title: args.title,
      relPath,
      description: args.content
    });
    markHybridIndexStale(`LLM Wiki write: ${relPath}`);
  } else if (["llm wiki proposal", "llm-wiki proposal"].includes(destination)) {
    return toolPropose({ ...args, proposedDestination: "LLM Wiki proposal" });
  } else if (["knowledge graph", "knowledgegraph", "kg"].includes(destination)) {
    const governance = governanceDecision(args);
    args.memoryType = args.memoryType || args.memory_type || governance.memoryType || undefined;
    args.knowledgeType = args.knowledgeType || args.knowledge_type || governance.memoryType || undefined;
    const conflictPolicy = args.triple ? applyConflictPolicy(args) : { conflicts: [], quarantined: false };
    if (conflictPolicy.quarantined) {
      args.quarantined = true;
      args.reviewStatus = "quarantined";
      const prevReason = typeof args.reason === "string" && args.reason.trim() ? args.reason.trim() : "";
      args.reason = prevReason
        ? `${prevReason} Conflict quarantine: ${conflictPolicy.reason}`
        : `Conflict quarantine: ${conflictPolicy.reason}`;
    }
    validateKnowledgeGraphPayload(args);
    const backup = backupFile(config.paths.knowledgeGraph, "knowledge-graph");
    const output = writeKnowledgeGraph(args);
    result = {
      target: config.paths.knowledgeGraph,
      backup,
      output: output.trim(),
      governance: {
        classification: governance.classification,
        memoryType: governance.memoryType,
        conflictPolicy
      }
    };
  } else if (["memory cache", "memory"].includes(destination)) {
    const includePii = args.redactPii === false ? false : true;
    const rawKey = args.key || `shared-brain/${slug(args.title)}-${fileStamp()}`;
    const keyFindings = scanSensitive(rawKey, { includePii }).map((finding) => ({ ...finding, field: "key" }));
    if (keyFindings.length) {
      sanitized.findings.push(...keyFindings);
      sanitized.redacted = true;
    }
    const key = keyFindings.length ? redactSensitiveText(rawKey, { includePii }) : rawKey;
    const output = storeMemory(key, String(args.content || ""), "shared-brain,cache,user-memory");
    result = { target: `user-memory:${key}`, backup: null, output: output.trim() };
  } else if (["skill", "cron", "mempalace"].includes(destination)) {
    return toolPropose({
      ...args,
      proposedDestination: destination,
      reason: args.reason || "This destination should be reviewed unless a concrete target path is provided."
    });
  } else {
    throw new Error(`Unsupported destination: ${args.destination}`);
  }
  const event = audit({
    action: "write",
    destination: args.destination,
    source: args.source,
    reason: args.reason,
    confidence: args.confidence,
    agent: args.agent,
    target: result.target,
    backup: result.backup,
    note: sanitized.redacted
      ? `Write completed through Shared Brain OS front door. Sensitive values redacted: ${sanitized.findings.map((finding) => finding.type).join(", ")}`
      : "Write completed through Shared Brain OS front door.",
    secretScan: sanitized.findings
  });
  return { ok: true, result, audit: event };
}

function validateKnowledgeGraphPayload(args) {
  if (!args.entity && !args.triple) {
    throw new Error("Knowledge Graph write requires either an entity or triple payload.");
  }
  validateQualityScore(args.quality_score ?? args.qualityScore, "quality_score");
  if (args.entity) {
    if (!args.entity.id && !args.entity.name) {
      throw new Error("Knowledge Graph entity requires at least an id or name.");
    }
    if (args.entity.properties && (typeof args.entity.properties !== "object" || Array.isArray(args.entity.properties))) {
      throw new Error("Knowledge Graph entity properties must be an object.");
    }
    validateQualityScore(args.entity.quality_score ?? args.entity.qualityScore, "entity.quality_score");
    return;
  }
  for (const field of ["subject", "predicate", "object"]) {
    if (!args.triple[field]) {
      throw new Error(`Knowledge Graph triple requires ${field}.`);
    }
  }
  validateQualityScore(args.triple.quality_score ?? args.triple.qualityScore, "triple.quality_score");
}

function validateQualityScore(value, label) {
  if (value === undefined || value === null || value === "") {
    return;
  }
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 1) {
    throw new Error(`Knowledge Graph ${label} must be a number from 0 to 1.`);
  }
}

export async function toolPropose(args) {
  const authorId = String(process.env.SHARED_BRAIN_TRUSTED_AUTHOR || "").trim();
  const authority = authorId ? {
    authorId,
    authorityClass: process.env.SHARED_BRAIN_AUTHORITY_CLASS || "authenticated-mcp-client"
  } : null;
  return proposeWithAuthority(args, authority);
}

// Internal callers use this path when their identity comes from code/config,
// not proposal fields. It is intentionally absent from the MCP tool surface.
export async function toolProposeTrusted(args, authority) {
  return proposeWithAuthority(args, authority);
}

async function proposeWithAuthority(args, authority) {
  const sanitized = sanitizeKnowledgeArgs(args);
  args = sanitized.args;
  requireProvenance(args);
  const missing = [];
  for (const key of ["title", "content", "proposedDestination"]) {
    if (typeof args[key] !== "string" || !args[key].trim()) {
      missing.push(key);
    }
  }
  if (missing.length) {
    throw new Error(`shared_brain_propose missing required fields: ${missing.join(", ")}`);
  }
  // Mint the id and write the card under one cross-process lock so two
  // simultaneous proposes (cron pass + MCP + script) cannot read the same max id
  // and clobber each other's write.
  const { id, result } = withFileLock(config.paths.promotionQueue, () => {
    const id = nextProposalId();
    const unsignedCard = buildProposalCard(args, id);
    const card = authority ? sealProposalCard(unsignedCard, { cardId: id, ...authority }) : unsignedCard;
    const result = updateQueueFile((current) => {
      if (current.includes("## Active proposals")) {
        // Function replacement: card holds user-controlled title/content/reason,
        // and a string replacement interprets $-patterns ($&, $', $`, $$) —
        // splicing the queue's own bytes into the card (same trap fixed in
        // appendIndexCatalogueLine). The line-179 fallback concatenates with +,
        // which is already safe.
        return current.replace("## Active proposals", () => `## Active proposals\n${card}`);
      }
      return current.replace(/\s*$/, "\n\n## Active proposals\n") + card + "\n";
    });
    return { id, result };
  });
  markHybridIndexStale(`Knowledge Promotion Queue proposal: ${id}`);
  const event = audit({
    action: "propose",
    destination: "Knowledge Promotion Queue",
    source: args.source,
    reason: args.reason,
    confidence: args.confidence,
    agent: args.agent,
    target: result.queue,
    backup: result.backup,
    authorAuthority: authority?.authorId || null,
    authorityClass: authority?.authorityClass || null,
    note: sanitized.redacted
      ? `${id}; sensitive values redacted: ${sanitized.findings.map((finding) => finding.type).join(", ")}`
      : id,
    secretScan: sanitized.findings
  });
  return { ok: true, id, target: result.queue, backup: result.backup, redacted: sanitized.redacted, audit: event };
}

function nextProposalId() {
  const base = `KPQ-${fileStamp()}`;
  let text = "";
  try {
    text = fs.existsSync(config.paths.promotionQueue)
      ? fs.readFileSync(config.paths.promotionQueue, "utf8")
      : "";
  } catch {
    text = "";
  }
  const ids = new Set([...text.matchAll(/^###\s+(KPQ-\S+)\s+-\s+/gm)].map((match) => match[1].toLowerCase()));
  if (!ids.has(base.toLowerCase())) {
    return base;
  }
  let suffix = 2;
  while (ids.has(`${base}-${suffix}`.toLowerCase())) {
    suffix += 1;
  }
  return `${base}-${suffix}`;
}

// The destinations toolWrite writes DIRECTLY to a real knowledge store (vs ones
// that re-propose or need an operator decision). Single source of truth so the
// autonomous council pass and this writer never drift on what "auto-writable" means.
export const STORE_DESTINATIONS = new Set([
  "obsidian", "vault",
  "llm wiki", "llm-wiki", "llmwiki", "wiki",
  "knowledge graph", "knowledgegraph", "kg",
  "memory cache", "memory"
]);
export function isStoreDestination(dest) {
  return STORE_DESTINATIONS.has(String(dest || "").trim().toLowerCase());
}

// Run the council-verdict gate for a guarded queue write, OR honor an explicit,
// logged operator override (shared by promote + archive so the security-critical
// gate logic can never diverge between them). action = "promote" | "archive".
function gateGuardedWrite({ args, proposal, queue, action, overrideDestination }) {
  if (args.operatorOverride === true) {
    const overrideReason = typeof args.overrideReason === "string" ? args.overrideReason.trim() : "";
    if (!overrideReason) {
      throw new Error("operatorOverride requires a non-empty overrideReason (the operator's explicit justification).");
    }
    audit({
      action: `${action}-operator-override`,
      destination: overrideDestination,
      source: proposal.source,
      reason: overrideReason,
      confidence: proposal.confidence,
      agent: args.agent || "operator-override",
      target: queue,
      // Machine-checkable pointer back to the directing session/transcript, so
      // an override can be audited beyond its self-asserted reason string.
      sessionRef: args.sessionRef || process.env.CLAUDE_SESSION_ID || process.env.CODEX_SESSION_ID || null,
      note: `Operator override of council-verdict gate for ${action === "archive" ? "archive of " : ""}${proposal.id}: ${overrideReason}`
    });
    return;
  }
  // councilApply forces verdict validation even when global enforcement is off, so
  // the autonomous council's own writes are always re-checked against the live card.
  assertCouncilVerdict({ action, targetId: proposal.id, cardText: proposal.section, verdict: args.councilVerdict, force: args.councilApply === true });
}

// Re-read the queue FRESH, confirm THIS card still byte-matches the reviewed
// section, id-anchored-flip its Status to `targetStatus`, and PROVE the parsed
// Status actually became that (a card with only an "Approval status" line would
// otherwise change yet stay actionable). Returns { ok:true, updated } (full new
// file content for the caller to write) or { ok:false, reason } — never throws, so
// each caller raises its own context-specific message.
function tryStatusFlip(queue, identifier, proposal, targetStatus) {
  const flip = (section) => section
    .replace(/- \*\*Status:\*\* .*/i, `- **Status:** ${targetStatus}`)
    .replace(/- \*\*Approval status:\*\* .*/i, `- **Approval status:** ${targetStatus}`);
  const fresh = fs.readFileSync(queue, "utf8");
  const freshProp = parseProposalSection(fresh, identifier);
  if (!freshProp || freshProp.section !== proposal.section) return { ok: false, reason: "changed" };
  const updated = replaceProposalSectionById(fresh, proposal.id, flip);
  if (updated === null || (parseProposalSection(updated, identifier)?.status || "").toLowerCase() !== targetStatus) {
    return { ok: false, reason: "no-flip" };
  }
  return { ok: true, updated };
}

// Idempotency ledger for store promotes (sidecar next to the queue, so tests that
// repoint config.paths.promotionQueue stay contained). A given card CONTENT is
// store-written at most ONCE: if a prior run wrote the store but its queue flip then
// failed (a concurrent edit during the multi-second store write), the next run finds
// the marker here. Keyed by cardId + a content HASH: the SAME content is skipped
// (no duplicate); the same id with DIFFERENT content (the card changed after a
// store write) is surfaced for reconciliation rather than silently duplicated or
// lost — see toolPromote.
function promotionAppliedPath(queue) {
  return path.join(path.dirname(queue), "promotion-applied.jsonl");
}
function promotionAppliedRecords(queue, cardId) {
  try {
    return readLatestJsonl(promotionAppliedPath(queue), 5000).filter((r) => r && r.cardId === cardId);
  } catch {
    return [];
  }
}
function recordPromotionApplied(queue, cardId, cardHash) {
  try {
    appendJsonl(promotionAppliedPath(queue), { cardId, cardHash, at: new Date().toISOString() });
  } catch {
    /* best-effort idempotency marker; a failure only risks a rare duplicate, never loss */
  }
}

export async function toolPromote(args) {
  const identifier = args.proposalId || args.proposalTitle || args.title;
  if (!identifier) {
    throw new Error("proposalId or proposalTitle is required");
  }
  const queue = config.paths.promotionQueue;
  const content = fs.readFileSync(queue, "utf8");
  const proposal = parseProposalSection(content, identifier);
  if (!proposal) {
    throw new Error(`Proposal not found: ${identifier}`);
  }
  // Enforced decision gate (or explicit, logged operator override) — shared with
  // archive so the security-critical gate logic can never diverge.
  gateGuardedWrite({ args, proposal, queue, action: "promote", overrideDestination: args.destination || proposal.destination });
  if (!args.allowUnapproved && proposal.status.toLowerCase() !== "approved") {
    throw new Error(`Proposal status is '${proposal.status}', not 'approved'. Pass allowUnapproved only for an explicit override.`);
  }
  const injectionSignals = scanPromptInjection(proposal.evidence);
  if (injectionSignals.length) {
    throw new Error(`Promotion blocked: possible prompt-injection content (${injectionSignals.map((item) => item.type).join(", ")}).`);
  }
  const destination = args.destination || proposal.destination;
  if (String(destination).toLowerCase() === "no promotion") {
    return { ok: true, action: "no promotion", proposal };
  }
  // Idempotency: a card CONTENT is store-written at most once.
  const cardHash = hashCard(proposal.section);
  const priorApplies = promotionAppliedRecords(queue, proposal.id);
  if (priorApplies.some((r) => r.cardHash === cardHash)) {
    // The EXACT content was already store-written on a prior run whose queue flip
    // failed. Skip the duplicate store write; best-effort flip the (unchanged) card.
    // Backup INSIDE the lock, only when a write actually happens, and keep the
    // path so the audit entry carries a Backup pointer like every other queue
    // write (this branch previously had no same-moment backup at all).
    let reflipBackup = null;
    const reflip = withFileLock(queue, () => {
      const r = tryStatusFlip(queue, identifier, proposal, "applied");
      if (r.ok) {
        reflipBackup = backupFile(queue, "promotion-reflip");
        writeFileAtomic(queue, replaceUpdatedFrontmatter(r.updated));
      }
      return r;
    });
    if (reflip.ok) {
      markHybridIndexStale(`Knowledge Promotion Queue promotion (idempotent reconcile): ${identifier}`);
    }
    audit({
      action: "promote-idempotent-skip",
      destination,
      source: proposal.source,
      reason: "this exact card content was already store-applied; skipped duplicate store write",
      confidence: proposal.confidence,
      agent: args.agent,
      target: queue,
      ...(reflipBackup ? { backup: reflipBackup } : {}),
      note: `Idempotent skip for ${proposal.id} (reconciled flip: ${reflip.ok})`
    });
    return { ok: true, action: "already-applied", reconciled: reflip.ok, proposal };
  }
  if (priorApplies.length > 0) {
    // This id was store-applied with DIFFERENT content (the card changed after a
    // prior store write whose flip failed). Re-writing would DUPLICATE the store and
    // marking applied would LOSE the new content — surface for operator reconciliation.
    throw new Error(`Promotion: card '${identifier}' was already written to the store with different content (a prior run's queue flip failed during a concurrent edit) — needs reconciliation; not re-writing to avoid a duplicate.`);
  }
  // PRE-VALIDATE the flip before any store write, so a malformed/no-op flip or a
  // card that changed fails closed WITHOUT having written knowledge.
  const pre = tryStatusFlip(queue, identifier, proposal, "applied");
  if (!pre.ok) {
    throw new Error(pre.reason === "changed"
      ? `Promotion aborted: card '${identifier}' changed during promote (the live card no longer matches the reviewed card).`
      : `Promotion aborted: could not flip '${identifier}' status to applied (card has no Status line or could not be located).`);
  }
  const backup = backupFile(queue, "promotion-applied");
  // Store FIRST, then the queue flip — store-first prefers a recoverable residual
  // over silent LOSS (the idempotency marker prevents a re-run duplicate). Two
  // durable writes cannot be atomic without a lock/2PC; the window is tiny.
  // The card heading is "<id> - <human title>". Promoting used to pass the id as
  // the page title and let the path default to raw/, so every promoted wiki page
  // was called "KPQ-2026..." and sat in the uncurated dump - which wiki/SCHEMA.md
  // says needs explicit approval to write into at all (KPQ-20260903T044502Z).
  const humanTitle = String(proposal.title || identifier).split(" - ").slice(1).join(" - ").trim();
  const pageTitle = args.title || humanTitle || identifier;
  const normalizedDest = String(destination || "").trim().toLowerCase();
  const isForgetRetraction = ["forget/request-delete", "forget", "request-delete"].includes(normalizedDest);
  const isWiki = ["llm wiki", "llm-wiki", "llmwiki", "wiki"].includes(normalizedDest);
  const writeResult = isForgetRetraction
    ? executeForgetRetraction({
        proposal,
        target: args.target || args.path,
        sectionHeading: args.sectionHeading,
        removeText: args.removeText,
        replaceWith: args.replaceWith,
        newSectionHeading: args.newSectionHeading,
        source: proposal.source,
        reason: args.overrideReason || proposal.reason,
        confidence: proposal.confidence,
        agent: args.agent || "shared-brain-promote"
      })
    : await toolWrite({
        destination,
        // Only the wiki has a curated taxonomy to place a page into; every other
        // destination keeps whatever path it had.
        path: args.path || (isWiki ? `procedures/${slug(pageTitle)}.md` : undefined),
        title: pageTitle,
        frontmatter: isWiki
          ? {
              title: pageTitle,
              created: new Date().toISOString().slice(0, 10),
              updated: new Date().toISOString().slice(0, 10),
              type: "procedure",
              tags: ["procedure", "shared-brain"],
              sources: [proposal.source || `promotion-queue:${proposal.id}`],
              confidence: proposal.confidence || "medium"
            }
          : undefined,
        content: proposal.evidence,
        source: proposal.source,
        reason: proposal.reason,
        confidence: proposal.confidence,
        agent: args.agent || "shared-brain-promote"
      });
  // Record the store write (id + content hash) BEFORE the commit flip so a flip
  // failure makes a re-run idempotent (skipped above) instead of duplicating.
  recordPromotionApplied(queue, proposal.id, cardHash);
  // Commit the flip on a FRESH read so concurrent edits to OTHER cards survive; if
  // THIS card changed during the (awaited) store write, do NOT flip a now-different
  // card — surface it for reconciliation (a re-run is idempotent, see above).
  // Fresh-read flip + write under one lock so a concurrent writer cannot land
  // between the byte-match check and our write and get clobbered.
  const commit = withFileLock(queue, () => {
    const c = tryStatusFlip(queue, identifier, proposal, "applied");
    if (c.ok) writeFileAtomic(queue, replaceUpdatedFrontmatter(c.updated));
    return c;
  });
  if (!commit.ok) {
    throw new Error(`Promotion: store written for '${identifier}' but the queue card changed during the write (${commit.reason}) — flagged for reconciliation; a re-run is idempotent and will not duplicate the store entry.`);
  }
  markHybridIndexStale(`Knowledge Promotion Queue promotion: ${identifier}`);
  audit({
    action: "promote",
    destination,
    source: proposal.source,
    reason: proposal.reason,
    confidence: proposal.confidence,
    agent: args.agent,
    target: queue,
    backup,
    approvalMode: args.councilVerdict?.approvalMode || (args.operatorOverride ? "operator-override" : null),
    reviewer: args.councilVerdict?.reviewer || null,
    authorAuthority: proposal.authorAuthority || null,
    note: `Promoted ${identifier}`
  });
  return { ok: true, proposal, writeResult };
}

// Council-driven REVERSIBLE archive (Phase 1: a council reject -> archive). Flips
// a card's status to "archived" in the promotion queue — a reversible status
// change with a backup (re-open the card to restore); NO knowledge store is ever
// written or deleted. Gated by a council verdict bound to action "archive" + this
// exact id + card content (or an explicit, logged operator override). Mirrors
// toolPromote's gate, but the only durable effect is the in-queue status flip, so
// "removal" stays reversible by construction. Fail-closed: without a valid archive
// verdict (and no override) the gate refuses.
export async function archiveProposalByVerdict(args = {}) {
  const identifier = args.proposalId || args.proposalTitle || args.title;
  if (!identifier) {
    throw new Error("proposalId or proposalTitle is required");
  }
  const queue = config.paths.promotionQueue;
  const content = fs.readFileSync(queue, "utf8");
  const proposal = parseProposalSection(content, identifier);
  if (!proposal) {
    throw new Error(`Proposal not found: ${identifier}`);
  }
  gateGuardedWrite({ args, proposal, queue, action: "archive", overrideDestination: "promotion-queue" });
  const reason = (typeof args.reason === "string" && args.reason.trim()) ? args.reason.trim() : "Council rejected; reversible archive.";
  const backup = backupFile(queue, "promotion-archived");
  // Re-read fresh (abort if this card changed under us), id-anchored-flip to
  // archived, and prove the parsed Status took. The fresh-read flip and the
  // write run under one cross-process lock so a concurrent writer cannot slip
  // between the byte-match check and our write (same guard as toolPromote).
  const r = withFileLock(queue, () => {
    const flip = tryStatusFlip(queue, identifier, proposal, "archived");
    if (flip.ok) writeFileAtomic(queue, replaceUpdatedFrontmatter(flip.updated));
    return flip;
  });
  if (!r.ok) {
    throw new Error(r.reason === "changed"
      ? `Archive aborted: card '${identifier}' changed during archive (the live card no longer matches the reviewed card).`
      : `Archive aborted: could not flip '${identifier}' status to archived (card has no Status line or could not be located).`);
  }
  markHybridIndexStale(`Knowledge Promotion Queue archive: ${identifier}`);
  audit({
    action: "archive",
    destination: "promotion-queue",
    source: proposal.source,
    reason,
    confidence: proposal.confidence,
    agent: args.agent || "council-auto-archive",
    target: queue,
    backup,
    note: `Reversibly archived ${identifier}: ${reason}`
  });
  return { ok: true, proposal };
}
