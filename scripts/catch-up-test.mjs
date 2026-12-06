// CATCH-UP UPKEEP (2026-12-03): missed nightly passes and overdue health scans
// are started when an agent opens Shared Brain, once, by one server.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "catch-up-"));
const original = JSON.parse(fs.readFileSync(new URL("../config.json", import.meta.url), "utf8"));
for (const d of ["data", "health-checks", "logs"]) fs.mkdirSync(path.join(fixture, d), { recursive: true });
fs.writeFileSync(path.join(fixture, "config.json"), JSON.stringify({ ...original, paths: { ...original.paths, root: fixture } }));
process.env.SHARED_BRAIN_CONFIG = path.join(fixture, "config.json");
delete process.env.SHARED_BRAIN_NO_CATCH_UP;
const { maybeStartCatchUp, catchUpStatus } = await import("../src/catch-up.mjs");

const now = Date.parse("2026-12-03T13:30:00Z");
const H = 60 * 60 * 1000;
const launched = [];
const launch = (jobs) => { launched.push(jobs); return 4242; };
const dreams = path.join(fixture, "data", "dream-runs.jsonl");
const scan = path.join(fixture, "health-checks", "weekly-shared-brain-health-check-x.json");

// Nothing on record: both are due.
assert.deepEqual(catchUpStatus({ nowMs: now }), { lastDreamAt: null, lastHealthScanAt: null, dreamDue: true, healthDue: true });

// The real situation on 3 Dec: last dream 1 Dec 05:48, last scan 31 Oct.
fs.writeFileSync(dreams, '{"cut line\n' + JSON.stringify({ startedAt: "2026-12-01T05:48:51.081Z" }) + "\n");
fs.writeFileSync(scan, "{}");
fs.utimesSync(scan, new Date("2026-10-31T06:17:59Z"), new Date("2026-10-31T06:17:59Z"));
let r = maybeStartCatchUp({ nowMs: now, launch });
assert.equal(r.started, true);
assert.deepEqual(r.jobs, ["dream", "health"]);
assert.deepEqual(launched, [["dream", "health"]]);
console.log("PASS a missed nightly pass and a 5-week-old health scan are both started");

// A second agent starting its server an hour later does not start them again.
r = maybeStartCatchUp({ nowMs: now + H, launch });
assert.equal(r.started, false);
assert.equal(r.reason, "recently-started");
assert.equal(launched.length, 1);
console.log("PASS only one server starts the catch-up");

// Fresh upkeep: nothing to do.
fs.appendFileSync(dreams, JSON.stringify({ startedAt: new Date(now + 3 * H).toISOString() }) + "\n");
fs.utimesSync(scan, new Date(now + 3 * H), new Date(now + 3 * H));
r = maybeStartCatchUp({ nowMs: now + 4 * H, launch });
assert.equal(r.reason, "nothing-due");
// The dream pass alone, once it is a day and a bit old.
r = maybeStartCatchUp({ nowMs: now + 30 * H, launch });
assert.deepEqual(r.jobs, ["dream"]);
console.log("PASS fresh upkeep is left alone; each job is started only when overdue");

process.env.SHARED_BRAIN_NO_CATCH_UP = "1";
assert.equal(maybeStartCatchUp({ nowMs: now + 90 * H, launch }).reason, "disabled");
fs.rmSync(fixture, { recursive: true, force: true });
console.log("Catch-up tests passed.");
