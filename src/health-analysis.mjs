import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config, exists, SKIP_DIRS, toPosix } from "./core.mjs";
import { runPythonJson } from "./python-sqlite-adapter.mjs";

const SINGLE_VALUED_PREDICATES = new Set([
  "current_status",
  "scheduled_as",
  "next_run_at",
  "latest_ledger_generated_at",
  "latest_successful_run_at",
  "has_cron_job_id",
  "stored_in_llm_wiki",
  "stored_in_obsidian",
  "located_at",
  "has_project_root",
  "installed",
  "installed_version",
  "active_worker",
  "canonical_memory_db",
  "current_owner"
]);

function healthChecksRoot() {
  return path.join(config.paths.root, "health-checks");
}

export function latestHealthCheckReport() {
  const root = healthChecksRoot();
  if (!exists(root)) {
    return null;
  }
  const files = fs.readdirSync(root)
    .filter((name) => name.endsWith(".json"))
    .map((name) => path.join(root, name))
    .sort((a, b) => healthReportTimeMs(b) - healthReportTimeMs(a));
  if (!files.length) {
    return null;
  }
  return {
    path: toPosix(files[0]),
    report: JSON.parse(fs.readFileSync(files[0], "utf8"))
  };
}

function healthReportTimeMs(file) {
  try {
    const report = JSON.parse(fs.readFileSync(file, "utf8"));
    const value = report.generated_at || report.generatedAt;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  } catch {}
  return fs.statSync(file).mtimeMs;
}

export function healthSummary(report) {
  const obsidian = report?.obsidian || {};
  const wiki = report?.llm_wiki || report?.llmWiki || {};
  const obsidianSummary = obsidian.summary || {};
  const wikiSummary = wiki.summary || {};
  return {
    generatedAt: report?.generated_at || report?.generatedAt || null,
    obsidian: {
      brokenWikilinks: firstDefined(obsidianSummary.brokenWikilinks, countArray(listField(obsidian, "broken_wikilinks", "brokenWikilinks")), 0),
      missingIndex: firstDefined(obsidianSummary.missingIndex, countArray(listField(obsidian, "missing_index", "missingIndex")), 0),
      missingFrontmatter: firstDefined(obsidianSummary.missingFrontmatter, countArray(listField(obsidian, "missing_frontmatter", "missingFrontmatter", "missing_frontmatter_or_fields")), 0),
      missingSources: firstDefined(obsidianSummary.missingSources, countArray(listField(obsidian, "missing_sources", "missingSources")), 0),
      largePages: firstDefined(obsidianSummary.largePages, countArray(listField(obsidian, "large_pages", "largePages")), 0),
      secretOrPiiCandidates: firstDefined(obsidianSummary.secretOrPiiCandidates, countArray(listField(obsidian, "secret_or_pii_candidates", "secretOrPiiCandidates", "secret_candidates")), 0)
    },
    llmWiki: {
      brokenWikilinks: firstDefined(wikiSummary.brokenWikilinks, countArray(listField(wiki, "broken_wikilinks", "brokenWikilinks")), 0),
      missingIndex: firstDefined(wikiSummary.missingIndex, countArray(listField(wiki, "missing_index", "missingIndex")), 0),
      missingFrontmatter: firstDefined(wikiSummary.missingFrontmatter, countArray(listField(wiki, "missing_frontmatter", "missingFrontmatter", "missing_frontmatter_or_fields")), 0),
      missingProvenance: firstDefined(wikiSummary.missingProvenance, countArray(listField(wiki, "missing_provenance", "missingProvenance")), 0),
      largePages: firstDefined(wikiSummary.largePages, countArray(listField(wiki, "large_pages", "largePages")), 0),
      secretOrPiiCandidates: firstDefined(wikiSummary.secretOrPiiCandidates, countArray(listField(wiki, "secret_or_pii_candidates", "secretOrPiiCandidates", "secret_candidates")), 0)
    }
  };
}

export function isSupersededNote(content) {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(content || ""));
  if (!fm) return false;
  return /^superseded:\s*true\s*$/im.test(fm[1]);
}

