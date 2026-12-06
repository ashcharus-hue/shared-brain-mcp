import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config, ensureDir } from "./core.mjs";

const AUTHORITY_FIELDS = ["Author authority", "Authority class", "Authority issued", "Authority seal"];

function keyPath(options = {}) {
  return options.keyPath || path.join(config.paths.root, "data", "approval-authority.key");
}

function trustedAuthors() {
  const values = Array.isArray(config.policy?.trustedAuthors) ? config.policy.trustedAuthors : [];
  return new Set(values.map((value) => String(value).trim().toLowerCase()).filter(Boolean));
}

export function isTrustedAuthor(authorId) {
  const normalized = String(authorId || "").trim().toLowerCase();
  return Boolean(normalized && trustedAuthors().has(normalized));
}

function readKey(options = {}, create = false) {
  const target = keyPath(options);
  if (!fs.existsSync(target)) {
    if (!create) return null;
    ensureDir(path.dirname(target));
    try {
      fs.writeFileSync(target, crypto.randomBytes(32).toString("hex") + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
  }
  const key = fs.readFileSync(target, "utf8").trim();
  return /^[0-9a-f]{64}$/i.test(key) ? Buffer.from(key, "hex") : null;
}

function hmac(payload, options = {}, create = false) {
  const key = readKey(options, create);
  if (!key) return null;
  return crypto.createHmac("sha256", key).update(payload, "utf8").digest("hex");
}

function authorityPayload({ cardText, cardId, authorId, authorityClass, issuedAt }) {
  const canonicalCard = String(cardText || "").replace(/^\r?\n/, "");
  return ["card-authority-v1", cardId, authorId, authorityClass, issuedAt, canonicalCard].join("\n");
}

export function sealProposalCard(cardText, { cardId, authorId, authorityClass = "trusted-local-client", issuedAt = new Date().toISOString(), ...options } = {}) {
  const author = String(authorId || "").trim().toLowerCase();
  const kind = String(authorityClass || "").trim().toLowerCase();
  if (!isTrustedAuthor(author)) throw new Error(`Author '${author || "missing"}' is not in config.policy.trustedAuthors.`);
  if (!String(cardId || "").trim() || !kind) throw new Error("Trusted proposal authority requires cardId and authorityClass.");
  const seal = hmac(authorityPayload({ cardText, cardId, authorId: author, authorityClass: kind, issuedAt }), options, true);
  if (!seal) throw new Error("Could not initialize the proposal-authority signing key.");
  return [
    cardText,
    `- **Author authority:** ${author}`,
    `- **Authority class:** ${kind}`,
    `- **Authority issued:** ${issuedAt}`,
    `- **Authority seal:** hmac-sha256:${seal}`
  ].join("\n");
}

function parseAuthorityCard(cardText) {
  // Trailing blank lines are an artifact of how a card is sliced out of the
  // queue file, not part of the signed card. Without this trim the 4-line
  // authority block is no longer the last 4 lines and EVERY correctly signed
  // card parsed straight from the queue read as "missing or malformed" —
  // which is why the low-risk fast lane never admitted a single card
  // (diagnosed 2026-07-28). The seal itself is computed over the trimmed
  // card, so trimming restores the intended verification, it does not weaken
  // it: any tampering inside the card still fails the hash comparison below.
  const lines = String(cardText || "").replace(/\s+$/, "").split(/\r?\n/);
  if (lines.length < 5) return null;
  const tail = lines.slice(-4);
  const values = {};
  for (let index = 0; index < AUTHORITY_FIELDS.length; index += 1) {
    const name = AUTHORITY_FIELDS[index];
    const match = tail[index].match(new RegExp(`^- \\*\\*${name}:\\*\\*\\s*(.+)$`, "i"));
    if (!match) return null;
    values[name] = match[1].trim();
  }
  for (const name of AUTHORITY_FIELDS) {
    const matches = lines.filter((line) => new RegExp(`^- \\*\\*${name}:\\*\\*`, "i").test(line));
    if (matches.length !== 1) return null;
  }
  const heading = lines[0].match(/^###\s+(\S+)\s+-\s+/);
  if (!heading) return null;
  return {
    cardId: heading[1],
    unsignedCard: lines.slice(0, -4).join("\n"),
    authorId: values["Author authority"].toLowerCase(),
    authorityClass: values["Authority class"].toLowerCase(),
    issuedAt: values["Authority issued"],
    seal: values["Authority seal"]
  };
}

export function verifyProposalAuthority(cardText, options = {}) {
  const parsed = parseAuthorityCard(cardText);
  if (!parsed) return { ok: false, reason: "missing or malformed authority block" };
  if (!isTrustedAuthor(parsed.authorId)) return { ok: false, reason: "author is not allowlisted", authority: parsed };
  const issuedMs = Date.parse(parsed.issuedAt);
  if (!Number.isFinite(issuedMs)) return { ok: false, reason: "authority timestamp is invalid", authority: parsed };
  const expected = hmac(authorityPayload({
    cardText: parsed.unsignedCard,
    cardId: parsed.cardId,
    authorId: parsed.authorId,
    authorityClass: parsed.authorityClass,
    issuedAt: parsed.issuedAt
  }), options, false);
  const actual = parsed.seal.match(/^hmac-sha256:([0-9a-f]{64})$/i)?.[1]?.toLowerCase();
  if (!expected || !actual) return { ok: false, reason: "authority key or seal is unavailable", authority: parsed };
  const valid = crypto.timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(actual, "hex"));
  return valid ? { ok: true, authority: parsed, issuedMs } : { ok: false, reason: "authority seal mismatch", authority: parsed };
}

function reviewPayload({ runId, action, exactId, cardHash, reviewer, decision, confidence }) {
  return ["single-reviewer-verdict-v1", runId, action, exactId, cardHash, reviewer, decision, confidence].join("\n");
}

export function sealReviewerVerdict(fields, options = {}) {
  const seal = hmac(reviewPayload(fields), options, true);
  if (!seal) throw new Error("Could not initialize the reviewer-verdict signing key.");
  return `hmac-sha256:${seal}`;
}

export function verifyReviewerVerdictSeal(fields, seal, options = {}) {
  const expected = hmac(reviewPayload(fields), options, false);
  const actual = String(seal || "").match(/^hmac-sha256:([0-9a-f]{64})$/i)?.[1]?.toLowerCase();
  if (!expected || !actual) return false;
  return crypto.timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(actual, "hex"));
}
