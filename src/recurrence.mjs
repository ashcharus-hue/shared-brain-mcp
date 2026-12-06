import fs from "node:fs";
import { config } from "./core.mjs";

// Recurrence signal (2026-07-28, from the RaMem/consolidation research): a claim
// filed independently on several different days is durable by observation, not
// by opinion. It is a DETERMINISTIC, countable signal — the opposite of asking
// two models the subjective question "is this worth keeping?", which is what
// deadlocks the council.
//
// Scope is deliberately narrow: recurrence substitutes for FRESHNESS in the
// low-risk fast lane, never for author authority. An unsigned card is still
// refused however often it recurs, so text pasted into the queue can never earn
// a promote by repetition.
//
// Counted in DISTINCT DAYS, not raw card count, so a producer that files the
// same finding five times in one run scores 1, not 5.

const STOPWORDS = new Set(["the", "a", "an", "and", "or", "of", "for", "to", "in", "on", "is", "are", "it", "this", "that", "run"]);

export function claimSignature(title) {
  const words = String(title || "")
    // A parsed card exposes its title WITH the id prefix ("KPQ-... - Real
    // title") while the queue heading parse yields the bare title. Strip the
    // prefix here so both callers produce the same signature — otherwise the
    // index and the per-card lookup silently never match.
    .replace(/^[A-Za-z]{2,10}-[A-Za-z0-9.:-]+\s+-\s+/, "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter((word) => word && !STOPWORDS.has(word));
  return words.slice(0, 8).join(" ");
}

function cardDay(cardId) {
  const match = String(cardId || "").match(/(\d{8})/);
  return match ? match[1] : String(cardId || "").slice(0, 14);
}

// Map of claim signature -> number of distinct days it was filed on, built from
// every card in the queue (any status: a claim that recurred and was archived
// still recurred).
export function recurrenceIndex(options = {}) {
  const index = new Map();
  let text = "";
  try {
    text = options.queueText ?? fs.readFileSync(options.queuePath || config.paths.promotionQueue, "utf8");
  } catch {
    return index;
  }
  const days = new Map();
  for (const section of text.split(/^###\s+/m).slice(1)) {
    const heading = section.split(/\r?\n/, 1)[0] || "";
    const match = heading.match(/^(\S+)\s+-\s+(.+)$/);
    if (!match) continue;
    const signature = claimSignature(match[2]);
    if (!signature) continue;
    if (!days.has(signature)) days.set(signature, new Set());
    days.get(signature).add(cardDay(match[1]));
  }
  for (const [signature, daySet] of days) index.set(signature, daySet.size);
  return index;
}

export function recurrenceThreshold() {
  const value = Number(config.policy?.fastLaneRecurrenceDays);
  return Number.isFinite(value) && value >= 2 ? Math.floor(value) : 3;
}

// Distinct-day count for one card's claim.
export function recurrenceForCard(card, index) {
  if (!card || !index || typeof index.get !== "function") return 0;
  const title = String(card.title || "").trim();
  return Number(index.get(claimSignature(title)) || 0);
}
