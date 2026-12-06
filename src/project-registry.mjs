import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { audit, backupFile } from "./audit.mjs";
import { listCodexProjects } from "./codex-adapter.mjs";
import {
  config,
  ensureDir,
  exists,
  metadataBlock,
  nowIso,
  replaceUpdatedFrontmatter,
  requireProvenance,
  slug,
  toPosix
} from "./core.mjs";
import { markHybridIndexStale } from "./hybrid-retrieval.mjs";
import { runPythonJsonPayload } from "./python-sqlite-adapter.mjs";

const START_MARKER = "<!-- shared-brain-project-registry:start -->";
const END_MARKER = "<!-- shared-brain-project-registry:end -->";

export function projectRegistryPath() {
  return config.paths.projectRegistry || path.join(config.paths.obsidian, "02-Areas", "Shared Brain Project Registry.md");
}

function escapeCell(value) {
  return String(value || "").replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim() || "n/a";
}

function isGeneratedCodexWorkspace(root) {
  const normalized = toPosix(String(root || "")).toLowerCase();
  return normalized.includes("/documents/codex/");
}

function isRetiredRuntimeProject(project) {
  const haystack = [
    project.name,
    project.root,
    ...(project.recentSessions || []).map((session) => session.threadName || "")
  ].join("\n");
  const runtimeTerms = ["her" + "mes", "go" + "ong", "go" + "kul"];
  const runtimePattern = new RegExp(`\\b(?:${runtimeTerms.join("|")})\\b|${runtimeTerms[0]}_`, "i");
  // The bare brand word is current company usage; only the old assistant-profile
  // label is retired. Mirrors the hybrid index filter (KPQ-20261012T065856Z).
  const retiredName = ["kai", "ku"].join("");
  const retiredNamePattern = new RegExp(`\\b${["pro", "file"].join("")}s?[\\\\/\\s_:-]+${retiredName}\\b(?![\\s_-]+labs\\b|\\.labs\\b)`, "i");
  return runtimePattern.test(haystack) || retiredNamePattern.test(haystack);
}

/* ONE ENTRY PER PROJECT (2026-12-03). The Knowledge Graph listed 126
   "projects" for about 40 real ones: each case or slash spelling and each
   worktree of a repo got its own id, and nameless scratch folders that Codex
   had trusted counted as durable. Ids now come from the canonical root, and
   copies/scratch folders are not durable projects. */
