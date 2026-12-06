import { execFileSync } from "node:child_process";
import { config } from "./core.mjs";

// MemPalace keeps its drawers in a Chroma database, so Shared Brain's file
// search never saw them (the store path holds one 441-byte origin note). The
// `mempalace search` CLI is the only local read path. It loads an embedding
// model per call (~9 s), so this store is on demand (stores:["mempalace"]),
// never part of the default search or recall fan-out.
//
// Wings named after the retired local setup are never searched, and a drawer
// that mentions it is dropped, per the retired-setup redaction rule.
// Underscore counts as a separator: wing names look like "wing_<term>".
const RETIRED_PATTERN = new RegExp(`(?<![a-z0-9])(?:${["her" + "mes", "go" + "ong", "go" + "kul"].join("|")})(?![a-z0-9])`, "i");

export function allowedMemPalaceWings(wings) {
  return (wings || []).filter((wing) => wing && !RETIRED_PATTERN.test(String(wing)));
}

// Parses the CLI's text report:
//   [1] codex / technical
//       Source: rollout-....jsonl
//       Match:  cosine=0.182  bm25=0.0
//
//       > drawer text...
//   ────────
export function parseMemPalaceOutput(text, wing) {
  const results = [];
  let current = null;
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    const head = line.match(/^\[(\d+)\]\s+(\S+)\s*\/\s*(\S+)/);
    if (head) {
      current = { store: "mempalace", kind: "drawer", wing: head[2], room: head[3], path: "", title: `${head[2]}/${head[3]}`, snippet: "", score: 0, match: { via: "mempalace-cli" } };
      results.push(current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith("Source:")) {
      current.path = line.slice(7).trim();
    } else if (line.startsWith("Match:")) {
      const cosine = line.match(/cosine=([\d.]+)/);
      const bm25 = line.match(/bm25=([\d.]+)/);
      current.score = Number(((cosine ? Number(cosine[1]) : 0) + (bm25 ? Number(bm25[1]) : 0)).toFixed(3));
    } else if (line && !line.startsWith("─") && !line.startsWith("=")) {
      // Drawer text follows the Match line; a drawer cut mid-sentence has no
      // leading ">" on its first line.
      current.snippet = `${current.snippet} ${line.replace(/^>\s?/, "")}`.trim();
    }
  }
  return results
    .filter((item) => !RETIRED_PATTERN.test(`${item.wing} ${item.room} ${item.path} ${item.snippet}`))
    .map((item) => ({ ...item, wing: wing || item.wing, snippet: item.snippet.slice(0, 600) }));
}

export function searchMemPalace({ query, limit = 10, wings = null, command = null, timeoutMs = 90000 } = {}) {
  const text = String(query || "").trim();
  if (!text) return [];
  const chosen = allowedMemPalaceWings(wings || config.mempalaceWings || ["codex"]);
  const bin = command || config.commands?.mempalace || "mempalace";
  const perWing = Math.max(1, Math.min(Number(limit) || 10, 20));
  const results = [];
  for (const wing of chosen) {
    try {
      const output = execFileSync(bin, ["search", "--wing", wing, "--results", String(perWing), text], {
        encoding: "utf8",
        timeout: timeoutMs,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
      results.push(...parseMemPalaceOutput(output, wing));
    } catch (error) {
      results.push({ store: "mempalace", kind: "error", wing, error: String(error.message || error).split("\n")[0].slice(0, 300) });
    }
  }
  return results
    .sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0))
    .slice(0, Math.max(1, Number(limit) || 10));
}
