import path from "node:path";
import { config, exists, fileStamp, nowIso, toPosix } from "./core.mjs";
import { readJsonl, replaceJsonl, rotateRecords, writeJsonlArchive } from "./evidence-ledger.mjs";

const CONTEXT_PACKETS = path.join(config.paths.root, "data", "context-packets.jsonl");
const DESIGN_BENCHMARK_RESULTS = path.join(config.paths.root, "data", "design-benchmark-results.jsonl");
const DEFAULT_KEEP_COMPACT_LATEST = 8;

const DEFAULT_DISPOSITIONS = [
  {
    id: "20260603-1502403-shared-brain-os-command-center-quiet-pptx-qa",
    status: "historical-superseded",
    successorId: "20260603-1504044-shared-brain-os-command-center-quiet-pptx-qa",
    reason: "Initial quiet PPTX pass lacked interaction/state evidence; later quiet PPTX QA passed."
  },
  {
    id: "20260604-2015584-eggops-ledger-finish-app-preflight",
    status: "historical-superseded",
    successorId: "20260604-2033569-eggops-ledger-finished-app-qa",
    reason: "Preflight exposed missing source/provenance on local files; later finished-app QA passed with explicit provenance."
  },
  {
    id: "20260603-1403419-shared-brain-os-command-center-deck-qa",
    status: "historical-resolved",
    successorId: null,
    reason: "Deck passed after overflow/meta-text repair; keep as a resolved repair-loop lesson, not an active failure."
  },
  {
    id: "20260606-1848437-ui-repair-packet-receipt-benchmark",
    status: "historical-superseded",
    successorId: "20260606-1859160-ui-repair-packet-receipt-benchmark",
    reason: "Initial UI Repair Packet benchmark passed machine gates but visual inspection caught mobile line-item clipping; later benchmark repaired the mobile layout."
  },
  {
    id: "20260609-0107419-workspace-lab-10-local-business-samples-from-webdesignsphere-captured-research",
    status: "historical-resolved",
    successorId: null,
    reason: "Record has screenshot, browser, console, eval, and trace evidence, but predates explicit agentPlan persistence. Keep the lesson historical while requiring agentPlan on future serious design benchmarks."
  },
  {
    id: "20260611-0417366-course-planner-teacher-review-pack-print-html",
    status: "historical-superseded",
    successorId: "20260611-0418349-course-planner-teacher-review-pack-print-html",
    reason: "Initial gate failed; later rerun passed."
  },
  {
    id: "20260611-1037493-patchwright-mvp-vertical-slice-liquid-glass-solarpunk-learning-game",
    status: "historical-superseded",
    successorId: "20260611-1039143-patchwright-mvp-vertical-slice-liquid-glass-solarpunk-learning-game",
    reason: "Initial gate failed; later rerun passed."
  },
  {
    id: "20260625-1248394-workspace-lab-carousel-post-038-qa-record-not-a-system-8-slides-objection-flip",
    status: "historical-superseded",
    successorId: "20260625-1250413-workspace-lab-carousel-post-038-qa-record-not-a-system-8-slides-objection-flip",
    reason: "Initial gate failed; later rerun passed."
  },
  {
    id: "20260625-1249457-workspace-lab-carousel-post-038-qa-record-not-a-system-8-slides-objection-flip",
    status: "historical-superseded",
    successorId: "20260625-1250413-workspace-lab-carousel-post-038-qa-record-not-a-system-8-slides-objection-flip",
    reason: "Initial gate failed; later rerun passed."
  },
  {
    id: "20260701-2234505-northside-print-tutorial-sheets-2026-07",
    status: "historical-superseded",
    successorId: "20260701-2236265-northside-print-tutorial-sheets-2026-07",
    reason: "Initial gate failed; later rerun passed."
  },
  {
    id: "20260701-2235537-northside-print-tutorial-sheets-2026-07",
    status: "historical-superseded",
    successorId: "20260701-2236265-northside-print-tutorial-sheets-2026-07",
    reason: "Initial gate failed; later rerun passed."
  },
  {
    id: "20260710-1136276-study-os-soft-clay-full-app-reskin",
    status: "historical-superseded",
    successorId: "20260710-1137515-study-os-soft-clay-full-app-reskin",
    reason: "Initial gate failed; later rerun passed."
  },
  {
    id: "20260719-0807449-post-061-reel-v2-ui-graphics",
    status: "historical-superseded",
    successorId: "20260719-0808412-post-061-reel-v2-ui-graphics-final",
    reason: "Initial gate failed; later rerun passed."
  },
  {
    id: "20260720-0957593-northside-admin-3tab-restructure-2026-07-20",
    status: "historical-superseded",
    successorId: "20260720-0959386-northside-admin-3tab-restructure-2026-07-20",
    reason: "Initial gate failed; later rerun passed."
  },
  {
    id: "20260803-0922375-qr-menu-landing-mockup-2026-08-03",
    status: "historical-superseded",
    successorId: "20260803-0923075-qr-menu-landing-mockup-2026-08-03",
    reason: "Initial gate failed; later rerun passed."
  },
  {
    id: "20260803-1028060-owner-availability-mockup-light-2026-08-03",
    status: "historical-superseded",
    successorId: "20260803-1028297-owner-availability-mockup-light-2026-08-03",
    reason: "Initial gate failed; later rerun passed."
  }
];

