import { runAdHocAnswerDiagnostic } from "./answer-diagnostics-v2-runs.mjs";

export async function toolAnswerDiagnostic(args = {}) {
  return runAdHocAnswerDiagnostic(args);
}
