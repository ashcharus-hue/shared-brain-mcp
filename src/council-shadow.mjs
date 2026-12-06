import path from "node:path";
import { config, nowIso } from "./core.mjs";
import { appendJsonl } from "./evidence-ledger.mjs";
import { collectVotes as realCollectVotes } from "./council-engine.mjs";
import { produceCouncilDecision } from "./council-decision.mjs";
import { consumeCouncilRun } from "./council-run-cap.mjs";
import { escalateDeadlock } from "./council-escalation.mjs";

// Shadow-mode council wiring (Phase 1 unit 1.5 — see docs/phase1-build-plan.md).
// Runs the real two-agent council on pending promotion-queue cards INSIDE the
// daily dream pass, but only OBSERVES: for each card it collects the two votes
// (unit 1.2), produces the decision + would-be verdict (unit 1.4), and APPENDS a
// record to a shadow ledger. It applies NOTHING — no durable write ever happens
// here (produceCouncilDecision only builds a verdict; this module never executes
// it). The point is to accumulate a ledger that proves the two agents genuinely
// disagree sometimes before unit 1.7 flips gate enforcement on.
//
// SAFETY:
//   - default OFF: councilShadowEnabled() is false unless config.policy
//     .councilShadowMode === true, so wiring it into the dream pass changes
//     nothing until the operator deliberately turns it on.
//   - bounded: every adjudication consumes one daily council run (unit 1.3 cap);
//     when the cap is exhausted (or unaccountable) the pass stops.
//   - resilient: a vote/decision failure on one card is logged and skipped; it
//     never throws out of the pass.
// Everything (collectVotes / ledgerPath / cap state / clock) is injectable so
// `npm test` never calls a real CLI or touches the real config/data/clock.

function defaultLedgerPath() {
  return path.join(config.paths.root, "data", "council-shadow.jsonl");
}

export function councilShadowLedgerPath(opts = {}) {
  return (opts && opts.ledgerPath) || defaultLedgerPath();
}

export function councilShadowEnabled() {
  try {
    return Boolean(config.policy && config.policy.councilShadowMode === true);
  } catch {
    return false;
  }
}

function emptySummary(ledger) {
  return {
    considered: 0,
    ran: 0,
    bothVoted: 0,
    disagreements: 0,
    wouldApply: 0,
    applied: 0, // ALWAYS 0 — shadow mode never applies anything
    escalated: 0,
    escalationFailures: 0,
    errors: 0,
    capStopped: false,
    byOutcome: { promote: 0, reject: 0, hold: 0, deadlock: 0 },
    byAction: { promote: 0, archive: 0, defer: 0, escalate: 0 },
    ledger
  };
}

function safeCardId(card) {
  try {
    const id = card == null ? undefined : card.id;
    return typeof id === "string" && id.trim() ? id.trim() : null;
  } catch {
    return null;
  }
}

