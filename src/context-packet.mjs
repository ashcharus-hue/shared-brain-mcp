import crypto from "node:crypto";
import path from "node:path";
import { config, nowIso, slug, toPosix } from "./core.mjs";
import { appendJsonl, readLatestJsonl } from "./evidence-ledger.mjs";
import { hybridRecall } from "./hybrid-retrieval.mjs";
import { authorityPolicy, suggestMemoryType } from "./knowledge-governance.mjs";

const CONTEXT_PACKETS = path.join(config.paths.root, "data", "context-packets.jsonl");

const DEFAULT_FORBIDDEN_SLOP = [
  "generic SaaS copy",
  "decorative purple-blue gradient defaults",
  "nested cards",
  "fake dashboard data without product meaning",
  "external final-design handoff",
  "unverified copied component",
  "unrendered UI completion"
];

export function compileContextPacket(args = {}) {
  const query = String(args.query || args.prompt || args.task || "").trim();
  if (!query) {
    throw new Error("query, prompt, or task is required for a context packet.");
  }
  const taskType = String(args.taskType || detectTaskType(query)).toLowerCase();
  const maxEvidence = Math.max(3, Math.min(Number(args.maxEvidence || args.limit || 10), 20));
  const recallLimit = Math.max(maxEvidence * 2, Number(args.recallLimit || 18));
  const recall = hybridRecall({
    query: buildRecallQuery(query, taskType, args),
    limit: recallLimit,
    minConfidence: Number(args.minConfidence ?? 0.2),
    rebuildIndex: Boolean(args.rebuildIndex)
  });
  const { selected, rejected } = selectEvidence(recall.results || [], maxEvidence);
  const buckets = bucketEvidence(selected);
  const packet = {
    id: args.id || `ctx:${nowIso().replace(/[-:.]/g, "")}:${slug(query)}`,
    generatedAt: nowIso(),
    query,
    taskType,
    project: args.project || null,
    model: args.model || null,
    temporalMode: historicalQuery(query) ? "historical" : "current",
    budget: {
      maxEvidence,
      requestedLimit: recallLimit,
      approximateCharacterBudget: Number(args.characterBudget || 12000),
      selectedCharacters: selected.reduce((sum, item) => sum + String(item.snippet || item.output || item.title || "").length, 0)
    },
    selectionRules: [
      "Prefer current, non-quarantined, non-poisoned facts.",
      "Prefer source diversity across Knowledge Graph, Obsidian, Shared Brain LLM Wiki, memory cache, and Codex project signals.",
      "Prefer high-confidence and provenance-bearing entries.",
      "Reject duplicate chunks and evidence outside the packet budget.",
      "Reject metadata-only candidates with no usable fact, snippet, or procedural content.",
      "Use the Agent Primitive Routing Doctrine when deciding prompt, skill, tool, MCP, or subagent boundaries."
    ],
    authorityPolicy: authorityPolicy(),
    evidence: selected,
    rejected,
    buckets,
    agentPrimitiveRouting: primitiveRoutingContext({ ...args, query }, taskType),
    designContext: taskType === "design" ? designContext(args) : null,
    recall: {
      answerable: recall.answerable,
      confidence: recall.confidence,
      retrieval: recall.retrieval
    }
  };
  if (args.record !== false) {
    appendJsonl(CONTEXT_PACKETS, packet);
    packet.path = toPosix(CONTEXT_PACKETS);
  }
  return packet;
}

export function contextPacketReport(args = {}) {
  const limit = Math.max(1, Math.min(Number(args.limit || 20), 100));
  const records = readLatestJsonl(CONTEXT_PACKETS, limit);
  return {
    ok: true,
    path: toPosix(CONTEXT_PACKETS),
    count: records.length,
    latest: records.at(-1) || null,
    records
  };
}

