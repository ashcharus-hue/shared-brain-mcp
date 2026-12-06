import { runDreamMaintenance } from "../src/dream-maintenance.mjs";
import { parseArgvOptions } from "../src/command-payload.mjs";

try {
  const args = parseArgvOptions(process.argv.slice(2), {}, {
    aliases: {
      "--decide": { maintain: true },
      "--failover": { maintainer: "Claude-failover" },
      "--antigravity": { maintainer: "Antigravity" },
      "--safe": { mode: "safe" },
      "--preview": { mode: "preview" },
      "--project-sync": { includeProjectSync: true },
      "--no-project-sync": { noProjectSync: true },
      "--write-dashboard": { writeDashboard: true },
      "--apply-repairs": { applyRepairs: true },
      "--full-reindex": { fullReindex: true },
      "--no-record": { record: false }
    }
  });
  const result = await runDreamMaintenance(args);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) {
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
