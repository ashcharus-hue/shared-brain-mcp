import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config, ensureDir, exists, nowIso, toPosix } from "./core.mjs";

const CONTEXT_AUDIT_REPORT = path.join(config.paths.root, "data", "context-audit-report.json");

export function toolContextAudit(args = {}) {
  const action = String(args.action || "run").toLowerCase();
  if (["latest", "report", "read"].includes(action)) {
    return readLatestContextAudit();
  }
  if (!["run", "audit", "analyze"].includes(action)) {
    throw new Error(`Unknown context audit action: ${action}`);
  }
  return runContextAudit(args);
}

export function runContextAudit(args = {}) {
  const thresholds = {
    alwaysLoadedCharacters: Number(args.alwaysLoadedCharacters || 12000),
    automationCharacters: Number(args.automationCharacters || 8000),
    retrievedDoctrineCharacters: Number(args.retrievedDoctrineCharacters || 20000),
    toolSchemaBytes: Number(args.toolSchemaBytes || 50000),
    duplicateLineCharacters: Number(args.duplicateLineCharacters || 40),
    duplicateLineHits: Number(args.duplicateLineHits || 3)
  };
  const candidates = collectContextSurfaces(args);
  const inspected = candidates.map((candidate) => inspectSurface(candidate, thresholds));
  annotateDuplicateLines(inspected, thresholds);
  for (const surface of inspected) {
    surface.recommendation = recommendContextSurface(surface, thresholds);
  }
  const existing = inspected.filter((surface) => surface.exists);
  const summary = {
    surfaceCount: inspected.length,
    existingSurfaces: existing.length,
    missingSurfaces: inspected.length - existing.length,
    totalCharacters: sum(existing, (surface) => surface.characters),
    roughTokens: sum(existing, (surface) => surface.roughTokens),
    alwaysLoadedCharacters: sum(existing.filter((surface) => surface.loadMode === "always-loaded"), (surface) => surface.characters),
    cacheablePrefixCharacters: sum(existing.filter((surface) => ["always-loaded", "tool-schema"].includes(surface.loadMode)), (surface) => surface.characters),
    automationCharacters: sum(existing.filter((surface) => surface.category === "automation"), (surface) => surface.characters),
    retrievedDoctrineCharacters: sum(existing.filter((surface) => ["skill", "wiki-procedure", "context-packet-store"].includes(surface.category)), (surface) => surface.characters),
    duplicateLineSurfaces: existing.filter((surface) => surface.duplicateLines > 0).length,
    byRecommendation: countBy(existing, (surface) => surface.recommendation.action)
  };
  const report = {
    ok: true,
    generatedAt: nowIso(),
    thresholds,
    cachePolicy: {
      stablePrefix: "Keep static identity, safety, routing, AGENTS rules, and tool schemas at the start of agent prompts.",
      variableSuffix: "Put task-specific files, retrieved evidence, user data, and design context packets at the end.",
      retrievedOnly: "Keep long doctrine in wiki pages, skills, or context packets loaded only when relevant."
    },
    summary,
    surfaces: inspected.sort((a, b) => b.characters - a.characters),
    path: toPosix(CONTEXT_AUDIT_REPORT)
  };
  if (args.write !== false) {
    ensureDir(path.dirname(CONTEXT_AUDIT_REPORT));
    fs.writeFileSync(CONTEXT_AUDIT_REPORT, JSON.stringify(report, null, 2), "utf8");
  }
  return report;
}

export function readLatestContextAudit() {
  if (!exists(CONTEXT_AUDIT_REPORT)) {
    return {
      ok: false,
      path: toPosix(CONTEXT_AUDIT_REPORT),
      message: "No context audit report has been written yet."
    };
  }
  return JSON.parse(fs.readFileSync(CONTEXT_AUDIT_REPORT, "utf8"));
}

