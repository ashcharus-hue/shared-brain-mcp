import fs from "node:fs";
import path from "node:path";
import { config } from "./core.mjs";

// Every other gate in this system validates a WRITE. Nothing checked that a
// store still RECEIVES writes, so the LLM Wiki went unwritten from 2026-07-06
// to 2026-09-03 and no governance layer noticed (council 2026-09-03,
// KPQ-20260903T042656Z). This is the outcome check for that blind spot.
//
// Thresholds are per-store because the stores have genuinely different rhythms:
// the activity log is written by the daily pass, the wiki only when a procedure
// is promoted. A single global number would either scream about the wiki or
// stay silent about the log.
// The wiki budget is 30, not 60: the incident this module exists to catch was a
// 59-day silence (2026-07-06 -> 2026-09-03). A 60-day budget would have stayed
// green through the entire outage, which is a gate that passes when it cannot
// tell. Set every budget below the shortest outage you would want reported.
export const LIVENESS_BUDGET_DAYS = {
  obsidian: 7,
  llmWiki: 30,
  knowledgeGraph: 7,
  promotionQueue: 14,
  activityLog: 7
};

function newestWriteMs(target) {
  if (!target || !fs.existsSync(target)) return null;
  const stat = fs.statSync(target);
  if (stat.isFile()) return stat.mtimeMs;
  let newest = null;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      // Skip Obsidian's own workspace state and any VCS metadata: both are
      // touched by the editor opening a pane, which would make a dead store
      // look alive. Only real content counts as a write.
      if (entry.name === ".obsidian" || entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".md")) {
        const ms = fs.statSync(full).mtimeMs;
        if (newest === null || ms > newest) newest = ms;
      }
    }
  };
  walk(target);
  return newest;
}

export function storeLiveness(now = Date.now()) {
  const targets = {
    obsidian: config.paths.obsidian,
    llmWiki: config.paths.llmWiki,
    knowledgeGraph: config.paths.knowledgeGraph,
    promotionQueue: config.paths.promotionQueue,
    activityLog: config.paths.activityLog
  };
  const stores = {};
  let stale = 0;
  let unknown = 0;
  for (const [name, target] of Object.entries(targets)) {
    const budgetDays = LIVENESS_BUDGET_DAYS[name] ?? 30;
    const newest = newestWriteMs(target);
    if (newest === null) {
      // Fail closed: a store we cannot read is not a store we can call healthy.
      stores[name] = { ok: false, status: "unknown", path: target || null, ageDays: null, budgetDays };
      unknown += 1;
      continue;
    }
    const ageDays = (now - newest) / 86400000;
    const ok = ageDays <= budgetDays;
    if (!ok) stale += 1;
    stores[name] = {
      ok,
      status: ok ? "live" : "stale",
      path: target,
      lastWriteAt: new Date(newest).toISOString(),
      ageDays: Number(ageDays.toFixed(2)),
      budgetDays
    };
  }
  return { ok: stale === 0 && unknown === 0, checkedAt: new Date(now).toISOString(), staleCount: stale, unknownCount: unknown, stores };
}
