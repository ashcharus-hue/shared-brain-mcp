import path from "node:path";
import { config, nowIso } from "./core.mjs";
import { appendJsonl, readJsonl } from "./evidence-ledger.mjs";
import { collectVotes as realCollectVotes } from "./council-engine.mjs";
import { getAntigravityVote, getClaudeVote, getCodexVote } from "./council-engine.mjs";
import { produceCouncilDecision } from "./council-decision.mjs";
import { classifyFastLaneCard, fastLaneMode, pickFastLaneReviewer, produceSingleReviewerDecision } from "./approval-fast-lane.mjs";
import { consumeCouncilRun } from "./council-run-cap.mjs";
import { escalateDeadlock, frozenCardIds } from "./council-escalation.mjs";
import { recurrenceIndex } from "./recurrence.mjs";
import { toolPromote as realToolPromote, archiveProposalByVerdict as realArchive, isStoreDestination } from "./tool-write.mjs";

// Live (enforcing) council pass (Phase 1 unit 1.7 — see docs/phase1-build-plan.md).
// The graduation of the shadow pass: it runs the SAME two-agent council on pending
// promotion-queue cards, but instead of only logging it APPLIES the decision:
//   promote  -> toolPromote WITH the verdict (real durable write to the store)
//   archive  -> archiveProposalByVerdict WITH the verdict (reversible status flip)
//   hold     -> defer (no write; re-adjudicated next pass)
//   deadlock -> freeze writes + informational alert; queue auto-archives later
//
// SAFETY (this is the highest-stakes path in the system — autonomous durable
// writes to the operator's knowledge):
//   - default OFF: only runs when config.policy.councilMode === "enforce". Until
//     then the dream pass uses shadow mode (observe-only) or nothing.
//   - kill-switch covered: it only runs inside the autonomous dream pass, which
//     hard-stops on the operator kill switch before any phase.
//   - bounded: each adjudication consumes one daily council run (unit 1.3 cap);
//     when the cap is exhausted the pass stops.
//   - verdict-bound writes: an apply only happens when produceCouncilDecision
//     emitted apply:true — a verdict it already built AND re-validated in
//     enforcement mode bound to the exact id + card content. The apply functions
//     re-check the verdict against the LIVE card, so a card edited between
//     adjudication and apply fails closed (the gate refuses).
//   - store-only auto-writes: a promote is applied ONLY when the card's proposed
//     destination is a real knowledge store. A non-store destination is frozen
//     from writes and closed later by reversible automatic archive.
//   - reversible by construction: promote appends to a store (no deletion);
//     archive is a reversible in-queue status flip with a backup.
//   - resilient: a vote/decision/apply failure on one card is logged and skipped;
//     it never throws out of the pass.
//   - idempotent input: only actionable cards (not already applied/archived/etc.)
//     are adjudicated, so an applied card is never re-promoted.
// Everything (collectVotes / toolPromote / archive / escalate / ledger / cap /
// clock) is injectable so `npm test` never calls a real CLI, store, or clock.

// "Is this a real auto-write store destination?" comes from tool-write.mjs
// (isStoreDestination) — the single source of truth, so the two never drift. A
// Non-store destinations are deferred, never auto-written.

// A card already in a terminal state is never re-adjudicated.
const TERMINAL_STATUSES = new Set(["applied", "rejected", "stale", "archived"]);
const RUNTIME_UNAVAILABLE_CODES = new Set(["runner-exit", "runner-error", "timeout"]);

function defaultLedgerPath() {
  return path.join(config.paths.root, "data", "council-live.jsonl");
}

export function councilLiveLedgerPath(opts = {}) {
  return (opts && opts.ledgerPath) || defaultLedgerPath();
}

