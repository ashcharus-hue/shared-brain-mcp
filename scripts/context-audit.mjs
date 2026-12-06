import { toolContextAudit } from "../src/context-audit.mjs";
import { parseCommandPayload } from "../src/command-payload.mjs";

try {
  const payloadText = process.argv.slice(2).join(" ").trim();
  const args = parseCommandPayload(payloadText, { empty: { action: "run" }, rawKey: "action" });
  const result = toolContextAudit(args);
  console.log(JSON.stringify(result, null, 2));
  if (result.ok === false) {
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
