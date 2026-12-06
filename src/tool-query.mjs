import fs from "node:fs";
import { jsonLogPath } from "./audit.mjs";
import {
  config,
  exists
} from "./core.mjs";
import {
  defaultSearchStores,
  durableStoreStatus,
  indexableDurableRoots,
  normalizeDurableStoreName,
  readDurableStore,
  searchDurableStores
} from "./durable-store-catalog.mjs";
import { hybridIndexState, searchHybridIndexStores } from "./hybrid-retrieval.mjs";
import { codeVersionStatus } from "./code-version.mjs";
import {
  healthSummary,
  latestHealthCheckReport
} from "./health-analysis.mjs";

export async function toolStatus() {
  const status = durableStoreStatus({ hybridIndex: hybridIndexState() });
  let lastEvent = null;
  const log = jsonLogPath();
  if (exists(log)) {
    const lines = fs.readFileSync(log, "utf8").trim().split(/\r?\n/).filter(Boolean);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      try {
        lastEvent = JSON.parse(lines[index]);
        break;
      } catch {
        // Skip truncated/partial JSON lines from interleaved appendFileSync writes.
      }
    }
  }
  return {
    ...status,
    latestHealthCheck: latestHealthCheckSummary(),
    serverCode: codeVersionStatus(),
    lastEvent
  };
}

function latestHealthCheckSummary() {
  try {
    const latest = latestHealthCheckReport();
    if (!latest) return null;
    return { path: latest.path, ...healthSummary(latest.report) };
  } catch {
    return null;
  }
}

export async function toolSearch(args) {
  const query = String(args.query || "").trim();
  if (!query) {
    throw new Error("query is required");
  }
  const limit = Math.max(1, Math.min(Number(args.limit) || 10, 50));
  // Index-first: file-backed stores are scored from the SQLite index without
  // opening any store files. The per-store file walk survives only as a
  // fallback when the index layer itself errors.
  const requested = (args.stores || defaultSearchStores()).map(normalizeDurableStoreName);
  const indexBacked = new Set(indexableDurableRoots().map(([name]) => name));
  const viaIndex = requested.filter((store) => indexBacked.has(store));
  const viaOwnSearch = requested.filter((store) => !indexBacked.has(store));
  let indexResults = [];
  let indexError = null;
  if (viaIndex.length) {
    try {
      indexResults = searchHybridIndexStores({ query, stores: viaIndex, limit });
    } catch (error) {
      indexError = String(error.message || error);
    }
  }
  const walkStores = indexError ? [...viaOwnSearch, ...viaIndex] : viaOwnSearch;
  const walkResults = walkStores.length
    ? searchDurableStores({ query, stores: walkStores, limit })
    : [];
  // The channels score on incompatible scales (index bm25 lands ~1-8, KG
  // exact-phrase rows 12+, memory cache raw hit counts), so a raw-score sort
  // systematically buries file-store documents under KG triples. Normalize
  // per store (best match in each store = 1.0) before merging; each result
  // keeps its original in-store score field.
  const ranked = normalizePerStore([...indexResults, ...walkResults])
    .sort((a, b) => b.mergeScore - a.mergeScore)
    .slice(0, limit)
    .map(({ mergeScore, ...item }) => item);
  return {
    query,
    count: ranked.length,
    searchPath: viaIndex.length ? (indexError ? `fileWalk (index error: ${indexError})` : "hybridIndex") : "storeSearch",
    results: ranked
  };
}

// Cross-store raw scores are incomparable (index bm25 ~1-8, KG integer
// hit-counts 12+, memory raw counts) AND some stores return many rows tied at
// a flat max — dividing by the per-store max alone let a flat-scored store
// (e.g. every KG row at 6 -> all 1.0) flood positions 2-N and bury a file
// store's genuinely-ranked docs. Reciprocal rank WITHIN each store instead:
// preserves each store's own order, discards the incomparable magnitude, and
// interleaves stores fairly (rank-0 of each store leads, then rank-1, ...).
export function normalizePerStore(items) {
  const byStore = new Map();
  for (const item of items) {
    const store = String(item.store || "unknown");
    if (!byStore.has(store)) byStore.set(store, []);
    byStore.get(store).push(item);
  }
  const ranked = [];
  for (const group of byStore.values()) {
    group.sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0));
    group.forEach((item, rank) => ranked.push({ ...item, mergeScore: 1 / (1 + rank) }));
  }
  return ranked;
}

export async function toolRead(args) {
  const value = readDurableStore(args);
  const section = String(args.section || "").trim();
  if (!section || typeof value !== "string") {
    return value;
  }
  return extractMarkdownSection(value, section);
}

