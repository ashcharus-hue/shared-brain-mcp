import fs from "node:fs";
import path from "node:path";
import { codexPaths, codexStatus, searchCodex } from "./codex-adapter.mjs";
import { config, exists, resolveInside, SERVER_INFO } from "./core.mjs";
import { readMemoryDatabases, searchMemory } from "./memory-sync.mjs";
import { searchMemPalace } from "./mempalace-adapter.mjs";
import { readKnowledgeGraph, searchFiles, searchKnowledgeGraph } from "./stores.mjs";

const STORE_DEFINITIONS = Object.freeze([
  {
    name: "obsidian",
    aliases: ["obsidian", "vault"],
    rootPath: () => config.paths.obsidian,
    searchable: true,
    readable: true,
    indexRoot: true,
    priority: 2,
    search: ({ query, limit }) => searchFiles(config.paths.obsidian, query, "obsidian", limit),
    read: ({ path: requestedPath }) => fs.readFileSync(resolveInside(config.paths.obsidian, requestedPath), "utf8")
  },
  {
    name: "llmWiki",
    aliases: ["llm-wiki", "llmwiki", "wiki"],
    rootPath: () => config.paths.llmWiki,
    searchable: true,
    readable: true,
    indexRoot: true,
    priority: 2,
    search: ({ query, limit }) => searchFiles(config.paths.llmWiki, query, "llmWiki", limit),
    read: ({ path: requestedPath }) => fs.readFileSync(resolveInside(config.paths.llmWiki, requestedPath), "utf8")
  },
  {
    name: "mempalace",
    aliases: ["mempalace"],
    rootPath: () => config.paths.mempalace,
    searchable: true,
    // On demand only: the palace is a Chroma database read through the
    // `mempalace` CLI (~9 s per call), so it is left out of default search
    // and never indexed as files (its folder holds no text).
    onDemand: true,
    readable: true,
    indexRoot: false,
    priority: 1,
    search: ({ query, limit }) => searchMemPalace({ query, limit }),
    read: ({ path: requestedPath }) => fs.readFileSync(resolveInside(config.paths.mempalace, requestedPath), "utf8")
  },
  {
    name: "codexMemory",
    aliases: ["codex-memories", "codex-memory", "codex-memory-registry", "codexmemory", "memories"],
    rootPath: () => config.paths.codexMemory,
    searchable: true,
    readable: true,
    indexRoot: true,
    priority: 1,
    search: ({ query, limit }) => searchFiles(config.paths.codexMemory, query, "codexMemory", limit),
    read: ({ path: requestedPath }) => fs.readFileSync(resolveInside(config.paths.codexMemory, requestedPath), "utf8")
  },
  {
    name: "knowledgeGraph",
    aliases: ["knowledge-graph", "kg", "knowledgegraph"],
    rootPath: () => config.paths.knowledgeGraph,
    searchable: true,
    readable: true,
    priority: 4,
    search: ({ query, limit }) => searchKnowledgeGraph(query, limit),
    read: ({ id, path: requestedPath, name }) => readKnowledgeGraph(id || requestedPath || name)
  },
  {
    name: "memory",
    aliases: ["memory", "memory-cache", "memorycache", "profile-memory", "profilememory"],
    searchable: true,
    readable: true,
    priority: 3,
    search: ({ query, limit }) => searchMemory(query, limit),
    read: ({ key, path: requestedPath }) => {
      const memoryKey = String(key || requestedPath || "");
      const direct = readMemoryDatabases(memoryKey);
      if (!direct.length) {
        throw new Error(`Memory cache key not found in configured direct SQLite caches: ${memoryKey}`);
      }
      return direct;
    }
  },
  {
    name: "codex",
    aliases: ["codex", "codex-desktop", "codexdesktop", "projects"],
    searchable: true,
    readable: false,
    priority: 2,
    search: ({ query, limit }) => searchCodex(query, limit)
  },
  {
    name: "sharedBrain",
    aliases: ["shared", "shared-brain"],
    rootPath: () => config.paths.root,
    searchable: false,
    readable: true
  }
]);

const ALIASES = new Map(STORE_DEFINITIONS.flatMap((definition) =>
  [definition.name, ...definition.aliases].map((alias) => [String(alias).toLowerCase(), definition.name])
));

