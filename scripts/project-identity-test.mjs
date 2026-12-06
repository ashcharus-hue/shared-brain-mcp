// A HANDOFF SAVED BY ONE AGENT IS THE ONE THE OTHER READS (2026-12-03).
// Claude, Antigravity and Codex name the same project differently: its real
// folder, a cloud copy, a scratch folder, a GitHub name or a partial path.
// Before this, a reader using a different name than the writer silently got an
// older handoff or nothing.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "project-identity-"));
const original = JSON.parse(fs.readFileSync(new URL("../config.json", import.meta.url), "utf8"));
const config = { ...original, paths: { ...original.paths, root: fixture } };
fs.mkdirSync(path.join(fixture, "data"), { recursive: true });
fs.writeFileSync(path.join(fixture, "config.json"), JSON.stringify(config));
fs.copyFileSync(new URL("../data/project-aliases.json", import.meta.url), path.join(fixture, "data", "project-aliases.json"));
process.env.SHARED_BRAIN_CONFIG = path.join(fixture, "config.json");

const { saveHandoff, resumeHandoff, listHandoffs, keysMatch } = await import("../src/handoff.mjs");
const { canonicalAgentName, homeFor, buildProjectIndex } = await import("../src/project-identity.mjs");
const HANDOFFS = path.join(fixture, "data", "handoffs.jsonl");
const write = (records) => fs.writeFileSync(HANDOFFS, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
const rec = (id, project, agent, savedAt, extra = {}) => ({
  id, savedAt, project, projectKey: project.replace(/\\/g, "/").toLowerCase(), title: id, agent,
  branch: null, summary: id, decisions: [], remaining: [], notes: null, filesModified: [], source: "explicit", ...extra
});

// The real history: an old handoff under the bare name, the newest under the real folder.
write([
  rec("old-bare", "bistro", "antigravity", "2026-11-26T04:17:00.000Z"),
  rec("newest-agy", "D:/Workspace Lab/clients/bistro", "Antigravity", "2026-12-03T07:56:00.000Z"),
  rec("zen-latest", "D:/Workspace Lab/apps/study-os", "Antigravity", "2026-12-03T06:34:00.000Z"),
  rec("gstack", "C:/Users/dev/.claude/skills/gstack", "Claude", "2026-09-02T04:19:00.000Z"),
]);

for (const name of [
  "D:\\Workspace Lab\\clients\\bistro", "bistro", "Bistro", "clients/bistro", "bistro-three-shop",
  "example-org/bistro-three-shop", "/home/claude/bistro", "/home/claude/bistro-three-shop",
  "/sessions/abc/mnt/bistro", "C:/Users/dev/.gemini/antigravity/scratch/bistro",
]) {
  const r = resumeHandoff({ project: name, latestOnly: true });
  assert.equal(r.latest?.id, "newest-agy", `${name} must read agy's newest Bistro handoff, not an older one`);
  assert.equal(r.projectKey, "d:/workspace lab/clients/bistro", `${name} resolves to Bistro's real folder`);
}
console.log("PASS every name for Bistro reads the newest handoff");

for (const name of ["D:\\\\Workspace Lab\\\\apps\\\\study-os\\\\study-os", "/home/user/study-os", "example-org/study-os"]) {
  assert.equal(resumeHandoff({ project: name, latestOnly: true }).latest?.id, "zen-latest", `${name} reads Study-OS`);
}
console.log("PASS doubled slashes, cloud copies and repo names read Study-OS");

// Claude saving from a cloud copy is filed under the real folder, so agy finds it there.
const saved = saveHandoff({ project: "/home/claude/bistro-three-shop", agent: "claude", summary: "v52 live" });
assert.equal(saved.record.projectKey, "d:/workspace lab/clients/bistro");
assert.equal(saved.record.agent, "Claude");
assert.equal(resumeHandoff({ project: "D:\\Workspace Lab\\clients\\bistro", latestOnly: true }).latest?.id, saved.record.id,
  "agy, opening the real folder, reads the handoff Claude saved from the cloud");
console.log("PASS a handoff saved from a cloud copy is read from the real folder");

// One spelling per agent, old records included.
for (const [raw, want] of [["claude", "Claude"], ["Claude Opus 5", "Claude"], ["claude-opus-5", "Claude"],
  ["antigravity", "Antigravity"], ["agy", "Antigravity"], ["Codex gpt-6.1-sol high", "Codex"], ["session-end-hook", "session-end-hook"]]) {
  assert.equal(canonicalAgentName(raw), want, raw);
}
const listed = listHandoffs({ limit: 10 }).handoffs;
assert.ok(listed.every((h) => ["Claude", "Antigravity"].includes(h.agent)), "old lowercase names read back as one agent");
assert.equal(listed.find((h) => h.id === "old-bare").agentDetail, "antigravity", "the original spelling is kept beside it");
console.log("PASS agent names have one spelling");

// What must not change: real folders stay themselves, unknown names are not guessed.
assert.equal(homeFor("D:/Workspace Lab/clients/bistro"), null, "a real folder is already canonical");
assert.equal(resumeHandoff({ project: "C:/Users/dev/.claude/skills/gstack", latestOnly: true }).latest?.id, "gstack");
assert.equal(resumeHandoff({ project: "/home/claude/some-new-thing", latestOnly: true }).latest, null, "an unknown project reads nothing");
assert.equal(keysMatch("/home/claude/bistro", "d:/workspace lab/apps/study-os"), false, "different projects never match");
const twins = buildProjectIndex([{ projectKey: "d:/a/site" }, { projectKey: "d:/b/site" }]);
assert.equal(homeFor("/home/claude/site", twins), null, "a name two folders share is never guessed");
console.log("PASS real folders unchanged; unknown and ambiguous names are not guessed");

fs.rmSync(fixture, { recursive: true, force: true });
console.log("Project identity tests passed.");