export function canonicalProjectRoot(root) {
  return toPosix(String(root || "").trim())
    .replace(/(?!^)\/{2,}/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase()
    .replace(/\/(?:\.claude\/worktrees|\.worktrees)\/.*$/, "");
}

const UUID_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isScratchRoot(root) {
  const k = toPosix(String(root || "")).toLowerCase().replace(/\/+$/, "");
  if (/\/(?:\.claude\/worktrees|\.worktrees)\//.test(`${k}/`)) return true;
  const last = k.split("/").pop() || "";
  return UUID_NAME.test(last)
    || /^(?:isolated|scratch|scratchpad|tmp|temp)(?:$|[-_\d])/.test(last)
    || /^local-[0-9a-f]{16,}$/.test(last)
    || /^od-conn-test-/.test(last);
}

/** Folds spellings and worktrees of one project into a single entry. */
export function mergeDuplicateProjects(projects) {
  const byRoot = new Map();
  for (const project of projects) {
    const key = canonicalProjectRoot(project.root) || `name:${slug(project.name)}`;
    const prev = byRoot.get(key);
    if (!prev) {
      byRoot.set(key, { ...project, sources: [...(project.sources || [])], recentSessions: [...(project.recentSessions || [])] });
      continue;
    }
    prev.pinned = Boolean(prev.pinned || project.pinned);
    prev.trusted = Boolean(prev.trusted || project.trusted);
    prev.exists = Boolean(prev.exists || project.exists);
    prev.sources = [...new Set([...prev.sources, ...(project.sources || [])])];
    prev.recentSessions = [...prev.recentSessions, ...(project.recentSessions || [])].slice(0, 10);
    // Prefer the spelling of the main checkout over a worktree's.
    if (isScratchRoot(prev.root) && !isScratchRoot(project.root)) {
      prev.root = project.root;
      prev.name = project.name;
    }
  }
  return [...byRoot.values()];
}

export function isDurableProject(project) {
  if (isGeneratedCodexWorkspace(project.root) || isScratchRoot(project.root)) {
    return false;
  }
  return (
    project.pinned
    || project.trusted
    || project.sources.includes("codex-desktop-saved")
    || project.sources.includes("codex-project-order")
  );
}

function projectStatus(project) {
  const statuses = [];
  if (project.pinned) statuses.push("pinned");
  if (project.trusted) statuses.push("trusted");
  if (project.sources.includes("codex-desktop-saved")) statuses.push("saved");
  if (isGeneratedCodexWorkspace(project.root)) statuses.push("generated");
  if (!project.exists) statuses.push("missing");
  return statuses.join(", ") || "known";
}

export function projectEntityId(project) {
  const digest = crypto.createHash("sha256").update(canonicalProjectRoot(project.root) || String(project.name)).digest("hex").slice(0, 8);
  return `project:${slug(project.name)}:${digest}`;
}

function confidenceNumber(value) {
  const lower = String(value || "").toLowerCase();
  if (lower === "high") return 0.95;
  if (lower === "medium") return 0.75;
  if (lower === "low") return 0.45;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.min(parsed, 1)) : 0.75;
}

function projectTable(projects) {
  const rows = [
    "| Project | Root | Status | Sources | Recent Codex threads |",
    "| --- | --- | --- | --- | --- |"
  ];
  for (const project of projects) {
    const recentThreads = project.recentSessions
      .map((session) => `${session.threadName}${session.updatedAt ? ` (${session.updatedAt.slice(0, 10)})` : ""}`)
      .join("; ");
    rows.push([
      escapeCell(project.name),
      escapeCell(project.root),
      escapeCell(projectStatus(project)),
      escapeCell(project.sources.join(", ")),
      escapeCell(recentThreads)
    ].join(" | ").replace(/^/, "| ").replace(/$/, " |"));
  }
  return rows.join("\n");
}

function generatedRegistryBlock(projects, args) {
  const durable = projects.filter(isDurableProject);
  const generated = projects.filter((project) => !isDurableProject(project));
  return [
    START_MARKER,
    "",
    "## Generated Project Registry",
    "",
    metadataBlock(args),
    `- **Synced from:** Codex Desktop read-only adapter`,
    `- **Durable project count:** ${durable.length}`,
    `- **Other Codex workspace count:** ${generated.length}`,
    "",
    "### Durable Projects",
    "",
    durable.length ? projectTable(durable) : "No durable projects found.",
    "",
    "### Other Codex Workspaces",
    "",
    generated.length ? projectTable(generated) : "No generated or session-only workspaces found.",
    "",
    END_MARKER
  ].join("\n");
}

function defaultRegistryNote(args, projects) {
  return [
    "---",
    "title: Shared Brain Project Registry",
    `created: ${nowIso().slice(0, 10)}`,
    `updated: ${nowIso().slice(0, 10)}`,
    "type: registry",
    "tags: [shared-brain, projects, codex]",
    "confidence: high",
    "---",
    "",
    "# Shared Brain Project Registry",
    "",
    "Durable index of projects known through Shared Brain OS.",
    "",
    generatedRegistryBlock(projects, args),
    "",
    "## Manual Notes",
    "",
    "Add human notes here. The generated registry block above may be replaced by future syncs.",
    ""
  ].join("\n");
}

function updateRegistryNote(projects, args) {
  const target = projectRegistryPath();
  ensureDir(path.dirname(target));
  const backup = backupFile(target, "project-registry");
  const generated = generatedRegistryBlock(projects, args);
  if (!exists(target)) {
    fs.writeFileSync(target, defaultRegistryNote(args, projects), "utf8");
    return { target, backup };
  }
  const current = replaceUpdatedFrontmatter(fs.readFileSync(target, "utf8"));
  const start = current.indexOf(START_MARKER);
  const end = current.indexOf(END_MARKER);
  let updated;
  if (start >= 0 && end > start) {
    updated = `${current.slice(0, start).replace(/\s*$/, "\n\n")}${generated}${current.slice(end + END_MARKER.length)}`;
  } else {
    updated = `${current.replace(/\s*$/, "\n\n")}${generated}\n`;
  }
  fs.writeFileSync(target, updated, "utf8");
  return { target, backup };
}

export function syncProjectsToKnowledgeGraph(projects, args) {
  if (!exists(config.paths.knowledgeGraph)) {
    return { skipped: true, reason: "Knowledge Graph database not found." };
  }
  const durable = projects.filter(isDurableProject);
  const backup = backupFile(config.paths.knowledgeGraph, "project-registry-kg");
  const payload = {
    db: config.paths.knowledgeGraph,
    source: args.source,
    confidence: confidenceNumber(args.confidence),
    syncedAt: nowIso(),
    projects: durable.map((project) => ({
      id: projectEntityId(project),
      name: project.name,
      root: project.root,
      exists: project.exists,
      trusted: project.trusted,
      pinned: project.pinned,
      sources: project.sources,
      recentSessions: project.recentSessions
    }))
  };
  const code = `
import json, sqlite3, sys
payload = json.loads(sys.argv[1])
db = payload["db"]
conn = sqlite3.connect(db)
try:
    cols = {row[1] for row in conn.execute("pragma table_info(triples)")}
    dated = "valid_from" in cols and "valid_to" in cols
    today = payload["syncedAt"][:10]
    retired = 0
    with conn:
        conn.execute(
            "insert into entities(id, name, type, properties) values (?, ?, ?, ?) on conflict(id) do update set name=excluded.name, type=excluded.type, properties=excluded.properties",
            ("user:operator", "Operator", "person", json.dumps({"source": payload["source"]}))
        )
        conn.execute(
            "insert into entities(id, name, type, properties) values (?, ?, ?, ?) on conflict(id) do update set name=excluded.name, type=excluded.type, properties=excluded.properties",
            ("system:shared-brain-os", "Shared Brain OS", "system", json.dumps({"source": payload["source"]}))
        )
        for project in payload["projects"]:
            props = {
                "root": project["root"],
                "exists": project["exists"],
                "trusted": project["trusted"],
                "pinned": project["pinned"],
                "sources": project["sources"],
                "recentSessions": project["recentSessions"],
                "syncedFrom": "Codex Desktop read-only adapter",
                "syncedAt": payload["syncedAt"]
            }
            conn.execute(
                "insert into entities(id, name, type, properties) values (?, ?, ?, ?) on conflict(id) do update set name=excluded.name, type=excluded.type, properties=excluded.properties",
                (project["id"], project["name"], "project", json.dumps(props))
            )
            triples = [
                (project["id"] + "::root", project["id"], "has-root", project["root"]),
                ("user:operator::works-on::" + project["id"], "user:operator", "works-on", project["id"]),
                ("system:shared-brain-os::tracks-project::" + project["id"], "system:shared-brain-os", "tracks-project", project["id"])
            ]
            for tri_id, subject, predicate, obj in triples:
                if dated:
                    # Dated facts: a new fact starts today; a project that comes
                    # back is reopened; valid_from is never moved.
                    conn.execute(
                        "insert into triples(id, subject, predicate, object, confidence, source_file, extracted_at, valid_from, valid_to) values (?, ?, ?, ?, ?, ?, datetime('now'), ?, NULL) on conflict(id) do update set subject=excluded.subject, predicate=excluded.predicate, object=excluded.object, confidence=excluded.confidence, source_file=excluded.source_file, extracted_at=excluded.extracted_at, valid_to=NULL",
                        (tri_id, subject, predicate, obj, payload["confidence"], payload["source"], today)
                    )
                else:
                    conn.execute(
                        "insert into triples(id, subject, predicate, object, confidence, source_file, extracted_at) values (?, ?, ?, ?, ?, ?, datetime('now')) on conflict(id) do update set subject=excluded.subject, predicate=excluded.predicate, object=excluded.object, confidence=excluded.confidence, source_file=excluded.source_file, extracted_at=excluded.extracted_at",
                        (tri_id, subject, predicate, obj, payload["confidence"], payload["source"])
                    )
        # Projects no longer listed get an end date instead of being deleted, so
        # "what was I working on in October" still has an answer.
        ids = [project["id"] for project in payload["projects"]]
        if dated:
            if ids:
                marks = ",".join("?" for _ in ids)
                cur = conn.execute(
                    "update triples set valid_to = ? where (valid_to is null or valid_to = '') and ("
                    "(subject in ('system:shared-brain-os', 'user:operator') and predicate in ('tracks-project', 'works-on') and object like 'project:%' and object not in (" + marks + "))"
                    " or (predicate = 'has-root' and subject like 'project:%' and subject not in (" + marks + ")))",
                    [today, *ids, *ids]
                )
            else:
                cur = conn.execute(
                    "update triples set valid_to = ? where (valid_to is null or valid_to = '') and ("
                    "(subject in ('system:shared-brain-os', 'user:operator') and predicate in ('tracks-project', 'works-on') and object like 'project:%')"
                    " or (predicate = 'has-root' and subject like 'project:%'))",
                    [today]
                )
            retired = cur.rowcount
    print(json.dumps({"projectCount": len(payload["projects"]), "tripleCount": len(payload["projects"]) * 3, "retiredTriples": retired, "datedFacts": dated}))
finally:
    conn.close()
`;
  const output = runPythonJsonPayload(code, payload, {
    timeoutMs: 30000,
    label: "project registry knowledge graph sync"
  });
  return { target: config.paths.knowledgeGraph, backup, ...output };
}

export function syncProjectRegistry(args = {}) {
  const enrichedArgs = {
    source: args.source || "Codex Desktop read-only adapter",
    reason: args.reason || "Keep Shared Brain Project Registry current for future Codex use.",
    confidence: args.confidence || "high",
    agent: args.agent || "shared-brain-project-sync"
  };
  requireProvenance(enrichedArgs);

  const allProjects = listCodexProjects({ limit: Number(args.limit) || 200 });
  const projects = mergeDuplicateProjects(allProjects.filter((project) => !isRetiredRuntimeProject(project)));
  const omittedRetiredProjectCount = allProjects.length - projects.length;
  const registry = updateRegistryNote(projects, enrichedArgs);
  markHybridIndexStale("Project registry sync updated indexed Obsidian project context.");
  const kg = args.skipKnowledgeGraph ? { skipped: true, reason: "skipKnowledgeGraph was requested." } : syncProjectsToKnowledgeGraph(projects, enrichedArgs);
  const event = audit({
    action: "sync-project-registry",
    destination: "Obsidian Project Registry + Knowledge Graph",
    source: enrichedArgs.source,
    reason: enrichedArgs.reason,
    confidence: enrichedArgs.confidence,
    agent: enrichedArgs.agent,
    target: registry.target,
    backup: registry.backup,
    note: `Projects scanned: ${allProjects.length}; non-current generated artifacts omitted: ${omittedRetiredProjectCount}; KG projects: ${kg.projectCount || 0}`
  });
  return {
    ok: true,
    projectCount: projects.length,
    omittedRetiredProjectCount,
    durableProjectCount: projects.filter(isDurableProject).length,
    registry,
    knowledgeGraph: kg,
    audit: event
  };
}