export function durableStoreDefinitions() {
  return STORE_DEFINITIONS.map((definition) => ({
    name: definition.name,
    aliases: [...definition.aliases],
    root: definition.rootPath ? definition.rootPath() : null,
    searchable: Boolean(definition.searchable),
    readable: Boolean(definition.readable),
    indexRoot: Boolean(definition.indexRoot),
    priority: Number(definition.priority || 0)
  }));
}

export function normalizeDurableStoreName(store) {
  const value = String(store || "").trim().toLowerCase();
  return ALIASES.get(value) || value;
}

export function durableStoreRoot(store) {
  const definition = storeDefinition(store);
  return definition?.rootPath ? definition.rootPath() : undefined;
}

export function defaultSearchStores() {
  return STORE_DEFINITIONS.filter((definition) => definition.searchable && !definition.onDemand).map((definition) => definition.name);
}

export function durableStoreStatus({ hybridIndex = null } = {}) {
  const desktopPaths = codexPaths();
  const stores = {
    root: config.paths.root,
    obsidian: config.paths.obsidian,
    llmWiki: config.paths.llmWiki,
    mempalace: config.paths.mempalace,
    knowledgeGraph: config.paths.knowledgeGraph,
    codexConfig: desktopPaths.codexConfig,
    codexGlobalState: desktopPaths.codexGlobalState,
    codexSessionIndex: desktopPaths.codexSessionIndex,
    codexStateDb: desktopPaths.codexStateDb,
    codexSessionsRoot: desktopPaths.codexSessionsRoot,
    codexDocumentsRoot: desktopPaths.codexDocumentsRoot,
    codexMemory: config.paths.codexMemory,
    projectRegistry: config.paths.projectRegistry,
    hybridIndex: config.paths.hybridIndex,
    activityLog: config.paths.activityLog,
    promotionQueue: config.paths.promotionQueue,
    logs: config.paths.logs,
    backups: config.paths.backups
  };
  return {
    server: SERVER_INFO,
    policy: config.policy,
    stores: Object.fromEntries(Object.entries(stores).map(([key, value]) => [key, { path: value, exists: exists(value) }])),
    codexDesktop: codexStatus(),
    hybridIndex
  };
}

export function searchDurableStores({ query, stores, limit }) {
  const normalizedStores = (stores || defaultSearchStores()).map(normalizeDurableStoreName);
  let results = [];
  for (const store of normalizedStores) {
    const definition = storeDefinition(store);
    if (!definition) {
      throw new Error(`Unknown Shared Brain store: ${store}`);
    }
    if (!definition.searchable) {
      throw new Error(`Store is not searchable through Shared Brain OS: ${store}`);
    }
    results = results.concat(definition.search({ query, limit }));
  }
  return results
    .sort((a, b) => {
      const scoreDelta = (Number(b.score) || 0) - (Number(a.score) || 0);
      if (scoreDelta) return scoreDelta;
      return storePriority(b.store) - storePriority(a.store);
    })
    .slice(0, limit);
}

export function readDurableStore(args = {}) {
  const store = normalizeDurableStoreName(args.store);
  const definition = storeDefinition(store);
  if (!definition?.readable) {
    throw new Error(`Store is not readable through Shared Brain OS: ${args.store}`);
  }
  const value = definition.read(args);
  if (typeof value === "string") {
    return value;
  }
  return value;
}

export function indexableDurableRoots() {
  return STORE_DEFINITIONS
    .filter((definition) => definition.indexRoot && definition.rootPath)
    .map((definition) => [definition.name, definition.rootPath()]);
}

export function indexableDurableFiles() {
  return [
    ["instructions", config.paths.codexAgents],
    ["instructions", config.paths.dDriveAgents],
    ["projectRegistry", config.paths.projectRegistry],
    ["sharedBrain", path.join(config.paths.root, "README.md")]
  ];
}

function storeDefinition(store) {
  const normalized = normalizeDurableStoreName(store);
  return STORE_DEFINITIONS.find((definition) => definition.name === normalized) || null;
}

function storePriority(store) {
  return Number(storeDefinition(store)?.priority || 0);
}
