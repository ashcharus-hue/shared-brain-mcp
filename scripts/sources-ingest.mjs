import { toolSourceIngest } from "../src/intelligence-registry.mjs";
import { parseCommandPayload } from "../src/command-payload.mjs";

try {
  const payloadText = process.argv.slice(2).join(" ").trim();
  const args = parseCommandPayload(payloadText, {
    empty: { sources: [], approved: false },
    rawValue: (value) => ({ source: { url: value }, approved: false })
  });
  const result = toolSourceIngest(args);
  console.log(JSON.stringify(result, null, 2));
  if (result.ok === false && result.approvedCount === 0 && result.quarantinedCount === 0) {
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
