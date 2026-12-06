import path from "node:path";
import { config, toPosix } from "./core.mjs";
import { appendJsonl, readJsonl, readLatestJsonl } from "./evidence-ledger.mjs";
import { withFileLock } from "./file-lock.mjs";
import { archivedEventIds } from "./telemetry-rotation.mjs";
import { collectTelemetrySourceRecords } from "./telemetry-source-adapters.mjs";
import { normalizeTelemetryRecord, summarizeTelemetryRecords } from "./telemetry-records.mjs";

const AGENT_RUN_EVENTS = path.join(config.paths.root, "data", "agent-run-events.jsonl");

export {
  parseAntigravityEvents,
  parseClaudeEvents,
  parseCodexEvents,
  parseLegacyInsights,
  parseLegacyToolSurface,
  recordAntigravityEvents,
  recordAntigravityJsonl,
  recordClaudeEvents,
  recordClaudeJsonl,
  recordCodexEvents,
  recordCodexJsonl,
  recordLegacyInsights,
  recordLegacyPromptSize,
  recordLegacyToolSurface
} from "./telemetry-source-adapters.mjs";

export function telemetryEventsPath() {
  return AGENT_RUN_EVENTS;
}

export function toolTelemetry(args = {}) {
  const action = String(args.action || "ingest").toLowerCase();
  if (action === "ingest") {
    return ingestTelemetry(args);
  }
  if (action === "record") {
    const record = normalizeTelemetryRecord(args.record || args);
    const result = appendUniqueEvents([record]);
    return {
      ok: true,
      path: toPosix(AGENT_RUN_EVENTS),
      recorded: result.recorded,
      skipped: result.skipped,
      records: result.records
    };
  }
  if (action === "list") {
    const limit = Math.max(1, Math.min(Number(args.limit || 20), 500));
    return {
      ok: true,
      path: toPosix(AGENT_RUN_EVENTS),
      records: readLatestJsonl(AGENT_RUN_EVENTS, limit)
    };
  }
  if (action === "summary") {
    return summarizeTelemetry(args);
  }
  throw new Error(`Unknown telemetry action: ${action}`);
}

export function ingestTelemetry(args = {}) {
  const { records, errors } = collectTelemetrySourceRecords(args);
  const result = appendUniqueEvents(records);
  return {
    ok: errors.length === 0,
    path: toPosix(AGENT_RUN_EVENTS),
    recorded: result.recorded,
    skipped: result.skipped,
    errors,
    records: result.records
  };
}

export function summarizeTelemetry(args = {}) {
  const limit = Math.max(1, Math.min(Number(args.limit || 200), 2000));
  const records = readLatestJsonl(AGENT_RUN_EVENTS, limit);
  return {
    ok: true,
    path: toPosix(AGENT_RUN_EVENTS),
    summary: summarizeTelemetryRecords(records),
    records
  };
}

function appendUniqueEvents(records) {
  // Lock the read-check-append so a concurrent ingest cannot read the same
  // "already seen" set and append a duplicate of the same event id.
  return withFileLock(AGENT_RUN_EVENTS, () => {
    // Archived records (src/telemetry-rotation.mjs) still count as seen.
    const existing = archivedEventIds();
    for (const record of readJsonl(AGENT_RUN_EVENTS)) if (record?.id) existing.add(record.id);
    const written = [];
    const skipped = [];
    for (const record of records.filter(Boolean)) {
      if (existing.has(record.id)) {
        skipped.push(record.id);
        continue;
      }
      appendJsonl(AGENT_RUN_EVENTS, record);
      existing.add(record.id);
      written.push(record);
    }
    return { recorded: written.length, skipped: skipped.length, records: written, skippedIds: skipped };
  });
}
