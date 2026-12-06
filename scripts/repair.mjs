import { toolHealthRepair } from "../src/tool-maintenance.mjs";

console.log(JSON.stringify(await toolHealthRepair({
  dryRun: process.argv.includes("--dry-run"),
  source: "Shared Brain OS repair script",
  reason: "Run safe mechanical health repairs requested by the user.",
  confidence: "high",
  agent: "shared-brain-repair-script"
}), null, 2));
