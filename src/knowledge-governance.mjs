import { config, exists, nowIso } from "./core.mjs";
import { runPythonJson } from "./python-sqlite-adapter.mjs";

export const MEMORY_TYPES = Object.freeze([
  "semantic_fact",
  "episodic_event",
  "procedural_instruction",
  "current_state",
  "state_historical"
]);

const TYPE_RULES = [
  {
    type: "procedural_instruction",
    reason: "Reusable procedure, policy, workflow, checklist, or gate.",
    pattern: /\b(procedure|workflow|runbook|checklist|policy|doctrine|gate|standard|rule|when .* then|must|should|always|before .* do|after .* do)\b/i
  },
  {
    type: "episodic_event",
    reason: "Single run, session, benchmark, audit, failure, repair, or completed task event.",
    pattern: /\b(task completed|completed|ran|run result|session|audit|benchmark|telemetry|failed|passed|verified|generated|recorded|repair loop|on \d{4}-\d{2}-\d{2})\b/i
  },
  {
    type: "state_historical",
    reason: "Historical, superseded, expired, replaced, or no-longer-current state.",
    pattern: /\b(previously|formerly|historical|old state|was true|superseded|supersedes|replaced|expired|deprecated|valid_to|valid until)\b/i
  },
  {
    type: "current_state",
    reason: "Active/current status, installed/configured state, enabled state, or present project/tool status.",
    pattern: /\b(current|currently|active|now|present|installed|configured|enabled|disabled|status|available|missing|not installed|no longer installed)\b/i
  },
  {
    type: "semantic_fact",
    reason: "Stable relationship, preference, location, ownership, usage, or typed fact.",
    pattern: /\b(fact|is|has|uses|owns|prefers|located at|path:|belongs to|source of truth|front door|component source|durable store)\b/i
  }
];

const AUTHORITY_ORDER = [
  {
    layer: "knowledgeGraphCurrent",
    authority: 100,
    useFor: "Current structured facts with validity, supersession, confidence, owner, and review metadata.",
    conflictBehavior: "Wins over stale narrative notes unless quarantined, poisoned, expired, or superseded."
  },
  {
    layer: "llmWikiProcedures",
    authority: 85,
    useFor: "Approved reusable procedures, operating doctrine, and agent workflow standards.",
    conflictBehavior: "Wins for procedural instructions unless a newer approved procedure supersedes it."
  },
  {
    layer: "obsidianDurableNotes",
    authority: 75,
    useFor: "Human-readable decisions, project notes, source digests, open loops, and reviewed knowledge.",
    conflictBehavior: "Supports KG/wiki facts; conflicts should become review items, not silent overwrites."
  },
  {
    layer: "jsonlEvents",
    authority: 55,
    useFor: "Episodic audit, telemetry, benchmark, design result, and router evidence.",
    conflictBehavior: "Useful as evidence, but not canonical current state by itself."
  },
  {
    layer: "memoryCache",
    authority: 40,
    useFor: "Fast recall cache copied from durable sources.",
    conflictBehavior: "Never beats durable sources; refresh or supersede when stale."
  },
  {
    layer: "codexLocalMemory",
    authority: 35,
    useFor: "Codex-local hints and project/user memory.",
    conflictBehavior: "Useful hint layer; promote durable facts through Shared Brain before treating as canonical."
  }
];

function isHighConfidence(value) {
  const text = String(value ?? "").trim().toLowerCase();
  if (!text) return false;
  if (["high", "approved", "verified", "trusted"].includes(text)) return true;
  const numeric = Number(text);
  return Number.isFinite(numeric) && numeric >= 0.8;
}

export function normalizeMemoryType(value) {
  const normalized = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  const aliases = {
    semantic: "semantic_fact",
    semanticfacts: "semantic_fact",
    semantic_facts: "semantic_fact",
    fact: "semantic_fact",
    event: "episodic_event",
    episodic: "episodic_event",
    episodic_events: "episodic_event",
    procedure: "procedural_instruction",
    procedural: "procedural_instruction",
    procedural_instructions: "procedural_instruction",
    instruction: "procedural_instruction",
    state: "current_state",
    current: "current_state",
    currentstate: "current_state",
    historical: "state_historical",
    historical_state: "state_historical",
    statehistorical: "state_historical"
  };
  const candidate = aliases[normalized] || normalized;
  return MEMORY_TYPES.includes(candidate) ? candidate : null;
}

export function suggestMemoryType(content, args = {}) {
  const explicit = normalizeMemoryType(args.memoryType || args.memory_type || args.knowledgeType || args.knowledge_type);
  if (explicit) {
    return {
      memoryType: explicit,
      confidence: "explicit",
      ambiguous: false,
      matches: [{ type: explicit, reason: "Caller supplied explicit memory/knowledge type." }],
      rejected: []
    };
  }

  const text = String(content || "").trim();
  const matches = TYPE_RULES.filter((rule) => rule.pattern.test(text)).map(({ type, reason }) => ({ type, reason }));
  const hasSupersession = Boolean(args.supersedes || args.valid_to || args.validTo);
  if (hasSupersession && !matches.some((match) => match.type === "state_historical")) {
    matches.unshift({ type: "state_historical", reason: "Supersession or validity end supplied by caller." });
  }

  const unique = [...new Map(matches.map((match) => [match.type, match])).values()];
  if (unique.length === 1) {
    return {
      memoryType: unique[0].type,
      confidence: "rule",
      ambiguous: false,
      matches: unique,
      rejected: []
    };
  }
  if (unique.length === 0) {
    return {
      memoryType: null,
      confidence: "none",
      ambiguous: true,
      matches: [],
      rejected: ["no deterministic classification rule matched"]
    };
  }
  return {
    memoryType: null,
    confidence: "ambiguous",
    ambiguous: true,
    matches: unique,
    rejected: ["multiple memory-type rules matched; caller must choose explicitly"]
  };
}

