import { toolHandoff } from "../src/handoff.mjs";
import { parseCommandPayload } from "../src/command-payload.mjs";

try {
  const payloadText = process.argv.slice(2).join(" ").trim();
  // Bare text resumes that project; key=value or JSON payloads pass through.
  const args = parseCommandPayload(payloadText, { rawKey: "project" });
  const result = toolHandoff(args);
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
