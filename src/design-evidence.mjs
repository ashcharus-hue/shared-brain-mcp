export function normalizeTrace(trace) {
  if (Array.isArray(trace)) {
    return { steps: trace };
  }
  return trace && typeof trace === "object" && !Array.isArray(trace) ? trace : null;
}

export function traceSummary(trace) {
  const normalized = normalizeTrace(trace);
  return {
    steps: Array.isArray(normalized?.steps) ? normalized.steps.length : 0,
    toolTimeline: Array.isArray(normalized?.toolTimeline) ? normalized.toolTimeline.length : 0
  };
}

export function hasTraceEvidence(trace) {
  const summary = traceSummary(trace);
  return summary.steps > 0 || summary.toolTimeline > 0;
}

export function agentEvidenceSummary(args = {}) {
  const trace = normalizeTrace(args.trace);
  const summary = traceSummary(trace);
  const verification = args.verification && typeof args.verification === "object" && !Array.isArray(args.verification)
    ? args.verification
    : {};
  const testEvidence = Array.isArray(args.testEvidence) ? args.testEvidence : [];
  const browserEvidence = Array.isArray(args.browserEvidence) ? args.browserEvidence : [];
  const renderResponsiveChecks = Array.isArray(args.renderEvidence?.responsiveChecks) ? args.renderEvidence.responsiveChecks.length : 0;
  const verificationCommand = String(args.verificationCommand || "").trim();
  const evalPresent = Boolean(args.evalRecordId || args.metrics?.evalRecordId || args.judgeResults?.length);
  const normalizedVerification = {
    screenshots: Number(verification.screenshots || 0) + (Array.isArray(args.renderEvidence?.screenshots) ? args.renderEvidence.screenshots.length : 0),
    browserChecks: Number(verification.browserChecks || 0) + browserEvidence.length + renderResponsiveChecks,
    testCommands: Number(verification.testCommands || 0) + testEvidence.length + (verificationCommand ? 1 : 0),
    consoleChecks: Number(verification.consoleChecks || 0) + (Array.isArray(args.renderEvidence?.consoleErrors) ? 1 : 0),
    evals: Number(verification.evals || 0) + (evalPresent ? 1 : 0)
  };
  const planText = String(args.askModePlan || args.agentPlan || args.plan || "").trim();
  return {
    planPresent: Boolean(planText),
    trace,
    traceSummary: summary,
    verification: normalizedVerification,
    verificationPresent: hasVerificationEvidence(normalizedVerification, args),
    evalPresent
  };
}

export function hasVerificationEvidence(verification, record = {}) {
  const summary = verification && typeof verification === "object" && !Array.isArray(verification) ? verification : {};
  return Number(summary.screenshots || 0) > 0
    || Number(summary.browserChecks || 0) > 0
    || Number(summary.testCommands || 0) > 0
    || Number(summary.consoleChecks || 0) > 0
    || Number(summary.evals || 0) > 0
    || Boolean(record.verificationCommand)
    || Array.isArray(record.testEvidence) && record.testEvidence.length > 0
    || Array.isArray(record.browserEvidence) && record.browserEvidence.length > 0;
}

export function normalizeHardFails(record, { trace, verification } = {}) {
  const hardFails = Array.isArray(record.hardFails) ? record.hardFails : [];
  return hardFails.filter((failure) => {
    const name = typeof failure === "string" ? failure : failure?.name;
    if (name === "agent:trace") {
      return !hasTraceEvidence(trace);
    }
    if (name === "agent:verification-command") {
      return !hasVerificationEvidence(verification, record);
    }
    return true;
  });
}

export function isHistoricalDisposition(record) {
  const status = String(record.metadata?.optimizerDisposition?.status || record.raw?.metadata?.optimizerDisposition?.status || "").toLowerCase();
  return ["historical-superseded", "historical-resolved", "archived", "superseded", "resolved-historical"].includes(status);
}
