import { parseArgvOptions } from "../src/command-payload.mjs";
import { ingestRecentClaudeSessions } from "../src/claude-session-telemetry.mjs";

try {
  const args = parseArgvOptions(process.argv.slice(2), {
    lookbackHours: 24,
    minAgeMinutes: 5,
    maxFiles: 100
  }, {
    aliases: {
      "--dry-run": { dryRun: true },
      "--preview": { preview: true },
      "--include-records": { includeRecords: true },
      "--include-subagents": { includeSubagents: true },
      "dryRun=true": { dryRun: true },
      "preview=true": { preview: true },
      "includeRecords=true": { includeRecords: true },
      "includeSubagents=true": { includeSubagents: true }
    }
  });
  const result = ingestRecentClaudeSessions(args);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) {
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
