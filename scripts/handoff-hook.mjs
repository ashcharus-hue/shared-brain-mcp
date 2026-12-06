import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { resumeHandoff, saveHandoff } from "../src/handoff.mjs";

// Claude Code hook entry for automatic handoffs (2026-07-27).
//   resume (SessionStart): print a COMPACT summary of the latest handoff for the
//     session's project; stdout is injected into the session context. Prints
//     nothing when there is nothing useful, so quiet projects cost zero context.
//   save (SessionEnd): append a small machine-derived handoff record (branch +
//     changed files) so even sessions that never saved explicitly leave a floor.
// Fail-open: any error prints nothing and exits 0 — a broken hook must never
// block a session.

function readStdinJson() {
  try {
    const raw = fs.readFileSync(0, "utf8");
    return raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function git(args, cwd, { trimStart = true } = {}) {
  try {
    const out = execFileSync("git", args, { cwd, encoding: "utf8", timeout: 5000 });
    return trimStart ? out.trim() : out.trimEnd();
  } catch {
    return "";
  }
}

function resolveCanonicalRepoRoot(cwd) {
  const commonDir = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd);
  if (commonDir) {
    const posixCommon = commonDir.replace(/\\/g, "/").replace(/\/+$/, "");
    if (/\/\.git$/i.test(posixCommon)) {
      return posixCommon.slice(0, -5);
    }
  }
  return git(["rev-parse", "--show-toplevel"], cwd) || cwd;
}

try {
  const mode = String(process.argv[2] || "resume");
  const payload = readStdinJson();
  const rawCwd = String(payload.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd());
  const project = resolveCanonicalRepoRoot(rawCwd);
  const currentSessionId = String(payload.session_id || "").trim() || null;

  if (mode === "resume") {
    const r = resumeHandoff({ project, limit: 2, excludeSessionId: currentSessionId });
    const lines = [];
    if (r.latest) {
      const h = r.latest;
      lines.push(`[brain-handoff] Last handoff for this project [${r.projectKey || project}] (${String(h.savedAt || "").slice(0, 10)}, by ${h.agent}${h.source === "derived" ? ", auto-derived" : ""}): ${h.title || String(h.summary || "").slice(0, 80)}`);
      lines.push(`Summary: ${h.summary}`);
      if (Array.isArray(h.decisions) && h.decisions.length) {
        lines.push(`Decisions: ${h.decisions.slice(0, 3).join("; ")}`);
      }
      if (Array.isArray(h.remaining) && h.remaining.length) {
        lines.push(`Remaining: ${h.remaining.map((s, i) => `${i + 1}) ${s}`).join(" ")}`);
      }
      if (h.notes) lines.push(`Notes: ${h.notes}`);
    }
    if (r.latestDerivedFloor) {
      const df = r.latestDerivedFloor;
      lines.push(`[brain-handoff] Newer uncommitted floor (${String(df.savedAt || "").slice(0, 10)}, branch ${df.branch || "unknown"}): ${df.summary}`);
    }
    if (Array.isArray(r.relatedParentHandoffs) && r.relatedParentHandoffs.length) {
      const ph = r.relatedParentHandoffs[0];
      if (!r.latest || String(ph.savedAt || "") > String(r.latest.savedAt || "")) {
        lines.push(`[brain-handoff] Newer related parent handoff (${String(ph.savedAt || "").slice(0, 10)}, by ${ph.agent}): ${ph.title || String(ph.summary || "").slice(0, 90)}`);
      }
    }
    if (Array.isArray(r.recentChildHandoffs) && r.recentChildHandoffs.length) {
      const freshChildren = r.recentChildHandoffs
        .filter((ch) => Date.now() - Date.parse(String(ch.savedAt || "")) <= 72 * 60 * 60 * 1000)
        .slice(0, 3);
      if (freshChildren.length) {
        const childText = freshChildren
          .map((ch) => `${ch.canonicalChildProject || ch.project} (${String(ch.savedAt || "").slice(0, 10)} by ${ch.agent}: ${String(ch.title || ch.summary || "").slice(0, 55)})`)
          .join("; ");
        lines.push(`[brain-handoff] Recent child-repo handoffs: ${childText}`);
      }
    }
    if (!r.latest && r.gstackCheckpoint) {
      lines.push(`[brain-handoff] No handoff yet, but a gstack checkpoint exists: ${r.gstackCheckpoint.path}`);
    }
    try {
      const activeOther = (r.activeSessions || [])
        .filter((s) => s && s.source === "local-session" && (!currentSessionId || String(s.id || "") !== currentSessionId))
        .slice(0, 3);
      if (activeOther.length) {
        const summary = activeOther
          .map((s) => {
            const idPart = String(s.id || "unknown").slice(0, 8);
            const titleText = s.title ? String(s.title).slice(0, 60) : "";
            return `${String(s.agent || "agent")} (${idPart}${titleText ? `: ${titleText}` : ""})`;
          })
          .join("; ");
        lines.push(`[brain-handoff] Active cross-agent sessions: ${summary}`);
      }
    } catch {
      // Never suppress handoff lines if active-session formatting fails.
    }
    try {
      const claims = Array.isArray(r.activeClaims) ? r.activeClaims.slice(0, 5) : [];
      if (claims.length) {
        const claimText = claims
          .map((c) => {
            const scope = Array.isArray(c.paths) && c.paths.length ? c.paths.slice(0, 4).join(", ") : "whole project";
            const notePart = c.note ? ` (${String(c.note).slice(0, 50)})` : "";
            return `${String(c.agent || "agent")} holds ${scope} until ${String(c.expiresAt || "")}${notePart}`;
          })
          .join("; ");
        lines.push(`[brain-handoff] Active work claims: ${claimText}`);
      }
    } catch {
      // Never suppress handoff lines if claim formatting fails.
    }
    if (lines.length) {
      lines.push("Save an updated handoff before ending deep work (/brain-handoff or shared_brain_handoff).");
      console.log(lines.join("\n"));
    }
  } else if (mode === "save") {
    const branch = git(["branch", "--show-current"], rawCwd);
    const status = branch === "" ? "" : git(["status", "--short"], rawCwd, { trimStart: false });
    const files = status ? status.split(/\r?\n/).map((l) => l.slice(3).trim()).filter(Boolean).slice(0, 30) : [];
    // Only leave a floor record when the session plausibly did work and the
    // latest record is not already fresh or identical (avoids stacking floor noise).
    if (!branch || files.length === 0) process.exit(0);
    const res = resumeHandoff({ project, limit: 1, latestOnly: true });
    const latestExplicitTs = Date.parse(String(res.latest?.savedAt || "")) || 0;
    const latestFloorTs = Date.parse(String(res.latestDerivedFloor?.savedAt || "")) || 0;
    const newestTs = Math.max(latestExplicitTs, latestFloorTs);
    if (newestTs > 0 && Date.now() - newestTs < 30 * 60 * 1000) process.exit(0);
    const prevFloor = res.latestDerivedFloor || (res.latest?.source === "derived" ? res.latest : null);
    if (
      prevFloor
      && prevFloor.branch === branch
      && JSON.stringify(prevFloor.filesModified || []) === JSON.stringify(files)
    ) {
      process.exit(0);
    }
    saveHandoff({
      project,
      branch,
      agent: "session-end-hook",
      source: "derived",
      title: "Auto-derived session floor record",
      summary: `Session ended on branch ${branch} with ${files.length} changed file(s) not yet described by an explicit handoff.`,
      filesModified: files,
      notes: "Machine-derived floor record from the SessionEnd hook; an explicit /brain-handoff save supersedes this."
    });
  }
} catch {
  // fail-open
}
process.exit(0);
