import { config } from "./core.mjs";
import { sealReviewerVerdict, verifyProposalAuthority } from "./approval-authority.mjs";
import { buildCouncilVerdict, hashCard, validateCouncilVerdict } from "./council-verdict.mjs";
import { scanPromptInjection, scanSensitive } from "./safety.mjs";
import { recurrenceForCard, recurrenceThreshold } from "./recurrence.mjs";

const HIGH_CONFIDENCE = new Set(["high", "approved", "verified", "trusted"]);

export function fastLaneMode() {
  const mode = String(config.policy?.fastLaneMode || "off").trim().toLowerCase();
  return ["shadow", "enforce"].includes(mode) ? mode : "off";
}

function highConfidence(value) {
  const text = String(value || "").trim().toLowerCase();
  if (HIGH_CONFIDENCE.has(text)) return true;
  const number = Number(text);
  return Number.isFinite(number) && number >= 0.8;
}

function allowedDestination(destination) {
  const allowed = Array.isArray(config.policy?.fastLaneDestinations) ? config.policy.fastLaneDestinations : [];
  const target = String(destination || "").trim().toLowerCase();
  return allowed.some((value) => String(value).trim().toLowerCase() === target);
}

// Choose a single reviewer who is NOT the card's author (2026-07-28). The
// reviewer used to be a fixed config value, so a Codex-authored card was
// reviewed by Codex — self-review, the exact failure mode the LLM-judge
// literature measures: a judge is markedly more likely to pass its own output
// (arxiv 2604.06996, 2410.21819). Cross-model review is the property the
// one-reviewer lane rests on, so when no independent reviewer is available this
// returns null and the card falls back to the full council rather than
// self-approving.
export function pickFastLaneReviewer(authorId) {
  const author = String(authorId || "").trim().toLowerCase();
  const preferred = String(config.policy?.fastLaneReviewer || "").trim().toLowerCase();
  const allowlist = Array.isArray(config.policy?.fastLaneReviewers)
    ? config.policy.fastLaneReviewers.map((value) => String(value).trim().toLowerCase()).filter(Boolean)
    : [];
  for (const candidate of [preferred, ...allowlist]) {
    if (candidate && candidate !== author) return candidate;
  }
  return null;
}

export function classifyFastLaneCard(card, options = {}) {
  if (!card || typeof card !== "object") return { eligible: false, reason: "card missing" };
  if (!allowedDestination(card.destination)) return { eligible: false, reason: "destination is not in the reversible fast-lane allowlist" };
  if (!highConfidence(card.confidence)) return { eligible: false, reason: "confidence is below the fast-lane threshold" };
  const evidence = String(card.evidence || "").trim();
  const maxEvidenceChars = Number(config.policy?.fastLaneMaxEvidenceChars) || 3000;
  if (!evidence || evidence.length > maxEvidenceChars) return { eligible: false, reason: "evidence is empty or too large" };
  if (scanSensitive(card.section, { includePii: true }).length) return { eligible: false, reason: "sensitive content detected" };
  if (scanPromptInjection(card.section).length) return { eligible: false, reason: "prompt-injection signals detected" };

  const authority = verifyProposalAuthority(card.section, options);
  if (!authority.ok) return { eligible: false, reason: authority.reason, authority: authority.authority || null };
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const maxAgeHours = Number(config.policy?.fastLaneMaxAgeHours) || 72;
  const ageMs = nowMs - authority.issuedMs;
  if (ageMs < -5 * 60 * 1000) return { eligible: false, reason: "authority timestamp is in the future", authority: authority.authority };
  if (ageMs > maxAgeHours * 60 * 60 * 1000) {
    // Stale by the clock, but a claim independently filed on several different
    // days is durable by observation (2026-07-28 recurrence signal). Authority
    // is still mandatory above, so this relaxes freshness only.
    const recurrence = recurrenceForCard(card, options.recurrenceIndex);
    const threshold = recurrenceThreshold();
    if (recurrence < threshold) {
      return { eligible: false, reason: "card is stale for the fast lane", authority: authority.authority, recurrence };
    }
    return {
      eligible: true,
      reason: `signed trusted author plus recurrence on ${recurrence} distinct days`,
      authority: authority.authority,
      ageMs,
      recurrence
    };
  }
  return { eligible: true, reason: "signed trusted author plus deterministic low-risk policy", authority: authority.authority, ageMs };
}

export function produceSingleReviewerDecision({ card, runId, reviewerResult, classification }) {
  const reviewer = String(reviewerResult?.agent || config.policy?.fastLaneReviewer || "").trim().toLowerCase();
  const vote = reviewerResult?.vote;
  if (!classification?.eligible || reviewerResult?.ok !== true || !vote) return null;
  if (vote.decision !== "promote" || vote.confidence !== "high") return null;
  if (!String(runId || "").trim() || !String(card?.id || "").trim() || !String(card?.section || "").trim()) return null;
  const position = { agent: reviewer, decision: "promote", confidence: "high", reasoning: String(vote.reasoning || "").slice(0, 2000) };
  const fields = {
    runId: runId.trim(), action: "promote", exactId: card.id.trim(), cardHash: hashCard(card.section),
    reviewer, decision: "promote", confidence: "high"
  };
  const reviewSeal = sealReviewerVerdict(fields);
  const verdict = buildCouncilVerdict({
    verdictId: `V-${runId.trim()}-${card.id.trim()}-single`,
    runId: runId.trim(),
    action: "promote",
    exactIds: [card.id.trim()],
    affectedStores: [card.destination],
    cardText: card.section,
    consensus: true,
    positions: [position],
    approvalMode: "single-reviewer-low-risk",
    reviewer,
    reviewSeal
  });
  const check = validateCouncilVerdict(verdict, { expectedAction: "promote", expectedId: card.id.trim(), cardText: card.section, enforcement: true });
  if (!check.ok) return null;
  return { action: "promote", apply: true, escalate: false, outcome: "promote", verdict, reason: classification.reason, cardId: card.id.trim(), positions: [position] };
}
