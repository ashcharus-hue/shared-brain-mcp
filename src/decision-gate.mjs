import { config } from "./core.mjs";
import { validateCouncilVerdict } from "./council-verdict.mjs";

// Enforced decision gate (Phase 0 keystone). Guarded durable operations refuse
// to run without a valid council verdict WHEN enforcement is enabled
// (config.policy.requireCouncilVerdict). Phase 0 ships enforcement OFF by
// default so current operations are unaffected; a later phase turns it on once
// the council actually produces verdicts. Default-deny when enforcement is on.

export function councilVerdictRequired() {
  return config?.policy?.requireCouncilVerdict === true;
}

// Throw if a guarded action lacks a valid council verdict. action = "promote" |
// "archive" | "hide"; targetId = the exact card id; cardText = the exact card
// content (re-hashed to defeat bait-and-switch); verdict = the council verdict
// object presented with the call. By default this only validates when global
// enforcement is on (requireCouncilVerdict). `force: true` makes it ALWAYS
// validate regardless of the global flag — the autonomous council pass uses this
// so its own writes are re-checked against the live card even if the operator has
// not (yet) flipped global enforcement, i.e. the council's safety never depends on
// a flag separate from the one that decides the pass runs.
export function assertCouncilVerdict({ action, targetId, cardText, verdict, force = false }) {
  if (!force && !councilVerdictRequired()) return;
  const result = validateCouncilVerdict(verdict, { expectedAction: action, expectedId: targetId, cardText, enforcement: true });
  if (!result.ok) {
    throw new Error(`Decision gate: ${action} of '${targetId}' refused — ${result.reason}`);
  }
}

// Enforce the destructiveWrites policy at the point of any irreversible delete.
// Today destructiveWrites is false, so any hard-delete path that calls this is
// blocked until the operator (Phase 2) explicitly enables it. This turns the
// previously-decorative config flag into a real interlock.
export function assertDestructiveWritesAllowed(operation = "destructive write") {
  if (config?.policy?.destructiveWrites !== true) {
    throw new Error(`Policy blocks ${operation}: config.policy.destructiveWrites is not true; Shared Brain OS avoids irreversible deletion.`);
  }
}
