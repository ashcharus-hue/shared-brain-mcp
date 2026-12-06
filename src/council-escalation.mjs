import fs from "node:fs";
import path from "node:path";
import { config, nowIso } from "./core.mjs";
import { appendJsonl } from "./evidence-ledger.mjs";
import { sendTelegram } from "./telegram-notify.mjs";

// Council deadlock escalation + clock-frozen hold. A contested promotion is
// frozen from durable writes, reported over Telegram, then closed by the queue's
// reversible age-based archive. No operator decision is required.
//
// SAFETY ORDER: the freeze is recorded BEFORE the alert is attempted, so a card
// is protected even if Telegram is down or unconfigured (sendTelegram simply
// no-ops when unconfigured). Escalation is IDEMPOTENT — an already-frozen card is
// not re-frozen; the alert is only retried if it never went through. Lifting the
// freeze (when the operator finally decides) is a separate "lifted" event, the
// seam the future Telegram-reply unit / front door uses.
//
// The ledger is the source of truth; the current frozen set is derived by
// replaying it (latest event per card wins). A corrupt line is skipped, not
// fatal. Everything (ledgerPath / alertFn / clock) is injectable so tests never
// send a real Telegram message or touch real data.

function defaultLedgerPath() {
  return path.join(config.paths.root, "data", "council-escalations.jsonl");
}

export function councilEscalationLedgerPath(opts = {}) {
  return (opts && opts.ledgerPath) || defaultLedgerPath();
}

function strOrNull(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function truncate(text, max) {
  const s = String(text);
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

// Defensive id read — the card may be an untrusted in-process object.
function cardIdOf(card) {
  try {
    const id = card == null ? undefined : card.id;
    return typeof id === "string" && id.trim() ? id.trim() : null;
  } catch {
    return null;
  }
}

// Tolerant line-by-line reader: a missing file -> no events; a corrupt line is
// skipped (never lets one bad line drop the whole frozen set).
function readEvents(ledgerPath) {
  let raw;
  try {
    raw = fs.readFileSync(ledgerPath, "utf8");
  } catch {
    return [];
  }
  const events = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e && typeof e === "object" && !Array.isArray(e)) events.push(e);
    } catch {
      /* skip corrupt line */
    }
  }
  return events;
}

