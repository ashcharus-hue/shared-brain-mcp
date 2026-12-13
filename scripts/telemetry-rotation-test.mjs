// AGENT-RUN LEDGER ROTATION (2026-12-03): old telemetry moves to a gzipped
// archive, nothing is lost, and archived events are never recorded twice.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "rotation-"));
const original = JSON.parse(fs.readFileSync(new URL("../config.json", import.meta.url), "utf8"));
fs.mkdirSync(path.join(fixture, "data"), { recursive: true });
// Every relative path (backups, logs, vault) points into the temp fixture, never the repo.
const inFixture = (v) => (typeof v === "string" && v.startsWith("./") ? path.join(fixture, v) : Array.isArray(v) ? v.map(inFixture) : v);
const paths = Object.fromEntries(Object.entries(original.paths).map(([k, v]) => [k, inFixture(v)]));
fs.writeFileSync(path.join(fixture, "config.json"), JSON.stringify({ ...original, paths: { ...paths, root: fixture } }));
process.env.SHARED_BRAIN_CONFIG = path.join(fixture, "config.json");
const { rotateAgentRunEvents, planRotation, archivedEventIds, AGENT_RUN_EVENTS } = await import("../src/telemetry-rotation.mjs");

const now = Date.parse("2026-12-03T00:00:00Z");
const DAY = 86400000;
const rec = (i, daysAgo) => ({ id: `run-${i}`, recordedAt: new Date(now - daysAgo * DAY).toISOString(), trace: "x".repeat(50) });

// Policy: last 45 days, at least minKeep, at most maxKeep.
const records = [...Array(100)].map((_, i) => rec(i, 200 - i * 2)); // 200 days ago .. 2 days ago
let plan = planRotation(records, { nowMs: now, keepDays: 45, minKeep: 10, maxKeep: 1000 });
assert.equal(plan.keep.length, 22, "records from the last 45 days stay");
plan = planRotation(records, { nowMs: now, keepDays: 45, minKeep: 40, maxKeep: 1000 });
assert.equal(plan.keep.length, 40, "never fewer than minKeep");
plan = planRotation(records, { nowMs: now, keepDays: 45, minKeep: 5, maxKeep: 15 });
assert.equal(plan.keep.length, 15, "never more than maxKeep");
console.log("PASS the rotation keeps recent records within the floor and ceiling");

fs.writeFileSync(AGENT_RUN_EVENTS, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
const policy = { thresholdBytes: 1000, keepDays: 45, minKeep: 10, maxKeep: 1000 };
assert.equal(rotateAgentRunEvents({ nowMs: now, policy: { ...policy, thresholdBytes: 10 ** 9 } }).reason, "under-threshold");
const dry = rotateAgentRunEvents({ nowMs: now, policy });
assert.equal(dry.dryRun, true);
assert.equal(fs.readFileSync(AGENT_RUN_EVENTS, "utf8").trim().split("\n").length, 100, "a dry run changes nothing");

const done = rotateAgentRunEvents({ nowMs: now, policy, dryRun: false });
assert.equal(done.changed, true);
assert.equal(done.archived, 78);
const live = fs.readFileSync(AGENT_RUN_EVENTS, "utf8").trim().split("\n").map(JSON.parse);
assert.equal(live.length, 22);
assert.equal(live[0].id, "run-78");
const archived = zlib.gunzipSync(fs.readFileSync(done.archive)).toString().trim().split("\n").map(JSON.parse);
assert.equal(archived.length, 78);
assert.deepEqual([...archived, ...live].map((r) => r.id), records.map((r) => r.id), "every record is in the archive or the ledger, in order");
assert.equal(archivedEventIds().size, 78);
console.log("PASS old records move to a gzipped archive; nothing is lost");

// Recording an event that was archived is still a duplicate.
const { toolTelemetry } = await import("../src/run-telemetry.mjs");
const again = toolTelemetry({ action: "record", record: { ...records[3] } });
assert.equal(again.recorded, 0, "an archived event is not written again");
assert.equal(again.skipped, 1);
console.log("PASS archived events still count as already recorded");

fs.rmSync(fixture, { recursive: true, force: true });
console.log("Telemetry rotation tests passed.");
