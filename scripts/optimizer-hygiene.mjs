import { runOptimizerHygiene } from "../src/optimizer-hygiene.mjs";
import { parseCommandPayload } from "../src/command-payload.mjs";

try {
  const payloadText = process.argv.slice(2).join(" ").trim();
  const result = runOptimizerHygiene(parseCommandPayload(payloadText, {
    empty: {},
    rawAliases: {
      "dry-run": { dryRun: true },
      plan: { dryRun: true }
    },
    rawKey: "action"
  }));
  console.log(JSON.stringify(result, null, 2));
  if (result.ok === false) {
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
