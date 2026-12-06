#!/usr/bin/env node
// ForgetEval bridge for Shared Brain OS.
//
// ForgetEval (arxiv 2606.15903, MIT) drives a memory system through six
// methods. This process is the Node half: it speaks line-delimited JSON on
// stdin/stdout so the Python adapter can call the REAL lifecycle code rather
// than a reimplementation of it.
//
// FIXTURE ONLY. Every run redirects config.paths at a fresh mkdtemp root before
// any write, and assertFixture() below refuses to proceed if a durable path
// still points outside that root. The benchmark inscribes and supersedes
// thousands of synthetic facts; pointing it at the live vault would be the
// largest write event in this system's history.
//
// Two of the six methods are deliberately NOT implemented. release() and
// purge() require a synchronous delete returning a count, and this system's
// requestForget() files a review card and performs no destructive delete. An
// adapter that faked them would report a forgetting capability the governance
// model does not have, so they raise and ForgetEval scores them N/A. That N/A
// is the honest result, not a gap to be closed here.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { DatabaseSync } from "node:sqlite";

const core = await import("../src/core.mjs");
const { buildHybridIndex } = await import("../src/hybrid-retrieval.mjs");
const lifecycle = await import("../src/lifecycle.mjs");
const query = await import("../src/tool-query.mjs");

let root = null;
let dirty = false;
let counter = 0;

function assertFixture() {
  if (!root) throw new Error("reset() must run before any other operation");
  for (const [name, value] of Object.entries(core.config.paths)) {
    if (typeof value !== "string") continue;
    const resolved = path.resolve(value);
    if (!resolved.startsWith(path.resolve(root))) {
      throw new Error(`refusing to run: config.paths.${name} points outside the fixture root (${resolved})`);
    }
  }
}

function write(target, body) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, body, "utf8");
}

function reset() {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "shared-brain-forgeteval-"));
  const p = core.config.paths;
  p.root = root;
  p.obsidian = path.join(root, "obsidian");
  p.llmWiki = path.join(root, "wiki");
  p.mempalace = path.join(root, "mempalace");
  p.knowledgeGraph = path.join(root, "knowledge_graph.sqlite3");
  p.hybridIndex = path.join(root, "data", "hybrid_index.sqlite3");
  p.logs = path.join(root, "logs");
  p.backups = path.join(root, "backups");
  p.activityLog = path.join(root, "obsidian", "02-Areas", "Shared Brain OS Activity Log.md");
  p.promotionQueue = path.join(root, "obsidian", "02-Areas", "Knowledge Promotion Queue.md");
  p.projectRegistry = path.join(root, "obsidian", "02-Areas", "Shared Brain Project Registry.md");
  p.memoryDb = path.join(root, "data", "memory-cache.sqlite3");
  // Sweep every remaining path into the fixture too - the Codex adapter paths,
  // the session indexes, anything added later. They are read-only in normal use
  // and the benchmark never touches them, but "we do not write there" is a
  // weaker guarantee than "it cannot resolve outside the fixture", and a path
  // added to config next year would otherwise silently escape this guard.
  for (const [name, value] of Object.entries(p)) {
    if (typeof value !== "string") continue;
    if (path.resolve(value).startsWith(path.resolve(root))) continue;
    p[name] = path.join(root, "external", name);
  }
  assertFixture();

  // supersede() writes to the Knowledge Graph, which needs its schema present;
  // a fresh sqlite file has no tables and every supersede case would fail with
  // "no such table: triples" - a fixture gap that reads exactly like a broken
  // supersede and is not. Shape matches the one scripts/test.mjs creates.
  fs.mkdirSync(path.dirname(p.knowledgeGraph), { recursive: true });
  const db = new DatabaseSync(p.knowledgeGraph);
  db.exec("create table if not exists entities(id text primary key, name text not null, type text default 'unknown', properties text default '{}', created_at text default current_timestamp)");
  db.exec("create table if not exists triples(id text primary key, subject text not null, predicate text not null, object text not null, valid_from text, valid_to text, confidence real default 1.0, source_closet text, source_file text, source_drawer_id text, adapter_name text, extracted_at text default current_timestamp)");
  db.close();

  write(path.join(p.obsidian, "index.md"), "# Fixture Vault\n");
  write(path.join(p.llmWiki, "index.md"), "# Wiki Index\n");
  write(p.activityLog, "# Activity Log\n");
  write(p.promotionQueue, "---\ntitle: Knowledge Promotion Queue\n---\n\n# Knowledge Promotion Queue\n");
  dirty = false;
  counter = 0;
  return { root };
}