// Section-level read: return only the heading block that answers, instead of
// the entire document, so a follow-up hop after recall costs one section.
// Fenced code blocks are skipped when scanning headings ('# comment' inside a
// bash sample is not a heading), and an exact heading match beats an earlier
// substring match ('Notes' must not land on 'Footnotes'). A card field line
// ('- **Name:**') inside a fence means the closing fence was lost (a truncated
// evidence block did this to 100 live queue cards); the next heading then ends
// the fence instead of being swallowed. Same rule as the index splitter.
export function extractMarkdownSection(text, section) {
  const lines = text.split(/\r?\n/);
  const headings = [];
  let inFence = false;
  let fenceBroken = false;
  for (let index = 0; index < lines.length; index += 1) {
    if (/^\s*(```|~~~)/.test(lines[index])) {
      inFence = !inFence;
      fenceBroken = false;
      continue;
    }
    if (inFence && lines[index].startsWith("- **")) {
      fenceBroken = true;
    }
    const match = lines[index].match(/^(#{1,6})\s+(.*)$/);
    if (!match || (inFence && !fenceBroken)) {
      continue;
    }
    inFence = false;
    headings.push({ line: index, level: match[1].length, title: match[2].trim() });
  }
  const needle = section.toLowerCase();
  const start = headings.find((heading) => heading.title.toLowerCase() === needle)
    || headings.find((heading) => heading.title.toLowerCase().includes(needle));
  if (!start) {
    const available = headings.slice(0, 40).map((heading) => heading.title).join(" | ");
    throw new Error(`Section not found: ${section}. Available headings: ${available || "none"}`);
  }
  const next = headings.find((heading) => heading.line > start.line && heading.level <= start.level);
  return lines.slice(start.line, next ? next.line : lines.length).join("\n").trim();
}

export async function toolRoute(args) {
  const content = String(args.content || "");
  if (!content.trim()) {
    throw new Error("content is required");
  }
  const lower = content.toLowerCase();
  let destination = "Obsidian";
  let action = "write";
  let reason = "Readable durable context belongs in the human-facing control panel.";
  let path = "02-Areas/Shared Brain Captures.md";
  let reviewRequired = false;
  if (/(secret|credential|token|api key|password|delete|forget|redact|remove)/.test(lower)) {
    destination = "Knowledge Promotion Queue";
    action = "propose";
    path = "02-Areas/Knowledge Promotion Queue.md";
    reviewRequired = true;
    reason = "Deletion, redaction, and credential-adjacent knowledge should be reviewed instead of written directly.";
  } else if (/(uncertain|maybe|watchlist|candidate|cross-system|approval|promote|proposal)/.test(lower)) {
    destination = "Knowledge Promotion Queue";
    action = "propose";
    path = "02-Areas/Knowledge Promotion Queue.md";
    reviewRequired = true;
    reason = "Uncertain or cross-system knowledge should be reviewed before promotion.";
  } else if (/(decision|decided|chose|chosen|options considered|revisit)/.test(lower)) {
    destination = "Obsidian";
    path = "02-Areas/Decision Log.md";
    reason = "Durable decisions need readable rationale and revisit triggers.";
  } else if (/(open loop|blocker|blocked|follow-up|todo|next action|needs review)/.test(lower)) {
    destination = "Obsidian";
    path = "02-Areas/Open Loops.md";
    reason = "Unresolved follow-ups and blockers should stay visible in the central open-loops surface.";
  } else if (/(project|repo|repository|workspace|codex session|working directory)/.test(lower)) {
    destination = "Obsidian";
    path = "01-Projects/Projects.md";
    reason = "Project context belongs in the project dashboard or a specific project note.";
  } else if (/(preference|prefers|always wants|communication rule|plain english)/.test(lower)) {
    destination = "memory cache";
    path = null;
    reason = "Stable user preferences belong in memory cache as cache from durable sources.";
  } else if (/(procedure|workflow|do this every time|repeatable|checklist|runbook)/.test(lower)) {
    destination = "LLM Wiki proposal";
    action = "propose";
    path = "02-Areas/Knowledge Promotion Queue.md";
    reviewRequired = true;
    reason = "Reusable doctrine should become a durable procedure or proposal.";
  } else if (/(raw evidence|transcript|verbatim|source excerpt|session-derived)/.test(lower)) {
    destination = "mempalace";
    action = "propose";
    path = "02-Areas/Knowledge Promotion Queue.md";
    reviewRequired = true;
    reason = "Rich raw recall belongs in MemPalace, usually after a proposal unless a concrete target is provided.";
  } else if (/(automation|cron|recurring|daily|weekly|monitor|reminder)/.test(lower)) {
    destination = "cron";
    action = "propose";
    path = "02-Areas/Knowledge Promotion Queue.md";
    reviewRequired = true;
    reason = "Repeated inspections or reminders should become a reviewed cron/automation entry.";
  } else if (/( is | has | owns | uses | located at | path:)/.test(lower) && content.length < 500) {
    destination = "Knowledge Graph";
    path = null;
    reason = "Small stable relationships fit the typed fact layer.";
  }
  return {
    action,
    destination,
    path,
    reason,
    confidence: args.confidence || "medium",
    reviewRequired,
    nextAction: action === "propose" ? "Create a Promotion Queue card." : "Write through shared_brain_write with provenance."
  };
}
