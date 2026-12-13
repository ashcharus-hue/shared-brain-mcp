import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config, ensureDir, exists, nowIso, toPosix } from "./core.mjs";
import { agentEvidenceSummary } from "./design-evidence.mjs";

const TOOL_SURFACE_STATUS = path.join(config.paths.root, "data", "tool-surface-status.json");

const DOCTRINE_TERMS = [
  {
    key: "design-quality-gate",
    label: "Design Quality Gate",
    terms: ["design quality gate", "render", "screenshot", "score"]
  },
  {
    key: "ai-design-slop-avoidance",
    label: "AI Design Slop Avoidance",
    terms: ["ai design slop", "product-specific", "generic ai"]
  },
  {
    key: "impeccable",
    label: "Impeccable",
    terms: ["impeccable", "teach", "polish", "critique"]
  },
  {
    key: "component-resource-source",
    label: "Component/Resource Source Boundary",
    terms: ["component/resource source", "21st.dev", "copy/adapt", "local adaptation"]
  },
  {
    key: "rendered-qa",
    label: "Rendered QA",
    terms: ["browser", "screenshot", "responsive", "interaction"]
  }
];

const SCORE_KEYS = [
  "productSpecificity",
  "hierarchy",
  "typography",
  "layoutSpacing",
  "colorSurface",
  "statesBehavior",
  "implementationQuality",
  "accessibility",
  "responsiveness",
  "antiSlopOriginality"
];

export const SLOP_MARKERS = [
  "purple-gradient",
  "glassmorphism-default",
  "emoji-as-icons",
  "generic-hero",
  "flat-inter-sameness",
  "cards-in-cards",
  "fake-metrics-decor",
  "template-sameness"
];

const INDEPENDENT_CRITIQUE_SOURCES = [
  "fresh-context",
  "subagent",
  "separate-session",
  "second-model",
  "deterministic-rubric",
  "human"
];

export function evaluateDesignRulebook({ args = {}, mode = "preflight", seriousVisual = false, recall = {}, toolSurface = null, exemplars = null } = {}) {
  const recallReview = reviewDesignRecall(recall);
  const briefReview = reviewDesignBrief(args.designBrief || args.brief, mode, seriousVisual);
  const resourceReview = reviewSourceResources(args.resources || args.sourceResources || [], args.licenseEvidence || {});
  const renderReview = reviewRenderEvidence(args.renderEvidence || {}, mode, { viewportMatrix: args.viewportMatrix || [] });
  const scoreReview = reviewScores(args.scores || {}, mode);
  const accessibilityReview = reviewAccessibility(args.accessibility || args.renderEvidence?.accessibility || {}, mode, seriousVisual);
  const visualRepairReview = reviewVisualRepair({
    visualDiffs: args.visualDiffs || args.renderEvidence?.visualDiffs || [],
    repairLoop: args.repairLoop || {},
    revisionCount: args.revisionCount ?? args.repairCount ?? args.repairLoop?.revisionCount ?? args.repairLoop?.repairCount,
    minRevisions: args.minRevisions
  }, mode, seriousVisual);
  const critiqueReview = reviewIndependentCritique(args.independentCritique || args.critique, mode, seriousVisual);
  const exemplarReview = reviewExemplarComparison({
    comparison: args.exemplarComparison,
    coverage: exemplars?.coverage || null,
    enforce: Boolean(exemplars?.enforceComparison)
  }, mode, seriousVisual);
  const benchmarkReview = reviewBenchmarkTrace(args, mode, seriousVisual);
  const judgeReview = reviewJudgeResults(args.judgeResults || [], mode);
  const agentEfficiencyReview = reviewAgentEfficiencyEvidence(args, mode, seriousVisual);
  const checks = [
    ...recallReview.checks,
    ...briefReview.checks,
    ...resourceReview.checks,
    ...renderReview.checks,
    ...scoreReview.checks,
    ...accessibilityReview.checks,
    ...visualRepairReview.checks,
    ...critiqueReview.checks,
    ...exemplarReview.checks,
    ...benchmarkReview.checks,
    ...judgeReview.checks,
    ...agentEfficiencyReview.checks
  ];
  if (toolSurface) {
    checks.push({
      name: "tool-surface-revalidation",
      ok: toolSurface.ok,
      severity: toolSurface.ok ? "info" : "warning",
      message: toolSurface.ok
        ? "Tool surface checked; no blocking drift found."
        : "Tool surface has warnings; inspect toolSurface.findings before relying on optional routes."
    });
  }
  const hardFails = checks.filter((check) => !check.ok && check.severity === "error");
  const warnings = checks.filter((check) => !check.ok && check.severity !== "error");
  const dimensionScores = {
    designMemoryRecall: recallReview.score,
    designBrief: briefReview.score,
    resourceProvenance: resourceReview.score,
    renderedQa: renderReview.score,
    designScoring: scoreReview.score,
    accessibility: accessibilityReview.score,
    visualRepairLoop: visualRepairReview.score,
    independentCritique: critiqueReview.score,
    exemplarAlignment: exemplarReview.score,
    benchmarkTrace: benchmarkReview.score,
    judgeResults: judgeReview.score,
    agentEfficiencyTrace: agentEfficiencyReview.score,
    toolSurface: toolSurface ? toolSurface.score : 5
  };
  const averageScore = round2(Object.values(dimensionScores).reduce((sum, value) => sum + value, 0) / Object.values(dimensionScores).length);
  return {
    recallReview,
    briefReview,
    resourceReview,
    renderReview,
    scoreReview,
    accessibilityReview,
    visualRepairReview,
    critiqueReview,
    exemplarReview,
    benchmarkReview,
    judgeReview,
    agentEfficiencyReview,
    checks,
    hardFails,
    warnings,
    dimensionScores,
    averageScore,
    requiredNextActions: nextDesignGateActions({
      mode,
      recallReview,
      briefReview,
      resourceReview,
      renderReview,
      scoreReview,
      accessibilityReview,
      visualRepairReview,
      critiqueReview,
      exemplarReview,
      benchmarkReview,
      judgeReview,
      agentEfficiencyReview,
      toolSurface
    })
  };
}

