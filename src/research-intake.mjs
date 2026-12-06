import fs from "node:fs";
import path from "node:path";
import { config, nowIso, toPosix } from "./core.mjs";

const RESEARCH_INTAKE = () => path.join(config.paths.root, "data", "maintainer-research.json");
const HISTORY_CAP = 12;
const MIN_SUMMARY_CHARS = 80;

// Governed writer for the maintainer research-intake stamp. data/ is never
// hand-edited; refresh runs (Codex NotebookLM passes, Claude community-pulse
// passes) record themselves through here: backup first, prior `latest` kept in
// `history`, provenance required.
export function recordResearchRefresh(args = {}) {
  const summaryPath = String(args.localSummaryPath || args.summaryPath || "").trim();
  const method = String(args.method || "").trim();
  const agent = String(args.agent || "").trim();
  const summary = String(args.summary || "").trim();
  if (!summaryPath) throw new Error("localSummaryPath is required (the research doc this stamp points at).");
  if (!method) throw new Error("method is required (how the refresh was produced).");
  if (!agent) throw new Error("agent is required for provenance.");
  if (!summary) throw new Error("summary is required.");
  // A stamp whose payload was passed as `key=value` pairs loses every value at
  // its first space, because parseKeyValueText splits the payload on
  // whitespace. That produced a real stamp on 2026-08-21 whose whole summary
  // was the word "2026-08-21", with ok:true and no error — the field the tool
  // exists to record, lost silently. The floor turns that silence into a
  // refusal that names the fix. A genuine refresh summary is a paragraph; no
  // real one is this short.
  if (summary.length < MIN_SUMMARY_CHARS) {
    throw new Error(
      `summary is ${summary.length} characters, below the ${MIN_SUMMARY_CHARS}-character floor — it looks truncated. ` +
      "Space-separated key=value payloads are cut at the first space; pass the whole payload as one JSON object instead."
    );
  }

  const target = RESEARCH_INTAKE();
  let current = { refreshCadenceDays: 7 };
  if (fs.existsSync(target)) {
    current = JSON.parse(fs.readFileSync(target, "utf8"));
  }

  let backup = null;
  if (fs.existsSync(target)) {
    const stamp = nowIso().replace(/[-:.]/g, "").replace(/\d{3}Z$/, "Z");
    const backupPath = path.join(config.paths.root, "backups", stamp, "data", "maintainer-research.json");
    fs.mkdirSync(path.dirname(backupPath), { recursive: true });
    fs.copyFileSync(target, backupPath);
    backup = toPosix(backupPath);
  }

  const history = Array.isArray(current.history) ? current.history : [];
  if (current.latest) history.push(current.latest);

  const latest = {
    updatedAt: nowIso(),
    status: String(args.status || "complete"),
    method,
    agent,
    title: String(args.title || "Shared Brain OS and Codex Maintainer Research").trim(),
    localSummaryPath: summaryPath,
    summary,
    ...(args.deepResearchPending === undefined ? {} : { deepResearchPending: Boolean(args.deepResearchPending) }),
    ...(args.notebookId ? { notebookId: String(args.notebookId) } : {})
  };

  const payload = {
    refreshCadenceDays: Number(current.refreshCadenceDays || 7),
    latest,
    history: history.slice(-HISTORY_CAP)
  };
  fs.writeFileSync(target, JSON.stringify(payload, null, 2) + "\n", "utf8");
  return { ok: true, operation: "research-refresh-stamp", path: toPosix(target), backup, latest };
}
