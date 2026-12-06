import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { config } from "../src/core.mjs";
import { sendTelegram } from "../src/telegram-notify.mjs";
import { automationKillSwitchEngaged } from "../src/automation-guard.mjs";
import { inspectDreamLock } from "../src/dream-lock.mjs";
import { backupFile } from "../src/audit.mjs";
import { runDreamMaintenance } from "../src/dream-maintenance.mjs";
import { latestRunTimestamp, evaluateLiveness } from "./liveness-watchdog.mjs";

// Phase 0 self-heal (run by a Windows Scheduled Task, scheduled AFTER Codex's
// nightly dream-pass window and BEFORE the liveness watchdog). If Codex's
// scheduled pass did not land — e.g. Codex hit its usage limit and the pass
// crashed mid-run, stranding a lock — Claude covers as FAILOVER: clear a
// provably-dead stale lock, then run a refresh-only pass
// (`dream --project-sync --failover`) so the brain stays fresh and the watchdog
// stays quiet. Operator instruction 2026-06-26: "if Codex's scheduled pass
// fails, you do it."
//
// It NEVER runs the autonomous council (that is two-voice-by-design and needs
// Codex present), and it is FAIL-SAFE toward doing NOTHING when anything is
// uncertain: a live pass in progress, a healthy recent run, or an unclearable
// lock all stop it. Single-machine scope (the operator's box), like the lock
// and the watchdog. Helpers are injectable so tests never touch the real clock,
// data dir, Telegram, or run a real pass.

const DREAM_RUNS = path.join(config.paths.root, "data", "dream-runs.jsonl");
// Stale threshold kept BELOW the 24h gap between two same-time daily checks, so
// a check the next day still sees yesterday's failover as stale and heals again
// while Codex stays down; a fresh Codex pass (it lands in the early-morning
// window, several hours old by check time) is always well under this.
const MAX_AGE_HOURS = Number(process.env.SHARED_BRAIN_FAILOVER_MAX_AGE_HOURS || 20);

export async function runFailoverCheck({
  now = () => Date.now(),
  runPass = runDreamMaintenance,
  notify = sendTelegram,
  inspect = inspectDreamLock,
  latestRun = () => latestRunTimestamp(DREAM_RUNS),
  killSwitch = automationKillSwitchEngaged,
  backup = backupFile,
  maxAgeHours = MAX_AGE_HOURS
} = {}) {
  // 1. Operator kill switch = intentional downtime. Stay completely hands-off.
  if (killSwitch()) {
    return { ok: true, skipped: "kill-switch" };
  }

  const lock = inspect();

  // 2. A pass is genuinely running right now (lock held by a LIVE process) ->
  //    never interfere. Codex's autonomous pass holds the lock for its whole run.
  if (lock.present && !lock.stuck) {
    return { ok: true, skipped: "pass-running", heldBy: lock.heldBy || null };
  }

  const liveness = evaluateLiveness(latestRun(), now(), maxAgeHours);
  const lockStuck = Boolean(lock.present && lock.stuck);

  // 3. Healthy: a recent pass landed and no stale lock is blocking -> no-op,
  //    stay quiet (this is the common case once Codex is running normally).
  if (!liveness.stale && !lockStuck) {
    return { ok: true, healthy: true, ageHours: liveness.ageHours };
  }

  // 4. Heal. Clear a provably-dead stale lock first (back it up, then remove) so
  //    Codex's next autonomous pass is unblocked and the watchdog's stuck-lock
  //    alert clears. inspectDreamLock reports `stuck` ONLY when the holder
  //    process is gone or the lock is corrupt, so this never removes a live
  //    pass's lock. A single once-daily cleaner -> no concurrent-unlink race.
  const actions = [];
  let clearedLock = null;
  if (lockStuck) {
    try {
      const backupPath = backup(lock.lockPath, "recovered-stale-dream-lock");
      fs.unlinkSync(lock.lockPath);
      clearedLock = { reason: lock.reason, heldBy: lock.heldBy || null, backup: backupPath };
      actions.push(`cleared stale lock (${lock.reason}, holder pid ${lock.heldBy?.pid ?? "unknown"})`);
    } catch (err) {
      // Could not clear it -> do NOT run a pass blind. Alert and let the watchdog
      // keep complaining so a human looks at the box.
      const reason = `failed to clear stale lock: ${err && err.message ? err.message : err}`;
      const alert = await safeNotify(notify, `[Shared Brain OS] Auto-failover could not clear a stuck lock: ${reason}. Delete ${lock.lockPath} manually.`);
      return { ok: false, error: reason, alert };
    }
  }

  // 5. Run the failover pass when the brain is stale. (If a pass was fresh but a
  //    lock was merely stuck, clearing the lock above was enough.)
  //    DECIDING pass since 2026-07-28 (operator-directed): it used to run
  //    refresh-only, so on the ~6 consecutive days Codex's daily automation did
  //    not land, the brain stayed fresh but NOTHING was ever adjudicated and the
  //    promotion queue stalled. Deciding here is safe because every guard still
  //    applies unchanged — cross-model council agreement, the verdict gate,
  //    store-only auto-writes, reversible archive, the daily run cap, and the
  //    kill switch. Claude is a co-maintainer, so a failover that observes but
  //    never decides is a stall, not a safeguard.
  let pass = null;
  if (liveness.stale) {
    pass = await runPass({ maintain: true, includeProjectSync: true, maintainer: "Claude-failover" });
    actions.push(pass?.ok === false ? "failover deciding pass FAILED" : `ran failover deciding pass (${pass?.id || "no-id"})`);
  }

  const ok = !pass || pass.ok !== false;
  const summary = actions.join("; ") || "no action needed";
  // The scheduled pass is whichever maintainer currently owns it — Codex by
  // default, Antigravity while Codex is unavailable — so the alert names the
  // missing pass, not a fixed runtime that may no longer be the owner.
  const msg = ok
    ? `[Shared Brain OS] Claude auto-failover: the scheduled daily pass had not landed (${liveness.reason || "stale"}). ${summary}. Brain refreshed and the queue adjudicated under the unchanged council gate.`
    : `[Shared Brain OS] Claude auto-failover ran but the refresh pass reported a failure: ${summary}. Check the scheduled maintainer runtime.`;
  const alert = await safeNotify(notify, msg);
  return { ok, healthy: false, reason: liveness.reason, clearedLock, pass: pass ? { id: pass.id, ok: pass.ok } : null, alert };
}

async function safeNotify(notify, text) {
  try {
    return await notify(text);
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

const invokedDirectly = process.argv[1] && pathToFileURL(fileURLToPath(import.meta.url)).href === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  runFailoverCheck()
    .then((result) => {
      console.log(JSON.stringify(result));
      if (!result.ok) process.exitCode = 1;
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
