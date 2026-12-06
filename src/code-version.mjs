import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

// Staleness beacon for the long-running MCP server. ES modules load ONCE into a
// long-lived process, so after source files change on disk the running server
// keeps executing the OLD code until it is restarted — and operator overrides /
// freeze-lifts that depend on new code then "silently fail until restart".
//
// This module captures a fingerprint of the source tree at boot (first import,
// which happens when the server starts) and can recompute it live. The status
// tool compares the two: when they differ, the server is announced as STALE so
// the operator knows to restart it, instead of silently serving old code.

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(SRC_DIR);

function computeFingerprint() {
  const parts = [];
  const add = (label, fullPath) => {
    try {
      const st = fs.statSync(fullPath);
      parts.push(`${label}:${Math.round(st.mtimeMs)}:${st.size}`);
    } catch {
      /* file gone — skip; its absence still changes the joined string */
    }
  };
  // The boot entrypoint plus every source module under src/.
  add("server.mjs", path.join(ROOT, "server.mjs"));
  let entries = [];
  try {
    entries = fs.readdirSync(SRC_DIR, { withFileTypes: true });
  } catch {
    entries = [];
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith(".mjs")) continue;
    add(entry.name, path.join(SRC_DIR, entry.name));
  }
  return {
    hash: crypto.createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 16),
    fileCount: parts.length
  };
}

const bootPrint = computeFingerprint();
const bootAt = new Date().toISOString();

export function bootCodeVersion() {
  return { hash: bootPrint.hash, fileCount: bootPrint.fileCount, bootAt };
}

// Live comparison of on-disk source against what this process booted with.
export function codeVersionStatus() {
  const current = computeFingerprint();
  const stale = current.hash !== bootPrint.hash;
  return {
    bootHash: bootPrint.hash,
    currentHash: current.hash,
    stale,
    fileCount: current.fileCount,
    bootAt,
    note: stale
      ? "Source files changed since this server started — it is running OLD code. Restart the shared-brain MCP server so changes (and operator overrides that depend on them) take effect."
      : "Server code matches the source tree on disk."
  };
}
