import { parseArgvOptions } from "../src/command-payload.mjs";
import { discoverRecentCodexSessionJsonl, ingestRecentCodexSessions } from "../src/codex-session-telemetry.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;

try {
  const args = parseArgvOptions(process.argv.slice(2), {
    minAgeMinutes: 5,
    maxFiles: 5000,
    maxFilesPerWeek: 5000
  }, {
    aliases: {
      "--dry-run": { dryRun: true },
      "--preview": { preview: true },
      "--force": { force: true },
      "--include-records": { includeRecords: true },
      "dryRun=true": { dryRun: true },
      "preview=true": { preview: true },
      "force=true": { force: true },
      "includeRecords=true": { includeRecords: true }
    }
  });

  const dryRun = Boolean(args.dryRun || args.preview);
  const scanLimit = positiveInt(args.maxFiles, 5000);
  const weekScanLimit = positiveInt(args.maxFilesPerWeekScan ?? args.weekScanLimit, 5000);
  const pendingLimit = positiveInt(args.maxPendingFilesPerWeek ?? args.maxFilesPerWeek, 5000);
  const discovery = discoverRecentCodexSessionJsonl({
    ...sharedDiscoveryArgs(args),
    startDate: args.startDate ?? args.since ?? args.from ?? "1970-01-01T00:00:00.000Z",
    endDate: args.endDate ?? args.until ?? args.to,
    minAgeMinutes: args.minAgeMinutes,
    maxFiles: scanLimit
  });
  const groupedWeeks = groupByIsoWeek(discovery.selected);
  const maxWeeks = args.maxWeeks === undefined ? groupedWeeks.length : positiveInt(args.maxWeeks, groupedWeeks.length);
  const weeksToRun = groupedWeeks.slice(0, maxWeeks);
  const weeks = [];

  for (const week of weeksToRun) {
    const result = ingestRecentCodexSessions({
      ...sharedDiscoveryArgs(args),
      startDate: week.weekStart,
      endDate: week.weekEnd,
      minAgeMinutes: args.minAgeMinutes,
      maxFiles: weekScanLimit,
      maxPendingFiles: pendingLimit,
      dryRun,
      preview: dryRun,
      force: args.force,
      includeRecords: args.includeRecords
    });
    weeks.push(compactWeekResult(week, result));
  }

  const output = {
    ok: discovery.ok && weeks.every((week) => week.ok),
    generatedAt: new Date().toISOString(),
    dryRun,
    minAgeMinutes: args.minAgeMinutes,
    scanLimit,
    weekScanLimit,
    pendingLimit,
    discovery: {
      windowStart: discovery.windowStart,
      windowEnd: discovery.windowEnd,
      roots: discovery.roots,
      missingRoots: discovery.missingRoots,
      discovered: discovery.discovered,
      selectedCount: discovery.selectedCount,
      errors: discovery.errors
    },
    totalWeeks: groupedWeeks.length,
    processedWeeks: weeks.length,
    totals: summarizeWeeks(weeks),
    weeks
  };

  console.log(JSON.stringify(output, null, 2));
  if (!output.ok) {
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

function sharedDiscoveryArgs(args) {
  return {
    roots: args.roots,
    sessionRoots: args.sessionRoots,
    includeArchived: args.includeArchived,
    now: args.now
  };
}

function groupByIsoWeek(files) {
  const groups = new Map();
  for (const file of files) {
    const startMs = isoWeekStartMs(file.sessionStartedMs || file.windowMs || file.mtimeMs);
    const weekStart = new Date(startMs).toISOString().slice(0, 10);
    const weekEnd = new Date(startMs + 7 * DAY_MS).toISOString().slice(0, 10);
    const group = groups.get(weekStart) || {
      weekStart,
      weekEnd,
      files: [],
      bytes: 0
    };
    group.files.push(file);
    group.bytes += Number(file.bytes || 0);
    groups.set(weekStart, group);
  }
  return [...groups.values()]
    .sort((a, b) => a.weekStart.localeCompare(b.weekStart));
}

function isoWeekStartMs(ms) {
  const date = new Date(ms);
  const utcMidnight = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  const dayIndex = (new Date(utcMidnight).getUTCDay() + 6) % 7;
  return utcMidnight - dayIndex * DAY_MS;
}

function compactWeekResult(week, result) {
  const errors = [
    ...(result.errors || []),
    ...((result.ingest && result.ingest.errors) || [])
  ];
  const summary = {
    ok: result.ok,
    weekStart: week.weekStart,
    weekEnd: week.weekEnd,
    filesInWeek: week.files.length,
    bytes: week.bytes,
    selectedCount: result.selectedCount,
    pendingAvailableCount: result.pendingAvailableCount,
    pendingCount: result.pendingCount,
    pendingLimit: result.pendingLimit,
    skippedAlreadyIngested: result.skippedAlreadyIngested,
    skippedByPendingLimit: result.skippedByPendingLimit,
    recorded: result.recorded,
    skipped: result.skipped,
    errors
  };
  if (result.ingest && result.ingest.recordIds) {
    summary.recordIds = result.ingest.recordIds;
  }
  return summary;
}

function summarizeWeeks(weeks) {
  return weeks.reduce((summary, week) => ({
    filesInWeek: summary.filesInWeek + week.filesInWeek,
    bytes: summary.bytes + week.bytes,
    selectedCount: summary.selectedCount + week.selectedCount,
    pendingAvailableCount: summary.pendingAvailableCount + week.pendingAvailableCount,
    pendingCount: summary.pendingCount + week.pendingCount,
    skippedAlreadyIngested: summary.skippedAlreadyIngested + week.skippedAlreadyIngested,
    skippedByPendingLimit: summary.skippedByPendingLimit + week.skippedByPendingLimit,
    recorded: summary.recorded + week.recorded,
    skipped: summary.skipped + week.skipped,
    errors: summary.errors + week.errors.length
  }), {
    filesInWeek: 0,
    bytes: 0,
    selectedCount: 0,
    pendingAvailableCount: 0,
    pendingCount: 0,
    skippedAlreadyIngested: 0,
    skippedByPendingLimit: 0,
    recorded: 0,
    skipped: 0,
    errors: 0
  });
}

function positiveInt(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    return fallback;
  }
  return Math.max(1, Math.floor(number));
}
