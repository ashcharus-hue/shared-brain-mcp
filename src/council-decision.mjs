import { decideConsensus } from "./council-consensus.mjs";
import { buildCouncilVerdict, validateCouncilVerdict } from "./council-verdict.mjs";

// Verdict production (Phase 1 unit 1.4 — see docs/phase1-build-plan.md). Maps a
// council CONSENSUS (unit 1.1, from the two agent votes of unit 1.2) onto a
// concrete ACTION for one promotion-queue card, and — for an actionable outcome
// — builds the validated council-verdict artifact (Phase 0) the decision gate
// requires before any guarded durable write:
//
//   promote  -> verdict(action="promote")  : authorize promoting the card
//   reject   -> verdict(action="archive")  : authorize a REVERSIBLE archive
//   hold     -> defer                      : no write, re-adjudicate later
//   deadlock -> escalate                   : no write, operator escalation (1.6)
//
// FAIL-CLOSED: the only objects that carry a verdict are promote/archive, and
// the verdict is built AND re-validated in enforcement mode bound to the exact
// card (action, id, content hash). If anything is off — an un-adjudicatable card
// (no id / no text), a missing runId, or a verdict that fails validation — the
// decision degrades to DEFER with no verdict, so no write can occur.
//
// REJECT-CONFIDENCE POLICY (settles the doctrine question Codex raised): an
// archive is reversible but still an autonomous write, so it gets the SAME
// confidence bar as a promote. The consensus core already blocks a low-confidence
// promote (it becomes hold); here we apply the mirror rule to reject — a
// unanimous reject with EITHER side low-confidence does NOT archive, it DEFERS.
// So both actionable writes require confident agreement; uncertainty waits.

const ACTION_BY_OUTCOME = {
  promote: "promote",
  reject: "archive",
  hold: "defer",
  deadlock: "escalate"
};

function safeString(value, max = 2000) {
  if (typeof value !== "string") return "";
  return value.length > max ? value.slice(0, max) : value;
}

// A card can only be adjudicated into a bound verdict if it has a non-empty id
// and non-empty text to hash. (The card text is its raw `section`.)
function cardBinding(card) {
  if (!card || typeof card !== "object") return null;
  let id;
  let text;
  try {
    id = card.id;
    text = card.section;
  } catch {
    return null;
  }
  if (typeof id !== "string" || !id.trim()) return null;
  if (typeof text !== "string" || !text.trim()) return null;
  return { id: id.trim(), text };
}

// Defensively read the card's id once: a hostile/stateful getter that throws
// yields null rather than propagating (the card object is untrusted).
function safeCardId(card) {
  try {
    const id = card == null ? undefined : card.id;
    return typeof id === "string" && id.trim() ? id.trim() : null;
  } catch {
    return null;
  }
}

// Null-safe: a normalized vote is null when that side was unreadable (the
// consensus core then holds), so never dereference it blindly. The raw vote is
// untrusted, so its reasoning is read inside a guard too.
function positionsFrom(normalized, rawClaude, rawCodex, secondAgent = "codex") {
  const reasonOf = (raw) => {
    try {
      return safeString(raw && raw.reasoning);
    } catch {
      return "";
    }
  };
  const one = (norm, raw, agent) => ({
    agent,
    decision: norm && typeof norm.decision === "string" ? norm.decision : null,
    confidence: norm && typeof norm.confidence === "string" ? norm.confidence : null,
    reasoning: reasonOf(raw)
  });
  // The second slot's runtime is swappable (Codex by default, Antigravity while
  // Codex is unavailable), so its label is passed in rather than assumed. A
  // recorded position that named the wrong agent would put a false claim about
  // who voted into a sealed verdict.
  const second = String(secondAgent || "").trim().toLowerCase() || "codex";
  return [
    one(normalized && normalized.claude, rawClaude, "claude"),
    one(normalized && normalized.codex, rawCodex, second)
  ];
}

