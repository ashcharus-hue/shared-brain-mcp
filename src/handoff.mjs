import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config, nowIso, slug, toPosix } from "./core.mjs";
import { appendJsonl, readJsonl } from "./evidence-ledger.mjs";
import { listCodexSessions } from "./codex-adapter.mjs";
import { buildProjectIndex, canonicalAgentName, homeFor } from "./project-identity.mjs";
import { listClaims } from "./claims.mjs";

const HANDOFFS = path.join(config.paths.root, "data", "handoffs.jsonl");
const SUMMARY_CAP = 4000;
const LIST_CAP = 30;
const ACTIVE_LOCAL_WINDOW_MS = 30 * 60 * 1000;
const ACTIVE_HANDOFF_WINDOW_MS = 2 * 60 * 60 * 1000;
const RECENT_CHILD_HANDOFF_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const ANTIGRAVITY_HEAD_BYTES = 24 * 1024;
const ANTIGRAVITY_TAIL_BYTES = 24 * 1024;
const ANTIGRAVITY_SCAN_CANDIDATES = 40;
const MAX_DISCOVERED_SESSIONS = 5;
const MAX_ACTIVE_SESSIONS = 15;

const gitWorktreeRootCache = new Map();
const childRepoBucketsCache = new Map();

export function handoffProjectKey(project) {
  // A path escaped twice (doubled slashes) is the same folder as the plain one.
  return toPosix(String(project || "").trim()).replace(/(?!^)\/{2,}/g, "/").replace(/\/+$/, "").toLowerCase();
}

