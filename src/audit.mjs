import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  config,
  dateOnly,
  ensureDir,
  exists,
  fileStamp,
  nowIso,
  toPosix
} from "./core.mjs";

export function backupFile(target, reason = "write") {
  if (!exists(target) || !fs.statSync(target).isFile()) {
    return null;
  }
  const roots = [
    ["obsidian", config.paths.obsidian],
    ["llmWiki", config.paths.llmWiki],
    ["sharedBrain", config.paths.root],
    ["mempalace", config.paths.mempalace],
    ["home", os.homedir()]
  ];
  let label = "file";
  let relative = path.basename(target);
  const resolvedTarget = path.resolve(target).toLowerCase();
  for (const [candidateLabel, candidateRoot] of roots) {
    const resolvedRoot = path.resolve(candidateRoot).toLowerCase();
    if (resolvedTarget === resolvedRoot || resolvedTarget.startsWith(resolvedRoot + path.sep.toLowerCase())) {
      label = candidateLabel;
      relative = path.relative(candidateRoot, target);
      break;
    }
  }
  const backupRoot = path.join(config.paths.backups, fileStamp(), label, reason);
  let backupTarget = path.join(backupRoot, relative);
  ensureDir(path.dirname(backupTarget));
  // fileStamp() has 1-second resolution; two backups of the same target in
  // the same second under the same reason would clobber. Use a numeric
  // suffix on the basename to keep every copy and preserve rollback intent.
  if (exists(backupTarget)) {
    const ext = path.extname(relative);
    const base = ext ? relative.slice(0, -ext.length) : relative;
    let counter = 1;
    while (exists(backupTarget) && counter < 10000) {
      backupTarget = path.join(backupRoot, `${base}.${counter}${ext}`);
      counter += 1;
    }
  }
  fs.copyFileSync(target, backupTarget);
  return backupTarget;
}

export function jsonLogPath() {
  ensureDir(config.paths.logs);
  return path.join(config.paths.logs, `${dateOnly()}.jsonl`);
}

export function ensureActivityLog() {
  const target = config.paths.activityLog;
  ensureDir(path.dirname(target));
  if (!exists(target)) {
    fs.writeFileSync(
      target,
      [
        "---",
        "title: Shared Brain OS Activity Log",
        `created: ${dateOnly()}`,
        `updated: ${dateOnly()}`,
        "type: log",
        "tags: [shared-brain, audit, mcp]",
        "confidence: high",
        "---",
        "",
        "# Shared Brain OS Activity Log",
        "",
        "Readable audit trail for Shared Brain OS front-door writes.",
        ""
      ].join("\n"),
      "utf8"
    );
  }
}

function appendActivity(event) {
  ensureActivityLog();
  const target = config.paths.activityLog;
  const lines = [
    "",
    `## ${event.timestamp}`,
    "",
    `- **Agent:** ${event.agent || "shared-brain"}`,
    `- **Action:** ${event.action}`,
    `- **Destination:** ${event.destination || "n/a"}`,
    `- **Source:** ${event.source || "n/a"}`,
    `- **Reason:** ${event.reason || "n/a"}`,
    `- **Confidence:** ${event.confidence || "n/a"}`,
    `- **Target:** ${event.target || "n/a"}`
  ];
  if (event.backup) {
    lines.push(`- **Backup:** ${toPosix(event.backup)}`);
  }
  if (event.note) {
    lines.push(`- **Note:** ${event.note}`);
  }
  // Atomic append avoids the read-modify-write race that previously dropped
  // concurrent audit entries (last-writer-wins). The frontmatter `updated:`
  // field is no longer refreshed on every audit so we can use appendFileSync;
  // the daily JSONL log remains the canonical record.
  fs.appendFileSync(target, lines.join("\n") + "\n", "utf8");
}

export function audit(event) {
  const fullEvent = {
    timestamp: nowIso(),
    policy: config.policy.mode,
    ...event
  };
  fs.appendFileSync(jsonLogPath(), JSON.stringify(fullEvent) + "\n", "utf8");
  appendActivity(fullEvent);
  return fullEvent;
}
