import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config, exists, toPosix } from "./core.mjs";

function fallbackCodexHome() {
  return config.paths.codexHome || path.dirname(config.paths.codexConfig || path.join(os.homedir(), ".codex", "config.toml"));
}

export function codexPaths() {
  const codexHome = fallbackCodexHome();
  return {
    codexHome,
    codexConfig: config.paths.codexConfig || path.join(codexHome, "config.toml"),
    codexGlobalState: config.paths.codexGlobalState || path.join(codexHome, ".codex-global-state.json"),
    codexSessionIndex: config.paths.codexSessionIndex || path.join(codexHome, "session_index.jsonl"),
    codexStateDb: config.paths.codexStateDb || path.join(codexHome, "state_5.sqlite"),
    codexSessionsRoot: config.paths.codexSessionsRoot || path.join(codexHome, "sessions"),
    codexArchivedSessions: config.paths.codexArchivedSessions || path.join(codexHome, "archived_sessions"),
    codexDocumentsRoot: config.paths.codexDocumentsRoot || path.join(os.homedir(), "Documents", "Codex")
  };
}

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

function cleanPath(value) {
  return String(value || "").trim().replace(/^['"]|['"]$/g, "");
}

function looksLikePath(value) {
  return /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith("/") || value.startsWith("\\\\");
}

function workspaceFromValue(value) {
  if (!value) {
    return "";
  }
  if (typeof value === "string") {
    return cleanPath(value);
  }
  if (typeof value !== "object") {
    return "";
  }
  for (const key of ["workspaceRoot", "workspace_root", "root", "cwd", "path", "folder", "dir"]) {
    if (typeof value[key] === "string") {
      return cleanPath(value[key]);
    }
  }
  if (value.workspace && typeof value.workspace === "object") {
    return workspaceFromValue(value.workspace);
  }
  if (typeof value.id === "string" && looksLikePath(value.id)) {
    return cleanPath(value.id);
  }
  return "";
}

function workspaceKey(root) {
  return toPosix(cleanPath(root)).replace(/\/+$/g, "").toLowerCase();
}

function workspaceName(root) {
  const clean = cleanPath(root).replace(/[\\/]+$/g, "");
  return path.win32.basename(clean) || path.basename(clean) || toPosix(clean);
}

const QUERY_STOPWORDS = new Set(["a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "how", "in", "is", "it", "of", "on", "or", "project", "projects", "the", "this", "to", "what", "where", "which", "who", "why"]);

function queryTerms(query) {
  return String(query || "")
    .toLowerCase()
    .match(/[a-z0-9]+/g)
    ?.filter((term) => term.length > 1 && !QUERY_STOPWORDS.has(term)) || [];
}

function matchesQueryText(text, query) {
  const terms = queryTerms(query);
  if (!terms.length) {
    return true;
  }
  const haystack = String(text || "").toLowerCase();
  return terms.some((term) => haystack.includes(term));
}

function queryScore(text, query) {
  const terms = queryTerms(query);
  if (!terms.length) {
    return 0;
  }
  const haystack = String(text || "").toLowerCase();
  return terms.filter((term) => haystack.includes(term)).length;
}

function addSource(project, source) {
  if (source && !project.sources.includes(source)) {
    project.sources.push(source);
  }
}

function addProject(map, root, source, extra = {}) {
  const clean = cleanPath(root);
  const key = workspaceKey(clean);
  if (!key) {
    return null;
  }
  if (!map.has(key)) {
    map.set(key, {
      root: toPosix(clean),
      name: workspaceName(clean),
      exists: exists(clean),
      trusted: false,
      trustLevel: "",
      pinned: false,
      active: false,
      order: Number.MAX_SAFE_INTEGER,
      sources: [],
      recentSessions: [],
      lastSessionAt: ""
    });
  }
  const project = map.get(key);
  const cleanPosix = toPosix(clean);
  if (project.root !== cleanPosix && project.root.toLowerCase() === cleanPosix.toLowerCase()) {
    const storedUpper = (project.root.match(/[A-Z]/g) || []).length;
    const newUpper = (cleanPosix.match(/[A-Z]/g) || []).length;
    if (newUpper > storedUpper) {
      project.root = cleanPosix;
      project.name = workspaceName(clean);
    }
  }
  addSource(project, source);
  if (extra.trusted !== undefined) {
    project.trusted = Boolean(extra.trusted);
  }
  if (extra.trustLevel) {
    project.trustLevel = extra.trustLevel;
  }
  if (extra.pinned !== undefined) {
    project.pinned = Boolean(extra.pinned);
  }
  if (extra.active !== undefined) {
    project.active = Boolean(extra.active);
  }
  if (Number.isFinite(extra.order)) {
    project.order = Math.min(project.order, extra.order);
  }
  return project;
}

function arrayValues(value) {
  return Array.isArray(value) ? value : [];
}

function parseCodexConfigProjects(configText) {
  const projects = [];
  const sectionRegex = /^\[projects\.'([^']+)'\][^\n]*\n([\s\S]*?)(?=^\[|(?![\s\S]))/gm;
  let match = sectionRegex.exec(configText);
  while (match) {
    const root = cleanPath(match[1]);
    const body = match[2] || "";
    const trustLevel = body.match(/^\s*trust_level\s*=\s*"([^"]+)"/m)?.[1] || "";
    projects.push({
      root,
      trusted: trustLevel === "trusted",
      trustLevel
    });
    match = sectionRegex.exec(configText);
  }
  return projects;
}

function readSessionIndex(file, limit = 500) {
  const text = readText(file).trim();
  if (!text) {
    return [];
  }
  const lines = text.split(/\r?\n/).filter(Boolean);
  return lines.slice(-limit).map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  }).filter(Boolean);
}

