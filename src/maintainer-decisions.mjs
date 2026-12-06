import fs from "node:fs";
import path from "node:path";
import { config, exists, nowIso, toPosix } from "./core.mjs";

const DEFAULT_DECISIONS_PATH = path.join(config.paths.root, "data", "maintainer-decisions.json");

export function maintainerDecisionsPath() {
  return DEFAULT_DECISIONS_PATH;
}

export function readMaintainerDecisions(args = {}) {
  const target = args.decisionsTarget || args.maintainerDecisionsTarget || DEFAULT_DECISIONS_PATH;
  if (!exists(target)) {
    return {
      ok: true,
      path: toPosix(target),
      generatedAt: nowIso(),
      decisions: {}
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(target, "utf8"));
  } catch (error) {
    return {
      ok: false,
      path: toPosix(target),
      generatedAt: nowIso(),
      parseError: error.message,
      decisions: {}
    };
  }
  return {
    ok: true,
    path: toPosix(target),
    generatedAt: parsed.generatedAt || parsed.updatedAt || null,
    ...parsed,
    decisions: parsed.decisions && typeof parsed.decisions === "object" ? parsed.decisions : {}
  };
}

export function maintainerDecision(key, args = {}) {
  return readMaintainerDecisions(args).decisions[key] || null;
}

export function decisionStatus(key, args = {}) {
  return String(maintainerDecision(key, args)?.status || "").toLowerCase();
}

export function isRetrievalV1Frozen(args = {}) {
  return decisionStatus("retrievalEvidenceV1", args) === "frozen";
}

export function isAnswerBuilderShadowLiveRecordingEnabled(args = {}) {
  const decision = maintainerDecision("answerBuilderShadowLiveDiagnostics", args);
  return String(decision?.status || "").toLowerCase() === "enabled-report-only"
    && decision.recordDiagnostics === true
    && decision.reportOnly !== false;
}