export function duplicateTextAnalysis(rootsOverride = null) {
  const roots = rootsOverride || [
    ["obsidian", config.paths.obsidian],
    ["llmWiki", config.paths.llmWiki]
  ];
  const titleMap = new Map();
  const paragraphMap = new Map();
  for (const [store, root] of roots) {
    for (const file of iterMarkdown(root)) {
      let content = "";
      try {
        content = fs.readFileSync(file, "utf8");
      } catch {
        continue;
      }
      if (isSupersededNote(content)) {
        continue;
      }
      const relative = `${store}:${toPosix(path.relative(root, file))}`;
      const title = markdownTitle(file, content).toLowerCase();
      titleMap.set(title, [...(titleMap.get(title) || []), relative]);
      for (const paragraph of content.split(/\n\s*\n/)) {
        const normalized = paragraph.replace(/\s+/g, " ").trim().toLowerCase();
        if (normalized.length < 120 || normalized.startsWith("---")) {
          continue;
        }
        const hash = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16);
        paragraphMap.set(hash, [...(paragraphMap.get(hash) || []), relative]);
      }
    }
  }
  return {
    duplicateTitles: [...titleMap.entries()]
      .filter(([, files]) => files.length > 1)
      .slice(0, 20)
      .map(([title, files]) => ({ title, files })),
    duplicateParagraphs: [...paragraphMap.entries()]
      .filter(([, files]) => new Set(files).size > 1)
      .slice(0, 20)
      .map(([hash, files]) => ({ hash, files: [...new Set(files)] }))
  };
}

export function knowledgeGraphAnalysis() {
  if (!exists(config.paths.knowledgeGraph)) {
    return { singleValuedConflicts: [], multiValueFacts: [], exactDuplicateCurrentTriples: [], error: null };
  }
  const code = `
import json, sqlite3, sys
db = sys.argv[1]
single = set(json.loads(sys.argv[2]))
conn = sqlite3.connect(db)
conn.row_factory = sqlite3.Row
def current_where(cols):
    return "where coalesce(valid_to, '') = ''" if "valid_to" in cols else ""
cols = [row[1] for row in conn.execute("pragma table_info(triples)").fetchall()]
where = current_where(cols)
single_conflicts = []
multi = []
for row in conn.execute(f"""
    select subject, predicate, count(distinct object) as object_count, group_concat(distinct object) as objects
    from triples
    {where}
    group by subject, predicate
    having count(distinct object) > 1
    limit 50
"""):
    item = dict(row)
    if item["predicate"] in single:
        single_conflicts.append(item)
    else:
        multi.append(item)
duplicates = []
for row in conn.execute(f"""
    select subject, predicate, object, count(*) as count
    from triples
    {where}
    group by subject, predicate, object
    having count(*) > 1
    limit 50
"""):
    duplicates.append(dict(row))
print(json.dumps({
    "singleValuedConflicts": single_conflicts,
    "multiValueFacts": multi,
    "exactDuplicateCurrentTriples": duplicates
}))
`;
  try {
    return runPythonJson(code, [config.paths.knowledgeGraph, JSON.stringify([...SINGLE_VALUED_PREDICATES])], {
      timeoutMs: 30000,
      label: "health knowledge graph analysis"
    });
  } catch (error) {
    return {
      singleValuedConflicts: [],
      multiValueFacts: [],
      exactDuplicateCurrentTriples: [],
      error: {
        message: error.message,
        source: "knowledgeGraphAnalysis"
      }
    };
  }
}

export function analysisSummary() {
  const duplicates = duplicateTextAnalysis();
  const kg = knowledgeGraphAnalysis();
  const duplicateReview = duplicateReviewSummary(duplicates);
  return {
    duplicateTitles: duplicates.duplicateTitles,
    duplicateParagraphs: duplicates.duplicateParagraphs,
    duplicateReview,
    knowledgeGraphContradictions: kg.singleValuedConflicts,
    knowledgeGraphMultiValueFacts: kg.multiValueFacts,
    exactDuplicateCurrentTriples: kg.exactDuplicateCurrentTriples,
    knowledgeGraphError: kg.error || null,
    counts: {
      duplicateTitles: duplicates.duplicateTitles.length,
      duplicateParagraphs: duplicates.duplicateParagraphs.length,
      actionableDuplicateTitles: duplicateReview.actionableTitleGroups.length,
      mirroredDuplicateTitles: duplicateReview.mirroredTitleGroups.length,
      mirroredDuplicateParagraphs: duplicateReview.mirroredParagraphGroups.length,
      harmlessDuplicateParagraphs: duplicateReview.harmlessParagraphGroups.length,
      proposalGatedDuplicateParagraphs: duplicateReview.proposalGatedParagraphGroups.length,
      actionableDuplicateParagraphs: duplicateReview.actionableParagraphGroups.length,
      knowledgeGraphContradictions: kg.singleValuedConflicts.length,
      knowledgeGraphMultiValueFacts: kg.multiValueFacts.length,
      exactDuplicateCurrentTriples: kg.exactDuplicateCurrentTriples.length
    }
  };
}

export function healthReportFields(source, ...keys) {
  return listField(source, ...keys);
}

