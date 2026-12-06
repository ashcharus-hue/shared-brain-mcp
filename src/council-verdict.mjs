import crypto from "node:crypto";
import { types } from "node:util";
import { config } from "./core.mjs";
import { verifyProposalAuthority, verifyReviewerVerdictSeal } from "./approval-authority.mjs";

// Validated council-verdict artifact (Phase 0 safety floor — see
// docs/phase0-build-plan.md). A verdict is the first-class object the enforced
// decision gate (unit 4) checks before allowing a guarded durable write.
//
// Forge-resistant by construction (hardened against two adversarial fan-out
// rounds, 10 holes total):
//   - every required field must be an OWN DATA property (no prototype-chain or
//     accessor forgery), read through ownData();
//   - the verdict must be an ORDINARY object, not a Proxy (a Proxy's
//     getOwnPropertyDescriptor trap can otherwise fabricate clean descriptors);
//   - the card hash is the RAW sha256 of the card text — no normalization, so
//     any byte change (CRLF, trailing whitespace, a scrubbed line, control
//     chars) changes the hash and is detected (fail-safe: a benign edit refuses
//     the verdict rather than risking a collision);
//   - in enforcement mode the verdict is bound to the EXACT action, id, and card
//     of the call; missing any binding is default-deny.

export const COUNCIL_VERDICT_POLICY_VERSION = "v1";

// Phase 0 ships only reversible actions. "purge" (irreversible) is deliberately
// NOT allowed here; it stays operator-confirmed and arrives in a later phase.
const ALLOWED_ACTIONS = new Set(["promote", "archive", "hide"]);
const APPROVAL_MODES = new Set(["full-council", "single-reviewer-low-risk"]);

// Raw hash — NO normalization. Encoded as utf16le (lossless for every JS string,
// including lone surrogates) so 'utf8' replacement-character folding cannot make
// two distinct card strings collide. Any change to the card body changes the hash.
export function hashCard(cardText) {
  return crypto.createHash("sha256").update(String(cardText ?? ""), "utf16le").digest("hex");
}

// The hash of an empty card — a verdict carrying this is bound to no reviewed
// card and is rejected structurally (even when the caller omits cardText).
const EMPTY_CARD_HASH = hashCard("");

export function buildCouncilVerdict({
  verdictId,
  runId,
  action,
  exactIds,
  affectedStores = [],
  cardText,
  consensus,
  dissent = null,
  positions = [],
  approvalMode = "full-council",
  reviewer = null,
  reviewSeal = null,
  policyVersion = COUNCIL_VERDICT_POLICY_VERSION
}) {
  return {
    verdictId,
    runId,
    action,
    exactIds: Array.isArray(exactIds) ? [...exactIds] : exactIds,
    affectedStores: Array.isArray(affectedStores) ? [...affectedStores] : affectedStores,
    cardHash: hashCard(cardText),
    consensus: consensus === true,
    dissent,
    positions,
    approvalMode,
    reviewer,
    reviewSeal,
    policyVersion
  };
}

function fail(reason) {
  return { ok: false, reason };
}

// Read an OWN DATA property: { present, value }. Inherited, missing, or accessor
// (getter/setter) properties are treated as not present, blocking prototype-chain
// forgery and getter/TOCTOU spoofing.
function ownData(obj, key) {
  const d = Object.getOwnPropertyDescriptor(obj, key);
  if (!d || typeof d.get === "function" || typeof d.set === "function") {
    return { present: false };
  }
  return { present: true, value: d.value };
}