export function authorityPolicy() {
  return {
    order: AUTHORITY_ORDER,
    rules: [
      "Quarantined or poisoned knowledge never wins recall or conflict resolution.",
      "Current KG facts beat historical/expired facts for current queries.",
      "Historical queries may retrieve expired facts, but must label them historical.",
      "Memory cache is a cache, not canonical truth.",
      "Conflicts are surfaced or quarantined; Shared Brain does not silently merge contradictory current facts.",
      "Observer/optimizer recommendations are text and structured data only; they do not auto-apply changes."
    ]
  };
}

export function governanceDecision(args = {}) {
  const content = String(args.content || args.query || args.task || "").trim();
  const classification = suggestMemoryType(content, args);
  const lowConfidence = !isHighConfidence(args.confidence);
  const reviewRequired = Boolean(args.proposeOnly)
    || classification.ambiguous
    || lowConfidence
    || /uncertain|maybe|unverified|unknown license|needs review|candidate|proposal/i.test(content);
  const recommendedDestination = destinationForType(classification.memoryType, content);
  const recommendedAction = reviewRequired ? "propose_or_quarantine" : "write_with_provenance";
  return {
    ok: true,
    generatedAt: nowIso(),
    classification,
    memoryType: classification.memoryType,
    requiresExplicitType: classification.ambiguous,
    reviewRequired,
    recommendedAction,
    recommendedDestination,
    authority: authorityPolicy(),
    quarantinePolicy: {
      triggers: [
        "ambiguous deterministic classification",
        "low or missing confidence",
        "unknown source/license status",
        "conflict with non-expired current KG fact",
        "poisoned or suspicious content"
      ],
      reviewSurface: "Knowledge Promotion Queue for narrative/procedure facts; source-ingest quarantine for external sources; KG review_status=quarantined for conflicting structured facts.",
      resolutionActions: ["approve", "reject", "supersede", "expire", "merge_with_provenance"]
    }
  };
}

export function destinationForType(memoryType, content = "") {
  const text = String(content || "").toLowerCase();
  if (/delete|forget|redact|secret|credential|api key|password|token/.test(text)) {
    return "Knowledge Promotion Queue";
  }
  switch (memoryType) {
    case "semantic_fact":
    case "current_state":
    case "state_historical":
      return "Knowledge Graph";
    case "episodic_event":
      return "JSONL audit/benchmark log or Obsidian activity note";
    case "procedural_instruction":
      return "Shared Brain LLM Wiki / Obsidian procedure proposal";
    default:
      return "Knowledge Promotion Queue";
  }
}

export function detectKnowledgeGraphConflicts(args = {}) {
  const triple = args.triple || {};
  if (!triple.subject || !triple.predicate || !triple.object || !exists(config.paths.knowledgeGraph)) {
    return [];
  }
  const code = `
import datetime, json, sqlite3, sys
db, payload = sys.argv[1], json.loads(sys.argv[2])
tri = payload["triple"]
today = datetime.date.today().isoformat()
conn = sqlite3.connect(db)
conn.row_factory = sqlite3.Row
cols = [row[1] for row in conn.execute("pragma table_info(triples)").fetchall()]
def col(name):
    return name in cols
select_cols = ", ".join(cols) if cols else "*"
out = []
for row in conn.execute(f"select {select_cols} from triples where subject = ? and predicate = ?", (tri["subject"], tri["predicate"])):
    if row["id"] == tri.get("id"):
        continue
    if str(row["object"]) == str(tri["object"]):
        continue
    valid_to = str(row["valid_to"] or "") if col("valid_to") else ""
    if valid_to and valid_to[:10] < today:
        continue
    review_status = str(row["review_status"] or "").lower() if col("review_status") else ""
    if review_status in {"quarantined", "poisoned", "rejected"}:
        continue
    if col("quarantined") and row["quarantined"]:
        continue
    if col("poisoned") and row["poisoned"]:
        continue
    out.append(dict(row))
conn.close()
print(json.dumps(out))
`;
  try {
    return runPythonJson(code, [config.paths.knowledgeGraph, JSON.stringify({ triple })], { label: "knowledge governance conflict check", timeoutMs: 30000 });
  } catch (error) {
    return [{ error: error.message }];
  }
}

export function applyConflictPolicy(args = {}) {
  const raw = detectKnowledgeGraphConflicts(args);
  const detectionErrors = raw.filter((item) => item && item.error);
  const conflicts = raw.filter((item) => !item.error);
  if (detectionErrors.length && !args.allowConflict) {
    return {
      conflicts,
      detectionErrors,
      quarantined: true,
      reviewStatus: "quarantined",
      reason: `Conflict detection failed (${detectionErrors.map((item) => item.error).join("; ")}); failing closed and quarantining for review.`
    };
  }
  if (!conflicts.length || args.allowConflict) {
    return { conflicts, quarantined: false, reviewStatus: args.reviewStatus || args.review_status || null };
  }
  return {
    conflicts,
    quarantined: true,
    reviewStatus: "quarantined",
    reason: "New KG triple conflicts with an existing non-expired current fact for the same subject/predicate."
  };
}
