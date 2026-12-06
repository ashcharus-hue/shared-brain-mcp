// WORK CLAIMS: SAY WHAT YOU ARE EDITING BEFORE YOU EDIT IT (2026-12-03).
//
// On 3 Dec 2026 Claude and Antigravity edited src/handoff.mjs at the same
// minute without knowing it. Handoffs record what happened; a claim records
// what is happening now. An agent claims a project (or some paths in it)
// before editing; another agent that tries to claim an overlapping path is
// told who holds it and until when. Claims expire on their own, so a crashed
// session never blocks anyone for long. A claim is advice between agents, not
// a lock on the files: nothing here stops a write.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { config, toPosix } from "./core.mjs";
import { withFileLock } from "./file-lock.mjs";
import { canonicalAgentName, canonicalProjectKey, buildProjectIndex } from "./project-identity.mjs";
import { readJsonl } from "./evidence-ledger.mjs";

const CLAIMS = path.join(config.paths.root, "data", "claims.json");
const HANDOFFS = path.join(config.paths.root, "data", "handoffs.jsonl");
const DEFAULT_MINUTES = 60;
const MAX_MINUTES = 8 * 60;
const MAX_PATHS = 30;

function projectIndex() {
  try { return buildProjectIndex(readJsonl(HANDOFFS)); } catch { return new Map(); }
}

function readClaims() {
  try {
    const raw = JSON.parse(fs.readFileSync(CLAIMS, "utf8"));
    return Array.isArray(raw.claims) ? raw.claims : [];
  } catch {
    return [];
  }
}

function writeClaims(claims) {
  fs.mkdirSync(path.dirname(CLAIMS), { recursive: true });
  const tmp = `${CLAIMS}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ claims }, null, 2));
  fs.renameSync(tmp, CLAIMS);
}

const live = (claims, nowMs) => claims.filter((c) => Date.parse(c.expiresAt) > nowMs && !c.releasedAt);

function cleanPath(p, projectKey = "") {
  let normalized = toPosix(String(p || "").trim()).replace(/^\.\//, "").replace(/\/+$/, "").toLowerCase();
  const key = toPosix(String(projectKey || "").trim()).replace(/\/+$/, "").toLowerCase();
  if (key && normalized.startsWith(`${key}/`)) {
    normalized = normalized.slice(key.length + 1);
  }
  return normalized;
}

/** Two path sets overlap if either covers the whole project or one path contains the other. */
export function pathsOverlap(a = [], b = []) {
  if (!a.length || !b.length) return true;
  return a.some((x) => b.some((y) => x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)));
}

function nowOf(args) {
  const n = Number(args.now);
  return Number.isFinite(n) && n > 0 ? n : Date.now();
}

export function claimWork(args = {}) {
  const project = String(args.project || "").trim();
  const agent = canonicalAgentName(args.agent || process.env.SHARED_BRAIN_TRUSTED_AUTHOR || "");
  if (!project) throw new Error("project is required to claim work.");
  if (!agent) throw new Error("agent is required to claim work.");
  const projectKey = canonicalProjectKey(project, projectIndex());
  const rawPaths = args.paths ?? args.files;
  const paths = (Array.isArray(rawPaths) ? rawPaths : rawPaths ? [rawPaths] : [])
    .map((p) => cleanPath(p, projectKey))
    .filter(Boolean);
  if (paths.length > MAX_PATHS) throw new RangeError(`paths exceeds ${MAX_PATHS}; claim a folder instead.`);
  const minutes = Math.min(MAX_MINUTES, Math.max(5, Number(args.minutes ?? args.ttlMinutes) || DEFAULT_MINUTES));
  const nowMs = nowOf(args);
  return withFileLock(CLAIMS, () => {
    const all = readClaims();
    const active = live(all, nowMs);
    const conflicts = active.filter((c) => c.projectKey === projectKey && c.agent !== agent && pathsOverlap(c.paths, paths));
    if (conflicts.length && !args.force) {
      return {
        ok: false, operation: "claim", conflict: true,
        message: `${conflicts.map((c) => `${c.agent} holds ${c.paths.length ? c.paths.join(", ") : "the whole project"} until ${c.expiresAt}${c.note ? ` (${c.note})` : ""}`).join("; ")}. Work elsewhere, ask the operator, or wait.`,
        conflicts
      };
    }
    // Renewing your own overlapping claim replaces it rather than stacking.
    const kept = active.filter((c) => !(c.projectKey === projectKey && c.agent === agent && pathsOverlap(c.paths, paths)));
    const claim = {
      id: `claim:${new Date(nowMs).toISOString().replace(/[-:.]/g, "")}:${crypto.randomBytes(3).toString("hex")}`,
      agent, project, projectKey, paths,
      note: String(args.note ?? args.summary ?? "").trim().slice(0, 300) || null,
      claimedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + minutes * 60 * 1000).toISOString(),
      ...(conflicts.length ? { overrode: conflicts.map((c) => c.id) } : {})
    };
    writeClaims([...kept, claim]);
    return { ok: true, operation: "claim", claim, ...(conflicts.length ? { warning: "Claimed with force over another agent's claim." } : {}) };
  });
}

export function releaseWork(args = {}) {
  const agent = canonicalAgentName(args.agent || process.env.SHARED_BRAIN_TRUSTED_AUTHOR || "");
  const nowMs = nowOf(args);
  const projectKey = args.project ? canonicalProjectKey(args.project, projectIndex()) : null;
  return withFileLock(CLAIMS, () => {
    const active = live(readClaims(), nowMs);
    const mine = active.filter((c) => (args.id ? c.id === args.id : c.agent === agent && (!projectKey || c.projectKey === projectKey)));
    if (args.id && mine.length && mine[0].agent !== agent && !args.force) {
      return { ok: false, operation: "release", message: `That claim belongs to ${mine[0].agent}; only they (or force) can release it.` };
    }
    const ids = new Set(mine.map((c) => c.id));
    writeClaims(active.filter((c) => !ids.has(c.id)));
    return { ok: true, operation: "release", released: mine.map((c) => c.id) };
  });
}

/** Active claims, optionally for one project (any of its names). */
export function listClaims(args = {}) {
  const nowMs = nowOf(args);
  const projectKey = args.project ? canonicalProjectKey(args.project, projectIndex()) : null;
  const claims = live(readClaims(), nowMs).filter((c) => !projectKey || c.projectKey === projectKey);
  return { ok: true, operation: "list", count: claims.length, claims };
}

export function toolClaim(args = {}) {
  const action = String(args.action || "list").toLowerCase();
  if (action === "claim") return claimWork(args);
  if (action === "release") return releaseWork(args);
  if (action === "list") return listClaims(args);
  throw new Error(`Unknown claim action: ${action}. Use claim, release, or list.`);
}

export const CLAIMS_PATH = toPosix(CLAIMS);