// cardId -> total live-council DEFER count, read from the live ledger. Queue
// maintenance uses this to break defer loops: a card the council has held many
// times with no new evidence will hold forever (observed: single cards re-held
// 33 passes, 243/301 ledger rows defers), so it gets a reversible archive
// instead of consuming a council run every day.
export function councilDeferCounts(opts = {}) {
  const counts = new Map();
  let rows = [];
  try {
    rows = readJsonl(councilLiveLedgerPath(opts));
  } catch {
    return counts;
  }
  for (const row of rows) {
    if (!row || typeof row.cardId !== "string" || !row.cardId.trim()) continue;
    const action = (row.decision && row.decision.action) || row.action || "";
    if (action !== "defer") continue;
    const id = row.cardId.trim();
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  return counts;
}

// The live pass runs ONLY when councilMode is "enforce" AND the global decision
// gate is on (requireCouncilVerdict). Coupling them fail-closed means turning on
// autonomous council apply ALSO turns on the gate for every other guarded write,
// so an operator can never end up half-enforced (council writing autonomously
// while manual writes stay ungated). The live pass also force-validates its own
// verdicts independently of this flag (see councilApply in tool-write), so its
// per-write safety does not rely on the operator setting both flags correctly.
export function councilEnforceEnabled() {
  try {
    return Boolean(
      config.policy
      && config.policy.councilMode === "enforce"
      && config.policy.requireCouncilVerdict === true
    );
  } catch {
    return false;
  }
}


function isActionable(card) {
  try {
    const status = card && typeof card.status === "string" ? card.status.trim().toLowerCase() : "";
    return !TERMINAL_STATUSES.has(status);
  } catch {
    return false;
  }
}

function safeCardId(card) {
  try {
    const id = card == null ? undefined : card.id;
    return typeof id === "string" && id.trim() ? id.trim() : null;
  } catch {
    return null;
  }
}

function runtimeFailureCode(error) {
  const message = String(error || "");
  if (/timeout/i.test(message)) return "timeout";
  if (/exit\s+\d+/i.test(message)) return "runner-exit";
  if (/runner threw|engine error/i.test(message)) return "runner-error";
  return null;
}

function runtimeIssueFor(agent, result) {
  try {
    if (!result || result.ok === true || result.vote) return null;
    const lenses = Array.isArray(result.lenses) ? result.lenses : null;
    if (lenses && lenses.length && lenses.every((lens) => lens?.ok !== true)) {
      const codes = [...new Set(lenses
        .map((lens) => typeof lens?.error === "string" ? lens.error.trim().toLowerCase() : "")
        .filter(Boolean))];
      if (codes.length && codes.every((code) => RUNTIME_UNAVAILABLE_CODES.has(code))) {
        return { agent, codes };
      }
    }
    const code = runtimeFailureCode(result.error);
    return code ? { agent, codes: [code] } : null;
  } catch {
    return null;
  }
}

function councilRuntimeIssue(votes) {
  const issues = [
    runtimeIssueFor("claude", votes?.claude),
    runtimeIssueFor("codex", votes?.codex)
  ].filter(Boolean);
  if (!issues.length) return null;
  return {
    agents: issues.map((issue) => issue.agent),
    reasonCodes: Object.fromEntries(issues.map((issue) => [issue.agent, issue.codes]))
  };
}

function emptySummary(ledger) {
  return {
    considered: 0,
    skippedTerminal: 0,
    skippedFrozen: 0,
    ran: 0,
    bothVoted: 0,
    disagreements: 0,
    applied: 0,
    archived: 0,
    deferred: 0,
    deferredDestination: 0,
    staleCardDeferrals: 0,
    runtimeUnavailable: false,
    runtimeUnavailableAgents: [],
    runtimeUnavailableReasonCodes: {},
    runtimeUnavailableDeferrals: 0,
    fastLaneMode: fastLaneMode(),
    fastLaneCandidates: 0,
    fastLaneReviewed: 0,
    fastLaneApplied: 0,
    fastLaneFallbacks: 0,
    fastLaneIneligible: 0,
    fastLaneShadowAgreements: 0,
    fastLaneShadowDisagreements: 0,
    escalated: 0,
    applyFailures: 0,
    escalationFailures: 0,
    ledgerAppendFailures: 0,
    appliedWithoutLedger: 0,
    errors: 0,
    capStopped: false,
    byOutcome: { promote: 0, reject: 0, hold: 0, deadlock: 0 },
    byAction: { promote: 0, archive: 0, defer: 0, escalate: 0 },
    ledger
  };
}

// runCouncilLivePass({ cards, runId, collectVotes?, voteOpts?, toolPromote?,
//   archive?, escalate?, ledgerPath?, capOpts?, limit?, maxCards?, now?,
//   escalationLedgerPath?, alertFn?, applyAgent? }) -> summary. Applies the
// council's decision per card (promote/archive) or escalates/defers; appends one
// ledger record per card.
export async function runCouncilLivePass(options = {}) {
  const {
    cards,
    runId,
    collectVotes = realCollectVotes,
    voteOpts = {},
    toolPromote = realToolPromote,
    archive = realArchive,
    escalate = escalateDeadlock,
    ledgerPath,
    capOpts = {},
    limit,
    maxCards,
    now = nowIso,
    escalationLedgerPath,
    alertFn,
    applyAgent = "council-auto",
    classifyFastLane = classifyFastLaneCard,
    reviewCard
  } = options;

  const ledger = ledgerPath || defaultLedgerPath();
  const summary = emptySummary(ledger);
  if (!Array.isArray(cards) || cards.length === 0) return summary;
  // Built once per pass (one queue read) and shared by every card's fast-lane
  // check; injectable so tests never touch the real queue.
  const laneRecurrenceIndex = options.recurrenceIndex || recurrenceIndex();

  const rid = (typeof runId === "string" && runId.trim()) ? runId.trim() : `live-${now()}`;
  const laneMode = fastLaneMode();
  // Route to the reviewer the lane actually picked. A name that is neither
  // Claude nor Antigravity falls through to Codex, the historical default.
  const runSingleReview = reviewCard || ((card, agent) => {
    const name = String(agent || "").toLowerCase();
    if (name === "claude") return getClaudeVote(card, voteOpts);
    if (name === "antigravity") return getAntigravityVote(card, voteOpts);
    return getCodexVote(card, voteOpts);
  });
  const cap = { ...capOpts };
  if (Number.isInteger(limit)) cap.limit = limit;

  const list = Number.isInteger(maxCards) && maxCards >= 0 ? cards.slice(0, maxCards) : cards;

  // A card frozen by a prior deadlock escalation (unit 1.6) is EXEMPT from all
  // autonomous action until the operator resolves it. Read the frozen set once so
  // the live pass never re-escalates or (worse) auto-applies a card the operator
  // has parked for review. Read defensively — a frozen-ledger read failure must
  // not break the pass.
  let frozen;
  try {
    frozen = new Set(frozenCardIds({ ledgerPath: escalationLedgerPath }));
  } catch {
    frozen = new Set();
  }
  let runtimeUnavailable = null;

  for (const card of list) {
    summary.considered += 1;

    // Never re-adjudicate (or re-promote) a card that already reached a terminal
    // state; this also avoids wasting a daily council run on a settled card.
    if (!isActionable(card)) {
      summary.skippedTerminal += 1;
      continue;
    }

    // A council-frozen card is held for the operator — skip it entirely (no vote,
    // no cap spend, no write, no re-escalation) until the freeze is lifted.
    const cardId = safeCardId(card);
    if (cardId && frozen.has(cardId)) {
      summary.skippedFrozen += 1;
      appendLive(ledger, { ts: now(), runId: rid, mode: "enforce", applied: false, event: "skipped-frozen", cardId }, summary);
      continue;
    }

    // A hard CLI/runtime outage cannot produce a valid two-agent verdict for any
    // later card. Defer them without spending more of the daily cap; the next
    // scheduled maintainer pass automatically retries after the runtime recovers.
    if (runtimeUnavailable) {
      summary.deferred += 1;
      summary.runtimeUnavailableDeferrals += 1;
      summary.byOutcome.hold += 1;
      summary.byAction.defer += 1;
      appendLive(ledger, {
        ts: now(),
        runId: rid,
        mode: "enforce",
        event: "runtime-unavailable",
        applied: false,
        cardId,
        outcome: "hold",
        action: "defer",
        reason: "council runner unavailable; automatically deferred for the next scheduled pass",
        runtimeUnavailableAgents: runtimeUnavailable.agents,
        runtimeUnavailableReasonCodes: runtimeUnavailable.reasonCodes
      }, summary);
      continue;
    }

    // Each adjudication is one council run — consume the daily cap BEFORE running.
    const claim = consumeCouncilRun(cap);
    if (!claim.ok) {
      summary.capStopped = true;
      appendLive(ledger, { ts: now(), runId: rid, mode: "enforce", applied: false, event: "cap-stop", reason: claim.reason, cardId: safeCardId(card) }, summary);
      break;
    }
    summary.ran += 1;

    let votes;
    let decision;
    let laneClassification = null;
    let laneReview = null;
    let laneDecision = null;
    try {
      if (laneMode !== "off") {
        laneClassification = classifyFastLane(card, { nowMs: Date.parse(now()), recurrenceIndex: laneRecurrenceIndex });
        // The reviewer must be independent of the card's author; with none
        // available the lane is skipped and the full council decides.
        const reviewerId = laneClassification?.eligible
          ? pickFastLaneReviewer(laneClassification?.authority?.authorId)
          : null;
        if (laneClassification?.eligible && reviewerId) {
          summary.fastLaneCandidates += 1;
          laneReview = await runSingleReview(card, reviewerId);
          summary.fastLaneReviewed += 1;
          laneDecision = produceSingleReviewerDecision({ card, runId: rid, reviewerResult: laneReview, classification: laneClassification });
          const reviewerRuntime = runtimeIssueFor(reviewerId, laneReview);
          if (reviewerRuntime) {
            votes = { [reviewerId]: laneReview };
            decision = { action: "defer", apply: false, escalate: false, outcome: "hold", verdict: null, reason: "fast-lane reviewer unavailable; deferred for next pass", cardId, positions: [] };
          } else if (laneDecision && laneMode === "enforce") {
            votes = { [reviewerId]: laneReview };
            decision = laneDecision;
          } else {
            if (!laneDecision) summary.fastLaneFallbacks += 1;
          }
        } else {
          summary.fastLaneIneligible += 1;
          if (laneClassification?.eligible && !reviewerId) {
            laneClassification = { ...laneClassification, eligible: false, reason: "no reviewer independent of the card author" };
          }
        }
      }
      if (!decision) {
        votes = await collectVotes(card, voteOpts);
        decision = produceCouncilDecision({
          card,
          runId: rid,
          claudeVote: votes && votes.claude && votes.claude.vote,
          codexVote: votes && votes.codex && votes.codex.vote,
          secondAgent: votes && votes.codex && votes.codex.agent
        });
        if (laneMode === "shadow" && laneDecision) {
          if (decision.outcome === laneDecision.outcome) summary.fastLaneShadowAgreements += 1;
          else summary.fastLaneShadowDisagreements += 1;
        }
      }
    } catch (err) {
      summary.errors += 1;
      appendLive(ledger, { ts: now(), runId: rid, mode: "enforce", applied: false, event: "error", cardId: safeCardId(card), error: String(err && err.message ? err.message : err) }, summary);
      continue;
    }

    const runtimeIssue = councilRuntimeIssue(votes);
    if (runtimeIssue) {
      runtimeUnavailable = runtimeIssue;
      summary.runtimeUnavailable = true;
      summary.runtimeUnavailableAgents = runtimeIssue.agents;
      summary.runtimeUnavailableReasonCodes = runtimeIssue.reasonCodes;
    }

    const claudeDecision = votes && votes.claude && votes.claude.vote && typeof votes.claude.vote.decision === "string" ? votes.claude.vote.decision : null;
    const codexDecision = votes && votes.codex && votes.codex.vote && typeof votes.codex.vote.decision === "string" ? votes.codex.vote.decision : null;
    const bothVoted = Boolean(claudeDecision && codexDecision);
    const disagree = bothVoted && claudeDecision !== codexDecision;
    if (bothVoted) summary.bothVoted += 1;
    if (disagree) summary.disagreements += 1;
    if (Object.prototype.hasOwnProperty.call(summary.byOutcome, decision.outcome)) summary.byOutcome[decision.outcome] += 1;
    if (Object.prototype.hasOwnProperty.call(summary.byAction, decision.action)) summary.byAction[decision.action] += 1;

    let applied = false;
    let appliedAction = null;
    let applyError = null;
    let noteReason = null;
    // Set when the council approved a promote but the destination is not a real
    // store. Freeze AFTER the per-card ledger append so it cannot burn another
    // council run before queue maintenance auto-archives it.
    let needsDestinationEscalation = false;

    try {
      if (decision.action === "promote" && decision.apply && decision.verdict) {
        if (!isStoreDestination(card && card.destination)) {
          // The council approves the knowledge, but the destination is not a real
          // store. Defer and freeze for reversible age-based archive; never write
          // to a bogus destination.
          summary.deferredDestination += 1;
          noteReason = `council approved promote but destination '${card && card.destination}' is not a real store; deferred for automatic archive`;
          needsDestinationEscalation = true;
        } else {
          // The confident unanimous council vote IS the approval (allowUnapproved),
          // but the verdict still gates the write to the exact id + card content.
          const res = await toolPromote({
            proposalId: decision.cardId,
            councilVerdict: decision.verdict,
            councilApply: true, // force verdict re-validation against the live card
            allowUnapproved: true,
            agent: applyAgent
          });
          if (res && res.ok && res.action === "already-applied") {
            // The store write happened on a prior run (idempotency). Count it applied
            // ONLY if the queue flip was reconciled this time; otherwise it still
            // needs the operator, so defer (do not report a clean apply).
            if (res.reconciled) {
              applied = true;
              appliedAction = "promote";
              summary.applied += 1;
            } else {
              summary.deferred += 1;
              noteReason = "already store-applied on a prior run but the queue flip is not yet reconciled";
            }
          } else if (res && res.ok && res.action !== "no promotion") {
            applied = true;
            appliedAction = "promote";
            summary.applied += 1;
            if (decision.verdict.approvalMode === "single-reviewer-low-risk") summary.fastLaneApplied += 1;
          } else {
            summary.deferred += 1;
            noteReason = `promote not applied (${res && res.action ? res.action : "no result"})`;
          }
        }
      } else if (decision.action === "archive" && decision.apply && decision.verdict) {
        const res = await archive({
          proposalId: decision.cardId,
          councilVerdict: decision.verdict,
          councilApply: true, // force verdict re-validation against the live card
          agent: applyAgent,
          reason: decision.reason
        });
        if (res && res.ok) {
          applied = true;
          appliedAction = "archive";
          summary.archived += 1;
        } else {
          summary.deferred += 1;
          noteReason = "archive returned no ok result";
        }
      } else if (runtimeIssue) {
        summary.deferred += 1;
        summary.runtimeUnavailableDeferrals += 1;
        noteReason = "council runner unavailable; automatically deferred for the next scheduled pass";
      } else if (decision.outcome === "deadlock") {
        // Escalated below; never applied.
        noteReason = decision.reason;
      } else {
        // hold / defer / un-adjudicatable verdict — no write.
        summary.deferred += 1;
        noteReason = decision.reason;
      }
    } catch (err) {
      // A guarded-write refusal (gate denial / changed card / bad destination) or
      // any apply error: fail closed for this card, record it, keep going.
      applyError = String(err && err.message ? err.message : err);
      if (isChangedCardVerdictError(applyError)) {
        // The verdict was bound to an older card section. Keep the gate closed,
        // leave the card untouched, and let the next pass re-adjudicate its live
        // content instead of reporting a storage/apply failure.
        summary.deferred += 1;
        summary.staleCardDeferrals += 1;
        noteReason = "card changed after the verdict was issued; deferred for fresh adjudication";
      } else {
        summary.applyFailures += 1;
      }
    }

    appendLive(ledger, {
      ts: now(),
      runId: rid,
      mode: "enforce",
      applied,
      appliedAction,
      cardId: decision.cardId,
      outcome: decision.outcome,
      action: decision.action,
      wouldApply: decision.apply,
      escalate: decision.escalate,
      reason: noteReason || decision.reason,
      applyError,
      verdictId: decision.verdict ? decision.verdict.verdictId : null,
      cardHash: decision.verdict ? decision.verdict.cardHash : null,
      destination: card && card.destination,
      bothVoted,
      disagree,
      runtimeUnavailable: Boolean(runtimeIssue),
      runtimeUnavailableAgents: runtimeIssue?.agents || [],
      runtimeUnavailableReasonCodes: runtimeIssue?.reasonCodes || {},
      positions: decision.positions,
      approvalMode: decision.verdict?.approvalMode || "none",
      reviewer: decision.verdict?.reviewer || null,
      fastLane: {
        mode: laneMode,
        eligible: Boolean(laneClassification?.eligible),
        reason: laneClassification?.reason || null,
        author: laneClassification?.authority?.authorId || null,
        singleReviewerOutcome: laneDecision?.outcome || null,
        enforced: decision.verdict?.approvalMode === "single-reviewer-low-risk"
      },
      // Per-lens detail + degraded flag when the 8-voice panel produced these votes
      // (null for the 2-voice council), so the ledger shows what each voice said and
      // whether a model's panel was incomplete.
      panel: {
        claude: votes && votes.claude ? { lenses: votes.claude.lenses || null, degraded: Boolean(votes.claude.degraded) } : null,
        codex: votes && votes.codex ? { lenses: votes.codex.lenses || null, degraded: Boolean(votes.codex.degraded) } : null
      }
    }, summary);

    // A non-store destination is frozen from writes and later auto-archived.
    if (needsDestinationEscalation) {
      try {
        const escReason = `council approved promote but destination '${card && card.destination}' is not a real store; automatic archive required`;
        const esc = await escalate({ card, runId: rid, reason: escReason, ledgerPath: escalationLedgerPath, alertFn, now });
        if (esc && esc.ok && esc.frozen) {
          if (decision.cardId) frozen.add(decision.cardId);
        } else {
          summary.escalationFailures += 1;
          appendLive(ledger, { ts: now(), runId: rid, mode: "enforce", applied: false, event: "escalation-failed", cardId: decision.cardId, reason: (esc && (esc.error || esc.reason)) || "escalate did not protect the card" }, summary);
        }
      } catch (err) {
        summary.escalationFailures += 1;
        appendLive(ledger, { ts: now(), runId: rid, mode: "enforce", applied: false, event: "escalation-failed", cardId: decision.cardId, error: String(err && err.message ? err.message : err) }, summary);
      }
    }

    // On a genuine deadlock, freeze durable writes and send an informational alert.
    // Queue maintenance later auto-archives it. Count escalated only when protected.
    if (decision.outcome === "deadlock") {
      try {
        const esc = await escalate({ card, runId: rid, reason: decision.reason, ledgerPath: escalationLedgerPath, alertFn, now });
        if (esc && esc.ok && esc.frozen) {
          summary.escalated += 1;
          // Keep the in-memory frozen set fresh within the pass: a duplicate id
          // appearing later in `list` must be skipped (not re-adjudicated and not
          // consuming another daily council run).
          if (decision.cardId) frozen.add(decision.cardId);
        } else {
          summary.escalationFailures += 1;
          appendLive(ledger, { ts: now(), runId: rid, mode: "enforce", applied: false, event: "escalation-failed", cardId: decision.cardId, reason: (esc && (esc.error || esc.reason)) || "escalate did not protect the card" }, summary);
        }
      } catch (err) {
        summary.escalationFailures += 1;
        appendLive(ledger, { ts: now(), runId: rid, mode: "enforce", applied: false, event: "escalation-failed", cardId: decision.cardId, error: String(err && err.message ? err.message : err) }, summary);
      }
    }
  }

  return summary;
}

function isChangedCardVerdictError(error) {
  return /cardHash mismatch:\s*the card changed after the verdict was issued/i.test(String(error || ""));
}

// Append one live-ledger record; a ledger write failure must never break the pass.
// When `summary` is provided, ledger-append failures are surfaced in the returned
// summary so the caller can see the audit-trail gap (especially when the dropped
// record was for a card that DID have a durable store write).
function appendLive(ledger, record, summary) {
  try {
    appendJsonl(ledger, record);
  } catch (err) {
    // Best-effort log, but surface the failure: a silently-dropped record means an
    // applied card has no durable audit trail (full disk / permission), which the
    // operator must see rather than discover during reconciliation.
    try { console.error(`[council-live] ledger append failed for ${record && record.cardId}: ${err && err.message ? err.message : err}`); } catch { /* ignore */ }
    if (summary) {
      summary.ledgerAppendFailures = (summary.ledgerAppendFailures || 0) + 1;
      if (record && record.applied) {
        summary.appliedWithoutLedger = (summary.appliedWithoutLedger || 0) + 1;
      }
    }
  }
}
