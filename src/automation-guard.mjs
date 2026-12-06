import fs from "node:fs";
import path from "node:path";
import { config } from "./core.mjs";

// Operator kill switch for autonomous automation (Phase 0 safety floor — see
// docs/phase0-build-plan.md). Engaged by EITHER:
//   - the env var SHARED_BRAIN_AUTOMATION_DISABLED set to a truthy value, or
//   - the presence of a flag file (default <root>/AUTOMATION_DISABLED;
//     override with SHARED_BRAIN_KILLSWITCH_PATH).
// Externally controllable on purpose: the operator creates/removes the file (or
// sets the env var) without touching the running daemon, so a misbehaving pass
// can be halted out of band rather than relying on the daemon to stop itself.

const TRUTHY = new Set(["1", "true", "yes", "on"]);

export function killSwitchPath() {
  return process.env.SHARED_BRAIN_KILLSWITCH_PATH
    || path.join(config.paths.root, "AUTOMATION_DISABLED");
}

function envDisabled() {
  return TRUTHY.has(String(process.env.SHARED_BRAIN_AUTOMATION_DISABLED || "").trim().toLowerCase());
}

export function automationKillSwitchEngaged() {
  if (envDisabled()) return true;
  try {
    return fs.existsSync(killSwitchPath());
  } catch {
    // Fail closed: if the flag state cannot be read (bad path / permission),
    // treat the switch as engaged and halt rather than run unattended.
    return true;
  }
}

export function killSwitchReason() {
  if (envDisabled()) {
    return "SHARED_BRAIN_AUTOMATION_DISABLED env var is set";
  }
  const flag = killSwitchPath();
  try {
    if (fs.existsSync(flag)) {
      return `kill-switch flag file present at ${flag}`;
    }
  } catch {
    return `kill-switch flag state unreadable at ${flag} (failing closed)`;
  }
  return `kill-switch flag state unreadable at ${flag} (failing closed)`;
}