export function reviewDesignRecall(recall) {
  const haystack = JSON.stringify(recall || {}).toLowerCase();
  const matchedDoctrine = [];
  const missingDoctrine = [];
  const checks = [];
  for (const doctrine of DOCTRINE_TERMS) {
    const matched = doctrine.terms.some((term) => haystack.includes(term.toLowerCase()));
    const entry = { key: doctrine.key, label: doctrine.label };
    if (matched) {
      matchedDoctrine.push(entry);
    } else {
      missingDoctrine.push(entry);
    }
    checks.push({
      name: `recall:${doctrine.key}`,
      ok: matched,
      severity: doctrine.key === "design-quality-gate" ? "error" : "warning",
      message: matched ? `Recalled ${doctrine.label}.` : `Missing ${doctrine.label} in preflight recall.`
    });
  }
  const score = round2(1 + (matchedDoctrine.length / DOCTRINE_TERMS.length) * 4);
  return { score, matchedDoctrine, missingDoctrine, checks };
}

export function reviewSourceResources(resources, licenseEvidence = {}) {
  const normalized = Array.isArray(resources) ? resources : [];
  const checks = [];
  for (const [index, resource] of normalized.entries()) {
    const label = resource.name || resource.url || `resource-${index + 1}`;
    const copied = Boolean(resource.copied || resource.exactCopy || resource.usage === "copy" || resource.usage === "copied");
    const hasSource = Boolean(resource.source || resource.url);
    const evidenceKeys = [resource.id, resource.name, resource.url, resource.source].filter(Boolean).map(String);
    const externalLicenseEvidence = evidenceKeys.some((key) => Boolean(licenseEvidence[key]));
    const hasLicense = Boolean(resource.license || resource.licenseStatus || resource.allowedUseStatus || resource.approved === true || resource.licenseEvidence || externalLicenseEvidence);
    const externalFinal = Boolean(resource.sentFullBriefToExternal || resource.externalGeneratedFinal);
    checks.push({
      name: `resource:${index + 1}:source`,
      ok: hasSource,
      severity: "error",
      message: hasSource ? `${label} has source/provenance.` : `${label} is missing source/provenance.`
    });
    if (copied) {
      checks.push({
        name: `resource:${index + 1}:license`,
        ok: hasLicense,
        severity: "error",
        message: hasLicense ? `${label} has license/approval for copied use.` : `${label} is copied but lacks license/approval evidence.`
      });
    }
    checks.push({
      name: `resource:${index + 1}:local-build-boundary`,
      ok: !externalFinal,
      severity: "error",
      message: externalFinal
        ? `${label} appears to be an external final-generation handoff. Use it only as an ingredient.`
        : `${label} respects the retrieval-then-local-build boundary.`
    });
  }
  if (!normalized.length) {
    checks.push({
      name: "resource:no-external-resources",
      ok: true,
      severity: "info",
      message: "No external component/assets/prompts declared."
    });
  }
  const failures = checks.filter((check) => !check.ok).length;
  const score = normalized.length ? Math.max(1, round2(5 - failures * 1.25)) : 5;
  return { score, resources: normalized, licenseEvidence, checks };
}