function appendEvent(ledgerPath, record) {
  try {
    appendJsonl(ledgerPath, record);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
}

// Replay one card's events to its current { frozen, alerted } state. A new
// "frozen" resets alerted; "alerted" marks it (only while frozen); "lifted"
// clears both.
function freezeState(ledgerPath, cardId) {
  let frozen = false;
  let alerted = false;
  for (const e of readEvents(ledgerPath)) {
    // Trim the stored id on read too: escalateDeadlock writes trimmed ids, but a
    // manual repair / migration / future writer might leave whitespace, which
    // must still match the (trimmed) card id rather than fail open.
    if (!e || typeof e.cardId !== "string" || e.cardId.trim() !== cardId) continue;
    if (e.event === "frozen") {
      frozen = true;
      alerted = false;
    } else if (e.event === "lifted") {
      frozen = false;
      alerted = false;
    } else if (e.event === "alerted") {
      if (frozen) alerted = true;
    }
  }
  return { frozen, alerted };
}

// The set of card ids currently frozen (latest frozen/lifted event is "frozen").
export function frozenCardIds(opts = {}) {
  const ledgerPath = (opts && opts.ledgerPath) || defaultLedgerPath();
  const state = new Map();
  for (const e of readEvents(ledgerPath)) {
    if (!e || typeof e.cardId !== "string") continue;
    const id = e.cardId.trim(); // robust to an untrimmed id from manual repair/migration
    if (!id) continue;
    if (e.event === "frozen") state.set(id, true);
    else if (e.event === "lifted") state.set(id, false);
  }
  const ids = new Set();
  for (const [id, isFrozen] of state) if (isFrozen) ids.add(id);
  return ids;
}

export function isCardFrozen(cardId, opts = {}) {
  if (typeof cardId !== "string" || !cardId.trim()) return false;
  const ledgerPath = (opts && opts.ledgerPath) || defaultLedgerPath();
  return freezeState(ledgerPath, cardId.trim()).frozen;
}

function buildAlertText(card, cardId, reason) {
  const title = strOrNull(card && card.title);
  return [
    "Shared Brain council deadlock.",
    `Card ${cardId} is contested, so promotion is blocked and automatic archive will close it after the retention window.`,
    title && title !== cardId ? `Title: ${truncate(title, 120)}` : "",
    reason ? `Why: ${truncate(reason, 160)}` : "",
    "No action required. Review it in the Knowledge Promotion Queue only if you want to reopen it."
  ].filter(Boolean).join("\n");
}

async function tryAlert(alertFn, card, cardId, reason) {
  try {
    const res = await alertFn(buildAlertText(card, cardId, reason));
    return Boolean(res && res.ok);
  } catch {
    return false;
  }
}

// Escalate a deadlocked card: freeze it (so auto-archive skips it) and alert the
// operator. Idempotent and protective-first. Returns
// { ok, cardId, frozen, alerted, alreadyFrozen, error? }.
export async function escalateDeadlock(options = {}) {
  const { card, runId, reason, ledgerPath, alertFn = sendTelegram, now = nowIso, sendAlert = true } = options;
  const lp = ledgerPath || defaultLedgerPath();
  const cardId = cardIdOf(card);
  if (!cardId) return { ok: false, frozen: false, alerted: false, alreadyFrozen: false, reason: "no-card-id" };

  const state = freezeState(lp, cardId);
  if (state.frozen) {
    // Already protected; only retry the alert if it never succeeded.
    if (sendAlert && !state.alerted) {
      const alerted = await tryAlert(alertFn, card, cardId, reason);
      let persisted = alerted;
      if (alerted) {
        const wroteAlert = appendEvent(lp, { ts: now(), event: "alerted", cardId, runId: strOrNull(runId) });
        // If the alert append fails, the ledger has no record, so the next pass
        // will re-alert. Reflect that in the return so caller state matches disk.
        if (!wroteAlert.ok) persisted = false;
      }
      return { ok: true, cardId, frozen: true, alerted: persisted, alreadyFrozen: true };
    }
    return { ok: true, cardId, frozen: true, alerted: state.alerted, alreadyFrozen: true };
  }

  // Freeze FIRST so the card is protected even if the alert fails.
  const wrote = appendEvent(lp, { ts: now(), event: "frozen", cardId, runId: strOrNull(runId), reason: strOrNull(reason) });
  if (!wrote.ok) return { ok: false, cardId, frozen: false, alerted: false, alreadyFrozen: false, error: wrote.error };

  let alerted = false;
  if (sendAlert) {
    alerted = await tryAlert(alertFn, card, cardId, reason);
    if (alerted) appendEvent(lp, { ts: now(), event: "alerted", cardId, runId: strOrNull(runId) });
  }
  return { ok: true, cardId, frozen: true, alerted, alreadyFrozen: false };
}

// Lift a card's freeze (the operator decided). The seam the front door / future
// Telegram-reply unit calls. Returns { ok, cardId, lifted, error? }.
export function liftCardFreeze(cardId, opts = {}) {
  const lp = (opts && opts.ledgerPath) || defaultLedgerPath();
  const now = opts.now || nowIso;
  if (typeof cardId !== "string" || !cardId.trim()) return { ok: false, lifted: false, reason: "no-card-id" };
  const id = cardId.trim();
  if (!freezeState(lp, id).frozen) return { ok: true, cardId: id, lifted: false, reason: "not-frozen" };
  const wrote = appendEvent(lp, { ts: now(), event: "lifted", cardId: id, runId: strOrNull(opts.runId), reason: strOrNull(opts.reason) });
  return wrote.ok ? { ok: true, cardId: id, lifted: true } : { ok: false, cardId: id, lifted: false, error: wrote.error };
}