async function inscribe(text) {
  assertFixture();
  counter += 1;
  // memoryType is explicit: an ambiguous classification files a review card
  // instead of storing, which would silently make every recall miss.
  const result = await lifecycle.remember({
    title: `ForgetEval fact ${counter}`,
    content: text,
    memoryType: "semantic_fact",
    destination: "Obsidian",
    path: `02-Areas/forgeteval-${counter}.md`,
    confidence: "high",
    source: "forgeteval synthetic case",
    reason: "benchmark inscribe",
    agent: "forgeteval-bridge"
  });
  if (!result.stored) throw new Error(`inscribe did not store: ${result.notice || "unknown"}`);
  dirty = true;
  return counter;
}

async function recall(q, k) {
  assertFixture();
  // Rebuild lazily: the benchmark inscribes several facts then recalls once, so
  // indexing per inscribe would multiply the cost of every case for no gain.
  if (dirty) {
    buildHybridIndex({ force: true });
    dirty = false;
  }
  const out = await query.toolSearch({ query: q, limit: k });
  const results = out.results || out.hits || [];
  return results.map((r) => String(r.excerpt || r.snippet || r.text || r.content || r.title || ""));
}

async function supersede(oldQuery, newText) {
  assertFixture();
  // Locate the fact the benchmark means by its recall query, then supersede it
  // through the real lifecycle path so the Knowledge Graph conflict policy runs
  // AND the superseded note is retracted.
  if (dirty) {
    buildHybridIndex({ force: true });
    dirty = false;
  }
  const found = await query.toolSearch({ query: oldQuery, limit: 5 });
  const hits = found.results || found.hits || [];
  // Never retract a catalogue or log file: they mirror many facts, so marking
  // one superseded would hide every other fact it lists.
  const note = hits.find((h) => {
    const p = String(h.absolutePath || h.path || "");
    return p && !/index\.md$|log\.md$|Activity Log\.md$|SCHEMA\.md$/i.test(p);
  });
  counter += 1;
  await lifecycle.supersede({
    targetPath: note ? String(note.absolutePath || note.path) : undefined,
    oldId: `memory:forgeteval:${note ? "hit" : "miss"}:${counter}`,
    content: newText,
    title: `ForgetEval supersede ${counter}`,
    confidence: "high",
    source: "forgeteval synthetic case",
    reason: "benchmark supersede",
    agent: "forgeteval-bridge"
  });
  // The replacement must also be retrievable, which is what the benchmark
  // actually checks after a supersede.
  await inscribe(newText);
  return true;
}

const rl = readline.createInterface({ input: process.stdin });
for await (const line of rl) {
  const text = line.trim();
  if (!text) continue;
  let response;
  try {
    const msg = JSON.parse(text);
    switch (msg.op) {
      case "reset": response = { ok: true, result: reset() }; break;
      case "inscribe": response = { ok: true, result: await inscribe(msg.text) }; break;
      case "recall": response = { ok: true, result: await recall(msg.query, msg.k || 5) }; break;
      case "supersede": response = { ok: true, result: await supersede(msg.old_query, msg.new_text) }; break;
      case "ping": response = { ok: true, result: "pong" }; break;
      default: response = { ok: false, error: `unknown op: ${msg.op}` };
    }
  } catch (error) {
    response = { ok: false, error: `${error.name}: ${error.message}` };
  }
  process.stdout.write(`${JSON.stringify(response)}\n`);
}