export function reviewRenderEvidence(evidence, mode, options = {}) {
  const screenshots = Array.isArray(evidence.screenshots) ? evidence.screenshots : [];
  const screenshotEvidence = screenshots.map(verifyScreenshotArtifact);
  const verifiedScreenshots = screenshotEvidence.filter((item) => item.ok);
  const consoleErrors = Array.isArray(evidence.consoleErrors) ? evidence.consoleErrors : [];
  const responsiveChecks = Array.isArray(evidence.responsiveChecks) ? evidence.responsiveChecks : [];
  const viewportMatrix = Array.isArray(options.viewportMatrix) && options.viewportMatrix.length
    ? options.viewportMatrix
    : (Array.isArray(evidence.viewportMatrix) ? evidence.viewportMatrix : []);
  const interactions = Array.isArray(evidence.interactions) ? evidence.interactions : [];
  const qaMode = mode === "qa" || mode === "record" || mode === "benchmark";
  const screenshotsOk = qaMode
    ? screenshots.length > 0 && verifiedScreenshots.length === screenshots.length
    : true;
  const checks = [
    {
      name: "render:screenshots",
      ok: screenshotsOk,
      severity: qaMode ? "error" : "warning",
      message: !screenshots.length
        ? "No screenshot evidence yet."
        : (screenshotsOk ? "Screenshot artifact evidence verified." : "One or more screenshot artifacts are missing or unverified.")
    },
    {
      name: "render:console",
      ok: consoleErrors.length === 0,
      severity: "error",
      message: consoleErrors.length ? "Console errors reported." : "No console errors reported."
    },
    {
      name: "render:responsive",
      ok: responsiveChecks.length > 0 || viewportMatrix.length > 0 || !qaMode,
      severity: qaMode ? "error" : "warning",
      message: responsiveChecks.length || viewportMatrix.length ? "Responsive evidence present." : "No responsive evidence yet."
    },
    {
      name: "render:interactions",
      ok: interactions.length > 0 || !qaMode,
      severity: qaMode ? "error" : "warning",
      message: interactions.length ? "Interaction/state evidence present." : "No interaction/state evidence yet."
    }
  ];
  const failed = checks.filter((check) => !check.ok).length;
  const score = Math.max(1, round2(5 - failed));
  return { score, screenshots, screenshotEvidence, consoleErrors, responsiveChecks, viewportMatrix, interactions, checks };
}

export function screenshotReference(screenshot) {
  if (!screenshot) return null;
  if (typeof screenshot === "string") return screenshot;
  if (typeof screenshot !== "object") return null;
  return screenshot.path || screenshot.file || screenshot.absolutePath || screenshot.url || screenshot.href || null;
}

export function reviewScores(scores, mode) {
  const provided = {};
  const invalid = [];
  const checks = [];
  for (const key of SCORE_KEYS) {
    const value = Number(scores[key]);
    if (Number.isFinite(value)) {
      if (value < 1 || value > 5) {
        invalid.push({ key, value });
      } else {
        provided[key] = value;
      }
    }
  }
  const qaMode = mode === "qa" || mode === "record" || mode === "benchmark";
  const average = Object.values(provided).length
    ? round2(Object.values(provided).reduce((sum, value) => sum + value, 0) / Object.values(provided).length)
    : 0;
  checks.push({
    name: "score:rubric-complete",
    ok: Object.keys(provided).length === SCORE_KEYS.length || !qaMode,
    severity: qaMode ? "error" : "warning",
    message: Object.keys(provided).length === SCORE_KEYS.length
      ? "Full 10-dimension design score provided."
      : "Design score rubric is incomplete."
  });
  checks.push({
    name: "score:pass-threshold",
    ok: average >= 4 || !qaMode,
    severity: qaMode ? "error" : "warning",
    message: average >= 4 ? "Design score passes threshold." : "Design score is below 4.0 or missing."
  });
  checks.push({
    name: "score:rubric-in-range",
    ok: invalid.length === 0,
    severity: "error",
    message: invalid.length
      ? `Out-of-range rubric score(s) (must be 1..5): ${invalid.map((entry) => `${entry.key}=${entry.value}`).join(", ")}.`
      : "All provided rubric scores are within 1..5."
  });
  return {
    score: average || (qaMode ? 1 : 3),
    average,
    provided,
    invalid,
    missing: SCORE_KEYS.filter((key) => !(key in provided)),
    checks
  };
}