export function runOptimizerHygiene(args = {}) {
  const dryRun = Boolean(args.dryRun);
  const generatedAt = nowIso();
  const stamp = fileStamp();
  const backupDir = path.join(config.paths.backups, `optimizer-hygiene-${stamp}`);
  const archiveDir = path.join(config.paths.root, "data", "archive");
  const results = [];

  if (args.contextPackets !== false) {
    results.push(compactContextPackets({
      dryRun,
      generatedAt,
      backupDir,
      archiveDir,
      keepFullLatest: Number(args.keepFullLatest || 0),
      keepCompactLatest: nonNegativeInteger(args.keepCompactLatest, DEFAULT_KEEP_COMPACT_LATEST)
    }));
  }
  if (args.designBenchmarks !== false) {
    results.push(markDesignBenchmarkDispositions({ dryRun, generatedAt, backupDir, dispositions: args.dispositions || DEFAULT_DISPOSITIONS }));
  }

  const summary = results.reduce((acc, result) => {
    acc.changed += result.changed ? 1 : 0;
    acc.archivedRecords += result.archivedRecords || 0;
    acc.compactedRecords += result.compactedRecords || 0;
    acc.rotatedRecords += result.rotatedRecords || 0;
    acc.markedRecords += result.markedRecords || 0;
    return acc;
  }, {
    changed: 0,
    archivedRecords: 0,
    compactedRecords: 0,
    rotatedRecords: 0,
    markedRecords: 0
  });

  return {
    ok: true,
    generatedAt,
    dryRun,
    backupDir: dryRun || summary.changed === 0 ? null : toPosix(backupDir),
    summary,
    results
  };
}

function compactContextPackets({ dryRun, generatedAt, backupDir, archiveDir, keepFullLatest, keepCompactLatest }) {
  const result = {
    action: "compact-context-packets",
    path: toPosix(CONTEXT_PACKETS),
    exists: exists(CONTEXT_PACKETS),
    changed: false,
    records: 0,
    activeRecords: 0,
    archivedRecords: 0,
    compactedRecords: 0,
    rotatedRecords: 0,
    backup: null,
    archive: null,
    summaryArchive: null
  };
  if (!result.exists) return result;

  const records = readJsonl(CONTEXT_PACKETS);
  result.records = records.length;
  if (!records.length) return result;

  const fullKeepStart = Math.max(0, records.length - Math.max(0, keepFullLatest));
  const compacted = records.map((record, index) => {
    if (record.compacted === true) return compactExistingContextPacket(record, { generatedAt });
    if (index >= fullKeepStart && keepFullLatest > 0) return record;
    return compactContextPacket(record, {
      generatedAt,
      archivePath: toPosix(path.join(archiveDir, `context-packets-full-${fileStamp()}.jsonl`)),
      archiveIndex: index
    });
  });

  const compactKeepStart = Math.max(0, compacted.length - Math.max(0, keepCompactLatest));
  const compactChanged = compacted.some((record, index) => JSON.stringify(record) !== JSON.stringify(records[index]));
  result.activeRecords = compacted.length - compactKeepStart;
  result.rotatedRecords = compactKeepStart;
  result.changed = compactChanged || result.rotatedRecords > 0;
  result.archivedRecords = compactChanged && records.some((record) => record.compacted !== true) ? records.length : 0;
  result.compactedRecords = compacted.filter((record) => record.compacted === true).length;
  if (!result.changed || dryRun) return result;

  const archive = result.archivedRecords > 0
    ? writeJsonlArchive(records, { archiveDir, prefix: "context-packets-full" })
    : null;
  const archivePosix = archive?.path || null;
  const withArchivePath = compacted.map((record) => record.compacted ? {
    ...record,
    archive: {
      ...(record.archive || {}),
      path: archivePosix || record.archive?.path || record.metadata?.optimizerHygiene?.fullPayloadArchive || null
    },
    metadata: {
      ...(record.metadata || {}),
      optimizerHygiene: {
        ...(record.metadata?.optimizerHygiene || {}),
        fullPayloadArchive: archivePosix || record.metadata?.optimizerHygiene?.fullPayloadArchive || record.archive?.path || null
      }
    }
  } : record);
  const { active, rotated } = rotateRecords(withArchivePath, keepCompactLatest);
  const summaryArchive = rotated.length > 0
    ? writeJsonlArchive(rotated, { archiveDir, prefix: "context-packets-summaries" })
    : null;
  const write = replaceJsonl(CONTEXT_PACKETS, active, { backupDir, backupName: "context-packets.jsonl" });
  result.backup = write.backup;
  result.archive = archivePosix;
  result.summaryArchive = summaryArchive?.path || null;
  return result;
}

