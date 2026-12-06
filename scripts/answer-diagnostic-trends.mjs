import { analyzeAnswerDiagnosticTrends } from "../src/answer-diagnostic-trends.mjs";
import { parseCommandPayload } from "../src/command-payload.mjs";

try {
  const payloadText = process.argv.slice(2).join(" ").trim();
  const args = parseCommandPayload(payloadText, { empty: {}, rawKey: "query" });
  console.log(JSON.stringify(analyzeAnswerDiagnosticTrends(args), null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