export function validateToolSurface(args = {}) {
  const findings = [];
  const commands = [
    { name: "notebooklm-cli", command: "nlm.exe", expected: "present", required: false, alternatePaths: [
      path.join(os.homedir(), "AppData/Local/Python/pythoncore-3.14-64/Scripts/nlm.exe"),
      path.join(os.homedir(), "AppData/Roaming/Python/Python314/Scripts/nlm.exe")
    ] }
  ];
  for (const command of commands) {
    const located = findExecutable(command.command, command.alternatePaths || []);
    const ok = command.expected === "absent" ? !located : Boolean(located);
    findings.push({
      name: command.name,
      kind: "cli",
      expected: command.expected,
      ok,
      path: located ? toPosix(located) : null,
      severity: ok || !command.required ? "info" : "warning",
      message: ok
        ? `${command.name} matches expected ${command.expected}.`
        : `${command.name} does not match expected ${command.expected}.`
    });
  }
  const skillChecks = [
    ["codex:impeccable", path.join(os.homedir(), ".codex/skills/impeccable")],
    ["codex:ui-ux-pro-max", path.join(os.homedir(), ".codex/skills/ui-ux-pro-max")],
    ["codex:gstack", path.join(os.homedir(), ".codex/skills/gstack")],
    ["shared-brain:llm-wiki", config.paths.llmWiki]
  ];
  for (const [name, target] of skillChecks) {
    findings.push({
      name,
      kind: "skill",
      expected: "present",
      ok: exists(target),
      path: toPosix(target),
      severity: exists(target) ? "info" : "warning",
      message: exists(target) ? `${name} skill path exists.` : `${name} skill path is missing.`
    });
  }
  const manifest = {
    generatedAt: nowIso(),
    ok: !findings.some((finding) => !finding.ok && (finding.severity === "error" || finding.severity === "warning")),
    score: round2(1 + (findings.filter((finding) => finding.ok).length / findings.length) * 4),
    manifestHash: sha256(JSON.stringify(findings.map(({ name, kind, expected, ok, path }) => ({ name, kind, expected, ok, path })))),
    findings
  };
  if (args.write) {
    ensureDir(path.dirname(TOOL_SURFACE_STATUS));
    fs.writeFileSync(TOOL_SURFACE_STATUS, JSON.stringify(manifest, null, 2), "utf8");
    manifest.path = toPosix(TOOL_SURFACE_STATUS);
  }
  return manifest;
}

export function reviewAccessibility(accessibility, mode, seriousVisual) {
  const qaMode = mode === "qa" || mode === "record" || mode === "benchmark";
  const evidence = accessibility && typeof accessibility === "object" ? accessibility : {};
  const violationCount = countAccessibilityViolations(evidence);
  const present = Object.keys(evidence).length > 0;
  const required = qaMode && seriousVisual;
  const checks = [
    {
      name: "accessibility:evidence",
      ok: present || !required,
      severity: required ? "error" : "warning",
      message: present ? "Accessibility evidence present." : "No accessibility evidence yet."
    },
    {
      name: "accessibility:violations",
      ok: violationCount === 0,
      severity: "error",
      message: violationCount ? `${violationCount} accessibility violation(s) reported.` : "No accessibility violations reported."
    }
  ];
  const failed = checks.filter((check) => !check.ok).length;
  return {
    score: Math.max(1, round2(5 - failed * 1.5)),
    evidence,
    violationCount,
    checks
  };
}

