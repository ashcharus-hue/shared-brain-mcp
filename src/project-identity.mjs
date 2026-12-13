// ONE NAME PER PROJECT, WHOEVER IS ASKING (2026-12-03).
//
// Claude, Antigravity (agy) and Codex reach the same project from different
// places: the real folder on this laptop (D:/Workspace Lab/clients/bistro), a cloud
// copy (/home/claude/bistro-demo, /sessions/<id>/mnt/bistro), an agent
// scratch folder (~/.gemini/antigravity/scratch/bistro), a GitHub name
// (example-org/bistro-demo) or a partial path (clients/bistro). keysMatch
// only paired a bare name with a full path, so two different paths for the
// same project never matched: the reader silently got an older handoff saved
// under a bare name, or nothing. This module maps every such name onto the
// project's real folder on this laptop, so a handoff saved by one agent is the
// one the other reads.
//
// Real local folders are left alone: they are already canonical, and the
// worktree and child-repo routing in handoff.mjs handles them.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config, toPosix } from "./core.mjs";

const ALIASES_FILE = path.join(config.paths.root, "data", "project-aliases.json");

// Agent scratch and session folders on this laptop that are copies, not homes.
const SCRATCH = [
  /^c:\/users\/[^/]+\/\.gemini\//,
  /^c:\/users\/[^/]+\/\.claude\//,
  /^c:\/users\/[^/]+\/\.codex\/(?!memories)/,
  /^c:\/users\/[^/]+\/documents\/codex\//,
  /^c:\/users\/[^/]+\/appdata\/local\/temp\//,
];

export function cleanKey(value) {
  return toPosix(String(value || "").trim())
    .replace(/\/{2,}/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase();
}

export function nameOf(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

const isDrivePath = (key) => /^[a-z]:\//.test(key);
const isScratch = (key) => SCRATCH.some((re) => re.test(key));
const tailOf = (key) => key.split("/").filter(Boolean).pop() || "";

/** A real project folder on this laptop, as opposed to a copy or a name. */
export function isLocalHome(key) {
  const k = cleanKey(key);
  return isDrivePath(k) && !isScratch(k);
}

let aliasCache = { stamp: null, map: new Map() };
function loadAliases() {
  let stamp = null;
  try { stamp = fs.statSync(ALIASES_FILE).mtimeMs; } catch { stamp = "missing"; }
  if (aliasCache.stamp === stamp) return aliasCache.map;
  const map = new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(ALIASES_FILE, "utf8"));
    for (const [home, names] of Object.entries(raw.projects || {})) {
      const target = cleanKey(home.replace(/^~(?=[/\\]|$)/, toPosix(os.homedir())));
      map.set(nameOf(tailOf(target)), target);
      for (const n of Array.isArray(names) ? names : []) {
        map.set(cleanKey(n), target);
        map.set(nameOf(n), target);
        map.set(nameOf(tailOf(cleanKey(n))), target);
      }
    }
  } catch {
    // No alias file: fall back to folders learned from the handoffs themselves.
  }
  aliasCache = { stamp, map };
  return map;
}

/**
 * Index of real project folders, learned from handoffs already saved, so a
 * new project needs no alias entry once an agent has saved from its folder.
 * A name shared by two folders is ambiguous and never guessed.
 */
export function buildProjectIndex(records = []) {
  const byName = new Map();
  const add = (key) => {
    let k = cleanKey(key);
    if (!isLocalHome(k)) return;
    const parts = k.split("/");
    // d:/workspace lab/apps/demo-app/demo-app is the same project as its parent.
    if (parts.length > 2 && nameOf(parts.at(-1)) === nameOf(parts.at(-2))) k = parts.slice(0, -1).join("/");
    k = k.replace(/\/(?:\.claude\/worktrees|\.worktrees)\/.*$/, "");
    const n = nameOf(tailOf(k));
    if (!n) return;
    const seen = byName.get(n);
    if (seen === undefined) byName.set(n, k);
    else if (seen !== k) byName.set(n, null);
  };
  for (const r of records) add(r?.projectKey);
  return byName;
}

/**
 * The real folder for any name an agent uses, or null when the name is
 * already a real folder or cannot be placed with certainty.
 */
export function homeFor(value, index = new Map()) {
  const k = cleanKey(value);
  if (!k || isLocalHome(k)) return null;
  const aliases = loadAliases();
  const direct = aliases.get(k) || aliases.get(nameOf(k));
  if (direct) return direct;
  // owner/repo, /home/claude/repo, clients/bistro, scratch/bistro: the last part names it.
  const n = nameOf(tailOf(k));
  if (!n) return null;
  return aliases.get(n) || index.get(n) || null;
}

/** The key handoffs are saved and compared under. */
export function canonicalProjectKey(value, index) {
  return homeFor(value, index) || cleanKey(value);
}

/** One spelling per agent, so "claude", "Claude Opus 5" and "Claude" are one. */
export function canonicalAgentName(raw) {
  const t = String(raw || "").trim();
  if (!t) return t;
  if (/^claude\b/i.test(t)) return "Claude";
  if (/^codex\b/i.test(t)) return "Codex";
  if (/^(antigravity|agy)\b/i.test(t)) return "Antigravity";
  return t;
}