function defer(outcome, reason, extra = {}) {
  return { action: "defer", apply: false, escalate: false, outcome, verdict: null, reason, ...extra };
}

// produceCouncilDecision({ card, runId, claudeVote, codexVote, verdictId? })
// -> { action, apply, escalate, outcome, verdict, reason, cardId, positions }
//   - action: "promote" | "archive" | "defer" | "escalate"
//   - apply:  true only when a valid verdict was produced (promote/archive)
//   - escalate: true only for a deadlock (operator escalation in unit 1.6)
//   - verdict: the validated artifact when apply is true, else null
export function produceCouncilDecision(input = {}) {
  // Absolute backstop: produceCouncilDecision NEVER throws. The card and votes
  // are untrusted (possibly in-process objects with throwing/stateful getters);
  // any unexpected throw anywhere degrades to a fail-closed DEFER with no verdict.
  try {
    return produceDecisionInner(input);
  } catch (err) {
    return defer("hold", `decision error: ${err && err.message ? err.message : err}`, { cardId: null, positions: [] });
  }
}

function produceDecisionInner({ card, runId, claudeVote, codexVote, verdictId, secondAgent } = {}) {
  const consensus = decideConsensus(claudeVote, codexVote); // itself fail-closed
  const outcome = consensus.outcome;
  const normalized = consensus.votes;

  // Read the untrusted card ONCE: cardBinding requires a non-empty id AND text
  // (and reads both inside its own try/catch). cardId is informational and falls
  // back to a single defensive id read when there is no full binding.
  const binding = cardBinding(card);
  const cardId = binding ? binding.id : safeCardId(card);
  const positions = positionsFrom(normalized, claudeVote, codexVote, secondAgent);

  // Non-actionable outcomes: never emit a verdict.
  if (outcome === "deadlock") {
    return { action: "escalate", apply: false, escalate: true, outcome, verdict: null, reason: consensus.reason, cardId, positions };
  }
  if (outcome === "hold") {
    return defer(outcome, consensus.reason, { cardId, positions });
  }

  // promote | reject -> actionable, but only if it can be bound to a real card.
  if (!binding) {
    return defer(outcome, "card is not adjudicatable (missing id or text); cannot bind a verdict", { cardId, positions });
  }
  if (typeof runId !== "string" || !runId.trim()) {
    return defer(outcome, "missing runId; cannot build a bound verdict", { cardId: binding.id, positions });
  }

  // Reject-confidence policy: a unanimous reject only archives when BOTH sides
  // are confident; otherwise defer (mirror of the promote confidence bar).
  if (outcome === "reject" && (normalized.claude.confidence === "low" || normalized.codex.confidence === "low")) {
    return defer(outcome, "unanimous reject but low confidence; not archiving (conservative)", { cardId: binding.id, positions });
  }

  const action = ACTION_BY_OUTCOME[outcome]; // "promote" or "archive"
  const vId = (typeof verdictId === "string" && verdictId.trim()) ? verdictId.trim() : `V-${runId.trim()}-${binding.id}`;

  let verdict;
  try {
    verdict = buildCouncilVerdict({
      verdictId: vId,
      runId: runId.trim(),
      action,
      exactIds: [binding.id],
      cardText: binding.text,
      consensus: true,
      dissent: null,
      positions
    });
  } catch (err) {
    return defer(outcome, `verdict build failed: ${err && err.message ? err.message : err}`, { cardId: binding.id, positions });
  }

  // Re-validate in ENFORCEMENT mode bound to the exact call — if the artifact we
  // just built does not pass the gate's own check, never emit it.
  const check = validateCouncilVerdict(verdict, { expectedAction: action, expectedId: binding.id, cardText: binding.text, enforcement: true });
  if (!check.ok) {
    return defer(outcome, `produced verdict failed validation: ${check.reason}`, { cardId: binding.id, positions });
  }

  return { action, apply: true, escalate: false, outcome, verdict, reason: consensus.reason, cardId: binding.id, positions };
}