export function reviewVisualRepair({ visualDiffs = [], repairLoop = {}, revisionCount = null, minRevisions = null } = {}, mode, seriousVisual) {
  const qaMode = mode === "qa" || mode === "record" || mode === "benchmark";
  const diffs = Array.isArray(visualDiffs) ? visualDiffs : [];
  const unresolved = diffs.filter((diff) => {
    const status = String(diff.status || diff.result || "").toLowerCase();
    return diff.failed === true || diff.ok === false || ["fail", "failed", "unresolved", "regression"].includes(status);
  });
  const repairStatus = String(repairLoop.status || repairLoop.result || "").toLowerCase();
  const repairResolved = unresolved.length === 0 || ["resolved", "fixed", "accepted", "baseline-updated"].includes(repairStatus) || repairLoop.resolved === true;
  const revisions = Number.isFinite(Number(revisionCount)) && revisionCount !== null ? Number(revisionCount) : 0;
  const minimum = Number.isFinite(Number(minRevisions)) && minRevisions !== null ? Math.max(0, Number(minRevisions)) : 2;
  const revisionsOk = revisions >= minimum;
  const checks = [
    {
      name: "visual-diff:repair-loop",
      ok: repairResolved || !(qaMode && seriousVisual),
      severity: qaMode && seriousVisual ? "error" : "warning",
      message: repairResolved
        ? "Visual diff repair loop is clear."
        : "Unresolved visual diffs require a repair loop before serious UI work is accepted."
    },
    {
      name: "visual-repair:minimum-revisions",
      ok: revisionsOk || !(qaMode && seriousVisual),
      severity: qaMode && seriousVisual ? "error" : "warning",
      message: revisionsOk
        ? `Revision count ${revisions} meets the minimum of ${minimum} critique->repair rounds.`
        : `Only ${revisions} revision(s) recorded; serious visual work needs at least ${minimum} critique->repair rounds with fresh screenshots before QA can pass.`
    }
  ];
  const failed = checks.filter((check) => !check.ok).length;
  return {
    score: Math.max(1, round2(5 - failed * 2)),
    visualDiffs: diffs,
    unresolved,
    repairLoop,
    revisionCount: revisions,
    minRevisions: minimum,
    checks
  };
}

export function reviewDesignBrief(brief = {}, mode, seriousVisual) {
  const qaMode = mode === "qa" || mode === "record" || mode === "benchmark";
  const required = qaMode && seriousVisual;
  const normalized = brief && typeof brief === "object" ? brief : {};
  const thesis = String(normalized.thesis || "").trim();
  const audience = String(normalized.audience || "").trim();
  const references = Array.isArray(normalized.references) ? normalized.references.filter(Boolean) : [];
  const brandAdjectives = Array.isArray(normalized.brandAdjectives) ? normalized.brandAdjectives.filter(Boolean) : [];
  const thesisSpecific = thesis.length >= 40 && /because/i.test(thesis);
  const checks = [
    {
      name: "brief:thesis",
      ok: thesisSpecific,
      severity: required ? "error" : "warning",
      message: !thesis
        ? "No design thesis. Write one before generating: \"This should feel like [specific product quality] because [specific user/product reason].\""
        : (thesisSpecific
          ? "Design thesis is present and product-specific."
          : "Design thesis is too generic; it must name a specific feel and a because-reason. If it could fit any SaaS product unchanged, rewrite it.")
    },
    {
      name: "brief:audience",
      ok: Boolean(audience),
      severity: required ? "error" : "warning",
      message: audience ? "Audience is named in the design brief." : "No audience named in the design brief."
    },
    {
      name: "brief:references",
      ok: references.length >= 2,
      severity: required ? "error" : "warning",
      message: references.length >= 2
        ? "Named design references provided."
        : "Design brief needs at least 2 named references (approved exemplars, real products, or design systems) before generation."
    },
    {
      name: "brief:brand-adjectives",
      ok: brandAdjectives.length >= 2,
      severity: "warning",
      message: brandAdjectives.length >= 2
        ? "Brand adjectives recorded."
        : "No brand adjectives recorded; pick 2-4 to steer typography, color, and surface decisions."
    }
  ];
  const failed = checks.filter((check) => !check.ok).length;
  return {
    score: Math.max(1, round2(5 - failed * 1.25)),
    thesis: thesis || null,
    audience: audience || null,
    references,
    brandAdjectives,
    checks
  };
}

