import fs from "node:fs";
import path from "node:path";
import { config, dateOnly } from "../src/core.mjs";
import { backupFile, audit } from "../src/audit.mjs";
import { withFileLock } from "../src/file-lock.mjs";
import { writeFileAtomic } from "../src/stores.mjs";
import { markHybridIndexStale } from "../src/hybrid-retrieval.mjs";

const apply = process.argv.includes("--apply");
const marker = "<!-- shared-brain-navigation -->";
const links = [
  "- [[02-Areas/Shared Brain OS Activity Log|Current activity]] - live maintenance and write history; newest entries at bottom.",
  "- [[02-Areas/Shared Brain Health Dashboard|Health dashboard]] - check report date before treating findings as current.",
  "- [[02-Areas/Shared Brain Project Registry|Project registry]] - current project inventory.",
  "- [[02-Areas/Knowledge Promotion Queue|Open review queue]] - pending work and research refresh blockers."
].join("\n");
const changes = [];
for (const name of ["index.md", "log.md", "SCHEMA.md"]) {
  const target = path.join(config.paths.obsidian, name);
  withFileLock(target, () => {
    const old = fs.readFileSync(target, "utf8");
    if (old.includes(marker)) return;
    let next;
    if (name === "log.md") {
      next = `${marker}\n# Historical Vault Log\n\nThis file preserves historical entries. Current Shared Brain writes are recorded in the activity log below.\n\n${links}\n\n---\n\n${old}`;
    } else {
      const headingEnd = old.indexOf("\n");
      const block = name === "index.md" ? `\n\n${marker}\n## Current status and activity\n\n${links}\n` : `\n\n${marker}\nThis page defines vault structure, not live system status. Open [[02-Areas/Shared Brain OS Activity Log|current activity]] or [[02-Areas/Shared Brain Health Dashboard|health dashboard]] for operational status.\n`;
      next = old.slice(0, headingEnd) + block + old.slice(headingEnd);
      if (name === "index.md") next = next.replace(/> Last updated: [^\r\n]+/, `> Navigation last updated: ${dateOnly()}. Live activity is tracked separately above.`);
    }
    if (apply) {
      const backup = backupFile(target, "vault-navigation-repair");
      writeFileAtomic(target, next);
      audit({ action: "vault-navigation-repair", destination: "Obsidian", target, backup, agent: "Codex", source: "User request: make the fixes, 2026-09-23", reason: "Clarify historical front pages and route readers to live activity.", confidence: "high" });
    }
    changes.push(name);
  });
}
if (apply && changes.length) markHybridIndexStale("Vault navigation repaired.");
console.log(JSON.stringify({ dryRun: !apply, changes }));
