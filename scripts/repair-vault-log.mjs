import fs from "node:fs";
import path from "node:path";
import { config } from "../src/core.mjs";
import { backupFile, audit } from "../src/audit.mjs";
import { withFileLock } from "../src/file-lock.mjs";
import { writeFileAtomic } from "../src/stores.mjs";
import { markHybridIndexStale } from "../src/hybrid-retrieval.mjs";

// One log, one rule (operator decision 2026-10-13). The live log has been
// 02-Areas/Shared Brain OS Activity Log.md since May, but SCHEMA.md still told
// agents to append to and read log.md, and log.md carried 29 frozen entries.
// This moves the frozen entries to 04-Archive, leaves log.md as the root hub,
// and points SCHEMA's log rules at the live file. Dry run by default; --apply
// writes with backups and audit entries.
const apply = process.argv.includes("--apply");
const vault = config.paths.obsidian;
const liveLog = "02-Areas/Shared Brain OS Activity Log";
const archiveName = "Vault Log 2026-05 to 2026-06";
const archiveRel = `04-Archive/${archiveName}.md`;
const changes = [];

function governedWrite(target, next, reason) {
  if (apply) {
    const backup = fs.existsSync(target) ? backupFile(target, "vault-log-repair") : null;
    writeFileAtomic(target, next);
    audit({ action: "vault-log-repair", destination: "Obsidian", target, backup, agent: "Claude", source: "Operator request 2026-10-13: one log, one rule", reason, confidence: "high" });
  }
  changes.push(path.relative(vault, target).replace(/\\/g, "/"));
}

// 1. log.md -> hub + archived history
const logPath = path.join(vault, "log.md");
withFileLock(logPath, () => {
  const old = fs.readFileSync(logPath, "utf8");
  const split = old.indexOf("\n---\n");
  if (split < 0 || !/^## \[\d{4}-\d\d-\d\d\]/m.test(old)) return;
  const head = old.slice(0, split).replace("# Historical Vault Log", "# Vault Log").replace(
    "This file preserves historical entries. Current Shared Brain writes are recorded in the activity log below.",
    "Root hub for the vault's logs. Live writes go to the activity log; older entries are archived."
  );
  const history = old.slice(split + 5).trim();
  const hub = `${head.trimEnd()}\n- [[${archiveRel.replace(/\.md$/, "")}|Archived entries 2026-05-25 to 2026-06-08]] - the hand-written log that preceded the activity log.\n`;
  const archive = `---\ntitle: ${archiveName}\ncreated: 2026-05-25\narchived: 2026-10-13\ntype: archive\ntags: [shared-brain, log, historical]\nsources:\n  - log.md (moved 2026-10-13; live log is ${liveLog}.md)\nconfidence: high\n---\n\n# ${archiveName}\n\nHand-written vault log entries that preceded [[${liveLog}|the activity log]]. Moved here unchanged on 2026-10-13.\n\n${history}\n`;
  governedWrite(path.join(vault, archiveRel), archive, "Move the frozen log entries out of the root hub.");
  governedWrite(logPath, hub, "log.md becomes the root hub; history lives in 04-Archive.");
});

// 2. SCHEMA.md -> log rules name the live file
const schemaPath = path.join(vault, "SCHEMA.md");
withFileLock(schemaPath, () => {
  const old = fs.readFileSync(schemaPath, "utf8");
  const next = old
    .replace("3. Read the recent end of `log.md`.", `3. Read the recent end of \`${liveLog}.md\` (the live log; \`log.md\` is the root hub).`)
    .replace(
      "- Every substantive create/update/archive/delete should be appended to `log.md`.",
      `- Every substantive create/update/archive/delete is recorded in \`${liveLog}.md\` (Shared Brain OS appends it; do not append to \`log.md\`, which is the root hub plus a pointer to archived history).`
    );
  if (next !== old) governedWrite(schemaPath, next, "SCHEMA log rules point at the live activity log.");
});

// 3. index.md -> list the archived note
const indexPath = path.join(vault, "index.md");
withFileLock(indexPath, () => {
  const old = fs.readFileSync(indexPath, "utf8");
  const line = `- [[${archiveRel.replace(/\.md$/, "")}]] — Hand-written log entries 2026-05-25 to 2026-06-08, moved out of log.md.`;
  const anchor = "- [[04-Archive/Archive]] — Completed, inactive, or superseded notes.";
  if (old.includes(line) || !old.includes(anchor)) return;
  governedWrite(indexPath, old.replace(anchor, `${anchor}\n${line}`), "Index lists the archived vault log.");
});

if (apply && changes.length) markHybridIndexStale("Vault log repaired.");
console.log(JSON.stringify({ dryRun: !apply, changes }));