export function reviewIndependentCritique(critique = {}, mode, seriousVisual) {
  const qaMode = mode === "qa" || mode === "record" || mode === "benchmark";
  const required = qaMode && seriousVisual;
  const normalized = critique && typeof critique === "object" ? critique : {};
  const screenshotsReviewed = Array.isArray(normalized.screenshotsReviewed) ? normalized.screenshotsReviewed : [];
  const performed = normalized.performed === true || screenshotsReviewed.length > 0;
  const source = String(normalized.source || "").toLowerCase();
  const independentSource = INDEPENDENT_CRITIQUE_SOURCES.includes(source);
  const slopFindings = normalizeSlopFindings(normalized);
  const unresolvedSlop = slopFindings.filter((finding) => !["resolved", "fixed", "accepted-intentional"].includes(finding.status));
  const checks = [
    {
      name: "critique:performed",
      ok: performed || !qaMode,
      severity: required ? "error" : "warning",
      message: performed
        ? "Independent screenshot critique performed."
        : "No independent critique; a reviewer that did not generate the design must judge the rendered screenshots (pixels only, no generation reasoning) before QA can pass."
    },
    {
      name: "critique:independent-source",
      ok: !qaMode || !performed || independentSource,
      severity: required ? "error" : "warning",
      message: !performed
        ? "Critique source is checked once a critique is performed."
        : (independentSource
          ? `Critique source "${source}" is independent of the generator.`
          : `Critique source "${source || "unknown"}" is not independent; use one of: ${INDEPENDENT_CRITIQUE_SOURCES.join(", ")}.`)
    },
    {
      name: "critique:slop-markers-resolved",
      ok: unresolvedSlop.length === 0,
      severity: "error",
      message: unresolvedSlop.length
        ? `${unresolvedSlop.length} unresolved slop marker(s): ${unresolvedSlop.map((finding) => finding.marker).join(", ")}. Repair before delivery.`
        : "No unresolved slop markers."
    }
  ];
  const failed = checks.filter((check) => !check.ok).length;
  return {
    score: Math.max(1, round2(5 - failed * 2)),
    performed,
    source: source || null,
    screenshotsReviewed,
    slopFindings,
    unresolvedSlop,
    checks
  };
}

export function reviewExemplarComparison({ comparison = [], coverage = null, enforce = false } = {}, mode, seriousVisual) {
  const qaMode = mode === "qa" || mode === "record" || mode === "benchmark";
  const normalized = Array.isArray(comparison) ? comparison : [];
  const approvedCount = Number(coverage?.approved || 0);
  const required = qaMode && seriousVisual && enforce && approvedCount > 0;
  const below = normalized.filter((entry) => ["below", "not-same-league", "worse"].includes(String(entry.verdict || "").toLowerCase()));
  const checks = [
    {
      name: "exemplar:comparison-present",
      ok: normalized.length > 0 || !qaMode || !seriousVisual,
      severity: required ? "error" : "warning",
      message: normalized.length
        ? "Exemplar comparison evidence present."
        : (approvedCount > 0
          ? `No exemplar comparison; judge the screenshots side-by-side against the ${approvedCount} approved exemplar(s) for category "${coverage.category}".`
          : (coverage
            ? `No approved exemplars for category "${coverage.category}" yet; ingest and approve world-class references so comparison has a target.`
            : "No exemplar comparison provided (report-only until the exemplar library is seeded)."))
    },
    {
      name: "exemplar:same-league",
      ok: below.length === 0,
      severity: enforce ? "error" : "warning",
      message: below.length
        ? `${below.length} exemplar comparison(s) judged the output below the exemplar league; revise before delivery.`
        : "No below-league exemplar verdicts."
    }
  ];
  const failed = checks.filter((check) => !check.ok).length;
  return {
    score: Math.max(1, round2(5 - failed * 2)),
    comparison: normalized,
    coverage,
    enforce,
    belowLeague: below,
    checks
  };
}

function normalizeSlopFindings(critique) {
  const raw = [
    ...(Array.isArray(critique.slopMarkers) ? critique.slopMarkers : []),
    ...(Array.isArray(critique.unresolvedFindings) ? critique.unresolvedFindings : [])
  ];
  const canonical = new Set(SLOP_MARKERS);
  return raw.map((entry) => {
    let marker;
    let status;
    if (typeof entry === "string") {
      marker = entry;
      status = "open";
    } else if (entry && typeof entry === "object") {
      marker = entry.marker || entry.name || "unspecified";
      status = String(entry.status || "open").toLowerCase();
    } else {
      marker = "unspecified";
      status = "open";
    }
    const normalizedMarker = String(marker || "").trim();
    const isCanonical = canonical.has(normalizedMarker);
    return {
      marker: normalizedMarker || "unspecified",
      status,
      canonical: isCanonical,
      ...(normalizedMarker && !isCanonical ? { warning: `Non-canonical slop marker "${normalizedMarker}"; expected one of: ${SLOP_MARKERS.join(", ")}.` } : {})
    };
  });
}

