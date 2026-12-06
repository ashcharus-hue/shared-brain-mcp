import {
  analyzeAnswerDiagnostics,
  createAnswerDiagnostic,
  recordAnswerDiagnostic
} from "../src/answer-diagnostics.mjs";
import { hybridRecall } from "../src/hybrid-retrieval.mjs";
import { parseCommandPayload } from "../src/command-payload.mjs";

try {
  const payloadText = process.argv.slice(2).join(" ").trim();
  const args = parseCommandPayload(payloadText, { empty: {}, rawKey: "query" });
  if (!args.answer) {
    console.log(JSON.stringify(analyzeAnswerDiagnostics(args), null, 2));
  } else {
    const recall = args.query && !args.evidence && !args.results && args.useRecall !== false
      ? hybridRecall({
        query: args.query,
        limit: args.limit || 6,
        minConfidence: args.minConfidence ?? 0.28,
        rebuildIndex: args.rebuildIndex
      })
      : null;
    const diagnostic = createAnswerDiagnostic({
      check: args,
      result: recall || {},
      answer: args.answer,
      evidence: args.evidence || args.results || recall?.results || [],
      runId: args.diagnosticRunId || args.runId || `cli-answer:${new Date().toISOString()}`,
      source: "answer-diagnostics-cli",
      reportOnly: args.reportOnly !== false
    });
    const recorded = args.record || args.recordDiagnostics
      ? recordAnswerDiagnostic(diagnostic)
      : null;
    console.log(JSON.stringify({ ok: true, diagnostic, recorded }, null, 2));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
