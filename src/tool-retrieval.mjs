import { buildHybridIndex, hybridRecall } from "./hybrid-retrieval.mjs";
import { createRetrievalDiagnostic, recordRetrievalDiagnostic } from "./retrieval-diagnostics.mjs";

export async function toolRecall(args = {}) {
  const result = hybridRecall(args);
  if (!args.recordDiagnostics) {
    return result;
  }
  const diagnostic = createRetrievalDiagnostic({
    check: args,
    result,
    runId: args.diagnosticRunId || `ad-hoc-recall:${new Date().toISOString()}`,
    source: "shared_brain_recall"
  });
  recordRetrievalDiagnostic(diagnostic);
  return { ...result, diagnostic };
}

export async function toolReindex(args = {}) {
  return buildHybridIndex(args);
}
