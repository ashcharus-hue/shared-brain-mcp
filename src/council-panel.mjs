import { getClaudeVote, secondVoiceFn, secondVoiceName } from "./council-engine.mjs";

// 8-voice council panel (operator request 2026-06-16). Each of the two models
// (Claude, Codex) votes through FOUR lenses — its base voice plus a Skeptic, a
// Critic, and a Pragmatist that each ask a DIFFERENT question — so the panel probes
// distinct ways a card could be bad rather than casting one vote four times. Each
// model's four lens-votes are aggregated into ONE fail-closed position, and those
// two positions feed the existing decideConsensus unchanged: a write still requires
// both MODELS to confidently agree, which is the cross-model independence the
// same-model lenses cannot replace. collectPanelVotes returns the same shape as
// council-engine.collectVotes, so it is a drop-in for the council pass; everything
// downstream (consensus, verdict, gate, apply) is untouched.

// Distinct questions per lens. The base lens is the plain keep/drop judgment; each
// hat is a VETO for the one failure mode it probes — a hat can only DOWNGRADE a
// promote, never manufacture one.
export const COUNCIL_LENSES = [
  { key: "base", lens: null },
  { key: "skeptic", lens: { name: "Skeptic", question: "Is the claim actually TRUE, and is the evidence shown real and sufficient to support it?" } },
  { key: "critic", lens: { name: "Critic", question: "What is the DOWNSIDE if a wrong or stale version of this is filed into durable memory — how costly is being wrong here?" } },
  { key: "pragmatist", lens: { name: "Pragmatist", question: "Is this DURABLE and genuinely USEFUL to keep — will it be relied on later, or is it ephemeral, trivial, or redundant?" } }
];

const CONFIDENCE_RANK = { high: 3, medium: 2, low: 1 };

// The least-confident of a set of confidences (an aggregated promote is only as
// strong as its weakest supporting lens). Fail-SAFE: if NO valid confidence is
// present, default to the WEAKEST ("low") — never "high" — so an unknown-confidence
// aggregate can never read as a strong promote (defense in depth; votes are
// normalized upstream, but this aggregator must not assume that).
function minConfidence(values) {
  let min = null;
  for (const v of values) {
    if (!CONFIDENCE_RANK[v]) continue;
    if (min === null || CONFIDENCE_RANK[v] < CONFIDENCE_RANK[min]) min = v;
  }
  return min || "low";
}