function markDesignBenchmarkDispositions({ dryRun, generatedAt, backupDir, dispositions }) {
  const result = {
    action: "mark-design-benchmark-dispositions",
    path: toPosix(DESIGN_BENCHMARK_RESULTS),
    exists: exists(DESIGN_BENCHMARK_RESULTS),
    changed: false,
    records: 0,
    markedRecords: 0,
    unverifiedDispositions: 0,
    unverifiedDispositionIds: [],
    backup: null
  };
  if (!result.exists) return result;

  const records = readJsonl(DESIGN_BENCHMARK_RESULTS);
  result.records = records.length;
  const recordsById = new Map(records.map((record) => [record.id, record]));
  const byId = new Map((Array.isArray(dispositions) ? dispositions : DEFAULT_DISPOSITIONS).map((item) => [item.id, item]));
  for (const record of records) {
    const disposition = byId.get(record.id);
    if (!disposition) continue;
    if (!isVerifiedDesignDisposition(disposition, recordsById)) {
      result.unverifiedDispositions += 1;
      result.unverifiedDispositionIds.push(disposition.id);
      continue;
    }
    const metadata = record.metadata && typeof record.metadata === "object" && !Array.isArray(record.metadata)
      ? record.metadata
      : {};
    const existing = metadata.optimizerDisposition || {};
    const next = {
      ...existing,
      status: disposition.status,
      successorId: disposition.successorId || existing.successorId || null,
      reason: disposition.reason || existing.reason || null,
      markedAt: existing.markedAt || generatedAt,
      source: "optimizer-hygiene"
    };
    if (JSON.stringify(existing) === JSON.stringify(next) && record.metadata === metadata) continue;
    record.metadata = {
      ...metadata,
      optimizerDisposition: next
    };
    result.markedRecords += 1;
  }
  result.changed = result.markedRecords > 0;
  if (!result.changed || dryRun) return result;

  const write = replaceJsonl(DESIGN_BENCHMARK_RESULTS, records, { backupDir, backupName: "design-benchmark-results.jsonl" });
  result.backup = write.backup;
  return result;
}

export function isVerifiedDesignDisposition(disposition, recordsById) {
  if (!disposition?.id || !(recordsById instanceof Map) || !recordsById.has(disposition.id)) return false;
  if (disposition.status !== "historical-superseded") return disposition.status === "historical-resolved";
  const successor = recordsById.get(disposition.successorId);
  return Boolean(disposition.successorId
    && successor?.ok === true
    && (!Array.isArray(successor.hardFails) || successor.hardFails.length === 0));
}