function collectContextSurfaces(args) {
  const candidates = [
    surface("Home AGENTS", config.paths.codexAgents, "always-loaded", "agent-instructions"),
    surface("D Drive AGENTS", config.paths.dDriveAgents, "always-loaded", "agent-instructions"),
    surface("Codex Home AGENTS", path.join(config.paths.codexHome || "", "AGENTS.md"), "always-loaded", "agent-instructions"),
    surface("Codex Home Override", path.join(config.paths.codexHome || "", "AGENTS.override.md"), "always-loaded", "agent-instructions"),
    surface("Shared Brain README", path.join(config.paths.root, "README.md"), "operator-reference", "readme"),
    surface("Shared Brain config", path.join(config.paths.root, "config.json"), "operator-reference", "config"),
    surface("Shared Brain tool schemas", path.join(config.paths.root, "src", "tool-schemas.mjs"), "tool-schema", "tool-schema"),
    surface("Shared Brain context packets", path.join(config.paths.root, "data", "context-packets.jsonl"), "retrieved", "context-packet-store")
  ].filter((item) => item.path);

  const automationRoot = path.join(config.paths.codexHome || "", "automations");
  for (const file of listFiles(automationRoot, { maxFiles: Number(args.maxAutomationFiles || 80) })) {
    if (/automation\.toml$|memory\.md$/i.test(file)) {
      candidates.push(surface(`Automation ${path.basename(path.dirname(file))}/${path.basename(file)}`, file, "automation", "automation"));
    }
  }

  const skillRoot = path.join(config.paths.codexHome || "", "skills");
  for (const file of listFiles(skillRoot, { maxFiles: Number(args.maxSkillFiles || 120) })) {
    if (/SKILL\.md$/i.test(file)) {
      candidates.push(surface(`Skill ${path.basename(path.dirname(file))}`, file, "retrieved", "skill"));
    }
  }

  const proceduresRoot = path.join(config.paths.llmWiki || "", "procedures");
  const procedurePattern = /(agent|codex|design|frontend|impeccable|shared-brain|quality|routing|primitive|prompt|eval|benchmark|telemetry|trace)/i;
  for (const file of listFiles(proceduresRoot, { maxFiles: Number(args.maxWikiProcedureFiles || 160) })) {
    if (/\.md$/i.test(file) && procedurePattern.test(path.basename(file))) {
      candidates.push(surface(`Wiki procedure ${path.basename(file)}`, file, "retrieved", "wiki-procedure"));
    }
  }

  return dedupeCandidates(candidates);
}

function surface(label, target, loadMode, category) {
  return {
    label,
    path: target ? path.resolve(String(target)) : null,
    loadMode,
    category
  };
}

function inspectSurface(candidate, thresholds) {
  if (!candidate.path || !exists(candidate.path)) {
    return {
      ...candidate,
      path: candidate.path ? toPosix(candidate.path) : null,
      exists: false,
      characters: 0,
      bytes: 0,
      lines: 0,
      roughTokens: 0,
      duplicateLines: 0,
      contentHash: null,
      recommendation: { action: "ignore-missing", severity: "info", reason: "Surface is not present." }
    };
  }
  const text = fs.readFileSync(candidate.path, "utf8");
  const stat = fs.statSync(candidate.path);
  return {
    ...candidate,
    path: toPosix(candidate.path),
    exists: true,
    characters: text.length,
    bytes: Buffer.byteLength(text, "utf8"),
    lines: text.split(/\r?\n/).length,
    roughTokens: Math.ceil(text.length / 4),
    duplicateLines: 0,
    duplicateWith: [],
    contentHash: sha256(text).slice(0, 16),
    lastModified: new Date(stat.mtimeMs).toISOString(),
    generatedDoc: /AUTO-GENERATED|do not edit directly|Regenerate:/i.test(text),
    lineFingerprints: lineFingerprints(text, thresholds.duplicateLineCharacters)
  };
}

function annotateDuplicateLines(surfaces, thresholds) {
  const lineOwners = new Map();
  for (const surface of surfaces.filter((item) => item.exists)) {
    for (const fingerprint of surface.lineFingerprints || []) {
      const owners = lineOwners.get(fingerprint) || new Set();
      owners.add(surface.label);
      lineOwners.set(fingerprint, owners);
    }
  }
  const repeated = new Map([...lineOwners.entries()].filter(([, owners]) => owners.size >= thresholds.duplicateLineHits));
  for (const surface of surfaces.filter((item) => item.exists)) {
    const otherLabels = new Set();
    let count = 0;
    for (const fingerprint of surface.lineFingerprints || []) {
      const owners = repeated.get(fingerprint);
      if (!owners) continue;
      count += 1;
      for (const owner of owners) {
        if (owner !== surface.label) otherLabels.add(owner);
      }
    }
    surface.duplicateLines = count;
    surface.duplicateWith = [...otherLabels].slice(0, 8);
    delete surface.lineFingerprints;
  }
}

