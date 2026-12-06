// Council consensus core (Phase 1 unit 1.1 — see docs/phase1-build-plan.md).
// Pure decision logic: given two INDEPENDENT agent votes (Claude + Codex),
// decide the council outcome. Fail-closed by design — the only outcome that
// authorizes a durable write is PROMOTE, and it requires unanimous, confident
// agreement. Anything uncertain holds; a contested promote deadlocks (escalates).
//
// NOTE on independence: this function cannot tell whether the two votes were
// produced by genuinely separate agents. The caller (the council engine) is
// responsible for sourcing one vote from Claude and one from Codex.

const DECISIONS = new Set(["promote", "reject", "hold"]);
const CONFIDENCES = new Set(["high", "medium", "low"]);

// Returns { decision, confidence } or null. A valid DECISION string is required
// (it is the load-bearing signal). Confidence is advisory: an invalid/missing
// confidence conservatively defaults to "low" (so a promote with unknown
// confidence will not auto-apply) WITHOUT discarding the decision — so a
// malformed-confidence dissent still drives the contested-promote deadlock
// rather than being silently dropped. Each field is read exactly once.
export function normalizeVote(vote) {
  if (!vote || typeof vote !== "object" || Array.isArray(vote)) return null;
  let rawDecision;
  try {
    rawDecision = vote.decision;
  } catch {
    return null; // cannot even read a decision -> unusable
  }
  if (typeof rawDecision !== "string") return null;
  const decision = rawDecision.toLowerCase().trim();
  if (!DECISIONS.has(decision)) return null;
  // Read confidence in its OWN guard: any failure (a throwing getter, or a
  // non-string / out-of-set value) defaults to "low" WITHOUT discarding the
  // already-validated decision, so a dissent with a misbehaving confidence still
  // drives the contested-promote deadlock rather than being dropped.
  let confidence = "low";
  try {
    const rawConfidence = vote.confidence;
    if (typeof rawConfidence === "string") {
      const c = rawConfidence.toLowerCase().trim();
      if (CONFIDENCES.has(c)) confidence = c;
    }
  } catch {
    confidence = "low";
  }
  return { decision, confidence };
}

// Any throw (e.g. a hostile getter) degrades to an unusable vote -> null -> hold.
function safeNormalize(vote) {
  try {
    return normalizeVote(vote);
  } catch {
    return null;
  }
}

// outcome: "promote" | "reject" | "hold" | "deadlock"
// - promote : both agents promote, neither low-confidence -> authorizes a verdict
// - reject  : both agents reject -> archive the card (reversible)
// - hold    : uncertain / not both-promote / low-confidence promote / unreadable -> defer
// - deadlock: a promote is contested (one side promotes, the other has a readable
//             dissenting decision) -> escalate to operator, hold safe
export function decideConsensus(claudeVoteRaw, codexVoteRaw) {
  const claude = safeNormalize(claudeVoteRaw);
  const codex = safeNormalize(codexVoteRaw);
  const votes = { claude, codex };

  if (!claude || !codex) {
    return { outcome: "hold", reason: "a vote was unreadable (no valid decision); cannot decide", votes };
  }

  const both = (decision) => claude.decision === decision && codex.decision === decision;
  const anyPromote = claude.decision === "promote" || codex.decision === "promote";

  if (both("promote")) {
    if (claude.confidence === "low" || codex.confidence === "low") {
      return { outcome: "hold", reason: "both promote but with low confidence; not auto-promoting", votes };
    }
    return { outcome: "promote", reason: "both agents agree: promote (sufficient confidence)", votes };
  }
  if (both("reject")) {
    return { outcome: "reject", reason: "both agents agree: reject", votes };
  }
  if (anyPromote) {
    // One side promotes, the other casts a readable dissenting decision: the
    // write is contested -> deadlock (operator escalation), hold safe.
    return { outcome: "deadlock", reason: `contested promote (claude=${claude.decision}, codex=${codex.decision})`, votes };
  }
  // Neither agent wants to promote (reject-vs-hold, or any non-unanimous non-promote): hold safely.
  return { outcome: "hold", reason: `no promote and not a clear reject (claude=${claude.decision}, codex=${codex.decision}); holding`, votes };
}
