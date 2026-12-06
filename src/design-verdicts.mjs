import path from "node:path";
import { config, nowIso, slug, toPosix } from "./core.mjs";
import { addDesignExemplar } from "./design-exemplars.mjs";
import { appendJsonl, readJsonl } from "./evidence-ledger.mjs";

const VERDICTS = ["world-class", "pass", "slop"];
const RATCHET_WINDOW = 10;
const BASE_PASS_SCORE = 4;
const RATCHET_PASS_SCORE = 4.5;

export function designVerdictsPath() {
  return path.join(config.paths.root, "data", "design-verdicts.jsonl");
}

export function recordDesignVerdict(args = {}, options = {}) {
  const target = options.target || designVerdictsPath();
  const verdict = String(args.verdict || "").toLowerCase();
  if (!VERDICTS.includes(verdict)) {
    throw new Error(`verdict must be one of: ${VERDICTS.join(", ")}.`);
  }
  const artifact = String(args.artifact || args.benchmarkId || "").trim();
  if (!artifact) {
    throw new Error("artifact (or benchmarkId) is required so the verdict stays traceable to a real output.");
  }
  const reasons = Array.isArray(args.reasons) ? args.reasons.filter(Boolean) : [];
  if (verdict === "slop" && !reasons.length) {
    throw new Error("slop verdicts need at least one reason; the reasons are what update the anti-slop list.");
  }
  const record = {
    id: `${new Date().toISOString().replace(/[-:.]/g, "").replace("T", "-").slice(0, 16)}-${slug(artifact)}`,
    recordedAt: nowIso(),
    verdict,
    artifact,
    category: args.category ? slug(String(args.category)) : null,
    benchmarkId: args.benchmarkId || null,
    reasons,
    slopMarkers: Array.isArray(args.slopMarkers) ? args.slopMarkers : [],
    gradedBy: args.gradedBy || "operator",
    notes: args.notes || ""
  };
  const shouldPromote = verdict === "world-class" && args.promoteToExemplar;
  const exemplarInput = shouldPromote
    ? (args.exemplar && typeof args.exemplar === "object" ? args.exemplar : {})
    : null;
  let exemplarArgs = null;
  if (shouldPromote) {
    exemplarArgs = {
      category: exemplarInput.category || args.category,
      name: exemplarInput.name || artifact,
      url: exemplarInput.url || null,
      source: exemplarInput.source || args.benchmarkId || artifact,
      screenshots: exemplarInput.screenshots || [],
      patterns: exemplarInput.patterns || {},
      license: exemplarInput.license || "local self-authored winning artifact",
      notes: exemplarInput.notes || `Promoted from a ${record.gradedBy} world-class verdict on ${artifact}.`,
      status: "approved",
      approvedBy: record.gradedBy,
      proposedBy: record.gradedBy
    };
    // Pre-validate the exemplar fields BEFORE persisting the verdict so a
    // missing category/name/source cannot leave a verdict on disk that claims
    // a promotion the system failed to complete.
    if (!String(exemplarArgs.category || "").trim()) {
      throw new Error("promoteToExemplar requires a category (pass args.category or args.exemplar.category).");
    }
    if (!String(exemplarArgs.name || "").trim()) {
      throw new Error("promoteToExemplar requires a name (pass args.exemplar.name or a non-empty artifact).");
    }
    if (!String(exemplarArgs.source || exemplarArgs.url || "").trim()) {
      throw new Error("promoteToExemplar requires source or url (pass args.exemplar.source, args.benchmarkId, or artifact).");
    }
  }
  appendJsonl(target, record);
  const result = { ok: true, path: toPosix(target), record };
  if (shouldPromote) {
    result.exemplar = addDesignExemplar(exemplarArgs, { target: options.exemplarsTarget });
  }
  return result;
}

export function designVerdictReport(options = {}) {
  const target = options.target || designVerdictsPath();
  const records = readJsonl(target);
  const byVerdict = { "world-class": 0, pass: 0, slop: 0 };
  const markerCounts = new Map();
  for (const record of records) {
    if (record.verdict in byVerdict) {
      byVerdict[record.verdict] += 1;
    }
    for (const marker of record.slopMarkers || []) {
      const key = typeof marker === "string" ? marker : (marker?.marker || "unspecified");
      markerCounts.set(key, (markerCounts.get(key) || 0) + 1);
    }
  }
  const recent = records.slice(-RATCHET_WINDOW);
  const recentSlop = recent.filter((record) => record.verdict === "slop").length;
  const ratchetReady = records.length >= RATCHET_WINDOW && recentSlop === 0;
  return {
    count: records.length,
    byVerdict,
    topSlopMarkers: [...markerCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([marker, count]) => ({ marker, count })),
    recent: recent.map(({ id, recordedAt, verdict, artifact, category, reasons }) => ({ id, recordedAt, verdict, artifact, category, reasons })),
    ratchet: {
      recommended: ratchetReady,
      window: RATCHET_WINDOW,
      recentSlop,
      passScore: ratchetReady ? RATCHET_PASS_SCORE : BASE_PASS_SCORE,
      message: ratchetReady
        ? `Last ${RATCHET_WINDOW} operator verdicts are slop-free; consider raising the design gate passScore from ${BASE_PASS_SCORE} to ${RATCHET_PASS_SCORE}.`
        : (records.length < RATCHET_WINDOW
          ? `Need ${RATCHET_WINDOW - records.length} more verdict(s) before the ratchet window is full.`
          : `${recentSlop} slop verdict(s) in the last ${RATCHET_WINDOW}; keep passScore at ${BASE_PASS_SCORE} and fix the recorded reasons first.`)
    }
  };
}