function iterMarkdown(root, maxFiles = 2000) {
  const files = [];
  if (!exists(root)) {
    return files;
  }
  const stack = [root];
  while (stack.length && files.length < maxFiles) {
    const dir = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) {
          stack.push(full);
        }
        continue;
      }
      if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        files.push(full);
      }
    }
  }
  if (stack.length > 0) {
    Object.defineProperty(files, "truncated", { value: true, enumerable: false });
    Object.defineProperty(files, "truncatedAt", { value: maxFiles, enumerable: false });
    console.error(`[health-analysis] iterMarkdown truncated at ${maxFiles} files under ${root}; ${stack.length} director${stack.length === 1 ? "y" : "ies"} not walked. Health/duplicate analysis is reporting on a partial corpus.`);
  }
  return files;
}

function markdownTitle(file, content) {
  const frontmatterTitle = content.match(/^---[\s\S]*?\ntitle:\s*(.+?)\r?\n[\s\S]*?\n---/m)?.[1]?.trim();
  if (frontmatterTitle) {
    return frontmatterTitle.replace(/^["']|["']$/g, "");
  }
  const heading = content.match(/^#\s+(.+)$/m)?.[1]?.trim();
  return heading || path.basename(file, ".md");
}

function countArray(value) {
  return Array.isArray(value) ? value.length : 0;
}

function firstDefined(...values) {
  return values.find((value) => value !== undefined && value !== null);
}

function listField(source, ...keys) {
  for (const key of keys) {
    const value = source?.[key];
    if (Array.isArray(value)) {
      return value;
    }
  }
  return [];
}

function duplicateReviewSummary(duplicates) {
  const mirroredTitleGroups = [];
  const actionableTitleGroups = [];
  for (const group of duplicates.duplicateTitles || []) {
    const stores = new Set(group.files.map((file) => file.split(":")[0]));
    if (stores.size > 1) {
      mirroredTitleGroups.push({
        ...group,
        decision: "expected cross-store mirror; do not merge automatically"
      });
    } else {
      actionableTitleGroups.push({
        ...group,
        decision: "same-store duplicate title; review before merging"
      });
    }
  }
  const paragraphGroups = (duplicates.duplicateParagraphs || []).map((group) => {
    const classification = classifyParagraphGroup(group);
    return {
      ...group,
      ...classification
    };
  });
  return {
    mirroredTitleGroups,
    actionableTitleGroups,
    paragraphGroups,
    mirroredParagraphGroups: paragraphGroups.filter((group) => group.bucket === "mirror"),
    harmlessParagraphGroups: paragraphGroups.filter((group) => group.bucket === "harmless"),
    proposalGatedParagraphGroups: paragraphGroups.filter((group) => group.bucket === "proposal-gated"),
    actionableParagraphGroups: paragraphGroups.filter((group) => group.bucket === "actionable")
  };
}

function classifyParagraphGroup(group) {
  const files = group.files || [];
  const stores = new Set(files.map((file) => file.split(":")[0]));
  if (stores.size > 1) {
    return {
      bucket: "mirror",
      decision: "expected cross-store mirror; do not merge automatically"
    };
  }
  if (files.some((file) => file === "obsidian:02-Areas/Shared Brain OS Activity Log.md")) {
    return {
      bucket: "mirror",
      decision: "activity-log mirror; preserve audit trail unless a reviewed compaction is approved"
    };
  }
  if (isDataviewSnippetReuse(files)) {
    return {
      bucket: "harmless",
      decision: "reusable dashboard snippet; keep inline where the dashboard must execute"
    };
  }
  if (isGStackResourceSeriesBoilerplate(files)) {
    return {
      bucket: "harmless",
      decision: "GStack resource-series boilerplate/navigation; no merge required"
    };
  }
  if (isPromotionQueueDestinationMirror(files)) {
    return {
      bucket: "proposal-gated",
      decision: "proposal evidence retained in queue and destination; archive only through queue policy"
    };
  }
  return {
    bucket: "actionable",
    decision: "same-store repeated paragraph; review before merging"
  };
}

function isDataviewSnippetReuse(files) {
  const set = new Set(files);
  return set.has("obsidian:03-Resources/Dataview Dashboard Snippets.md")
    && set.has("obsidian:02-Areas/Goals and Projects Dashboard.md");
}

function isGStackResourceSeriesBoilerplate(files) {
  return files.length > 1
    && files.every((file) => file.startsWith("obsidian:03-Resources/GStack/"));
}

function isPromotionQueueDestinationMirror(files) {
  const set = new Set(files);
  return set.has("obsidian:02-Areas/Knowledge Promotion Queue.md")
    && files.length > 1;
}