function collectDocumentsWorkspaces(root) {
  const workspaces = [];
  if (!exists(root)) {
    return workspaces;
  }
  let dateDirs = [];
  try {
    dateDirs = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    return workspaces;
  }
  for (const dateDir of dateDirs) {
    const dateRoot = path.join(root, dateDir.name);
    let childDirs = [];
    try {
      childDirs = fs.readdirSync(dateRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    } catch {
      continue;
    }
    for (const child of childDirs) {
      const childRoot = path.join(dateRoot, child.name);
      const hasWorkspaceMarker = ["AGENTS.md", "package.json", ".git"].some((marker) => exists(path.join(childRoot, marker)));
      if (hasWorkspaceMarker) {
        workspaces.push(childRoot);
      }
    }
  }
  return workspaces;
}

function stateThreadHints(state) {
  const raw = state["thread-workspace-root-hints"];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return new Map();
  }
  return new Map(Object.entries(raw).map(([threadId, value]) => [threadId, workspaceFromValue(value)]));
}

export function listCodexSessions(args = {}) {
  const paths = codexPaths();
  const state = readJson(paths.codexGlobalState);
  const hints = stateThreadHints(state);
  const query = String(args.query || "").trim();
  const workspace = workspaceKey(args.workspace || "");
  const limit = Math.max(1, Math.min(Number(args.limit) || 25, 200));
  const sessions = readSessionIndex(paths.codexSessionIndex, Math.max(500, limit * 4))
    .map((session) => {
      const workspaceRoot = hints.get(session.id) || "";
      return {
        id: session.id || "",
        threadName: session.thread_name || session.threadName || "Untitled Codex thread",
        updatedAt: session.updated_at || session.updatedAt || "",
        workspaceRoot: workspaceRoot ? toPosix(workspaceRoot) : ""
      };
    })
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));

  return sessions.filter((session) => {
    const haystack = `${session.id} ${session.threadName} ${session.workspaceRoot}`;
    if (query && !matchesQueryText(haystack, query)) {
      return false;
    }
    const sessionWorkspace = workspaceKey(session.workspaceRoot);
    if (workspace && (!sessionWorkspace || (!sessionWorkspace.includes(workspace) && !workspace.includes(sessionWorkspace)))) {
      return false;
    }
    return true;
  }).slice(0, limit);
}