// Validate a verdict, optionally against the specific call it authorizes.
// Returns { ok: true } or { ok: false, reason }. Default-deny. In enforcement
// mode (used by the decision gate), expectedAction, expectedId and cardText are
// all REQUIRED so a verdict can never be accepted unbound to the exact call.
export function validateCouncilVerdict(verdict, opts = {}) {
  const { expectedAction, expectedId, cardText, enforcement = false } = opts || {};
  if (!verdict || typeof verdict !== "object" || Array.isArray(verdict)) {
    return fail("verdict missing or not an object");
  }
  // An exotic object (Proxy) can fabricate own-data descriptors that defeat
  // ownData(); a genuine verdict is always an ordinary object.
  if (types.isProxy(verdict)) {
    return fail("verdict is a Proxy / exotic object, not a genuine council artifact");
  }

  const fields = {};
  for (const field of ["verdictId", "runId", "action", "cardHash", "policyVersion", "approvalMode"]) {
    const got = ownData(verdict, field);
    if (!got.present || typeof got.value !== "string" || !got.value.trim()) {
      return fail(`verdict.${field} missing, not an own data string, or empty`);
    }
    fields[field] = got.value;
  }
  if (fields.policyVersion !== COUNCIL_VERDICT_POLICY_VERSION) {
    return fail(`verdict.policyVersion '${fields.policyVersion}' != '${COUNCIL_VERDICT_POLICY_VERSION}'`);
  }
  if (!/^[0-9a-f]{64}$/.test(fields.cardHash)) {
    return fail("verdict.cardHash is not a sha256 hex digest");
  }
  if (fields.cardHash === EMPTY_CARD_HASH) {
    return fail("verdict.cardHash is the empty-card hash; bound to no reviewed card");
  }
  const consensus = ownData(verdict, "consensus");
  if (!consensus.present || consensus.value !== true) {
    return fail("verdict.consensus is not an own boolean data property equal to true");
  }
  if (!ALLOWED_ACTIONS.has(fields.action)) {
    return fail(`verdict.action '${fields.action}' is not an allowed reversible action`);
  }
  if (!APPROVAL_MODES.has(fields.approvalMode)) {
    return fail(`verdict.approvalMode '${fields.approvalMode}' is not allowed`);
  }
  const ids = ownData(verdict, "exactIds");
  if (!ids.present || !Array.isArray(ids.value) || ids.value.length === 0) {
    return fail("verdict.exactIds must be a non-empty own array of explicit ids");
  }
  // Snapshot the validated ids into a TRUSTED Set, reading each element by
  // own-data INDEX (via ownData), never via the array's includes()/iterator,
  // which an attacker could override (forged Symbol.iterator yields invented
  // ids; overridden includes() always returns true). The coverage check below
  // uses this Set. arr.length is a non-configurable own data property on a real
  // Array, so it is trustworthy.
  const idSet = new Set();
  const arr = ids.value;
  for (let i = 0; i < arr.length; i++) {
    const slot = ownData(arr, String(i));
    if (!slot.present || typeof slot.value !== "string" || !slot.value.trim()) {
      return fail("verdict.exactIds contains a non-string, empty, or non-own-data id");
    }
    const id = slot.value;
    if (id.includes("*") || id.trim().toLowerCase() === "all") {
      return fail(`verdict.exactIds contains a wildcard ('${id}'); exact ids only`);
    }
    idSet.add(id);
  }

  // Enforcement binds the verdict to the exact call. Missing any dimension is a
  // default-deny failure, not a skipped check.
  if (enforcement) {
    if (typeof expectedAction !== "string") return fail("enforcement requires a string expectedAction");
    if (typeof expectedId !== "string") return fail("enforcement requires a string expectedId");
    if (typeof cardText !== "string") return fail("enforcement requires cardText to re-verify the card");
  }

  if (expectedAction !== undefined) {
    if (typeof expectedAction !== "string") return fail("expectedAction must be a string");
    if (fields.action !== expectedAction) {
      return fail(`action-scope violation: verdict authorizes '${fields.action}', not '${expectedAction}'`);
    }
  }
  if (expectedId !== undefined) {
    // Exact, case-sensitive, no coercion.
    if (typeof expectedId !== "string") return fail("expectedId must be a string");
    if (!idSet.has(expectedId)) {
      return fail(`target '${expectedId}' is not covered by verdict.exactIds`);
    }
  }
  if (cardText !== undefined) {
    if (typeof cardText !== "string" || cardText.trim() === "") {
      return fail("cardText is empty or blank; not a genuinely reviewed card");
    }
    if (hashCard(cardText) !== fields.cardHash) {
      return fail("cardHash mismatch: the card changed after the verdict was issued");
    }
  }
  if (fields.approvalMode === "single-reviewer-low-risk") {
    if (fields.action !== "promote") return fail("single-reviewer verdicts may authorize promote only");
    if (typeof cardText !== "string" || !cardText.trim()) return fail("single-reviewer verdict requires cardText");
    if (arr.length !== 1) return fail("single-reviewer verdict must cover exactly one id");
    const reviewer = ownData(verdict, "reviewer");
    const reviewSeal = ownData(verdict, "reviewSeal");
    if (!reviewer.present || typeof reviewer.value !== "string" || !reviewer.value.trim()) return fail("single-reviewer verdict has no reviewer");
    if (!reviewSeal.present || typeof reviewSeal.value !== "string" || !reviewSeal.value.trim()) return fail("single-reviewer verdict has no review seal");
    const reviewerId = reviewer.value.trim().toLowerCase();
    const allowedReviewers = Array.isArray(config.policy?.fastLaneReviewers) ? config.policy.fastLaneReviewers : [];
    if (!allowedReviewers.some((value) => String(value).trim().toLowerCase() === reviewerId)) return fail("single reviewer is not allowlisted");
    const positions = ownData(verdict, "positions");
    if (!positions.present || !Array.isArray(positions.value) || positions.value.length !== 1) return fail("single-reviewer verdict must contain one position");
    const positionSlot = ownData(positions.value, "0");
    if (!positionSlot.present || !positionSlot.value || typeof positionSlot.value !== "object" || Array.isArray(positionSlot.value) || types.isProxy(positionSlot.value)) {
      return fail("single-reviewer position is malformed");
    }
    const agent = ownData(positionSlot.value, "agent");
    const decision = ownData(positionSlot.value, "decision");
    const confidence = ownData(positionSlot.value, "confidence");
    if (!agent.present || agent.value !== reviewerId || !decision.present || decision.value !== "promote" || !confidence.present || confidence.value !== "high") {
      return fail("single-reviewer position is not a high-confidence promote by the named reviewer");
    }
    const authority = verifyProposalAuthority(cardText);
    if (!authority.ok) return fail(`single-reviewer card authority refused: ${authority.reason}`);
    const exactId = ownData(arr, "0").value;
    const sealed = verifyReviewerVerdictSeal({
      runId: fields.runId,
      action: fields.action,
      exactId,
      cardHash: fields.cardHash,
      reviewer: reviewerId,
      decision: "promote",
      confidence: "high"
    }, reviewSeal.value);
    if (!sealed) return fail("single-reviewer verdict seal mismatch");
  }
  return { ok: true };
}