// runCouncilShadowPass({ cards, runId, collectVotes?, voteOpts?, ledgerPath?,
//   capOpts?, limit?, maxCards?, now? }) -> summary. Observes only; appends one
// ledger record per adjudicated card (and per error). Returns the tallies the
// dream-run record and the weekly digest read.
export async function runCouncilShadowPass(options = {}) {
  const {
    cards,
    runId,
    collectVotes = realCollectVotes,
    voteOpts = {},
    ledgerPath,
    capOpts = {},
    limit,
    maxCards,
    now = nowIso,
    escalate = escalateDeadlock,
    escalationLedgerPath,
    alertFn
  } = options;

  const ledger = ledgerPath || defaultLedgerPath();
  const summary = emptySummary(ledger);
  if (!Array.isArray(cards) || cards.length === 0) return summary;

  const rid = (typeof runId === "string" && runId.trim()) ? runId.trim() : `shadow-${now()}`;
  const cap = { ...capOpts };
  if (Number.isInteger(limit)) cap.limit = limit;

  const list = Number.isInteger(maxCards) && maxCards >= 0 ? cards.slice(0, maxCards) : cards;

  for (const card of list) {
    summary.considered += 1;

    // Each adjudication is one council run — consume the daily cap BEFORE running.
    const claim = consumeCouncilRun(cap);
    if (!claim.ok) {
      summary.capStopped = true;
      appendShadow(ledger, { ts: now(), runId: rid, mode: "shadow", applied: false, event: "cap-stop", reason: claim.reason, cardId: safeCardId(card) });
      break;
    }
    summary.ran += 1;

    let votes;
    let decision;
    try {
      votes = await collectVotes(card, voteOpts);
      decision = produceCouncilDecision({
        card,
        runId: rid,
        claudeVote: votes && votes.claude && votes.claude.vote,
        codexVote: votes && votes.codex && votes.codex.vote,
        secondAgent: votes && votes.codex && votes.codex.agent
      });
    } catch (err) {
      summary.errors += 1;
      appendShadow(ledger, { ts: now(), runId: rid, mode: "shadow", applied: false, event: "error", cardId: safeCardId(card), error: String(err && err.message ? err.message : err) });
      continue;
    }

    const claudeOk = Boolean(votes && votes.claude && votes.claude.ok);
    const codexOk = Boolean(votes && votes.codex && votes.codex.ok);
    const claudeDecision = votes && votes.claude && votes.claude.vote && typeof votes.claude.vote.decision === "string" ? votes.claude.vote.decision : null;
    const codexDecision = votes && votes.codex && votes.codex.vote && typeof votes.codex.vote.decision === "string" ? votes.codex.vote.decision : null;
    const bothVoted = Boolean(claudeDecision && codexDecision);
    const disagree = bothVoted && claudeDecision !== codexDecision;

    if (bothVoted) summary.bothVoted += 1;
    if (disagree) summary.disagreements += 1;
    if (decision.apply) summary.wouldApply += 1;
    if (Object.prototype.hasOwnProperty.call(summary.byOutcome, decision.outcome)) summary.byOutcome[decision.outcome] += 1;
    if (Object.prototype.hasOwnProperty.call(summary.byAction, decision.action)) summary.byAction[decision.action] += 1;

    appendShadow(ledger, {
      ts: now(),
      runId: rid,
      mode: "shadow",
      applied: false, // never applied in shadow mode
      cardId: decision.cardId,
      outcome: decision.outcome,
      action: decision.action,
      wouldApply: decision.apply,
      escalate: decision.escalate,
      reason: decision.reason,
      verdictId: decision.verdict ? decision.verdict.verdictId : null,
      cardHash: decision.verdict ? decision.verdict.cardHash : null,
      claudeOk,
      codexOk,
      bothVoted,
      disagree,
      positions: decision.positions
    });

    // On a genuine deadlock, freeze the card from age-based auto-archive and
    // alert the operator. Count it as escalated ONLY when the freeze actually
    // took (ok && frozen); a failure is logged so a contested card that did NOT
    // get protected is visible, not silently counted as handled.
    if (decision.outcome === "deadlock") {
      try {
        const esc = await escalate({ card, runId: rid, reason: decision.reason, ledgerPath: escalationLedgerPath, alertFn, now });
        if (esc && esc.ok && esc.frozen) {
          summary.escalated += 1;
        } else {
          summary.escalationFailures += 1;
          appendShadow(ledger, { ts: now(), runId: rid, mode: "shadow", applied: false, event: "escalation-failed", cardId: decision.cardId, reason: (esc && (esc.error || esc.reason)) || "escalate did not protect the card" });
        }
      } catch (err) {
        summary.escalationFailures += 1;
        appendShadow(ledger, { ts: now(), runId: rid, mode: "shadow", applied: false, event: "escalation-failed", cardId: decision.cardId, error: String(err && err.message ? err.message : err) });
      }
    }
  }

  return summary;
}

// Append one shadow-ledger record; a ledger write failure must never break the
// pass (the pass is observe-only).
function appendShadow(ledger, record) {
  try {
    appendJsonl(ledger, record);
  } catch {
    /* best-effort observation log */
  }
}