export function recommendContextSurface(surface, thresholds) {
  if (!surface.exists) {
    return { action: "ignore-missing", severity: "info", reason: "Surface is not present." };
  }
  if (surface.category === "tool-schema") {
    if (surface.bytes >= thresholds.toolSchemaBytes) {
      return {
        action: "cache-stable-prefix",
        severity: "medium",
        reason: "Tool schema surface is large; keep it stable and cache-friendly."
      };
    }
    return { action: "keep-stable", severity: "low", reason: "Tool schema size is within the current threshold." };
  }
  if (surface.loadMode === "always-loaded") {
    if (surface.characters >= thresholds.alwaysLoadedCharacters) {
      return {
        action: "move-to-skill-or-wiki",
        severity: "high",
        reason: "Always-loaded guidance exceeds the prompt-bloat threshold."
      };
    }
    if (surface.duplicateLines > 0) {
      return {
        action: "dedupe-always-loaded",
        severity: "medium",
        reason: "Always-loaded guidance repeats lines found in other surfaces."
      };
    }
    return { action: "keep-sharp", severity: "low", reason: "Always-loaded guidance is small enough to keep." };
  }
  if (surface.category === "automation" && surface.characters > thresholds.automationCharacters) {
    return {
      action: "move-automation-doctrine-to-wiki",
      severity: "medium",
      reason: "Automation prompt is large; keep only schedule, command, and repair bounds inline."
    };
  }
  if (surface.category === "context-packet-store") {
    if (surface.characters >= thresholds.retrievedDoctrineCharacters) {
      return {
        action: "compact-or-rotate-context-packet-store",
        severity: "medium",
        reason: "Context packet history is large; keep recent packets queryable and compact or archive old packet payloads."
      };
    }
    return { action: "keep-retrieved-store", severity: "low", reason: "Context packet history is within the current threshold." };
  }
  if (["skill", "wiki-procedure"].includes(surface.category)) {
    if (surface.category === "skill" && surface.generatedDoc) {
      return {
        action: "keep-generated-source",
        severity: "low",
        reason: "Skill entrypoint is generated; prune through its generator/source, not direct edits."
      };
    }
    if (surface.characters >= thresholds.retrievedDoctrineCharacters) {
      return {
        action: "split-retrieved-doctrine",
        severity: "medium",
        reason: "Retrieved doctrine is large enough to split into more focused packets."
      };
    }
    return { action: "keep-retrieved", severity: "low", reason: "This is an on-demand surface, not always-loaded prompt bulk." };
  }
  if (surface.category === "readme" && surface.characters >= thresholds.alwaysLoadedCharacters) {
    return {
      action: "move-readme-detail-to-docs",
      severity: "medium",
      reason: "README is crossing the lean-reference threshold."
    };
  }
  return { action: "keep", severity: "low", reason: "No prompt-bloat or routing issue detected." };
}

function lineFingerprints(text, minCharacters) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/\s+/g, " ").toLowerCase())
    .filter((line) => line.length >= minCharacters)
    .map((line) => sha256(line));
}

function listFiles(root, { maxFiles }) {
  if (!root || !exists(root)) return [];
  const files = [];
  const stack = [path.resolve(root)];
  while (stack.length && files.length < maxFiles) {
    const current = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (![".git", "node_modules", ".venv", "__pycache__", "logs", "backups"].includes(entry.name)) {
          stack.push(target);
        }
      } else if (entry.isFile()) {
        files.push(target);
        if (files.length >= maxFiles) break;
      }
    }
  }
  return files;
}

function dedupeCandidates(candidates) {
  const seen = new Set();
  const deduped = [];
  for (const candidate of candidates) {
    const key = String(candidate.path || "").toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    deduped.push(candidate);
  }
  return deduped;
}

function countBy(items, getter) {
  const counts = {};
  for (const item of items) {
    const key = getter(item) || "unknown";
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

function sum(items, getter) {
  return items.reduce((total, item) => total + Number(getter(item) || 0), 0);
}

function sha256(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}
