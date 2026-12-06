// ONE ENTRY PER PROJECT, WITH DATES (2026-12-03): spellings and worktrees of a
// project fold into one Knowledge Graph entry, scratch folders are not
// projects, and projects that disappear get an end date instead of lingering.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "registry-"));
const original = JSON.parse(fs.readFileSync(new URL("../config.json", import.meta.url), "utf8"));
const kg = path.join(fixture, "kg.sqlite3");
const python = process.platform === "win32" ? original.commands.python : "python3";
fs.mkdirSync(path.join(fixture, "backups"), { recursive: true });
fs.writeFileSync(path.join(fixture, "config.json"), JSON.stringify({
  ...original, commands: { ...original.commands, python },
  paths: { ...original.paths, root: fixture, knowledgeGraph: kg, backups: path.join(fixture, "backups"), logs: path.join(fixture, "logs") }
}));
process.env.SHARED_BRAIN_CONFIG = path.join(fixture, "config.json");
execFileSync(python, ["-c", `
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
c.execute("create table entities(id text primary key, name text, type text, properties text)")
c.execute("create table triples(id text primary key, subject text, predicate text, object text, confidence real, source_file text, extracted_at text, valid_from text, valid_to text)")
c.execute("insert into triples values ('system:shared-brain-os::tracks-project::project:old:1', 'system:shared-brain-os', 'tracks-project', 'project:old:1', 0.9, 's', '2026-10-01', '2026-10-01', NULL)")
c.execute("insert into triples values ('other', 'study-os', 'has_blocker', 'x', 0.9, 's', '2026-10-01', '2026-10-01', NULL)")
c.commit()`, kg]);

const reg = await import("../src/project-registry.mjs");
const raw = [
  { name: "bistro", root: "D:\\Workspace Lab\\clients\\bistro", trusted: true, sources: ["codex-desktop-saved"], exists: true },
  { name: "bistro", root: "d:/workspace lab/clients/bistro/", trusted: false, pinned: true, sources: ["codex-project-order"], exists: true },
  { name: "study-os", root: "D:/Workspace Lab/apps/study-os/.claude/worktrees/first-questions/study-os", trusted: true, sources: [], exists: true },
  { name: "study-os", root: "D:/Workspace Lab/apps/study-os", trusted: true, sources: [], exists: true },
  { name: "102d9fd7-8957-4ecf-a175-ee5200836a64", root: "C:/Users/dev/.codex/tmp/102d9fd7-8957-4ecf-a175-ee5200836a64", trusted: true, sources: [], exists: false },
  { name: "isolated", root: "C:/Users/dev/AppData/Local/Temp/isolated", trusted: true, sources: [], exists: false }
];
const merged = reg.mergeDuplicateProjects(raw);
assert.equal(merged.length, 4, "two spellings of Bistro and a Study-OS worktree each fold into one");
const bistro = merged.find((p) => p.name === "bistro");
assert.equal(bistro.pinned && bistro.trusted, true, "the merged entry keeps every flag");
assert.equal(merged.find((p) => p.name === "study-os").root, "D:/Workspace Lab/apps/study-os", "the main checkout's path wins");
const durable = merged.filter(reg.isDurableProject).map((p) => p.name).sort();
assert.deepEqual(durable, ["bistro", "study-os"], "nameless scratch folders are not projects");
assert.equal(reg.projectEntityId(raw[0]), reg.projectEntityId(raw[1]), "one id whatever the spelling");
console.log("PASS spellings and worktrees fold into one project; scratch folders drop out");

const out = reg.syncProjectsToKnowledgeGraph(merged, { source: "test", confidence: "high" });
assert.equal(out.projectCount, 2);
assert.equal(out.datedFacts, true);
assert.equal(out.retiredTriples, 1, "the vanished project gets an end date");
const rows = JSON.parse(execFileSync(python, ["-c", `
import sqlite3, sys, json
c = sqlite3.connect(sys.argv[1]); c.row_factory = sqlite3.Row
print(json.dumps([dict(r) for r in c.execute("select id, valid_from, valid_to from triples order by id")]))`, kg]).toString());
const old = rows.find((r) => r.id.endsWith("project:old:1"));
assert.ok(old.valid_to, "the old project is closed, not deleted");
assert.equal(rows.find((r) => r.id === "other").valid_to, null, "facts that are not project listings are untouched");
const live = rows.filter((r) => r.id.includes("tracks-project") && !r.valid_to);
assert.equal(live.length, 2);
assert.ok(live.every((r) => /^\d{4}-\d\d-\d\d$/.test(r.valid_from)), "new facts carry the date they start");
console.log("PASS project facts are dated; vanished projects are closed, not deleted");

const again = reg.syncProjectsToKnowledgeGraph(merged.filter((p) => p.name !== "study-os"), { source: "test", confidence: "high" });
assert.equal(again.retiredTriples, 3, "Study-OS's three facts close when it leaves the list");
reg.syncProjectsToKnowledgeGraph(merged, { source: "test", confidence: "high" });
const back = JSON.parse(execFileSync(python, ["-c", `
import sqlite3, sys, json
c = sqlite3.connect(sys.argv[1])
print(json.dumps(c.execute("select count(*) from triples where id like '%tracks-project%' and valid_to is null").fetchone()[0]))`, kg]).toString());
assert.equal(back, 2, "a project that comes back is reopened");
console.log("PASS a returning project is reopened");

fs.rmSync(fixture, { recursive: true, force: true });
console.log("Project registry identity tests passed.");
