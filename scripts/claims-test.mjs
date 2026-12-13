// WORK CLAIMS (2026-12-03): two agents must not edit the same files unawares.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "claims-"));
const original = JSON.parse(fs.readFileSync(new URL("../config.json", import.meta.url), "utf8"));
fs.mkdirSync(path.join(fixture, "data"), { recursive: true });
fs.writeFileSync(path.join(fixture, "config.json"), JSON.stringify({ ...original, paths: { ...original.paths, root: fixture } }));
fs.copyFileSync(new URL("../data/project-aliases.json", import.meta.url), path.join(fixture, "data", "project-aliases.json"));
fs.writeFileSync(path.join(fixture, "data", "handoffs.jsonl"), "");
process.env.SHARED_BRAIN_CONFIG = path.join(fixture, "config.json");
delete process.env.SHARED_BRAIN_TRUSTED_AUTHOR;

const { toolClaim, pathsOverlap } = await import("../src/claims.mjs");
const { resumeHandoff } = await import("../src/handoff.mjs");
const t0 = Date.parse("2026-12-03T13:00:00Z");
const min = 60 * 1000;

// agy claims the handoff code; Claude, using another name for the same project, is told.
const agy = toolClaim({ action: "claim", project: path.join(os.homedir(), "AppData", "Local", "shared-brain-os"), agent: "agy",
  paths: ["src/handoff.mjs", "./scripts/handoff-hook.mjs"], note: "worktree routing", now: t0 });
assert.equal(agy.ok, true);
assert.equal(agy.claim.agent, "Antigravity");
const clash = toolClaim({ action: "claim", project: "shared-brain-os", agent: "claude", paths: ["src/handoff.mjs"], now: t0 + min });
assert.equal(clash.ok, false);
assert.match(clash.message, /Antigravity holds src\/handoff\.mjs, scripts\/handoff-hook\.mjs until 2026-12-03T14:00:00\.000Z \(worktree routing\)/);
console.log("PASS an overlapping claim is refused and names who holds it, under any project name");

// Different files in the same project are fine; a folder overlaps the files inside it.
assert.equal(toolClaim({ action: "claim", project: "shared-brain-os", agent: "Claude", paths: ["src/mcp.mjs"], now: t0 + min }).ok, true);
assert.equal(toolClaim({ action: "claim", project: "shared-brain-os", agent: "Codex", paths: ["src"], now: t0 + min }).ok, false);
assert.equal(pathsOverlap(["src"], ["src/mcp.mjs"]), true);
assert.equal(pathsOverlap(["src/a.mjs"], ["src/ab.mjs"]), false, "a prefix of a name is not a parent folder");
assert.equal(pathsOverlap([], ["anything"]), true, "a whole-project claim overlaps everything");
console.log("PASS separate files can be claimed side by side; folders cover their files");

// A resuming agent sees the claims for its project.
const resumed = resumeHandoff({ project: "bistro", now: t0 + 2 * min });
assert.deepEqual(resumed.activeClaims, [], "Bistro has no claims");
const sbr = resumeHandoff({ project: "/home/claude/shared-brain-os", now: t0 + 2 * min });
assert.equal(sbr.activeClaims.length, 2, "a cloud copy's resume shows both claims on the real project");
console.log("PASS handoff resume shows who is working on what");

// Claims expire, and releasing frees the files at once.
assert.equal(toolClaim({ action: "claim", project: "shared-brain-os", agent: "Claude", paths: ["src/handoff.mjs"], now: t0 + 60.5 * min }).ok, true,
  "agy's claim lapsed after its 60 minutes");
assert.equal(toolClaim({ action: "release", project: "shared-brain-os", agent: "Claude", now: t0 + 60.75 * min }).released.length, 2);
assert.equal(toolClaim({ action: "list", now: t0 + 62 * min }).count, 0);
console.log("PASS claims expire on their own and release frees them");

// Someone else's claim cannot be released by id without force.
const held = toolClaim({ action: "claim", project: "bistro", agent: "Codex", now: t0 + 70 * min });
assert.equal(toolClaim({ action: "release", id: held.claim.id, agent: "Claude", now: t0 + 71 * min }).ok, false);
assert.throws(() => toolClaim({ action: "claim", agent: "Claude" }), /project is required/);
console.log("PASS another agent's claim stays unless forced");

// files: alias and absolute paths inside the project root normalize to relative paths (never silent whole-project lock).
const absClaim = toolClaim({
  action: "claim",
  project: "D:/Workspace Lab/clients/bistro",
  agent: "Antigravity",
  files: ["D:/Workspace Lab/clients/bistro/src/a.ts"],
  summary: "alias check",
  force: true,
  now: t0 + 80 * min
});
assert.equal(absClaim.ok, true);
assert.deepEqual(absClaim.claim.paths, ["src/a.ts"]);
assert.equal(absClaim.claim.note, "alias check");
const relClash = toolClaim({ action: "claim", project: "bistro", agent: "Claude", paths: ["src/a.ts"], now: t0 + 81 * min });
assert.equal(relClash.ok, false, "absolute path claim must collide with relative path claim");
console.log("PASS files alias and project-prefixed absolute paths normalize cleanly");

fs.rmSync(fixture, { recursive: true, force: true });
console.log("Claims tests passed.");