function buildRecallQuery(query, taskType, args) {
  if (taskType === "design") {
    return [
      query,
      args.brand,
      args.productType,
      "Design Quality Gate AI design slop avoidance Impeccable component/resource source rendered QA screenshot accessibility local build Agent Primitive Routing Doctrine prompt skill tool subagent MCP primitive-first eval token cost latency quality"
    ].filter(Boolean).join(" ");
  }
  return [
    query,
    args.project,
    "Shared Brain OS current state semantic episodic procedural temporal validity provenance supersession Agent Primitive Routing Doctrine prompt skill tool subagent MCP primitive-first eval token cost latency quality"
  ].filter(Boolean).join(" ");
}

function selectEvidence(candidates, maxEvidence) {
  const selected = [];
  const rejected = [];
  const seen = new Set();
  const storeCounts = new Map();
  for (const candidate of candidates) {
    const identity = evidenceIdentity(candidate);
    if (seen.has(identity)) {
      rejected.push(withDecision(candidate, false, ["duplicate evidence chunk"]));
      continue;
    }
    seen.add(identity);
    if (isQuarantinedOrPoisoned(candidate)) {
      rejected.push(withDecision(candidate, false, ["quarantined or poisoned memory excluded"]));
      continue;
    }
    if (!hasUsefulEvidencePayload(candidate)) {
      rejected.push(withDecision(candidate, false, ["uninformative metadata-only evidence"]));
      continue;
    }
    const store = candidate.store || "unknown";
    const currentCount = storeCounts.get(store) || 0;
    if (selected.length >= maxEvidence) {
      rejected.push(withDecision(candidate, false, ["outside evidence budget"]));
      continue;
    }
    const includeReasons = [
      "matched task query",
      currentCount === 0 ? "adds source diversity" : "supports existing source signal",
      candidate.path || candidate.id ? "has provenance pointer" : "has retrievable signal"
    ];
    selected.push(withDecision(candidate, true, includeReasons));
    storeCounts.set(store, currentCount + 1);
  }
  return { selected, rejected };
}

function withDecision(candidate, included, reasons) {
  return {
    store: candidate.store,
    kind: candidate.kind,
    id: candidate.id || null,
    path: candidate.path || candidate.absolutePath || null,
    title: candidate.title || candidate.name || null,
    subject: candidate.subject || null,
    predicate: candidate.predicate || null,
    object: candidate.object || null,
    score: candidate.score ?? candidate.vectorScore ?? null,
    snippet: candidate.snippet || candidate.output || null,
    retrievalSignals: candidate.retrievalSignals || [],
    included,
    reasons
  };
}

function bucketEvidence(items) {
  const buckets = {
    semanticFacts: [],
    episodicEvents: [],
    proceduralInstructions: [],
    currentState: []
  };
  for (const item of items) {
    buckets[classifyEvidence(item)].push(item);
  }
  return buckets;
}

function classifyEvidence(item) {
  const text = JSON.stringify(item).toLowerCase();
  const explicit = suggestMemoryType(text, {
    memoryType: item.memory_type || item.memoryType || item.knowledge_type || item.knowledgeType
  }).memoryType;
  const inferred = explicit || suggestMemoryType(text).memoryType;
  if (inferred === "procedural_instruction") return "proceduralInstructions";
  if (inferred === "current_state") return "currentState";
  if (inferred === "state_historical") return "currentState";
  if (inferred === "episodic_event") return "episodicEvents";
  return "semanticFacts";
}

function designContext(args) {
  return {
    brand: args.brand || null,
    productType: args.productType || args.artifactType || null,
    userJob: args.userJob || null,
    designSystem: args.designSystem || null,
    referenceComponents: args.referenceComponents || args.components || [],
    layoutConstraints: args.layoutConstraints || [],
    dataRealism: args.dataRealism || "Use realistic product/domain data; avoid filler placeholders.",
    accessibilityTarget: args.accessibilityTarget || "Keyboard usable, readable contrast, semantic controls, responsive layout.",
    forbiddenSlopPatterns: args.forbiddenSlopPatterns || DEFAULT_FORBIDDEN_SLOP,
    localBuildBoundary: "External component/resource sites are ingredient sources only; build and verify locally in Codex."
  };
}

