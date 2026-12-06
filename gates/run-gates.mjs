#!/usr/bin/env node
// Shared Brain OS gauntlet. See GAUNTLET.md for what each gate proves.
// Fails closed: unknown, unrun and unclear all count as fail.
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fast = process.argv.includes("--fast");
const results = [];

function report(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` - ${detail}` : ""}`);
  if (!ok) {
    console.log("\nGauntlet RED. Stopped at the first failure.");
    process.exit(1);
  }
}

// Gate 1 - source integrity. Runs first so a syntax error is reported as itself
// rather than as a mysterious failure three gates later.
let lifecycle, liveness;
try {
  lifecycle = await import(`file://${path.join(root, "src/lifecycle.mjs").replace(/\\/g, "/")}`);
  liveness = await import(`file://${path.join(root, "src/store-liveness.mjs").replace(/\\/g, "/")}`);
  report("gate 1 source integrity", true, "lifecycle + store-liveness parsed");
} catch (error) {
  report("gate 1 source integrity", false, error.message);
}

// Gate 2 - routing. Asserts the live governance classification plus the actual
// routing decision as written in lifecycle.mjs, so an edit that reintroduces a
// hardcoded destination goes red. It deliberately does NOT call remember():
// invoking the real write path from a gate would file a queue card on every run.
try {
  const governanceMod = await import(`file://${path.join(root, "src/knowledge-governance.mjs").replace(/\\/g, "/")}`);
  const args = {
    title: "Gauntlet routing probe",
    content: "Always run the reindex step after editing any durable store file.",
    memoryType: "procedural_instruction",
    confidence: "high",
    source: "gauntlet gate 2 (probe, not stored)",
    reason: "gauntlet routing assertion"
  };
  const governance = governanceMod.governanceDecision(args);
  if (governance.memoryType !== "procedural_instruction") {
    report("gate 2 routing", false, `governance classified as ${governance.memoryType}, expected procedural_instruction`);
  }
  // Read the routing decision out of the source rather than re-implementing it:
  // two copies of a rule is two chances to be wrong.
  const src = fs.readFileSync(path.join(root, "src/lifecycle.mjs"), "utf8");
  const routesToWiki = /wikiBound\s*\?\s*"LLM Wiki"/.test(src);
  const derivesFromGovernance = /governance\.memoryType\s*===\s*"procedural_instruction"/.test(src);
  const heldForReview = /\|\|\s*wikiBound\s*\)\s*\{/.test(src);
  if (!routesToWiki) report("gate 2 routing", false, "procedural writes no longer route to the LLM Wiki");
  if (!derivesFromGovernance) report("gate 2 routing", false, "destination is not derived from governance.memoryType");
  if (!heldForReview) report("gate 2 routing", false, "wiki-bound writes are no longer held for review");
  const noticeHonest = /Procedural instructions route to the LLM Wiki, which is review-gated/.test(src);
  if (!noticeHonest) report("gate 2 routing", false, "caller notice does not state the review-gated rule");
  report("gate 2 routing", true, "procedural -> LLM Wiki, review-gated, derived from governance");
} catch (error) {
  report("gate 2 routing", false, error.message);
}

// Gate 3 - store liveness.
try {
  const live = liveness.storeLiveness();
  const bad = Object.entries(live.stores).filter(([, s]) => !s.ok);
  if (bad.length) {
    report("gate 3 store liveness", false, bad.map(([n, s]) => `${n}=${s.status}${s.ageDays !== null ? ` (${s.ageDays}d / ${s.budgetDays}d)` : ""}`).join(", "));
  }
  report("gate 3 store liveness", true, `${Object.keys(live.stores).length} stores live`);
} catch (error) {
  report("gate 3 store liveness", false, error.message);
}

if (fast) {
  console.log("\nGauntlet GREEN (--fast: gates 4-5 skipped, so this is a weaker claim).");
  process.exit(0);
}