function resolveGitWorktreeMainRoot(dirPath) {
  const normalized = toPosix(String(dirPath || "").trim()).replace(/\/+$/, "");
  if (!normalized || !/^[a-z]:\/|^\//i.test(normalized)) return null;
  const cacheKey = normalized.toLowerCase();
  if (gitWorktreeRootCache.has(cacheKey)) return gitWorktreeRootCache.get(cacheKey);
  let resolved = null;
  try {
    const dotGit = path.join(normalized, ".git");
    const stat = fs.statSync(dotGit);
    if (stat.isFile()) {
      const raw = fs.readFileSync(dotGit, "utf8").trim();
      const match = raw.match(/^gitdir:\s*(.+)$/im);
      if (match) {
        const gitDir = toPosix(path.resolve(normalized, match[1].trim())).replace(/\/+$/, "");
        const wtIdx = gitDir.toLowerCase().indexOf("/.git/worktrees/");
        if (wtIdx > 0) {
          resolved = gitDir.slice(0, wtIdx).toLowerCase();
        } else {
          const commonFile = path.join(gitDir, "commondir");
          if (fs.existsSync(commonFile)) {
            const commonRel = fs.readFileSync(commonFile, "utf8").trim();
            const commonAbs = toPosix(path.resolve(gitDir, commonRel)).replace(/\/+$/, "");
            resolved = commonAbs.replace(/\/\.git$/i, "").toLowerCase();
          }
        }
      }
    }
  } catch {
    resolved = null;
  }
  gitWorktreeRootCache.set(cacheKey, resolved);
  return resolved;
}

function listChildReposUnder(prefixDir) {
  const rawPrefix = toPosix(String(prefixDir || "").trim()).replace(/\/+$/, "");
  const cleanPrefix = rawPrefix.toLowerCase();
  if (!cleanPrefix || !/^[a-z]:\/|^\//i.test(cleanPrefix)) return [];
  if (childRepoBucketsCache.has(cleanPrefix)) return childRepoBucketsCache.get(cleanPrefix);
  const items = [];
  for (const bucket of ["apps", "clients"]) {
    try {
      const bucketDir = path.join(rawPrefix, bucket);
      if (!fs.existsSync(bucketDir)) continue;
      for (const entry of fs.readdirSync(bucketDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const slugName = normSegment(entry.name);
        if (slugName.length < 2) continue;
        items.push({
          bucket,
          nameOrig: entry.name,
          nameLower: entry.name.toLowerCase(),
          slug: slugName,
          fullKey: `${cleanPrefix}/${bucket}/${entry.name.toLowerCase()}`
        });
      }
    } catch {
      // Ignore unreadable directories.
    }
  }
  items.sort((a, b) => b.slug.length - a.slug.length);
  childRepoBucketsCache.set(cleanPrefix, items);
  return items;
}

function resolveChildWorktreeBySlug(prefixKey, worktreeName) {
  const wtSlug = normSegment(worktreeName);
  if (!wtSlug) return null;
  for (const child of listChildReposUnder(prefixKey)) {
    if (wtSlug === child.slug || wtSlug.startsWith(`${child.slug}-`)) {
      return child.fullKey;
    }
  }
  return null;
}

export function stripWorktreePath(key) {
  const normalized = toPosix(String(key || "").trim()).replace(/(?!^)\/{2,}/g, "/").replace(/\/+$/, "");
  if (!normalized) return "";
  const wtMatch = normalized.match(/^(.*?)\/(\.claude\/worktrees|\.worktrees)\/([^/]+)(?:\/.*)?$/i);
  if (wtMatch) {
    const prefix = wtMatch[1].replace(/\/+$/, "");
    const wtRoot = `${prefix}/${wtMatch[2]}/${wtMatch[3]}`;
    const fromGit = resolveGitWorktreeMainRoot(wtRoot);
    if (fromGit) return fromGit;
    const fromChildSlug = resolveChildWorktreeBySlug(prefix, wtMatch[3]);
    if (fromChildSlug) return fromChildSlug;
    return prefix.toLowerCase();
  }
  const directGitRoot = resolveGitWorktreeMainRoot(normalized);
  if (directGitRoot) return directGitRoot;
  return normalized.toLowerCase();
}

function normSegment(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function stripRepeatedTail(key) {
  const parts = String(key || "").split("/").filter(Boolean);
  if (parts.length >= 2 && normSegment(parts[parts.length - 1]) === normSegment(parts[parts.length - 2])) {
    return parts.slice(0, -1).join("/");
  }
  return key;
}

export function keysMatch(a, b, index) {
  if (!a || !b) return false;
  if (a === b) return true;
  // A cloud copy, scratch folder, GitHub name or partial path is mapped to the
  // project's real folder first, so it matches handoffs saved from any of them.
  const homeA = homeFor(a, index);
  const homeB = homeFor(b, index);
  if (homeA || homeB) {
    a = homeA || a;
    b = homeB || b;
    if (a === b) return true;
  }
  const baseA = stripWorktreePath(a);
  const baseB = stripWorktreePath(b);
  if (!baseA || !baseB) return false;
  if (baseA === baseB) return true;
  // Separator-normalized equality handles "d-workspace-lab" <-> "d:/workspace lab".
  const normA = normSegment(baseA);
  const normB = normSegment(baseB);
  if (normA && normA === normB) return true;

  const isPathA = baseA.includes("/");
  const isPathB = baseB.includes("/");
  const tailA = normSegment(baseA.split("/").pop());
  const tailB = normSegment(baseB.split("/").pop());

  // Bare project name vs full path (e.g. "study-os" <-> "d:/workspace lab/apps/study-os",
  // "spaced-project" <-> "d:/spaced project", "workspace-lab" <-> "d:/workspace lab").
  if (!isPathA && tailB && normA === tailB) return true;
  if (!isPathB && tailA && normB === tailA) return true;

  // Nested same-named app package inside the same repo
  // (e.g. "d:/workspace lab/apps/study-os" <-> "d:/workspace lab/apps/study-os/study-os")
  // without leaking parent monorepo handoffs into distinct child repos.
  if (isPathA && isPathB && tailA && tailA === tailB) {
    if (baseA.startsWith(`${baseB}/`) || baseB.startsWith(`${baseA}/`)) {
      return true;
    }
  }
  return false;
}

function boundedText(value, field) {
  const text = String(value || "").trim();
  if (text.length > SUMMARY_CAP) {
    throw new RangeError(`${field} exceeds ${SUMMARY_CAP} characters (${text.length}); nothing was saved. Shorten it or link to a full document.`);
  }
  return text;
}

function asList(value, field) {
  if (value === undefined || value === null || value === "") return [];
  const list = Array.isArray(value) ? value : [value];
  const entries = list.map((item) => String(item).trim()).filter(Boolean);
  if (entries.length > LIST_CAP) {
    throw new RangeError(`${field} exceeds ${LIST_CAP} entries (${entries.length}); nothing was saved. Split the handoff or link to a full document.`);
  }
  return entries;
}

function resolveAgentName(rawAgent) {
  const trimmed = String(rawAgent || "").trim();
  if (trimmed) {
    if (trimmed.toLowerCase() === "agy") return "Antigravity";
    return trimmed;
  }
  const envAuthor = String(process.env.SHARED_BRAIN_TRUSTED_AUTHOR || "").trim();
  if (!envAuthor) return "unknown";
  const lower = envAuthor.toLowerCase();
  if (lower === "claude") return "Claude";
  if (lower === "antigravity" || lower === "agy") return "Antigravity";
  if (lower === "codex") return "Codex";
  return envAuthor;
}

function inferChildRepoKeyFromFiles(projectRaw, baseKey, filesModified) {
  if (!baseKey || !baseKey.includes("/") || !Array.isArray(filesModified) || filesModified.length === 0) {
    return null;
  }
  const cleanBase = stripRepeatedTail(stripWorktreePath(projectRaw || baseKey));
  if (!cleanBase || /\/(?:apps|clients)\/[^/]+$/i.test(cleanBase)) return null;
  let targetBucket = null;
  let targetChildLower = null;
  for (const rawFile of filesModified) {
    let f = toPosix(String(rawFile || "").trim()).replace(/^\.\//, "");
    if (!f) continue;
    const fLower = f.toLowerCase();
    if (fLower.startsWith(`${cleanBase}/`)) {
      f = f.slice(cleanBase.length + 1);
    } else if (/^[a-z]:\/|^\//i.test(f)) {
      return null;
    }
    const m = f.match(/^(apps|clients)\/([^/]+)\/.+/i);
    if (!m) return null;
    const b = m[1].toLowerCase();
    const c = m[2].toLowerCase();
    if (targetChildLower && (targetBucket !== b || targetChildLower !== c)) return null;
    targetBucket = b;
    targetChildLower = c;
  }
  if (!targetChildLower) return null;
  const known = listChildReposUnder(projectRaw || cleanBase).find(
    (item) => item.bucket === targetBucket && item.nameLower === targetChildLower
  );
  if (!known) return null;
  const fsRoot = toPosix(String(projectRaw || cleanBase).trim()).replace(/\/+$/, "");
  try {
    if (fs.existsSync(path.join(fsRoot, targetBucket, known.nameOrig, ".git")) || fs.existsSync(path.join(known.fullKey, ".git"))) {
      return known.fullKey;
    }
  } catch {
    // Ignore fs check errors.
  }
  return null;
}

/* Every reader sees one spelling per agent ("antigravity" and "Antigravity"
   were two agents to anything that grouped or filtered by name). */
function readHandoffs() {
  return readJsonl(HANDOFFS).map((record) => {
    const agent = canonicalAgentName(record?.agent);
    return agent && agent !== record.agent ? { ...record, agent, agentDetail: record.agentDetail || record.agent } : record;
  });
}

export function saveHandoff(args = {}) {
  const project = String(args.project || "").trim();
  const summary = boundedText(args.summary, "summary");
  if (!project) throw new Error("project is required to save a handoff.");
  if (!summary) throw new Error("summary is required to save a handoff.");
  const filesModified = asList(args.filesModified || args.files, "filesModified");
  // Save under the project's real folder even from a cloud copy or a repo name.
  const home = homeFor(project, buildProjectIndex(readJsonl(HANDOFFS)));
  const rawKey = home || stripWorktreePath(project) || handoffProjectKey(project);
  const inferredChildKey = inferChildRepoKeyFromFiles(home || project, rawKey, filesModified);
  const projectKey = inferredChildKey || rawKey || handoffProjectKey(project);
  const record = {
    id: `handoff:${nowIso().replace(/[-:.]/g, "")}:${slug(projectKey || project)}`,
    savedAt: nowIso(),
    project,
    projectKey,
    title: String(args.title || "").trim() || null,
    agent: canonicalAgentName(resolveAgentName(args.agent)),
    ...(canonicalAgentName(resolveAgentName(args.agent)) !== resolveAgentName(args.agent)
      ? { agentDetail: resolveAgentName(args.agent) } : {}),
    branch: String(args.branch || "").trim() || null,
    summary,
    decisions: asList(args.decisions, "decisions"),
    remaining: asList(args.remaining, "remaining"),
    notes: boundedText(args.notes, "notes") || null,
    filesModified,
    // "derived" marks machine-made records (session-end hooks, compilers) so
    // readers can weight them below agent-written notes.
    source: args.source === "derived" ? "derived" : "explicit"
  };
  appendJsonl(HANDOFFS, record);
  return { ok: true, operation: "save", path: toPosix(HANDOFFS), record };
}

function collectRecentChildHandoffs(allRecords, canonicalKey, nowMs) {
  const parentBase = stripRepeatedTail(canonicalKey);
  if (!parentBase || !parentBase.includes("/") || /\/(?:apps|clients)\/[^/]+$/i.test(parentBase)) {
    return [];
  }
  const seenChild = new Set();
  const found = [];
  for (let i = allRecords.length - 1; i >= 0; i--) {
    const record = allRecords[i];
    if (!record || record.source === "derived") continue;
    if (!isWithinWindow(record.savedAt, nowMs, RECENT_CHILD_HANDOFF_WINDOW_MS)) continue;
    const rk = stripRepeatedTail(stripWorktreePath(record.projectKey));
    if (!rk.startsWith(`${parentBase}/`)) continue;
    const rel = rk.slice(parentBase.length + 1);
    const m = rel.match(/^(apps|clients)\/([^/]+)$/i);
    if (!m) continue;
    const childKey = `${parentBase}/${m[1].toLowerCase()}/${m[2].toLowerCase()}`;
    if (seenChild.has(childKey)) continue;
    seenChild.add(childKey);
    found.push({ ...record, canonicalChildProject: childKey });
    if (found.length >= 5) break;
  }
  return found;
}

function collectRelatedParentHandoffs(allRecords, canonicalKey, nowMs) {
  const cleanKey = stripRepeatedTail(canonicalKey);
  const m = cleanKey.match(/^(.*)\/(apps|clients)\/([^/]+)$/i);
  if (!m) return [];
  const monorepoBase = m[1].toLowerCase();
  const bucket = m[2].toLowerCase();
  const childName = m[3].toLowerCase();
  const childSlug = normSegment(childName);
  const found = [];
  for (let i = allRecords.length - 1; i >= 0; i--) {
    const record = allRecords[i];
    if (!record || record.source === "derived") continue;
    if (!isWithinWindow(record.savedAt, nowMs, RECENT_CHILD_HANDOFF_WINDOW_MS)) continue;
    if (!keysMatch(record.projectKey, monorepoBase)) continue;
    const titleLower = String(record.title || "").toLowerCase();
    const filesHit = Array.isArray(record.filesModified)
      && record.filesModified.some((f) => toPosix(String(f || "")).toLowerCase().includes(`${bucket}/${childName}/`));
    const titleHit = (childSlug.length >= 3 && hasBoundaryMatch(titleLower, childSlug))
      || (childName.length >= 3 && hasBoundaryMatch(titleLower, childName));
    if (!filesHit && !titleHit) continue;
    found.push(record);
    if (found.length >= 3) break;
  }
  return found;
}

export function resumeHandoff(args = {}) {
  const project = String(args.project || "").trim();
  if (!project) throw new Error("project is required to resume a handoff.");
  const allRecords = readHandoffs();
  const index = buildProjectIndex(allRecords);
  const rawKey = handoffProjectKey(project);
  const home = homeFor(project, index);
  const key = home || stripWorktreePath(project) || rawKey;
  const nowMs = parseNowMs(args.now);
  const limit = Math.max(1, Math.min(Number(args.limit) || 3, 20));
  const excludeSessionId = String(args.excludeSessionId || "").trim() || null;
  let allMatches = allRecords.filter((record) => keysMatch(record.projectKey, key, index));
  // Legacy fallback: if caller queried a nested subfolder with no direct handoffs
  // (e.g. without resolving git toplevel), fall back to the nearest ancestor repo
  // key without crossing child repo namespaces (apps/*, clients/*).
  if (allMatches.length === 0 && key.includes("/")) {
    const baseKey = stripWorktreePath(key);
    const ancestorKeys = new Set();
    for (const record of allRecords) {
      const rk = stripWorktreePath(record.projectKey);
      if (!rk || !rk.includes("/")) continue;
      if (baseKey.startsWith(`${rk}/`)) {
        const rel = baseKey.slice(rk.length + 1);
        if (!/^(?:apps|clients)(?:\/|$)/i.test(rel)) ancestorKeys.add(rk);
      }
    }
    if (ancestorKeys.size > 0) {
      const deepest = [...ancestorKeys].sort((a, b) => b.length - a.length)[0];
      allMatches = allRecords.filter((record) => stripWorktreePath(record.projectKey) === deepest);
    }
  }
  const explicitMatches = allMatches.filter((record) => record?.source !== "derived");
  const latestAny = allMatches.length ? allMatches[allMatches.length - 1] : null;
  const latestExplicit = explicitMatches.length ? explicitMatches[explicitMatches.length - 1] : null;
  // Never let machine-derived session-end floor records bury an explicit agent handoff.
  const latest = latestExplicit || latestAny || null;
  const latestDerivedFloor =
    latestAny && latestAny.source === "derived" && (!latestExplicit || String(latestAny.savedAt) > String(latestExplicit.savedAt))
      ? latestAny
      : null;
  const matches = (explicitMatches.length ? explicitMatches : allMatches).slice(-limit).reverse();
  if (args.latestOnly) {
    return {
      ok: true,
      operation: "resume",
      project,
      projectKey: key,
      latest,
      latestExplicit,
      latestDerivedFloor,
      handoffs: matches
    };
  }
  const recentChildHandoffs = collectRecentChildHandoffs(allRecords, key, nowMs);
  const relatedParentHandoffs = collectRelatedParentHandoffs(allRecords, key, nowMs);
  const sessionProjectTarget = home || project;
  const codexBlock = codexSessionBlock(sessionProjectTarget);
  const antigravitySessions = discoverAntigravitySessions({ project: sessionProjectTarget, limit: MAX_DISCOVERED_SESSIONS, nowMs });
  const claudeSessions = discoverClaudeSessions({ project: sessionProjectTarget, limit: MAX_DISCOVERED_SESSIONS, nowMs });
  const claudeTranscript = claudeSessions.length
    ? { path: claudeSessions[0].path, modifiedAt: claudeSessions[0].modifiedAt }
    : null;
  const activeSessions = buildActiveSessions({
    project,
    antigravitySessions,
    claudeSessions,
    codexSessions: codexBlock.codexSessions,
    codexSessionsMatchedBy: codexBlock.codexSessionsMatchedBy,
    handoffs: allMatches,
    excludeSessionId,
    nowMs
  });
  return {
    ok: true,
    operation: "resume",
    project,
    projectKey: key,
    latest,
    latestExplicit,
    latestDerivedFloor,
    handoffs: matches,
    recentChildHandoffs,
    relatedParentHandoffs,
    ...codexBlock,
    gstackCheckpoint: latestGstackCheckpoint(project),
    claudeTranscript,
    claudeSessions,
    antigravitySessions,
    activeSessions,
    // Who is editing what right now (shared_brain_claim), so a resuming agent
    // sees another agent's work in progress before touching the same files.
    activeClaims: safeClaims(key, nowMs),
    routeHint: "Before writing new durable knowledge, ask shared_brain_route where it belongs; glossary lives in CONTEXT.md. Recall via shared_brain_recall / shared_brain_search instead of re-searching files."
  };
}

export function listHandoffs(args = {}) {
  const nowMs = parseNowMs(args.now);
  const limit = Math.max(1, Math.min(Number(args.limit) || 20, 100));
  const excludeSessionId = String(args.excludeSessionId || "").trim() || null;
  const allRecords = readHandoffs();
  const records = allRecords.slice(-limit).reverse();
  const antigravitySessions = discoverAntigravitySessions({ limit: MAX_DISCOVERED_SESSIONS, nowMs, onlyActive: true });
  const claudeSessions = discoverClaudeSessions({ limit: MAX_DISCOVERED_SESSIONS, nowMs, onlyActive: true });
  let codexSessions = [];
  try {
    codexSessions = listCodexSessions({ limit: MAX_DISCOVERED_SESSIONS });
  } catch {
    codexSessions = [];
  }
  const activeSessions = buildActiveSessions({
    project: null,
    antigravitySessions,
    claudeSessions,
    codexSessions,
    codexSessionsMatchedBy: "recent",
    handoffs: allRecords,
    excludeSessionId,
    nowMs
  });
  return { ok: true, operation: "list", count: records.length, handoffs: records, activeSessions, activeClaims: safeClaims(null, nowMs) };
}

function safeClaims(project, nowMs) {
  try {
    const args = project ? { project } : {};
    if (Number.isFinite(nowMs)) args.now = nowMs;
    return listClaims(args).claims;
  } catch {
    return [];
  }
}

export function toolHandoff(args = {}) {
  const action = String(args.action || (args.summary ? "save" : "resume")).toLowerCase();
  if (action === "save") return saveHandoff(args);
  if (action === "list") return listHandoffs(args);
  if (action === "resume") return resumeHandoff(args);
  throw new Error(`Unknown handoff action: ${action}. Use save, resume, or list.`);
}

function parseNowMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

function isWithinWindow(isoOrMs, nowMs, windowMs) {
  const ts = typeof isoOrMs === "number" ? isoOrMs : Date.parse(String(isoOrMs || ""));
  if (!Number.isFinite(ts)) return false;
  const age = nowMs - ts;
  return age >= -60 * 1000 && age <= windowMs;
}

function escapeRegex(value) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasBoundaryMatch(haystack, needle) {
  if (!haystack || !needle) return false;
  const regex = new RegExp(`(?:^|[^a-z0-9._-])${escapeRegex(needle)}(?=$|[^a-z0-9._-])`);
  return regex.test(haystack);
}

function hasProjectPathMatch(haystack, basePath) {
  if (!haystack || !basePath) return false;
  const regex = new RegExp(`(?:^|[^a-z0-9._-])${escapeRegex(basePath)}(?=$|[^a-z0-9._-])`, "g");
  let match;
  while ((match = regex.exec(haystack)) !== null) {
    const after = haystack.slice(match.index + match[0].length);
    // Do not let a parent monorepo path match a distinct child repo under apps/ or clients/.
    if (/^\/(?:apps|clients)\//i.test(after)) continue;
    return true;
  }
  return false;
}

function codexSessionBlock(project) {
  try {
    const byWorkspace = listCodexSessions({ workspace: project, limit: 3 });
    if (byWorkspace.length) {
      return { codexSessions: byWorkspace, codexSessionsMatchedBy: "workspace" };
    }
    // Workspace hints are often absent from the Codex global state; fall back
    // to matching the project name against thread names. Looser signal, so the
    // match mode is labeled for the consumer.
    const tail = String(project).replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "";
    const byName = tail ? listCodexSessions({ query: tail, limit: 3 }) : [];
    return { codexSessions: byName, codexSessionsMatchedBy: byName.length ? "thread-name" : "none" };
  } catch {
    return { codexSessions: [], codexSessionsMatchedBy: "none" };
  }
}

// Read-only enrichment: newest gstack /context-save checkpoint for this
// project, so past gstack saves keep working as a feeder instead of a fork.
function latestGstackCheckpoint(project) {
  try {
    const base = path.join(os.homedir(), ".gstack", "projects");
    if (!fs.existsSync(base)) return null;
    const tail = String(project).replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "";
    const tailSlug = slug(tail);
    const candidates = new Set([tail, tail.toLowerCase(), tailSlug]);
    // gstack slugs are often owner-repo shaped (e.g. example-org-shared-brain-mcp),
    // so also accept any project folder whose name ends with the sanitized tail.
    for (const entry of fs.readdirSync(base)) {
      if (tailSlug && slug(entry).endsWith(tailSlug)) candidates.add(entry);
    }
    for (const name of candidates) {
      const dir = path.join(base, name, "checkpoints");
      if (!name || !fs.existsSync(dir)) continue;
      const newest = fs.readdirSync(dir).filter((file) => file.endsWith(".md")).sort().pop();
      if (!newest) continue;
      const file = path.join(dir, newest);
      return {
        path: toPosix(file),
        content: fs.readFileSync(file, "utf8").slice(0, SUMMARY_CAP)
      };
    }
    return null;
  } catch {
    return null;
  }
}

function resolveClaudeProjectsRoot() {
  return process.env.SHARED_BRAIN_CLAUDE_PROJECTS_ROOT
    || config.paths.claudeProjectsRoot
    || path.join(os.homedir(), ".claude", "projects");
}

function resolveAntigravityBrainRoot() {
  return process.env.SHARED_BRAIN_ANTIGRAVITY_BRAIN_ROOT
    || config.paths.antigravityBrainRoot
    || path.join(os.homedir(), ".gemini", "antigravity", "brain");
}

function mungeClaudePath(value) {
  return String(value || "").replace(/[\\/]+$/, "").replace(/[^A-Za-z0-9-]/g, "-").toLowerCase();
}

function claudeProjectDirMatches(dirName, project) {
  if (!project) return true;
  const entryLower = String(dirName || "").toLowerCase();
  if (!entryLower) return false;
  const key = handoffProjectKey(project);
  const base = stripWorktreePath(key);
  const isPath = base.includes("/") || /^[a-z]:/i.test(String(project));
  if (isPath) {
    const checkBase = (candidate) => {
      const munged = mungeClaudePath(candidate);
      if (!munged) return false;
      if (entryLower === munged) return true;
      // Fold only explicit worktrees and same-named nested app directories (e.g. study-os/study-os),
      // never arbitrary hyphen-suffixed siblings (study-os-v2) or child repos (apps/study-os).
      if (
        entryLower.startsWith(`${munged}--claude-worktrees-`)
        || entryLower.startsWith(`${munged}--worktrees-`)
        || entryLower.startsWith(`${munged}-worktrees-`)
      ) {
        return true;
      }
      const tailSlug = normSegment(candidate.split("/").pop());
      if (tailSlug && entryLower === `${munged}-${tailSlug}`) return true;
      // Also match child-repo worktrees placed under parent/.worktrees/<child>-* (e.g. D--Workspace-Lab--worktrees-bistro-*).
      const childMatch = candidate.match(/^(.*)\/(?:apps|clients)\/([^/]+)$/i);
      if (childMatch) {
        const parentMunged = mungeClaudePath(childMatch[1]);
        const childSlug = normSegment(childMatch[2]);
        if (parentMunged && childSlug) {
          for (const wtPrefix of [
            `${parentMunged}--worktrees-${childSlug}`,
            `${parentMunged}--claude-worktrees-${childSlug}`,
            `${parentMunged}-worktrees-${childSlug}`
          ]) {
            if (entryLower === wtPrefix || entryLower.startsWith(`${wtPrefix}-`)) {
              return true;
            }
          }
        }
      }
      return false;
    };
    const mungedRaw = mungeClaudePath(project);
    if (entryLower === mungedRaw) return true;
    if (checkBase(base)) return true;
    const parentBase = stripRepeatedTail(base);
    if (parentBase && parentBase !== base && checkBase(parentBase)) return true;
    return false;
  }
  const tailSlug = normSegment(base);
  if (tailSlug.length < 2) return false;
  return entryLower === tailSlug
    || entryLower.endsWith(`-${tailSlug}`)
    || entryLower.includes(`-${tailSlug}-`);
}

function resolveClaudeDesktopRoot() {
  if (process.env.SHARED_BRAIN_CLAUDE_DESKTOP_ROOT !== undefined) {
    return process.env.SHARED_BRAIN_CLAUDE_DESKTOP_ROOT;
  }
  // Keep hermetic unit tests isolated when SHARED_BRAIN_CLAUDE_PROJECTS_ROOT is overridden.
  if (process.env.SHARED_BRAIN_CLAUDE_PROJECTS_ROOT) return "";
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return path.join(localAppData, "Claude-Data");
}

function loadClaudeDesktopTitles() {
  const titlesByCliSession = new Map();
  try {
    const desktopRoot = resolveClaudeDesktopRoot();
    if (!desktopRoot || !fs.existsSync(desktopRoot)) return titlesByCliSession;
    for (const pkg of fs.readdirSync(desktopRoot, { withFileTypes: true })) {
      if (!pkg.isDirectory() || !pkg.name.toLowerCase().startsWith("claude_")) continue;
      const ccsRoot = path.join(desktopRoot, pkg.name, "claude-code-sessions");
      if (!fs.existsSync(ccsRoot)) continue;
      for (const acct of fs.readdirSync(ccsRoot, { withFileTypes: true })) {
        if (!acct.isDirectory()) continue;
        const acctDir = path.join(ccsRoot, acct.name);
        for (const org of fs.readdirSync(acctDir, { withFileTypes: true })) {
          if (!org.isDirectory()) continue;
          const orgDir = path.join(acctDir, org.name);
          const files = fs.readdirSync(orgDir)
            .filter((f) => f.startsWith("local_") && f.endsWith(".json"))
            .map((f) => {
              const full = path.join(orgDir, f);
              try {
                return { full, mtimeMs: fs.statSync(full).mtimeMs };
              } catch {
                return null;
              }
            })
            .filter(Boolean)
            .sort((a, b) => b.mtimeMs - a.mtimeMs)
            .slice(0, 50);
          for (const item of files) {
            try {
              const raw = JSON.parse(fs.readFileSync(item.full, "utf8"));
              if (raw?.cliSessionId && raw?.title) {
                const clean = sanitizeTitle(raw.title);
                if (clean) titlesByCliSession.set(String(raw.cliSessionId), clean);
              }
            } catch {
              // Ignore malformed desktop metadata.
            }
          }
        }
      }
    }
  } catch {
    // Fail-open.
  }
  return titlesByCliSession;
}

function readClaudeSessionCwd(filePath) {
  const slice = readBoundedSlice(filePath, 8192, 0);
  if (!slice.head) return null;
  for (const line of slice.head.split(/\r?\n/).slice(0, 12)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed?.cwd === "string" && parsed.cwd.trim()) {
        return parsed.cwd.trim();
      }
    } catch {
      const match = trimmed.match(/"cwd"\s*:\s*"((?:[^"\\]|\\.)+)"/);
      if (match) {
        try {
          return JSON.parse(`"${match[1]}"`);
        } catch {
          return match[1].replace(/\\\\/g, "\\");
        }
      }
    }
  }
  return null;
}

// Multi-worktree Claude Code session discovery: scans exact munged project
// directory AND matching worktree directories (verifying JSONL cwd when present),
// returning top N newest top-level session JSONL files (excluding agent-*.jsonl).
export function discoverClaudeSessions({ project = "", limit = MAX_DISCOVERED_SESSIONS, nowMs = Date.now(), onlyActive = false } = {}) {
  try {
    const root = resolveClaudeProjectsRoot();
    if (!root || !fs.existsSync(root)) return [];
    const queryKey = project ? handoffProjectKey(project) : "";
    const candidates = [];
    for (const dirEntry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!dirEntry.isDirectory()) continue;
      if (!claudeProjectDirMatches(dirEntry.name, project)) continue;
      const dirPath = path.join(root, dirEntry.name);
      let fileEntries = [];
      try {
        fileEntries = fs.readdirSync(dirPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const fileEntry of fileEntries) {
        if (!fileEntry.isFile()) continue;
        const lowerName = fileEntry.name.toLowerCase();
        if (!lowerName.endsWith(".jsonl") || lowerName.startsWith("agent-")) continue;
        const full = path.join(dirPath, fileEntry.name);
        try {
          const stat = fs.statSync(full);
          const active = isWithinWindow(stat.mtimeMs, nowMs, ACTIVE_LOCAL_WINDOW_MS);
          if (onlyActive && !active) continue;
          candidates.push({
            sessionId: path.basename(fileEntry.name, path.extname(fileEntry.name)),
            projectDir: dirEntry.name,
            path: toPosix(full),
            fullPath: full,
            modifiedAt: stat.mtime.toISOString(),
            active
          });
        } catch {
          // Ignore transient or unreadable files.
        }
      }
    }
    candidates.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
    const desktopTitles = loadClaudeDesktopTitles();
    const verified = [];
    for (const candidate of candidates) {
      const cwd = readClaudeSessionCwd(candidate.fullPath);
      if (queryKey && cwd && !keysMatch(stripWorktreePath(cwd), queryKey)) {
        continue;
      }
      const desktopTitle = desktopTitles.get(candidate.sessionId) || null;
      verified.push({
        sessionId: candidate.sessionId,
        projectDir: candidate.projectDir,
        cwd: cwd ? toPosix(cwd) : null,
        path: candidate.path,
        modifiedAt: candidate.modifiedAt,
        active: candidate.active,
        ...(desktopTitle ? { title: desktopTitle } : {})
      });
      if (verified.length >= limit) break;
    }
    return verified;
  } catch {
    return [];
  }
}

function readBoundedSlice(filePath, headBytes = ANTIGRAVITY_HEAD_BYTES, tailBytes = ANTIGRAVITY_TAIL_BYTES) {
  let fd = null;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return { head: "", tail: "", size: 0 };
    fd = fs.openSync(filePath, "r");
    if (stat.size <= headBytes + tailBytes) {
      const buf = Buffer.alloc(stat.size);
      const read = fs.readSync(fd, buf, 0, stat.size, 0);
      const text = buf.subarray(0, read).toString("utf8");
      return { head: text, tail: text, size: stat.size };
    }
    const headBuf = Buffer.alloc(headBytes);
    const headRead = fs.readSync(fd, headBuf, 0, headBytes, 0);
    const tailBuf = Buffer.alloc(tailBytes);
    const tailRead = fs.readSync(fd, tailBuf, 0, tailBytes, stat.size - tailBytes);
    return {
      head: headBuf.subarray(0, headRead).toString("utf8"),
      tail: tailBuf.subarray(0, tailRead).toString("utf8"),
      size: stat.size
    };
  } catch {
    return { head: "", tail: "", size: 0 };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function sanitizeTitle(raw) {
  const cleaned = String(raw || "")
    .replace(/\r?\n/g, " ")
    .replace(/^#+\s*/, "")
    .replace(/[*`]+/g, "")
    .replace(
      /\b(?:sk-[a-zA-Z0-9_-]{16,}|ghp_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|sbp_[a-zA-Z0-9_-]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?|Bearer\s+[A-Za-z0-9._-]{16,})\b/gi,
      "[REDACTED]"
    )
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  return cleaned.length > 120 ? `${cleaned.slice(0, 117)}...` : cleaned;
}

function isAntigravitySubagent(headText, isTranscript) {
  if (!isTranscript || !headText) return false;
  const firstLine = headText.split(/\r?\n/)[0] || "";
  try {
    const parsed = JSON.parse(firstLine);
    const content = typeof parsed?.content === "string" ? parsed.content : "";
    if (/<USER_REQUEST>/i.test(content)) return false;
    if (parsed?.source === "SYSTEM" && /\[Message\][\s\S]*?sender=/i.test(content)) return true;
  } catch {
    if (/<USER_REQUEST>/i.test(headText.slice(0, 4096))) return false;
    if (/\[Message\][^"]*?sender=/i.test(headText.slice(0, 4096))) return true;
  }
  return false;
}

function extractAntigravityTitle(headText, isTranscript) {
  if (!headText) return null;
  if (!isTranscript) {
    const lines = headText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const heading = lines.find((line) => line.startsWith("#")) || lines[0];
    return sanitizeTitle(heading);
  }
  const firstLine = headText.split(/\r?\n/)[0] || "";
  let content = "";
  try {
    const parsed = JSON.parse(firstLine);
    if (typeof parsed?.content === "string") {
      content = parsed.content;
    }
  } catch {
    // Line 0 exceeded the head buffer; fall back to bounded regex extraction.
    const userReqRaw = headText.match(/<USER_REQUEST>(?:\\n|\s)*([^<]{3,240})/i);
    if (userReqRaw) {
      return sanitizeTitle(userReqRaw[1].replace(/\\n/g, " ").replace(/\\"/g, "\""));
    }
    const msgRaw = headText.match(/\[Message\][^"]*?content=((?:[^"\\]|\\.){3,240})/);
    if (msgRaw) {
      return sanitizeTitle(msgRaw[1].split(/\\n/)[0].replace(/\\"/g, "\""));
    }
    return null;
  }
  if (!content) return null;
  const userReq = content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (userReq) {
    const first = userReq[1].split(/\r?\n/).map((line) => line.trim()).find(Boolean);
    if (first) return sanitizeTitle(first);
  }
  const sysMsg = content.match(/\[Message\][\s\S]*?content=([\s\S]+)/);
  if (sysMsg) {
    const first = sysMsg[1].split(/\r?\n/).map((line) => line.trim()).find(Boolean);
    if (first) return sanitizeTitle(first);
  }
  const firstNonEmpty = content.split(/\r?\n/).map((line) => line.trim()).find((line) => line && !line.startsWith("<"));
  return sanitizeTitle(firstNonEmpty);
}

function decodePercentEncoded(text) {
  return String(text || "").replace(/%[0-9a-fA-F]{2}/g, (match) => {
    try {
      return decodeURIComponent(match);
    } catch {
      return match;
    }
  });
}

function normalizeHintText(raw, isTranscript) {
  let text = String(raw || "");
  if (isTranscript) {
    text = text
      .replace(/\\\\+/g, "/")
      .replace(/\\"/g, "\"")
      .replace(/\\[nrt]/g, " ");
  }
  text = decodePercentEncoded(text)
    .replace(/file:\/\/\/([a-z]:)/gi, "$1")
    .replace(/file:\/\//gi, "")
    .replace(/\\/g, "/");
  // Strip system-prompt catalogs and serialized cross-project handoff/session
  // ledger dumps so calling shared_brain_handoff(list) inside repo A does not
  // falsely tag that session as belonging to repo B.
  text = text
    .replace(/<(?:skills|user_rules|featured_plugins|mcp_servers|additional_metadata)>[\s\S]*?<\/(?:skills|user_rules|featured_plugins|mcp_servers|additional_metadata)>/gi, " ")
    .replace(/"project"\s*:\s*"[^"]*"\s*,\s*"projectkey"\s*:\s*"[^"]*"/gi, " ")
    .replace(/"canonicalchildproject"\s*:\s*"[^"]*"/gi, " ")
    .replace(/"projectkey"\s*:\s*"[^"]*"/gi, " ")
    .replace(/"(?:id|conversationid)"\s*:\s*"[^"]*"\s*,\s*"project"\s*:\s*"[^"]*"/gi, " ")
    .replace(/"projectdir"\s*:\s*"[^"]*"\s*,\s*"cwd"\s*:\s*(?:"[^"]*"|null)/gi, " ");
  return text.toLowerCase();
}

function isInternalAgentConfigPath(candidate) {
  const lower = String(candidate || "").toLowerCase();
  if (!lower) return true;
  if (/^[a-z]:\/users\/[^/]+\/\.(?:agents|agent|gemini|claude|codex|gstack|mempalace)(?:\/|$)/i.test(lower)) {
    return true;
  }
  if (/\/(?:\.gemini\/antigravity|\.claude\/projects|\.claude\/skills|\.agents\/skills|\.codex\/memories|\.gstack\/projects)(?:\/|$)/i.test(lower)) {
    return true;
  }
  if (/\/appdata\/(?:roaming|local\/temp|local\/claude|local\/packages)(?:\/|$)/i.test(lower)) {
    return true;
  }
  if (/\/shared-brain-os\/(?:data|logs|backups)(?:\/|$)/i.test(lower)) {
    return true;
  }
  return false;
}

function extractExplicitAntigravityWorkspaces(normalizedText) {
  if (!normalizedText) return [];
  const found = [];
  const patterns = [
    /command working directory:\s*([a-z]:\/[^\r\n"'<>]+)/gi,
    /active workspaces:\s*(?:-\s*)?([a-z]:\/[^\r\n"'<>]+)/gi,
    /"workspaceuris"\s*:\s*\[\s*"([a-z]:\/[^"]+)"/gi
  ];
  for (const regex of patterns) {
    let match;
    while ((match = regex.exec(normalizedText)) !== null) {
      const cleaned = stripWorktreePath(match[1].trim().replace(/\/+$/, ""));
      if (cleaned && !isInternalAgentConfigPath(cleaned) && !found.includes(cleaned)) found.push(cleaned);
    }
  }
  return found;
}

function inferAntigravityProject(normalizedText) {
  const explicit = extractExplicitAntigravityWorkspaces(normalizedText);
  const pathRegex = /\b([a-z]:\/(?:workspace lab\/(?:apps|clients)\/[a-z0-9._-]+|workspace lab|[a-z0-9._-]+(?:\/[a-z0-9._-]+){0,3}))(?=$|[^a-z0-9._-])/gi;
  const counts = new Map();
  let match;
  while ((match = pathRegex.exec(normalizedText)) !== null) {
    const rawCandidate = match[1].replace(/\/+$/, "");
    if (isInternalAgentConfigPath(rawCandidate)) continue;
    const cleaned = stripWorktreePath(rawCandidate);
    if (cleaned && !isInternalAgentConfigPath(cleaned)) {
      counts.set(cleaned, (counts.get(cleaned) || 0) + 1);
    }
  }
  const discovered = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([key]) => key);
  // If workspace root is a parent monorepo (e.g. d:/workspace lab) and the session
  // directly works inside a specific child repo (apps/* or clients/*), prefer the most-referenced child repo.
  const childMatch = discovered.find((p) => /\/(?:apps|clients)\/[a-z0-9._-]+$/i.test(p));
  if (childMatch) return childMatch;
  if (explicit.length) return explicit[0];
  if (discovered.length) {
    const nonAppData = discovered.find((p) => !/\/appdata\//i.test(p));
    return nonAppData || discovered[0];
  }
  return null;
}

function matchAntigravityProject(normalizedText, project) {
  if (!project) return "active";
  if (!normalizedText) return null;
  const key = handoffProjectKey(project);
  const base = stripWorktreePath(key);
  const isPath = base.includes("/");
  if (isPath) {
    const explicit = extractExplicitAntigravityWorkspaces(normalizedText);
    if (explicit.some((ws) => keysMatch(ws, key))) return "workspace";
    if (hasProjectPathMatch(normalizedText, base)) return "path-mention";
    const parentBase = stripRepeatedTail(base);
    if (parentBase && parentBase !== base && hasProjectPathMatch(normalizedText, parentBase)) {
      return "path-mention";
    }
  }
  const tailRaw = base.split("/").pop() || "";
  const tailSlug = normSegment(tailRaw);
  if (tailSlug.length >= 3) {
    const nameHaystack = isPath
      ? normalizedText.replace(new RegExp(`${escapeRegex(base)}\\/(?:apps|clients)\\/[^\\s"'<>]*`, "gi"), " ")
      : normalizedText;
    if (hasBoundaryMatch(nameHaystack, tailRaw) || hasBoundaryMatch(nameHaystack, tailSlug)) {
      return "project-name";
    }
    const spaced = tailSlug.replace(/-/g, " ");
    if (spaced !== tailSlug && hasBoundaryMatch(nameHaystack, spaced)) {
      return "project-name";
    }
  }
  return null;
}

function findNewestArtifactFile(sessionDir) {
  let newest = null;
  try {
    for (const entry of fs.readdirSync(sessionDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue;
      const full = path.join(sessionDir, entry.name);
      const stat = fs.statSync(full);
      if (!newest || stat.mtimeMs > newest.mtimeMs) {
        newest = { path: full, mtimeMs: stat.mtimeMs };
      }
    }
  } catch {
    return null;
  }
  return newest;
}

function findAntigravitySessionFile(sessionDir) {
  const candidates = [
    { file: path.join(sessionDir, ".system_generated", "logs", "transcript.jsonl"), isTranscript: true },
    { file: path.join(sessionDir, "transcript.jsonl"), isTranscript: true }
  ];
  for (const item of candidates) {
    try {
      const stat = fs.statSync(item.file);
      if (stat.isFile()) {
        return { targetPath: item.file, isTranscript: true, mtimeMs: stat.mtimeMs };
      }
    } catch {
      // Not present; try next fallback.
    }
  }
  // Fallback for artifact-only brain folders without transcript.jsonl.
  const newestMd = findNewestArtifactFile(sessionDir);
  return newestMd ? { targetPath: newestMd.path, isTranscript: false, mtimeMs: newestMd.mtimeMs } : null;
}

// Antigravity (agy) session discovery: inspects bounded head+tail slices of
// .system_generated/logs/transcript.jsonl (or fallback transcript.jsonl / .md
// artifacts) under ~/.gemini/antigravity/brain/<id>/ without loading full logs.
export function discoverAntigravitySessions({ project = "", limit = MAX_DISCOVERED_SESSIONS, nowMs = Date.now(), onlyActive = false } = {}) {
  try {
    const brainRoot = resolveAntigravityBrainRoot();
    if (!brainRoot || !fs.existsSync(brainRoot)) return [];
    const candidates = [];
    for (const entry of fs.readdirSync(brainRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const lower = entry.name.toLowerCase();
      if (entry.name.startsWith(".") || lower === "tempmediastorage" || lower === "scratch") continue;
      const sessionDir = path.join(brainRoot, entry.name);
      const found = findAntigravitySessionFile(sessionDir);
      if (!found) continue;
      candidates.push({
        conversationId: entry.name,
        sessionDir,
        ...found
      });
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const results = [];
    for (const candidate of candidates.slice(0, ANTIGRAVITY_SCAN_CANDIDATES)) {
      const active = isWithinWindow(candidate.mtimeMs, nowMs, ACTIVE_LOCAL_WINDOW_MS);
      if (onlyActive && !active) break;
      const slice = readBoundedSlice(candidate.targetPath, ANTIGRAVITY_HEAD_BYTES, ANTIGRAVITY_TAIL_BYTES);
      const normalized = normalizeHintText(`${slice.head}\n${slice.tail}`, candidate.isTranscript);
      let matchedBy = matchAntigravityProject(normalized, project);
      let title = extractAntigravityTitle(slice.head, candidate.isTranscript);
      let inferredProject = inferAntigravityProject(normalized);
      const isSubagent = isAntigravitySubagent(slice.head, candidate.isTranscript);

      if ((!matchedBy || !title || !inferredProject) && candidate.isTranscript) {
        const artifact = findNewestArtifactFile(candidate.sessionDir);
        if (artifact) {
          const mdSlice = readBoundedSlice(artifact.path, 4096, 2048);
          const mdNorm = normalizeHintText(`${mdSlice.head}\n${mdSlice.tail}`, false);
          if (!matchedBy) matchedBy = matchAntigravityProject(mdNorm, project);
          if (!title) title = extractAntigravityTitle(mdSlice.head, false);
          if (!inferredProject) inferredProject = inferAntigravityProject(mdNorm);
        }
      }
      if (!matchedBy) continue;
      results.push({
        conversationId: candidate.conversationId,
        project: inferredProject || null,
        path: toPosix(candidate.targetPath),
        modifiedAt: new Date(candidate.mtimeMs).toISOString(),
        active,
        isSubagent,
        matchedBy,
        title: title || null
      });
      if (results.length >= limit) break;
    }
    return results;
  } catch {
    return [];
  }
}

function buildActiveSessions({ project, antigravitySessions = [], claudeSessions = [], codexSessions = [], codexSessionsMatchedBy = "none", handoffs = [], excludeSessionId = null, nowMs = Date.now() }) {
  const combined = [];
  const seen = new Set();
  const pushUnique = (entry) => {
    if (excludeSessionId && String(entry.id || "") === excludeSessionId) return;
    const key = `${entry.source}:${entry.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    combined.push(entry);
  };

  for (const session of antigravitySessions) {
    if (!session.active || session.isSubagent) continue;
    pushUnique({
      agent: "Antigravity",
      source: "local-session",
      id: session.conversationId,
      project: project || session.project || null,
      title: session.title,
      modifiedAt: session.modifiedAt,
      path: session.path,
      matchedBy: session.matchedBy
    });
  }

  for (const session of claudeSessions) {
    if (!session.active) continue;
    pushUnique({
      agent: "Claude",
      source: "local-session",
      id: session.sessionId,
      project: project || session.cwd || session.projectDir,
      projectDir: session.projectDir,
      title: session.title || null,
      modifiedAt: session.modifiedAt,
      path: session.path
    });
  }

  if (codexSessionsMatchedBy !== "none") {
    for (const session of codexSessions) {
      if (!isWithinWindow(session.updatedAt, nowMs, ACTIVE_LOCAL_WINDOW_MS)) continue;
      pushUnique({
        agent: "Codex",
        source: "local-session",
        id: session.id,
        project: session.workspaceRoot || project || null,
        title: session.threadName,
        modifiedAt: session.updatedAt,
        matchedBy: codexSessionsMatchedBy
      });
    }
  }

  for (const record of handoffs) {
    if (!record || record.source === "derived") continue;
    if (!isWithinWindow(record.savedAt, nowMs, ACTIVE_HANDOFF_WINDOW_MS)) continue;
    pushUnique({
      agent: record.agent || "unknown",
      source: "recent-handoff",
      id: record.id,
      project: record.project,
      branch: record.branch || null,
      title: record.title || sanitizeTitle(record.summary),
      modifiedAt: record.savedAt
    });
  }

  return combined
    .sort((a, b) => String(b.modifiedAt).localeCompare(String(a.modifiedAt)))
    .slice(0, MAX_ACTIVE_SESSIONS);
}