export function reviewBenchmarkTrace(args = {}, mode, seriousVisual) {
  const qaMode = mode === "qa" || mode === "record" || mode === "benchmark";
  const required = qaMode && seriousVisual;
  const hasBenchmark = Boolean(args.recordBenchmark);
  const hasContext = Boolean(args.contextPacketId || args.contextPacket);
  const checks = [
    {
      name: "benchmark:recording",
      ok: hasBenchmark || !required,
      severity: required ? "error" : "warning",
      message: hasBenchmark ? "Benchmark recording requested." : "Serious UI QA requires benchmark recording."
    },
    {
      name: "context-packet:present",
      ok: hasContext || !required,
      severity: required ? "error" : "warning",
      message: hasContext ? "Context packet evidence present." : "Serious UI QA requires a Design Context Packet id."
    }
  ];
  const failed = checks.filter((check) => !check.ok).length;
  return { score: Math.max(1, 5 - failed * 2), recordBenchmark: hasBenchmark, contextPacketId: args.contextPacketId || null, checks };
}

export function reviewJudgeResults(results, mode) {
  const normalized = Array.isArray(results) ? results : [];
  const failures = normalized.filter((item) => item.ok === false || String(item.status || "").toLowerCase() === "fail");
  const checks = [
    {
      name: "judge-results:failures",
      ok: failures.length === 0,
      severity: "error",
      message: failures.length ? `${failures.length} judge result(s) failed.` : "No judge-result failures reported."
    }
  ];
  return { score: failures.length ? 1 : 5, results: normalized, failures, checks };
}

export function reviewAgentEfficiencyEvidence(args = {}, mode, seriousVisual) {
  const qaMode = mode === "qa" || mode === "record" || mode === "benchmark";
  const seriousAgentWork = seriousVisual || Boolean(args.behaviorChanged) || /(agent|routing|prompt|skill|tool|mcp|subagent|codex|shared brain|eval|benchmark|telemetry|trace)/i.test(
    [args.prompt, args.artifactType, args.project].filter(Boolean).join(" ")
  );
  const required = qaMode && seriousAgentWork;
  const evidence = agentEvidenceSummary(args);
  const checks = [
    {
      name: "agent:plan",
      ok: evidence.planPresent || !required,
      severity: required ? "error" : "warning",
      message: evidence.planPresent ? "Ask/plan evidence present." : "Serious agent work needs a short Ask Mode or implementation plan."
    },
    {
      name: "agent:trace",
      ok: evidence.traceSummary.steps > 0 || evidence.traceSummary.toolTimeline > 0 || !required,
      severity: required ? "error" : "warning",
      message: evidence.traceSummary.steps || evidence.traceSummary.toolTimeline ? "Trace or tool timeline evidence present." : "Serious agent work needs trace steps or a tool-call timeline."
    },
    {
      name: "agent:verification-command",
      ok: evidence.verificationPresent || !required,
      severity: required ? "error" : "warning",
      message: evidence.verificationPresent ? "Verification evidence present." : "Serious agent work needs a test, browser, or verification command."
    },
    {
      name: "agent:behavior-eval",
      ok: !args.behaviorChanged || evidence.evalPresent,
      severity: args.behaviorChanged ? "error" : "warning",
      message: args.behaviorChanged ? (evidence.evalPresent ? "Behavior change has eval/judge evidence." : "Behavior changes need eval, judge, or trace-grade evidence.") : "No behavior-change eval required."
    }
  ];
  const failed = checks.filter((check) => !check.ok).length;
  return {
    score: Math.max(1, round2(5 - failed * 1.25)),
    checks,
    verification: evidence.verification,
    traceSummary: evidence.traceSummary,
    planPresent: evidence.planPresent
  };
}

export function nextDesignGateActions({
  mode,
  recallReview,
  briefReview,
  resourceReview,
  renderReview,
  scoreReview,
  accessibilityReview,
  visualRepairReview,
  critiqueReview,
  exemplarReview,
  benchmarkReview,
  judgeReview,
  agentEfficiencyReview,
  toolSurface
}) {
  const actions = [];
  for (const item of recallReview.missingDoctrine) {
    actions.push(`Recall or inspect ${item.label} before building.`);
  }
  for (const check of [
    ...(briefReview?.checks || []),
    ...resourceReview.checks,
    ...renderReview.checks,
    ...scoreReview.checks,
    ...(accessibilityReview?.checks || []),
    ...(visualRepairReview?.checks || []),
    ...(critiqueReview?.checks || []),
    ...(exemplarReview?.checks || []),
    ...(benchmarkReview?.checks || []),
    ...(judgeReview?.checks || []),
    ...(agentEfficiencyReview?.checks || [])
  ]) {
    if (!check.ok) {
      actions.push(check.message);
    }
  }
  if (toolSurface && !toolSurface.ok) {
    actions.push("Refresh or document tool-surface drift before relying on optional routes.");
  }
  if (mode === "preflight") {
    actions.push("After implementation, rerun this gate in qa mode with screenshots, responsive checks, interactions, the 10-dimension score, the design brief, an independent critique, and at least the minimum critique->repair rounds.");
  }
  return [...new Set(actions)];
}