function primitiveRoutingContext(args, taskType) {
  const query = String(args.query || args.prompt || args.task || "");
  const mode = String(args.operatingMode || detectOperatingMode(query, taskType)).toLowerCase();
  return {
    mode,
    heavyGate: mode !== "quick",
    smallCorePromptRule: "Keep only always-needed identity, safety, routing, and durable boundaries in the core prompt.",
    routes: [
      {
        primitive: "core_prompt",
        useFor: "Always-needed rules that must apply regardless of task.",
        avoid: "Task-specific policies, examples, project facts, brand rules, or long checklists."
      },
      {
        primitive: "skill_or_context",
        useFor: "Sometimes-needed doctrine such as design standards, project procedures, testing rules, and brand/UI guidance.",
        avoid: "Executable work or permanent facts with temporal state."
      },
      {
        primitive: "tool_or_script",
        useFor: "Executable and verifiable actions: read/write files, run tests, inspect screenshots, query data, ingest sources, compile context, or run gates.",
        avoid: "Static doctrine that can live in a skill or wiki page."
      },
      {
        primitive: "mcp",
        useFor: "Shared, governed tool surfaces needed by multiple agents or clients.",
        avoid: "One-off local work that Codex can do through filesystem, shell, browser, or code execution."
      },
      {
        primitive: "subagent",
        useFor: "Parallel exploration, deep research, fresh independent review, or isolated expert reasoning.",
        avoid: "Routine execution, thin wrappers around tools, or work where handoff/logging would lose context."
      }
    ],
    primitiveFirst: [
      "filesystem",
      "shell/code execution",
      "browser or web search when needed",
      "todo/task tracking",
      "local tests and rendered verification"
    ],
    evalRule: "After changing prompts, skills, tools, MCP routing, model routes, or subagent architecture, record a benchmark or eval result.",
    metricRule: "When available, record quality, token usage, cost, latency, model, tool/source route, failures, and repair count together."
  };
}

function detectTaskType(query) {
  return /(ui|ux|design|frontend|website|app|receipt|invoice|dashboard|landing|component|figma|visual)/i.test(query)
    ? "design"
    : "general";
}

function detectOperatingMode(query, taskType) {
  if (taskType === "design") return "design-critical";
  if (/(architecture|agent|routing|memory|shared brain|codex|mcp|subagent|skill|eval|benchmark|registry|governance)/i.test(query)) {
    return "serious";
  }
  return "quick";
}

function historicalQuery(query) {
  return /\b(then|before|previously|historical|history|old|as of|was true)\b|20\d{2}-\d{2}-\d{2}/i.test(query);
}

function evidenceIdentity(candidate) {
  const chunk = String(candidate.snippet || candidate.output || candidate.title || candidate.name || "");
  return crypto.createHash("sha256")
    .update([candidate.store, candidate.kind, candidate.path, candidate.id, chunk].filter(Boolean).join("\n"))
    .digest("hex");
}

function isQuarantinedOrPoisoned(candidate) {
  const text = JSON.stringify(candidate).toLowerCase();
  return /"quarantined"\s*:\s*true|"poisoned"\s*:\s*true|"review_status"\s*:\s*"?(quarantined|poisoned)/.test(text);
}

function hasUsefulEvidencePayload(candidate) {
  if (candidate.subject && candidate.predicate && candidate.object) {
    return true;
  }
  const payload = String(candidate.snippet || candidate.output || "").trim();
  if (!payload) {
    return false;
  }
  const compact = payload.replace(/\s+/g, "");
  if (compact === "{}" || compact === "[]" || compact === "null") {
    return false;
  }
  return /[a-z0-9]{3,}/i.test(payload);
}