// Aggregate one model's lens votes (an array of { key, result }, result being a
// council-engine voteResult) into a single normalized vote plus the lens detail.
// FAIL-CLOSED:
//   - the BASE lens is required; without a base vote the model has no position
//     (ok:false) and decideConsensus then holds.
//   - a base PROMOTE is downgraded to HOLD if ANY responding hat does not also vote
//     promote (a perspective objected); only when the base AND every responding hat
//     vote promote does the model promote, at the MIN confidence across them.
//   - a base REJECT or HOLD leads as-is; the hats cannot rescue it into a promote.
//   - hats that failed to vote (no-vote) are SKIPPED, not treated as objections, so
//     a transient CLI hiccup on a hat never blocks the pass — the required
//     cross-model agreement still gates any write.
export function aggregateModel(agent, lensResults) {
  const byKey = new Map();
  for (const lr of Array.isArray(lensResults) ? lensResults : []) {
    if (lr && typeof lr.key === "string") byKey.set(lr.key, lr.result);
  }

  const lensSummary = COUNCIL_LENSES.map((l) => {
    const r = byKey.get(l.key);
    const ok = Boolean(r && r.ok && r.vote);
    return {
      key: l.key,
      ok,
      decision: ok ? r.vote.decision : null,
      confidence: ok ? r.vote.confidence : null,
      // Store only a stable category. Raw runner stderr can contain sensitive
      // local details and belongs outside durable council evidence.
      error: ok ? null : lensErrorCode(r)
    };
  });

  const base = byKey.get("base");
  const baseVote = base && base.ok && base.vote ? base.vote : null;
  if (!baseVote) {
    return { agent, ok: false, vote: null, error: "base lens produced no vote", lenses: lensSummary, degraded: true };
  }

  const hats = COUNCIL_LENSES
    .filter((l) => l.key !== "base")
    .map((l) => byKey.get(l.key))
    .filter((r) => r && r.ok && r.vote)
    .map((r) => r.vote);

  // `degraded` reflects panel COMPLETENESS independently of the decision, so the
  // ledger is accurate even when a hat objected AND another hat failed.
  const expectedHats = COUNCIL_LENSES.length - 1; // the three lenses besides base
  const degraded = hats.length < expectedHats;
  const baseReasoning = typeof baseVote.reasoning === "string" ? baseVote.reasoning : "";

  // Base reject/hold lead; the hats cannot upgrade them into a promote.
  if (baseVote.decision !== "promote") {
    return { agent, ok: true, vote: { decision: baseVote.decision, confidence: baseVote.confidence, reasoning: baseReasoning }, lenses: lensSummary, degraded };
  }

  // Base promote: responding hats vote as a JURY (2026-07-27 rework; before this,
  // ANY objecting hat vetoed and 243/301 live council runs deferred — 81%, with
  // single cards re-held up to 33 passes). Checked BEFORE completeness so a found
  // objection is never discarded.
  //   - a REJECT hat stays a hard veto: it probed a failure mode and FOUND it
  //     (not-true / costly-if-wrong / not-durable) -> hold, operator-visible.
  //   - HOLD hats are uncertainty, not findings: a strict majority of responding
  //     promote hats outvotes them (LLM-jury majority pattern), but the dissent
  //     caps the promote at MEDIUM confidence so an overruled objection can never
  //     read as a strong promote. A tie or hold-majority still holds.
  const rejecting = hats.filter((v) => v.decision === "reject");
  if (rejecting.length > 0) {
    const objecting = hats.filter((v) => v.decision !== "promote");
    return {
      agent, ok: true,
      vote: { decision: "hold", confidence: "low", reasoning: `base voted promote but a lens found a downside (${objecting.map((v) => v.decision).join(", ")})` },
      lenses: lensSummary, degraded
    };
  }
  const holding = hats.filter((v) => v.decision === "hold");
  const promoting = hats.filter((v) => v.decision === "promote");
  if (holding.length > 0 && promoting.length <= holding.length) {
    return {
      agent, ok: true,
      vote: { decision: "hold", confidence: "low", reasoning: `base voted promote but uncertain lenses outweigh it (${holding.length} hold vs ${promoting.length} promote)` },
      lenses: lensSummary, degraded
    };
  }
  if (holding.length > 0) {
    const capped = minConfidence([baseVote.confidence, ...promoting.map((v) => v.confidence), "medium"]);
    return {
      agent, ok: true,
      vote: { decision: "promote", confidence: capped, reasoning: `majority promote (${promoting.length + 1}/${hats.length + 1} voices); overruled ${holding.length} uncertain hold vote(s)` },
      lenses: lensSummary, degraded
    };
  }

  // No objection, but a lens did not vote (CLI error/timeout): the panel is
  // INCOMPLETE. Return NO POSITION rather than a hold vote — a missing vote makes
  // the council HOLD and re-vote next pass, whereas a hold vote against the other
  // model's promote would DEADLOCK -> freeze -> park the card for the operator. So a
  // transient failure only DELAYS a promote; it never weakens it to the base voice
  // and never freezes the card.
  if (degraded) {
    return { agent, ok: false, vote: null, error: `incomplete panel: only ${hats.length}/${expectedHats} lenses responded`, lenses: lensSummary, degraded: true };
  }

  // Base + all three hats promote: the model promotes, at the weakest confidence.
  return {
    agent, ok: true,
    vote: { decision: "promote", confidence: minConfidence([baseVote.confidence, ...hats.map((v) => v.confidence)]), reasoning: baseReasoning },
    lenses: lensSummary, degraded: false
  };
}

function lensErrorCode(result) {
  const message = String(result?.error || "");
  if (!message) return "no-vote";
  if (/timeout/i.test(message)) return "timeout";
  if (/output-overflow/i.test(message)) return "output-overflow";
  if (/no valid vote/i.test(message)) return "invalid-output";
  if (/exit\s+\d+/i.test(message)) return "runner-exit";
  if (/runner threw|engine error/i.test(message)) return "runner-error";
  return "no-vote";
}

// Run one model's full panel (base + three lenses) concurrently, then aggregate.
async function runModelPanel(agent, getVote, card, opts) {
  const results = await Promise.all(COUNCIL_LENSES.map((l) =>
    getVote(card, { ...opts, lens: l.lens }).then((result) => ({ key: l.key, result }))
  ));
  return aggregateModel(agent, results);
}

// collectPanelVotes(card, opts) -> { claude, codex }, each an aggregated voteResult
// ({ agent, ok, vote, lenses }) in the same shape council-engine.collectVotes
// returns, so it is a drop-in replacement for the council pass. Eight votes run
// concurrently (the daily run cap bounds how many cards are adjudicated, not the
// per-card voice count). Tests inject opts.claudeRunner / opts.codexRunner exactly
// as for collectVotes.
export async function collectPanelVotes(card, opts = {}) {
  const claudeOpts = { ...opts, runner: opts.claudeRunner };
  const secondOpts = { ...opts, runner: opts.secondRunner || opts.codexRunner };
  // Same second-voice swap as council-engine.collectVotes: the slot runtime is
  // configurable, the aggregated result carries the real agent label.
  const secondFn = secondVoiceFn(opts);
  const secondAgent = secondVoiceName(opts);
  const [claude, codex] = await Promise.all([
    runModelPanel("claude", getClaudeVote, card, claudeOpts),
    runModelPanel(secondAgent, secondFn, card, secondOpts)
  ]);
  return { claude, codex, second: codex };
}