export function isSeriousVisualTask({ mode, prompt, artifactType }) {
  const text = [mode, prompt, artifactType].filter(Boolean).join(" ").toLowerCase();
  return /(serious|premium|impeccable|top-notch|ui|ux|frontend|website|app|dashboard|receipt|invoice|landing|portfolio|product page|component|visual)/.test(text);
}

function verifyScreenshotArtifact(screenshot) {
  const ref = screenshotReference(screenshot);
  if (!ref) {
    return { ok: false, ref: null, reason: "missing-reference" };
  }
  if (/^data:image\//i.test(ref)) {
    return { ok: true, ref: "data:image", reason: "inline-image" };
  }
  if (/^https?:\/\//i.test(ref)) {
    return screenshot && typeof screenshot === "object" && (screenshot.verified === true || screenshot.captured === true)
      ? { ok: true, ref, reason: "remote-declared-verified" }
      : { ok: false, ref, reason: "remote-url-needs-explicit-verification" };
  }
  const target = path.isAbsolute(ref) ? ref : path.resolve(config.paths.root, ref);
  const imageFile = inspectLocalScreenshotFile(target);
  if (!imageFile.ok) {
    return { ok: false, ref: toPosix(target), reason: imageFile.reason };
  }
  if (typeof screenshot === "object") {
    if (screenshot.ok === false || screenshot.exists === false || screenshot.verified === false) {
      return { ok: false, ref, reason: "explicitly-unverified" };
    }
  }
  return { ok: true, ref: toPosix(target), reason: imageFile.reason };
}

function inspectLocalScreenshotFile(target) {
  if (!exists(target)) {
    return { ok: false, reason: "file-missing" };
  }
  let fd = null;
  try {
    const buffer = Buffer.alloc(16);
    fd = fs.openSync(target, "r");
    const bytesRead = fs.readSync(fd, buffer, 0, 16, 0);
    fs.closeSync(fd);
    fd = null;
    const header = buffer.subarray(0, bytesRead);
    const isPng = header.length >= 8
      && header[0] === 0x89
      && header[1] === 0x50
      && header[2] === 0x4e
      && header[3] === 0x47
      && header[4] === 0x0d
      && header[5] === 0x0a
      && header[6] === 0x1a
      && header[7] === 0x0a;
    const isJpeg = header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
    const isWebp = header.length >= 12
      && header.subarray(0, 4).toString("ascii") === "RIFF"
      && header.subarray(8, 12).toString("ascii") === "WEBP";
    const isGif = header.length >= 6 && ["GIF87a", "GIF89a"].includes(header.subarray(0, 6).toString("ascii"));
    return isPng || isJpeg || isWebp || isGif
      ? { ok: true, reason: "image-file-verified" }
      : { ok: false, reason: "file-is-not-image" };
  } catch {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    return { ok: false, reason: "file-unreadable" };
  }
}

function findExecutable(command, alternatePaths = []) {
  for (const target of alternatePaths) {
    if (exists(target)) {
      return path.resolve(target);
    }
  }
  const pathEntries = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const extensions = process.platform === "win32"
    ? String(process.env.PATHEXT || ".EXE;.CMD;.BAT").split(";")
    : [""];
  for (const entry of pathEntries) {
    const candidates = process.platform === "win32" && !path.extname(command)
      ? extensions.map((ext) => path.join(entry, command + ext.toLowerCase()))
      : [path.join(entry, command)];
    for (const candidate of candidates) {
      if (exists(candidate)) {
        return path.resolve(candidate);
      }
    }
  }
  return null;
}

function countAccessibilityViolations(evidence) {
  if (Array.isArray(evidence.violations)) {
    return evidence.violations.length;
  }
  if (Array.isArray(evidence.axeViolations)) {
    return evidence.axeViolations.length;
  }
  for (const key of ["violationCount", "violationsCount", "axeViolationCount"]) {
    if (Number.isFinite(Number(evidence[key]))) {
      return Number(evidence[key]);
    }
  }
  if (evidence.ok === false || evidence.passed === false) {
    return 1;
  }
  return 0;
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function round2(value) {
  return Math.round(Number(value) * 100) / 100;
}
