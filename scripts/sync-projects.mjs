import { syncProjectRegistry } from "../src/project-registry.mjs";

try {
  const result = syncProjectRegistry({
    source: "Scheduled Shared Brain project sync",
    reason: "Keep the durable Project Registry and Knowledge Graph current from Codex Desktop.",
    confidence: "high",
    agent: "scheduled-shared-brain-sync"
  });

  console.log(JSON.stringify(result, null, 2));
  if (result && result.ok === false) {
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
