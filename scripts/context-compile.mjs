import { compileContextPacket } from "../src/context-packet.mjs";
import { parseCommandPayload } from "../src/command-payload.mjs";

try {
  const payloadText = process.argv.slice(2).join(" ").trim();
  const args = parseCommandPayload(payloadText, { rawKey: "query" });
  const result = compileContextPacket(args);
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
