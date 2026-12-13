import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { config, ensureDir, exists, nowIso, slug, toPosix } from "./core.mjs";
import { appendJsonl, readLatestJsonl } from "./evidence-ledger.mjs";
import { runPythonText } from "./python-sqlite-adapter.mjs";

const REGISTRY_DB = path.join(config.paths.root, "data", "intelligence_registry.sqlite3");
const REGISTRY_EVENTS = path.join(config.paths.root, "data", "intelligence-registry-events.jsonl");
const SOURCE_QUARANTINE = path.join(config.paths.root, "data", "source-ingest-quarantine.jsonl");
const BENCHMARK_EVENTS = path.join(config.paths.root, "data", "shared-brain-benchmarks.jsonl");

const PROVIDER_SEEDS = [
  ["openai", "OpenAI", ["OPENAI_API_KEY"], { contextWindow: "varies_by_model", vision: true, toolCalling: true, structuredOutput: true }],
  ["anthropic-claude", "Anthropic Claude", ["ANTHROPIC_API_KEY"], { contextWindow: "varies_by_model", vision: true, toolCalling: true, structuredOutput: true }],
  ["google-gemini-vertex", "Google Gemini / Vertex AI", ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS"], { contextWindow: "varies_by_model", vision: true, toolCalling: true, structuredOutput: true }],
  ["mistral", "Mistral AI", ["MISTRAL_API_KEY"], { contextWindow: "varies_by_model", vision: true, toolCalling: true, structuredOutput: true }],
  ["deepseek", "DeepSeek", ["DEEPSEEK_API_KEY"], { contextWindow: "varies_by_model", vision: false, toolCalling: true, structuredOutput: true }],
  ["qwen", "Qwen / Alibaba Cloud", ["DASHSCOPE_API_KEY", "QWEN_API_KEY"], { contextWindow: "varies_by_model", vision: true, toolCalling: true, structuredOutput: true }],
  ["cohere", "Cohere", ["COHERE_API_KEY"], { contextWindow: "varies_by_model", vision: false, toolCalling: true, structuredOutput: true, rerank: true, embeddings: true }],
  ["xai", "xAI", ["XAI_API_KEY"], { contextWindow: "varies_by_model", vision: true, toolCalling: true, structuredOutput: true }],
  ["perplexity", "Perplexity", ["PERPLEXITY_API_KEY"], { contextWindow: "varies_by_model", vision: false, toolCalling: false, structuredOutput: true, webGrounding: true }],
  ["aws-bedrock", "AWS Bedrock", ["AWS_ACCESS_KEY_ID", "AWS_PROFILE"], { contextWindow: "varies_by_model", vision: true, toolCalling: true, structuredOutput: true }],
  ["vercel-ai-gateway", "Vercel AI Gateway", ["VERCEL_OIDC_TOKEN", "VERCEL_TOKEN", "AI_GATEWAY_API_KEY"], { contextWindow: "provider_route", vision: true, toolCalling: true, structuredOutput: true }],
  ["local-open-weight", "Local / Open-weight Models", [], { contextWindow: "runtime_dependent", vision: "runtime_dependent", toolCalling: "runtime_dependent", structuredOutput: "runtime_dependent" }]
];

const LOCAL_TOOL_SEEDS = [
  ["codex-cli", "Codex CLI", "codex", { role: "executor-verifier", command: "codex", alternatePaths: [path.join(os.homedir(), "AppData/Roaming/npm/codex.cmd")] }],
  ["notebooklm-cli", "NotebookLM CLI", "nlm.exe", { role: "research", command: "nlm.exe", alternatePaths: [
    path.join(os.homedir(), "AppData/Local/Python/pythoncore-3.14-64/Scripts/nlm.exe"),
    path.join(os.homedir(), "AppData/Roaming/Python/Python314/Scripts/nlm.exe")
  ] }],
  ["playwright", "Playwright", "npx", { role: "rendered-ui-verification", command: "npx" }],
  ["figma-mcp", "Figma MCP", null, { role: "design-system-source", optionalConnector: true }],
  ["shadcn", "shadcn/ui", null, { role: "component-source", optionalCli: true }],
  ["21st-dev", "21st.dev", null, { role: "component-resource-source", externalIngredientOnly: true }],
  ["storybook", "Storybook-style tools", null, { role: "component-isolation-and-visual-review", optionalDependency: true }]
];

const FRAMEWORK_SEEDS = [
  ["langgraph", "LangGraph", "direct-candidate", "stateful workflow orchestration"],
  ["langmem", "LangMem", "direct-candidate", "procedural memory patterns"],
  ["llamaindex", "LlamaIndex", "direct-candidate", "document-centric RAG and graph indexes"],
  ["ragas", "RAGAS", "optional-adapter", "RAG quality scoring"],
  ["deepeval", "DeepEval", "optional-adapter", "agent and RAG CI-style scoring"],
  ["phoenix", "Arize Phoenix", "optional-adapter", "OpenTelemetry-style LLM observability"],
  ["braintrust", "Braintrust-style evals", "optional-adapter", "production-to-eval flywheel"],
  ["mem0", "Mem0", "direct-candidate", "pluggable memory architecture patterns"],
  ["zep-graphiti", "Zep / Graphiti", "direct-candidate", "temporal knowledge graph patterns"],
  ["letta", "Letta patterns", "direct-candidate", "agent memory OS and context repository ideas"],
  ["playwright-visual", "Playwright visual regression", "direct-candidate", "screenshots and visual diffs"],
  ["chromatic-percy", "Chromatic / Percy-style visual regression", "optional-adapter", "visual review dashboards"],
  ["autogen", "AutoGen / Microsoft Agent Framework", "reference-only", "typed multi-agent workflow inspiration"],
  ["crewai", "CrewAI", "reference-only", "role-based agent orchestration inspiration"],
  ["openhands", "OpenHands eval harness", "reference-only", "autonomous coding eval inspiration"],
  ["v0-lovable-bolt", "v0 / Lovable / Bolt workflows", "reference-only", "UI/app generation workflow inspiration"],
  ["figma-code-connect", "Figma Code Connect patterns", "reference-only", "design-to-code mapping inspiration"]
];

const CURATED_SOURCE_PATTERNS = [
  "21st.dev",
  "shadcn",
  "figma",
  "v0",
  "vercel",
  "storybook",
  "playwright",
  "langchain",
  "llamaindex",
  "ragas",
  "deepeval",
  "arize",
  "phoenix",
  "braintrust",
  "mem0",
  "zep",
  "graphiti",
  "letta",
  "chromatic",
  "percy",
  "openai",
  "anthropic",
  "modelcontextprotocol",
  "apple developer",
  "material design",
  "m3.material.io",
  "w3.org",
  "wcag",
  "nngroup",
  "nielsen norman"
];

export function registryPath() {
  return REGISTRY_DB;
}

export function ensureIntelligenceRegistry() {
  ensureDir(path.dirname(REGISTRY_DB));
  const seeds = seedItems();
  runPython(`
import json, sqlite3, sys
db, seed_json = sys.argv[1], sys.argv[2]
items = json.loads(seed_json)
conn = sqlite3.connect(db)
with conn:
    conn.execute("""
      create table if not exists registry_items(
        id text primary key,
        kind text not null,
        provider text,
        name text not null,
        category text,
        status text default 'cataloged',
        configured integer default 0,
        probe_result text,
        last_verified text,
        capabilities text default '{}',
        license text,
        source text,
        role text,
        metadata text default '{}',
        updated_at text
      )
    """)
    conn.execute("""
      create table if not exists registry_events(
        id text primary key,
        event_type text not null,
        payload text not null,
        created_at text not null
      )
    """)
    for item in items:
        conn.execute("""
          insert into registry_items(id, kind, provider, name, category, status, configured, probe_result, last_verified, capabilities, license, source, role, metadata, updated_at)
          values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
          on conflict(id) do update set
            kind=excluded.kind,
            provider=excluded.provider,
            name=excluded.name,
            category=excluded.category,
            capabilities=excluded.capabilities,
            license=excluded.license,
            source=excluded.source,
            role=excluded.role,
            metadata=excluded.metadata,
            updated_at=datetime('now')
        """, (
          item["id"], item["kind"], item.get("provider"), item["name"], item.get("category"),
          item.get("status", "cataloged"), 1 if item.get("configured") else 0, item.get("probe_result"),
          item.get("last_verified"), json.dumps(item.get("capabilities") or {}), item.get("license"),
          item.get("source"), item.get("role"), json.dumps(item.get("metadata") or {})
        ))
conn.close()
`, [REGISTRY_DB, JSON.stringify(seeds)]);
  return { ok: true, path: toPosix(REGISTRY_DB), seeded: seeds.length };
}

export function registryRows(filters = {}) {
  ensureIntelligenceRegistry();
  const code = `
import json, sqlite3, sys
db, filters_json = sys.argv[1], sys.argv[2]
filters = json.loads(filters_json)
where = []
params = []
for key in ["id", "kind", "provider", "category", "status"]:
    if filters.get(key):
        where.append(f"{key} = ?")
        params.append(filters[key])
sql = "select * from registry_items"
if where:
    sql += " where " + " and ".join(where)
sql += " order by kind, provider, name"
conn = sqlite3.connect(db)
conn.row_factory = sqlite3.Row
rows = [dict(row) for row in conn.execute(sql, params)]
conn.close()
print(json.dumps(rows))
`;
  return JSON.parse(runPython(code, [REGISTRY_DB, JSON.stringify(filters)]))
    .map(parseRegistryRow);
}

export function checkIntelligenceRegistry(args = {}) {
  ensureIntelligenceRegistry();
  const env = args.env && typeof args.env === "object" ? args.env : process.env;
  const rows = registryRows();
  const updates = [];
  for (const row of rows) {
    const metadata = row.metadata || {};
    if (row.kind === "provider") {
      const requiredEnv = Array.isArray(metadata.requiredEnv) ? metadata.requiredEnv : [];
      const configured = requiredEnv.length === 0 || requiredEnv.some((key) => Boolean(env[key]));
      updates.push({
        id: row.id,
        configured,
        status: configured ? "configured_not_probed" : "unconfigured",
        probe_result: configured
          ? "Credential or local runtime appears configured; no external API probe was run."
          : "No configured credential/runtime found; external probe skipped.",
        last_verified: nowIso()
      });
    } else if (row.kind === "local_tool") {
      const located = metadata.command ? findExecutable(metadata.command, metadata.alternatePaths || []) : null;
      updates.push({
        id: row.id,
        configured: Boolean(located),
        status: located ? "present" : "missing_or_optional",
        probe_result: located ? `Found at ${toPosix(located)}` : "Not found on PATH or known alternate paths.",
        last_verified: nowIso()
      });
    } else {
      updates.push({
        id: row.id,
        configured: false,
        status: row.status || "cataloged",
        probe_result: row.probe_result || "Cataloged source/framework; no live probe required.",
        last_verified: row.last_verified || nowIso()
      });
    }
  }
  applyRegistryUpdates(updates);
  const checked = registryRows();
  const summary = summarizeRegistry(checked);
  appendJsonl(REGISTRY_EVENTS, {
    event: "registry-check",
    generatedAt: nowIso(),
    summary
  });
  return {
    ok: true,
    path: toPosix(REGISTRY_DB),
    eventLog: toPosix(REGISTRY_EVENTS),
    summary,
    items: checked
  };
}

export function toolRegistry(args = {}) {
  const action = String(args.action || "check").toLowerCase();
  if (action === "check") {
    return checkIntelligenceRegistry(args);
  }
  if (action === "list") {
    const items = registryRows(args);
    return { ok: true, path: toPosix(REGISTRY_DB), summary: summarizeRegistry(items), items };
  }
  if (action === "get") {
    const id = String(args.id || "").trim();
    if (!id) {
      throw new Error("id is required for registry get.");
    }
    const item = registryRows({ id })[0] || null;
    return { ok: Boolean(item), item };
  }
  throw new Error(`Unknown registry action: ${action}`);
}

export function toolSourceIngest(args = {}) {
  ensureIntelligenceRegistry();
  const incoming = Array.isArray(args.sources) ? args.sources : (args.source ? [args.source] : []);
  const approved = [];
  const quarantined = [];
  for (const raw of incoming) {
    const item = normalizeSource(raw);
    const curated = isCuratedSource(item);
    const hasLicense = Boolean(item.license || item.licenseStatus || item.allowedUseStatus);
    const shouldApprove = curated && (item.approved === true || args.approved === true) && hasLicense;
    if (shouldApprove) {
      const registryItem = {
        id: `source:${slug(item.name || item.url || item.repo)}`,
        kind: "source",
        provider: item.provider || sourceProvider(item),
        name: item.name || item.url || item.repo,
        category: item.category || "curated-source",
        status: "approved",
        configured: false,
        capabilities: {
          ingredientOnly: item.ingredientOnly !== false,
          copied: Boolean(item.copied || item.exactCopy),
          adapted: item.usage === "adapted" || item.adapted === true
        },
        license: item.license || item.licenseStatus || item.allowedUseStatus,
        source: item.url || item.repo || item.source,
        role: item.role || "component-or-knowledge-source",
        metadata: {
          ...item,
          retrievalDate: item.retrievalDate || nowIso().slice(0, 10),
          allowedUseStatus: item.allowedUseStatus || item.licenseStatus || item.license,
          externalFinalGenerationAllowed: false
        }
      };
      upsertRegistryItems([registryItem]);
      approved.push(registryItem);
    } else {
      const record = {
        id: `quarantine:${nowIso().replace(/[-:.]/g, "")}:${slug(item.name || item.url || "source")}`,
        recordedAt: nowIso(),
        reason: curated ? "Missing approval or license metadata." : "Source is outside the curated ingestion allowlist.",
        source: item
      };
      appendJsonl(SOURCE_QUARANTINE, record);
      quarantined.push(record);
    }
  }
  return {
    ok: quarantined.length === 0,
    approvedCount: approved.length,
    quarantinedCount: quarantined.length,
    approved,
    quarantined,
    quarantinePath: toPosix(SOURCE_QUARANTINE)
  };
}

export function toolBenchmark(args = {}) {
  const action = String(args.action || (args.prompt ? "record" : "list")).toLowerCase();
  if (action === "record") {
    const record = {
      id: args.id || `bench:${nowIso().replace(/[-:.]/g, "")}:${slug(args.title || args.prompt || args.type || "benchmark")}`,
      recordedAt: nowIso(),
      type: args.type || args.benchmarkType || "general",
      title: args.title || args.benchmarkTitle || null,
      prompt: args.prompt || null,
      model: args.model || null,
      contextPacketId: args.contextPacketId || null,
      toolSources: args.toolSources || args.sources || [],
      score: Number.isFinite(Number(args.score)) ? Number(args.score) : null,
      passed: args.passed ?? args.ok ?? null,
      passReason: args.passReason || args.reason || null,
      failures: args.failures || [],
      screenshots: args.screenshots || [],
      visualDiffs: args.visualDiffs || [],
      trace: args.trace || null,
      traceId: args.traceId || args.trace?.id || null,
      verification: args.verification || null,
      behaviorChanged: Boolean(args.behaviorChanged),
      repairCount: Number(args.repairCount || args.revisionCount || 0),
      metrics: normalizeBenchmarkMetrics(args),
      // Free-text provenance (e.g. why a win condition was re-based). Callers
      // were already passing this; it was silently dropped before 2026-07-06.
      notes: typeof args.notes === "string" && args.notes.trim() ? args.notes.trim() : null,
      metadata: args.metadata || {}
    };
    appendJsonl(BENCHMARK_EVENTS, record);
    return { ok: true, path: toPosix(BENCHMARK_EVENTS), record };
  }
  if (action === "bakeoff") {
    const registry = checkIntelligenceRegistry(args);
    const record = {
      id: `bakeoff:${nowIso().replace(/[-:.]/g, "")}`,
      recordedAt: nowIso(),
      type: "local-bakeoff",
      passed: true,
      passReason: "Local registry checked. External provider bakeoffs skipped unless credentials are configured.",
      registrySummary: registry.summary
    };
    appendJsonl(BENCHMARK_EVENTS, record);
    return { ok: true, path: toPosix(BENCHMARK_EVENTS), record };
  }
  if (action === "list") {
    return { ok: true, path: toPosix(BENCHMARK_EVENTS), records: readLatestJsonl(BENCHMARK_EVENTS, Number(args.limit || 20)) };
  }
  throw new Error(`Unknown benchmark action: ${action}`);
}

function normalizeBenchmarkMetrics(args = {}) {
  const metrics = args.metrics && typeof args.metrics === "object" && !Array.isArray(args.metrics)
    ? { ...args.metrics }
    : {};
  const tokenUsage = args.tokenUsage || args.tokens || metrics.tokenUsage || null;
  const cost = args.cost || metrics.cost || (args.costUsd !== undefined ? { usd: numberOrNull(args.costUsd) } : null);
  const latencyMs = numberOrNull(args.latencyMs ?? args.durationMs ?? metrics.latencyMs);
  const qualityScore = numberOrNull(args.qualityScore ?? metrics.qualityScore ?? args.score);
  const cache = args.cache || metrics.cache || args.trace?.cache || null;
  const verification = args.verification || metrics.verification || args.trace?.verification || null;
  return {
    ...metrics,
    tokenUsage,
    cost,
    latencyMs,
    qualityScore,
    cache,
    cachedTokens: numberOrNull(args.cachedTokens ?? cache?.cachedTokens ?? metrics.cachedTokens),
    cacheHitRate: numberOrNull(args.cacheHitRate ?? cache?.cacheHitRate ?? metrics.cacheHitRate),
    staticContextBytes: numberOrNull(args.staticContextBytes ?? cache?.staticContextBytes ?? metrics.staticContextBytes),
    variableContextBytes: numberOrNull(args.variableContextBytes ?? cache?.variableContextBytes ?? metrics.variableContextBytes),
    cacheablePrefixBytes: numberOrNull(args.cacheablePrefixBytes ?? cache?.cacheablePrefixBytes ?? metrics.cacheablePrefixBytes),
    promptCacheKey: args.promptCacheKey || cache?.promptCacheKey || metrics.promptCacheKey || null,
    verification
  };
}

function numberOrNull(value) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function seedItems() {
  const providers = PROVIDER_SEEDS.map(([id, name, requiredEnv, capabilities]) => ({
    id: `provider:${id}`,
    kind: "provider",
    provider: id,
    name,
    category: "model-provider",
    status: "cataloged",
    capabilities,
    license: "provider_terms",
    source: name,
    role: "model-capability-route",
    metadata: { requiredEnv, apiProbeRequired: false }
  }));
  const tools = LOCAL_TOOL_SEEDS.map(([id, name, command, metadata]) => ({
    id: `tool:${id}`,
    kind: "local_tool",
    provider: "local",
    name,
    category: "tool",
    status: "cataloged",
    capabilities: { localProbe: Boolean(command), command },
    license: "local_install_or_vendor_terms",
    source: name,
    role: metadata.role,
    metadata: { ...metadata, command }
  }));
  const frameworks = FRAMEWORK_SEEDS.map(([id, name, role, note]) => ({
    id: `framework:${id}`,
    kind: role === "reference-only" ? "reference_framework" : "framework",
    provider: "github-or-docs",
    name,
    category: role,
    status: "cataloged",
    capabilities: { optionalAdapter: role.includes("adapter"), directCandidate: role === "direct-candidate" },
    license: "verify_per_source",
    source: name,
    role,
    metadata: { note }
  }));
  return [...providers, ...tools, ...frameworks];
}

function upsertRegistryItems(items) {
  runPython(`
import json, sqlite3, sys
db, items_json = sys.argv[1], sys.argv[2]
items = json.loads(items_json)
conn = sqlite3.connect(db)
with conn:
    for item in items:
        conn.execute("""
          insert into registry_items(id, kind, provider, name, category, status, configured, probe_result, last_verified, capabilities, license, source, role, metadata, updated_at)
          values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
          on conflict(id) do update set
            kind=excluded.kind,
            provider=excluded.provider,
            name=excluded.name,
            category=excluded.category,
            status=excluded.status,
            configured=excluded.configured,
            probe_result=excluded.probe_result,
            last_verified=excluded.last_verified,
            capabilities=excluded.capabilities,
            license=excluded.license,
            source=excluded.source,
            role=excluded.role,
            metadata=excluded.metadata,
            updated_at=datetime('now')
        """, (
          item["id"], item["kind"], item.get("provider"), item["name"], item.get("category"),
          item.get("status", "cataloged"), 1 if item.get("configured") else 0, item.get("probe_result"),
          item.get("last_verified"), json.dumps(item.get("capabilities") or {}), item.get("license"),
          item.get("source"), item.get("role"), json.dumps(item.get("metadata") or {})
        ))
conn.close()
`, [REGISTRY_DB, JSON.stringify(items)]);
}

function applyRegistryUpdates(updates) {
  runPython(`
import json, sqlite3, sys
db, updates_json = sys.argv[1], sys.argv[2]
updates = json.loads(updates_json)
conn = sqlite3.connect(db)
with conn:
    for item in updates:
        conn.execute("""
          update registry_items
          set configured = ?, status = ?, probe_result = ?, last_verified = ?, updated_at = datetime('now')
          where id = ?
        """, (1 if item.get("configured") else 0, item.get("status"), item.get("probe_result"), item.get("last_verified"), item.get("id")))
conn.close()
`, [REGISTRY_DB, JSON.stringify(updates)]);
}

function parseRegistryRow(row) {
  return {
    ...row,
    configured: Boolean(row.configured),
    capabilities: safeJson(row.capabilities, {}),
    metadata: safeJson(row.metadata, {})
  };
}

function summarizeRegistry(rows) {
  const byKind = {};
  const byStatus = {};
  for (const row of rows) {
    byKind[row.kind] = (byKind[row.kind] || 0) + 1;
    byStatus[row.status] = (byStatus[row.status] || 0) + 1;
  }
  return {
    count: rows.length,
    configured: rows.filter((row) => row.configured).length,
    unconfigured: rows.filter((row) => row.status === "unconfigured").length,
    byKind,
    byStatus
  };
}

function normalizeSource(value) {
  if (typeof value === "string") {
    return { url: value, name: value };
  }
  return { ...(value || {}) };
}

function isCuratedSource(item) {
  const haystack = [item.name, item.url, item.repo, item.source, item.provider].filter(Boolean).join(" ").toLowerCase();
  return CURATED_SOURCE_PATTERNS.some((pattern) => haystack.includes(pattern.toLowerCase()));
}

function sourceProvider(item) {
  const text = [item.name, item.url, item.repo, item.source].filter(Boolean).join(" ").toLowerCase();
  return CURATED_SOURCE_PATTERNS.find((pattern) => text.includes(pattern.toLowerCase())) || "curated";
}

function findExecutable(command, alternatePaths = []) {
  for (const target of alternatePaths) {
    if (exists(target)) {
      return path.resolve(target);
    }
  }
  const pathEntries = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const extensions = process.platform === "win32"
    ? String(process.env.PATHEXT || ".EXE;.CMD;.BAT;.PS1").split(";")
    : [""];
  const hasExecutableExt = process.platform === "win32"
    && extensions.some((ext) => ext && command.toLowerCase().endsWith(ext.toLowerCase()));
  for (const entry of pathEntries) {
    const candidates = process.platform === "win32" && !hasExecutableExt
      ? [path.join(entry, command), ...extensions.map((ext) => path.join(entry, command + ext.toLowerCase()))]
      : [path.join(entry, command)];
    for (const candidate of candidates) {
      if (exists(candidate)) {
        return path.resolve(candidate);
      }
    }
  }
  return null;
}

function runPython(code, args = []) {
  return runPythonText(code, args, { timeoutMs: 60000 });
}

function safeJson(value, fallback) {
  try {
    return JSON.parse(value || "");
  } catch {
    return fallback;
  }
}

export function contentHash(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}