// Gate 4 - wiki link resolution.
try {
  const wikiRoot = path.join(root, "wiki");
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith(".md")) files.push(full);
    }
  };
  walk(wikiRoot);
  const slugs = new Set(files.map((f) => path.basename(f, ".md")));
  const broken = [];
  for (const f of files) {
    // log.md is an append-only historical record: it legitimately names pages by
    // the slug they carried at the time, including ones since corrected.
    if (path.basename(f) === "log.md") continue;
    // Strip fenced blocks and inline code first: SCHEMA.md documents the
    // [[wikilink]] syntax itself, and a doc explaining a link is not a link.
    // The June scanner learned this; re-learning it cost one red run.
    const text = fs.readFileSync(f, "utf8")
      .replace(/```[\s\S]*?```/g, "")
      .replace(/`[^`\n]*`/g, "");
    for (const m of text.matchAll(/\[\[([^\]|#]+)/g)) {
      const target = m[1].trim();
      if (/^(https?:|mailto:)/.test(target)) continue;
      if (!slugs.has(target) && !slugs.has(path.basename(target))) {
        broken.push(`${path.relative(root, f)} -> ${target}`);
      }
    }
  }
  if (broken.length) report("gate 4 wiki links", false, broken.slice(0, 5).join("; "));
  report("gate 4 wiki links", true, `${files.length} pages, 0 broken links`);
} catch (error) {
  report("gate 4 wiki links", false, error.message);
}

// Gate 6 - wiki page well-formedness. Runs BEFORE the slow test suite because
// it is pure file reads. Asserts the wiki's OWN rules from wiki/SCHEMA.md:
// every knowledge page carries frontmatter with the required keys and appears
// in index.md. Scaffolding (SCHEMA/index/log) is exempt by the schema itself.
//
// This gate starts RED against pages that promote wrote into raw/ with no
// frontmatter and a card id for a title. That is the honest starting state:
// the schema says ingesting into raw/ "requires explicit user approval first",
// so those pages should not have been written that way at all. See
// KPQ-20260903T044502Z. Do not silence this by exempting raw/ - the promote
// defaults are the thing to fix.
const REQUIRED_FRONTMATTER = ["title", "type", "tags", "sources", "confidence"];
try {
  // GAUNTLET_WIKI_ROOT lets this gate run against a fixture copy, so the gate
  // can be proven to go GREEN as well as RED without a second copy of the rule
  // living in a test. Unset in normal use.
  const wikiRoot = process.env.GAUNTLET_WIKI_ROOT || path.join(root, "wiki");
  const indexText = fs.readFileSync(path.join(wikiRoot, "index.md"), "utf8");
  const indexLinks = new Set(
    [...indexText.matchAll(/\[\[([^\]|#]+)/g)].map((m) => m[1].trim())
  );
  const schemaText = fs.readFileSync(path.join(wikiRoot, "SCHEMA.md"), "utf8");
  // \r?\n, not \n: these stores live on Windows and any tool that rewrites a
  // durable file can turn it CRLF. An LF-only pattern makes this gate report
  // "could not read the taxonomy" and go red for a reason that has nothing to
  // do with what it checks. Cost one red run on 2026-09-03.
  const taxonomy = /## Tag Taxonomy\r?\n([\s\S]*?)\r?\n## /.exec(schemaText);
  const allowedTags = new Set(
    (taxonomy ? taxonomy[1] : "").split("\n")
      .map((l) => /^-\s+([a-z0-9_-]+)\s*$/.exec(l.trim())?.[1])
      .filter(Boolean)
  );
  if (!allowedTags.size) report("gate 6 wiki page shape", false, "could not read Tag Taxonomy from SCHEMA.md");
  const malformed = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { walk(full); continue; }
      if (!e.name.endsWith(".md")) continue;
      const rel = path.relative(wikiRoot, full).replace(/\\/g, "/");
      if (["SCHEMA.md", "index.md", "log.md"].includes(rel)) continue;
      const text = fs.readFileSync(full, "utf8");
      const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
      if (!fm) { malformed.push(`${rel} (no frontmatter)`); continue; }
      const missing = REQUIRED_FRONTMATTER.filter((k) => !new RegExp(`^${k}:`, "m").test(fm[1]));
      if (missing.length) { malformed.push(`${rel} (missing ${missing.join("/")})`); continue; }
      // Tags must come from SCHEMA.md's Tag Taxonomy, read from the schema
      // rather than hardcoded here, so adding a tag there is the only step.
      const tags = (/^tags:\s*\[(.*?)\]/m.exec(fm[1])?.[1] || "")
        .split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
      const unknown = tags.filter((t) => !allowedTags.has(t));
      if (unknown.length) { malformed.push(`${rel} (tags not in taxonomy: ${unknown.join(",")})`); continue; }
      // Index coverage means a [[wikilink]], which is what the store's own
      // scanner counts. A markdown link does NOT count - an earlier version of
      // this gate used a loose substring test, passed green, and disagreed with
      // the scanner on four pages (2026-09-03).
      const slug = path.basename(rel, ".md");
      if (!indexLinks.has(slug) && !indexLinks.has(rel.replace(/\.md$/, ""))) {
        malformed.push(`${rel} (no [[wikilink]] in index.md)`);
      }
    }
  };
  walk(wikiRoot);
  if (malformed.length) {
    report("gate 6 wiki page shape", false, `${malformed.length} malformed: ${malformed.slice(0, 4).join("; ")}${malformed.length > 4 ? " ..." : ""}`);
  }
  report("gate 6 wiki page shape", true, "all knowledge pages have frontmatter and are indexed");
} catch (error) {
  report("gate 6 wiki page shape", false, error.message);
}

// Gate 5 - existing test suite.
try {
  // execSync, not execFileSync: the latter cannot spawn npm.cmd on Windows and
  // reports exit null, which reads exactly like a failing test suite and is not.
  // Cost one red run on 2026-09-03. No interpolation here, so no shell hazard.
  execSync("npm test", { cwd: root, stdio: "pipe" });
  report("gate 5 test suite", true, "npm test passed");
} catch (error) {
  const tail = String(error.stdout || error.stderr || "").trim().split("\n").slice(-3).join(" | ");
  report("gate 5 test suite", false, `npm test failed (exit ${error.status}) ${tail}`);
}

console.log(`\nGauntlet GREEN. ${results.length} gates passed.`);
