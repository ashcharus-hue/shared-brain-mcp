import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(SRC_DIR, "..");
export const SERVER_INFO = { name: "shared-brain-os", version: "0.1.0" };

export const CONFIG_PATH = process.env.SHARED_BRAIN_CONFIG
  ? path.resolve(process.env.SHARED_BRAIN_CONFIG)
  : path.join(ROOT_DIR, "config.json");

export const config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));

export const TEXT_FILE_EXTENSIONS = new Set([
  ".md",
  ".txt",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".csv"
]);

export const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".obsidian",
  "04-Archive",
  "backups",
  "logs",
  ".venv",
  "venv",
  "__pycache__"
]);

export function nowIso() {
  return new Date().toISOString();
}

export function dateOnly() {
  return nowIso().slice(0, 10);
}

export function fileStamp() {
  return nowIso().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function ensureRuntimeDirs() {
  ensureDir(config.paths.logs);
  ensureDir(config.paths.backups);
}

export function exists(target) {
  try {
    return fs.existsSync(target);
  } catch {
    return false;
  }
}

export function toPosix(target) {
  return target.replace(/\\/g, "/");
}

export function slug(text) {
  return String(text || "entry")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "entry";
}

export function normalizeStoreName(store) {
  const value = String(store || "").trim().toLowerCase();
  const aliases = {
    obsidian: "obsidian",
    vault: "obsidian",
    "llm-wiki": "llmWiki",
    llmwiki: "llmWiki",
    wiki: "llmWiki",
    mempalace: "mempalace",
    "knowledge-graph": "knowledgeGraph",
    kg: "knowledgeGraph",
    knowledgegraph: "knowledgeGraph",
    memory: "memory",
    "memory-cache": "memory",
    "profile-memory": "memory",
    profilememory: "memory",
    codex: "codex",
    "codex-desktop": "codex",
    codexdesktop: "codex",
    "codex-memories": "codexMemory",
    "codex-memory": "codexMemory",
    "codex-memory-registry": "codexMemory",
    codexmemory: "codexMemory",
    memories: "codexMemory",
    projects: "codex",
    shared: "sharedBrain",
    "shared-brain": "sharedBrain"
  };
  return aliases[value] || value;
}

export function knownRoot(store) {
  const normalized = normalizeStoreName(store);
  const roots = {
    obsidian: config.paths.obsidian,
    llmWiki: config.paths.llmWiki,
    mempalace: config.paths.mempalace,
    codexMemory: config.paths.codexMemory,
    sharedBrain: config.paths.root
  };
  return roots[normalized];
}

export function resolveInside(root, requested) {
  if (!root) {
    throw new Error("Unknown store root.");
  }
  const rootPath = path.resolve(root);
  const requestedPath = String(requested || "");
  const target = path.resolve(path.isAbsolute(requestedPath) ? requestedPath : path.join(rootPath, requestedPath));
  const rootLower = rootPath.toLowerCase();
  const targetLower = target.toLowerCase();
  if (targetLower !== rootLower && !targetLower.startsWith(rootLower + path.sep.toLowerCase())) {
    throw new Error(`Refusing path outside store root: ${requested}`);
  }
  return target;
}

export function replaceUpdatedFrontmatter(content) {
  if (/^---\r?\n[\s\S]*?\r?\n---/.test(content)) {
    if (/^updated:\s*.*$/m.test(content)) {
      return content.replace(/^updated:\s*.*$/m, `updated: ${dateOnly()}`);
    }
    return content.replace(/^---(\r?\n)/, (_match, eol) => `---${eol}updated: ${dateOnly()}${eol}`);
  }
  return content;
}

export function metadataBlock(args) {
  return [
    `- **Source:** ${args.source || "unspecified"}`,
    `- **Reason:** ${args.reason || "unspecified"}`,
    `- **Confidence:** ${args.confidence || "unspecified"}`,
    `- **Agent:** ${args.agent || "shared-brain"}`,
    `- **Recorded:** ${nowIso()}`
  ].join("\n");
}

export function requireProvenance(args) {
  if (!config.policy.requireProvenance) {
    return;
  }
  const missing = [];
  for (const key of ["source", "reason", "confidence"]) {
    if (!args[key]) {
      missing.push(key);
    }
  }
  if (missing.length) {
    throw new Error(`Missing provenance fields: ${missing.join(", ")}`);
  }
}