export function listCodexProjects(args = {}) {
  const paths = codexPaths();
  const state = readJson(paths.codexGlobalState);
  const projects = new Map();

  for (const project of parseCodexConfigProjects(readText(paths.codexConfig))) {
    addProject(projects, project.root, "codex-config", {
      trusted: project.trusted,
      trustLevel: project.trustLevel
    });
  }

  arrayValues(state["electron-saved-workspace-roots"]).forEach((value, index) => {
    addProject(projects, workspaceFromValue(value), "codex-desktop-saved", { order: index });
  });
  arrayValues(state["project-order"]).forEach((value, index) => {
    addProject(projects, workspaceFromValue(value), "codex-project-order", { order: index });
  });
  arrayValues(state["pinned-project-ids"]).forEach((value) => {
    addProject(projects, workspaceFromValue(value), "codex-pinned", { pinned: true });
  });
  arrayValues(state["active-workspace-roots"]).forEach((value) => {
    addProject(projects, workspaceFromValue(value), "codex-active", { active: true });
  });

  for (const workspaceRoot of stateThreadHints(state).values()) {
    addProject(projects, workspaceRoot, "thread-workspace-hint");
  }

  for (const workspaceRoot of collectDocumentsWorkspaces(paths.codexDocumentsRoot)) {
    addProject(projects, workspaceRoot, "documents-codex");
  }

  const allSessions = listCodexSessions({ limit: 200 });
  for (const session of allSessions) {
    const key = workspaceKey(session.workspaceRoot);
    const project = projects.get(key);
    if (!project) {
      continue;
    }
    project.recentSessions.push({
      id: session.id,
      threadName: session.threadName,
      updatedAt: session.updatedAt
    });
    if (!project.lastSessionAt || String(session.updatedAt).localeCompare(project.lastSessionAt) > 0) {
      project.lastSessionAt = session.updatedAt;
    }
  }

  const query = String(args.query || "").trim();
  const limit = Math.max(1, Math.min(Number(args.limit) || 25, 200));
  return Array.from(projects.values())
    .map((project) => ({
      ...project,
      recentSessions: project.recentSessions.slice(0, 5)
    }))
    .filter((project) => {
      if (!query) {
        return true;
      }
      const sessionText = project.recentSessions.map((session) => session.threadName).join(" ");
      return matchesQueryText(`${project.root} ${project.name} ${project.sources.join(" ")} ${sessionText}`, query);
    })
    .sort((a, b) => {
      if (query) {
        const aText = `${a.root} ${a.name} ${a.sources.join(" ")} ${a.recentSessions.map((session) => session.threadName).join(" ")}`;
        const bText = `${b.root} ${b.name} ${b.sources.join(" ")} ${b.recentSessions.map((session) => session.threadName).join(" ")}`;
        const scoreDiff = queryScore(bText, query) - queryScore(aText, query);
        if (scoreDiff) return scoreDiff;
      }
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (a.order !== b.order) return a.order - b.order;
      if (a.lastSessionAt !== b.lastSessionAt) return String(b.lastSessionAt).localeCompare(String(a.lastSessionAt));
      return a.name.localeCompare(b.name);
    })
    .slice(0, limit);
}

export function codexStatus() {
  const paths = codexPaths();
  const checkedPaths = Object.fromEntries(
    Object.entries(paths).map(([key, value]) => [key, { path: value, exists: exists(value) }])
  );
  return {
    paths: checkedPaths,
    projectCount: listCodexProjects({ limit: 200 }).length,
    recentSessionCount: listCodexSessions({ limit: 200 }).length,
    writePolicy: "read-only adapter; no Codex Desktop files are modified"
  };
}

export function searchCodex(query, limit = 10) {
  const projectLimit = Math.max(1, Math.ceil(limit / 2));
  const sessionLimit = Math.max(1, limit - projectLimit);
  const projects = listCodexProjects({ query, limit: projectLimit }).map((project) => ({
    store: "codex",
    kind: "project",
    name: project.name,
    root: project.root,
    exists: project.exists,
    trusted: project.trusted,
    pinned: project.pinned,
    sources: project.sources,
    snippet: `Codex project ${project.name} at ${project.root}`
  }));
  const sessions = listCodexSessions({ query, limit: sessionLimit }).map((session) => ({
    store: "codex",
    kind: "session",
    id: session.id,
    threadName: session.threadName,
    updatedAt: session.updatedAt,
    workspaceRoot: session.workspaceRoot,
    snippet: `Codex session ${session.threadName}${session.workspaceRoot ? ` in ${session.workspaceRoot}` : ""}`
  }));
  return projects.concat(sessions).slice(0, limit);
}