function compactContextPacket(record, { generatedAt, archivePath, archiveIndex }) {
  const evidence = Array.isArray(record.evidence) ? record.evidence : [];
  const rejected = Array.isArray(record.rejected) ? record.rejected : [];
  return {
    id: record.id,
    generatedAt: record.generatedAt,
    query: record.query,
    taskType: record.taskType,
    project: record.project || null,
    model: record.model || null,
    temporalMode: record.temporalMode || null,
    compacted: true,
    compactedAt: generatedAt,
    archive: {
      path: archivePath,
      recordIndex: archiveIndex,
      fullPayloadAvailable: true
    },
    budget: {
      maxEvidence: record.budget?.maxEvidence ?? evidence.length,
      selectedCharacters: record.budget?.selectedCharacters ?? selectedCharacters(evidence),
      evidenceCount: evidence.length,
      rejectedCount: rejected.length
    },
    evidenceSummary: evidence.slice(0, 1).map(compactEvidence),
    rejectedSummary: { count: rejected.length },
    bucketSummary: summarizeBuckets(record.buckets),
    recall: record.recall || null,
    agentPrimitiveRouting: record.agentPrimitiveRouting ? {
      mode: record.agentPrimitiveRouting.mode,
      heavyGate: record.agentPrimitiveRouting.heavyGate,
      routeCount: Array.isArray(record.agentPrimitiveRouting.routes) ? record.agentPrimitiveRouting.routes.length : 0
    } : null,
    designContext: record.designContext ? {
      productType: record.designContext.productType || null,
      referenceComponentCount: Array.isArray(record.designContext.referenceComponents) ? record.designContext.referenceComponents.length : 0
    } : null,
    metadata: {
      ...(record.metadata || {}),
      optimizerHygiene: {
        action: "compact-context-packet",
        version: 3,
        compactedAt: generatedAt,
        fullPayloadArchive: archivePath
      }
    }
  };
}

function compactExistingContextPacket(record, { generatedAt }) {
  if (Number(record.metadata?.optimizerHygiene?.version || 0) >= 3) {
    return record;
  }
  return {
    id: record.id,
    generatedAt: record.generatedAt,
    query: record.query,
    taskType: record.taskType,
    project: record.project || null,
    model: record.model || null,
    temporalMode: record.temporalMode || null,
    compacted: true,
    compactedAt: record.compactedAt || generatedAt,
    archive: record.archive || {
      path: record.metadata?.optimizerHygiene?.fullPayloadArchive || null,
      recordIndex: null,
      fullPayloadAvailable: Boolean(record.metadata?.optimizerHygiene?.fullPayloadArchive)
    },
    budget: {
      maxEvidence: record.budget?.maxEvidence ?? null,
      selectedCharacters: record.budget?.selectedCharacters ?? null,
      evidenceCount: record.budget?.evidenceCount ?? record.evidenceSummary?.length ?? 0,
      rejectedCount: record.budget?.rejectedCount ?? record.rejectedSummary?.count ?? 0
    },
    evidenceSummary: (record.evidenceSummary || []).slice(0, 1).map(compactEvidence),
    rejectedSummary: {
      count: record.rejectedSummary?.count ?? record.budget?.rejectedCount ?? 0
    },
    bucketSummary: record.bucketSummary || null,
    recall: record.recall ? {
      answerable: record.recall.answerable,
      confidence: record.recall.confidence
    } : null,
    agentPrimitiveRouting: record.agentPrimitiveRouting ? {
      mode: record.agentPrimitiveRouting.mode,
      heavyGate: record.agentPrimitiveRouting.heavyGate,
      routeCount: record.agentPrimitiveRouting.routeCount || 0
    } : null,
    designContext: record.designContext ? {
      productType: record.designContext.productType || null,
      referenceComponentCount: record.designContext.referenceComponentCount || 0
    } : null,
    metadata: {
      ...(record.metadata || {}),
      optimizerHygiene: {
        ...(record.metadata?.optimizerHygiene || {}),
        action: "compact-context-packet",
        version: 3,
        compactedAt: record.metadata?.optimizerHygiene?.compactedAt || record.compactedAt || generatedAt,
        fullPayloadArchive: record.metadata?.optimizerHygiene?.fullPayloadArchive || record.archive?.path || null
      }
    }
  };
}

function compactEvidence(item) {
  return {
    store: item.store || null,
    kind: item.kind || null,
    path: item.path || null,
    title: item.title || null
  };
}

function summarizeRejected(items) {
  const byReason = {};
  for (const item of items) {
    for (const reason of item.reasons || ["unspecified"]) {
      byReason[reason] = (byReason[reason] || 0) + 1;
    }
  }
  return {
    count: items.length,
    byReason
  };
}

function summarizeBuckets(buckets) {
  if (!buckets || typeof buckets !== "object") return null;
  return Object.fromEntries(Object.entries(buckets).map(([key, value]) => [key, Array.isArray(value) ? value.length : 0]));
}

function selectedCharacters(evidence) {
  return evidence.reduce((sum, item) => sum + String(item.snippet || item.output || item.title || "").length, 0);
}

function nonNegativeInteger(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return fallback;
  return Math.floor(number);
}
