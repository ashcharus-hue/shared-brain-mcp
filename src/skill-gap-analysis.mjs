import path from "node:path";
import { config, nowIso } from "./core.mjs";
import { readJsonl } from "./evidence-ledger.mjs";

const AGENT_RUN_EVENTS = path.join(config.paths.root, "data", "agent-run-events.jsonl");

// Friction = how much effort it took to get a task right. The README Optimization
// Loop names two telltale signals, scored here as separate axes:
//   - back-and-forth (ambiguity): human<->agent rounds above baseline
//   - rework/struggle: repairs, failures, and tool-error *rate* (intensity, not size)
// Volume (tokens/churn/latency) is a deliberately minor tiebreaker, not the driver.
// Recurring high-friction tasks are then clustered by *theme* (the salient keyword a
// task shares with the most other high-friction tasks) into candidate skill / tool /
// MCP gaps — the "what's the delta if we had X" question. Theme clustering groups
// semantically similar work (e.g. review / merge-PR / architecture review) that a
// keyword+tool signature would scatter.

export const SKILL_GAP_DEFAULTS = {
  tokenTotal: 24000,
  repairCount: 3,
  latencyMs: 60000,
  toolCallChurn: 15,
  userTurnBaseline: 2,
  minFrictionScore: 4,
  minClusterSize: 2,
  windowDays: 7,
  limit: 500
};

const WEIGHTS = {
  perExtraUserTurn: 2,
  perClarifyingQuestion: 2.5,
  perRepair: 1.5,
  perFailure: 1.5,
  reworkRate: 3,
  toolChurn: 2,
  highTokens: 2,
  highLatency: 1
};
const REWORK_RATE_MIN_CALLS = 4;
const REWORK_RATE_THRESHOLD = 0.25;

// Deliberately narrow: a *missing tool/MCP capability*, not a normal shell failure.
// "command not found" / "permission denied" mean a command failed, not that a tool
// is unavailable, so they must NOT match here.
const UNKNOWN_TOOL_PATTERN = /unknown tool|no such tool|unsupported tool|tool[^.\n]{0,40}\bnot (found|available|enabled)|no tool (for|to)\b|not an? available tool|\bno mcp\b|mcp[^.\n]{0,40}\bnot (found|available|enabled)/i;
const EXTERNAL_FETCH_TOOL = /webfetch|websearch|fetch|scrape|curl|wget|browser|navigate|playwright|computer|http/i;
const CODEX_REQUEST_ASSESSMENT = /^\s*the following is the codex agent history whose request action you are assessing\b/i;
const RECOMMENDED_PLUGINS_BLOCK = /<recommended_plugins>[\s\S]*?<\/recommended_plugins>/gi;
const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "to", "of", "for", "in", "on", "with", "this", "that",
  "is", "are", "be", "it", "as", "by", "at", "from", "into", "via", "run", "task", "session",
  "claude", "codex", "code", "using", "use", "build", "make", "fix", "add", "update", "new", "get",
  "jsonl", "connect", "completed",
  // Generic modals / question-words / filler verbs that otherwise form NOISE theme
  // clusters (e.g. "how CAN we..." grouping unrelated sessions into a "can procedure").
  "can", "could", "would", "should", "will", "shall", "may", "might", "must",
  "how", "what", "why", "when", "where", "which", "who", "whom", "whose",
  "want", "wants", "need", "needs", "ensure", "ensures", "sure", "let", "lets", "like",
  "do", "does", "did", "go", "going", "got", "help", "work", "working", "works", "set", "way", "ways",
  "always", "every", "each", "all", "any", "some", "more", "most", "out", "about",
  "here", "there", "then", "now", "just", "only", "even", "still",
  "action", "agent", "agents", "assessing", "arguments", "call", "following", "history",
  "planned", "reason", "request", "results", "retry", "tool", "transcript", "treat", "untrus", "untrusted",
  "we", "you", "they", "our", "your", "their", "its",
  // The rest of the English function words, added in one pass on 2026-08-20
  // after the review of that day surfaced "not", "proceed", "added" and "but"
  // as themes — "but" alone captured 156 of 636 sessions.
  //
  // Measured on that window before choosing this fix: the junk themes are NOT
  // separable from real ones by any numeric signal. Their document frequency
  // (3, 7, 15) straddles the one good theme, "research" (26), so a
  // frequency cap cannot split them; and every keyword occurs exactly once per
  // session in these short titles, so within-session salience carries no
  // signal either — a top-3 rule cut "research" from 26 sessions to 3 while
  // leaving "proceed" and "added" standing. What separates a theme from noise
  // here is only whether the token is a content word, which is what this list
  // is for. It was undersized, not the wrong mechanism.
  // Tokens shorter than three characters never reach this set — the tokenizer
  // requires three — so "if" / "so" / "an" and friends are deliberately absent.
  "but", "nor", "yet", "than", "else", "because", "since", "while", "until",
  "after", "before", "during", "between", "among", "through", "over", "under", "without",
  "these", "those", "not", "no", "yes", "yeah", "okay", "also", "again", "already",
  "instead", "rather", "much", "many", "few", "less", "least", "best", "better", "good",
  "add", "added", "adding", "adds", "proceed", "proceeds", "continue", "continues", "continued",
  "makes", "made", "making", "uses", "used", "take", "takes", "taken", "give", "gives", "given",
  "put", "puts", "see", "sees", "seen", "look", "looks", "think", "thinks", "know", "knows",
  "tell", "tells", "say", "says", "said", "come", "comes", "try", "tries", "tried", "keep", "keeps",
  "same", "other", "others", "another", "old", "next", "last", "first", "second", "thing", "things",
  "please", "thanks", "thank", "sorry", "really", "very", "quite", "maybe", "perhaps", "actually",
  "basically", "simply", "currently", "back", "backed", "backing", "done", "doing",
  "start", "started", "starting", "stop", "stopped", "end", "ended", "full", "whole", "part",
  // URL and filename debris that survives tokenizing a pasted link or path.
  "https", "http", "www", "com", "org", "net", "html", "json", "file", "files", "folder", "path", "paths"
]);

export function analyzeSkillGaps(args = {}) {
  const now = parseNow(args.now);
  const windowDays = bounded(args.windowDays ?? SKILL_GAP_DEFAULTS.windowDays, 0.5, 366);
  const startMs = now - windowDays * 24 * 60 * 60 * 1000;
  const thresholds = { ...SKILL_GAP_DEFAULTS, ...(args.thresholds || {}) };
  const minFrictionScore = numberOr(args.minFrictionScore ?? thresholds.minFrictionScore, SKILL_GAP_DEFAULTS.minFrictionScore);
  const minClusterSize = Math.max(1, Math.floor(numberOr(args.minClusterSize ?? thresholds.minClusterSize, SKILL_GAP_DEFAULTS.minClusterSize)));
  const limit = Math.max(1, Math.min(Math.floor(numberOr(args.limit ?? thresholds.limit, SKILL_GAP_DEFAULTS.limit)), 5000));

  const rawRecords = Array.isArray(args.records) ? args.records : readJsonl(AGENT_RUN_EVENTS);
  const inWindow = rawRecords.filter((record) => {
    const ms = recordedMs(record);
    return ms === null || (ms >= startMs && ms <= now);
  });
  const scored = inWindow.map((record) => scoreRecordFriction(record, thresholds)).filter(Boolean);
  const highFriction = scored
    .filter((task) => task.score >= minFrictionScore)
    .sort((a, b) => b.score - a.score);
  const candidates = detectCandidates(highFriction, { minClusterSize });

  return {
    ok: true,
    generatedAt: nowIso(),
    window: {
      days: windowDays,
      start: new Date(startMs).toISOString(),
      end: new Date(now).toISOString()
    },
    thresholds: { ...thresholds, minFrictionScore, minClusterSize },
    summary: {
      analyzedRecords: rawRecords.length,
      inWindow: inWindow.length,
      scored: scored.length,
      highFrictionTasks: highFriction.length,
      candidateCount: candidates.length,
      candidatesByKind: countBy(candidates, (item) => item.kind),
      byRuntime: countBy(highFriction, (task) => task.runtime || "unknown")
    },
    frictionTasks: highFriction.slice(0, limit),
    candidates
  };
}

export function scoreRecordFriction(record, thresholds = SKILL_GAP_DEFAULTS) {
  if (!record || typeof record !== "object") return null;
  const metrics = record.metrics && typeof record.metrics === "object" ? record.metrics : {};
  const conversation = metrics.conversation && typeof metrics.conversation === "object" ? metrics.conversation : {};
  const userTurns = numberOr(conversation.userTurns, null);
  const clarifyingQuestions = numberOr(conversation.clarifyingQuestions, 0);
  const toolResults = numberOr(conversation.toolResults, null);
  const toolErrors = numberOr(conversation.toolErrors, 0);
  const toolCalls = numberOr(metrics.toolCalls ?? conversation.toolCalls, 0);
  const repairCount = numberOr(record.repairCount ?? record.revisionCount, 0);
  const failuresList = Array.isArray(record.failures) ? record.failures : [];
  // For Claude records, record.failures is populated from the same is_error
  // tool_results that increment toolErrors, so max() avoids double-counting; for
  // Codex records (failures only, no conversation) it reduces to failures.length.
  const failureCount = Math.max(failuresList.length, toolErrors);
  const tokenTotal = tokenTotalOf(metrics);
  const latencyMs = numberOr(metrics.latencyMs ?? record.latencyMs ?? record.durationMs, 0);

  const errorRate = toolCalls > 0 ? round2(toolErrors / toolCalls) : 0;
  const reasons = [];

  // Axis 1 — back-and-forth (ambiguity): human<->agent rounds above baseline, plus
  // clarifying questions the agent had to ask to proceed (a distinct ambiguity tell —
  // an under-specified task, exactly what an upfront-scoping skill would pre-empt).
  const turnFriction = userTurns !== null
    ? Math.max(0, userTurns - thresholds.userTurnBaseline) * WEIGHTS.perExtraUserTurn
    : 0;
  const backAndForth = turnFriction + clarifyingQuestions * WEIGHTS.perClarifyingQuestion;
  if (turnFriction > 0) reasons.push(`${userTurns} human turns (back-and-forth)`);
  if (clarifyingQuestions > 0) reasons.push(`${clarifyingQuestions} clarifying question${clarifyingQuestions === 1 ? "" : "s"} (ambiguity)`);

  // Axis 2 — rework/struggle: repairs, failures, and tool-error *rate* (intensity,
  // so a small thrashy run ranks up — not only large ones).
  let rework = repairCount * WEIGHTS.perRepair + failureCount * WEIGHTS.perFailure;
  if (repairCount >= thresholds.repairCount) reasons.push(`repaired ${repairCount}x`);
  if (failureCount > 0) reasons.push(`${failureCount} failure/tool-error signal${failureCount === 1 ? "" : "s"}`);
  if (toolCalls >= REWORK_RATE_MIN_CALLS && errorRate >= REWORK_RATE_THRESHOLD) {
    rework += WEIGHTS.reworkRate;
    reasons.push(`${Math.round(errorRate * 100)}% tool-error rate (thrash)`);
  }

  // Axis 3 — volume (size): minor tiebreaker, deliberately not the driver.
  let volume = 0;
  if (toolCalls >= thresholds.toolCallChurn) { volume += WEIGHTS.toolChurn; reasons.push(`${toolCalls} tool calls`); }
  if (tokenTotal !== null && tokenTotal >= thresholds.tokenTotal) { volume += WEIGHTS.highTokens; reasons.push(`${tokenTotal} tokens`); }
  if (latencyMs >= thresholds.latencyMs) { volume += WEIGHTS.highLatency; reasons.push("long wall-clock"); }

  const score = round2(backAndForth + rework + volume);
  const unknownToolHint = findUnknownToolHint(failuresList);
  const dominant = dominantTool(record);
  const keywords = taskKeywords(record);
  return {
    recordId: record.id || null,
    sessionId: record.sessionId || record.metadata?.sessionId || null,
    source: record.source || null,
    runtime: record.runtime || null,
    recordedAt: record.recordedAt || record.generatedAt || null,
    title: record.title || null,
    model: record.model || null,
    score,
    components: { backAndForth: round2(backAndForth), rework: round2(rework), volume: round2(volume) },
    reasons,
    signals: { userTurns, clarifyingQuestions, toolResults, toolErrors, toolCalls, repairCount, failureCount, errorRate, tokenTotal, latencyMs },
    dominantTool: dominant,
    keywords,
    unknownToolHint
  };
}

function detectCandidates(highFriction, { minClusterSize }) {
  // Theme = the salient keyword a task shares with the most other high-friction
  // tasks. Clustering by theme (not by exact keyword+tool) groups semantically
  // similar work — e.g. review / merge-PR / architecture review — that would
  // otherwise scatter across different top keywords and dominant tools.
  const keywordFreq = new Map();
  for (const task of highFriction) {
    for (const keyword of new Set(task.keywords)) {
      keywordFreq.set(keyword, (keywordFreq.get(keyword) || 0) + 1);
    }
  }
  const clusters = new Map();
  for (const task of highFriction) {
    const theme = pickTheme(task.keywords, keywordFreq);
    const key = theme || `__singleton__:${task.recordId}`;
    if (!clusters.has(key)) clusters.set(key, { theme, tasks: [] });
    clusters.get(key).tasks.push(task);
  }
  const candidates = [];
  for (const { theme, tasks } of clusters.values()) {
    const distinctTasks = dedupeTasksBySession(tasks);
    if (!theme || distinctTasks.length < minClusterSize) continue;
    const candidate = buildCandidate(theme, distinctTasks);
    if (candidate) candidates.push(candidate);
  }
  return candidates.sort((a, b) => b.frictionScoreTotal - a.frictionScoreTotal);
}

function dedupeTasksBySession(tasks) {
  const latest = new Map();
  for (const task of tasks) {
    const key = task.sessionId || normalizeSourceIdentity(task.source) || task.recordId;
    if (!key) continue;
    const existing = latest.get(key);
    if (!existing || String(task.recordedAt || "") >= String(existing.recordedAt || "")) {
      latest.set(key, task);
    }
  }
  return [...latest.values()];
}

function normalizeSourceIdentity(value) {
  return String(value || "").trim().replace(/\\/g, "/").toLowerCase();
}

function pickTheme(keywords, keywordFreq) {
  let best = null;
  let bestFreq = -1;
  for (const keyword of keywords) {
    const freq = keywordFreq.get(keyword) || 0;
    if (freq > bestFreq || (freq === bestFreq && (best === null || keyword < best))) {
      best = keyword;
      bestFreq = freq;
    }
  }
  return best;
}

function buildCandidate(theme, tasks) {
  const label = theme || "this recurring work";
  const frictionScoreTotal = round2(tasks.reduce((sum, task) => sum + task.score, 0));
  const turnTasks = tasks.filter((task) => task.signals.userTurns !== null);
  const totalExtraTurns = turnTasks.reduce((sum, task) => sum + Math.max(0, task.signals.userTurns - SKILL_GAP_DEFAULTS.userTurnBaseline), 0);
  const avgExtraTurns = turnTasks.length ? totalExtraTurns / turnTasks.length : 0;
  const totalTokens = tasks.reduce((sum, task) => sum + (task.signals.tokenTotal || 0), 0);
  const explicitFrictionTasks = tasks.filter((task) =>
    task.signals.clarifyingQuestions > 0
      || task.signals.repairCount > 0
      || task.signals.failureCount > 0
  );

  // A missing-tool gap must *recur* across the cluster — one session's stray error
  // should not relabel a whole back-and-forth cluster as a tool gap.
  const unknownHintTasks = tasks.filter((task) => task.unknownToolHint);
  const unknownHint = unknownHintTasks[0]?.unknownToolHint || null;
  const unknownToolRecurs = unknownHintTasks.length >= Math.max(2, Math.ceil(tasks.length / 3));
  const fetchTasks = tasks.filter((task) => task.dominantTool && EXTERNAL_FETCH_TOOL.test(task.dominantTool));
  const externalFetch = fetchTasks.length >= Math.ceil(tasks.length / 2);
  const repTool = mostCommonDominantTool(tasks);

  let kind;
  let tell;
  let candidate;
  let nextAction;
  if (unknownHint && unknownToolRecurs) {
    kind = "tool";
    tell = "unknown-tool-error";
    candidate = `Tool/MCP for "${label}" (an unavailable capability was hit)`;
    nextAction = `Check the MCP registry / available tools for "${label}"; if none exists, propose adding it. Evidence hint: ${unknownHint}`;
  } else if (externalFetch) {
    kind = "mcp";
    tell = "recurring-external-fetch";
    candidate = `Dedicated integration/MCP for "${label}" (repeatedly worked around with ${repTool || "generic fetch tools"})`;
    nextAction = `Check the MCP registry for a "${label}" connector to replace repeated ${repTool || "fetch"} calls; otherwise propose a thin wrapper.`;
  } else if (turnTasks.length && avgExtraTurns >= 1 && explicitFrictionTasks.length >= 2) {
    // Only a genuine back-and-forth signal (real user turns above baseline) implies
    // a missing skill. Volume alone is generic cost the main optimizer covers.
    kind = "skill";
    tell = "high-back-and-forth";
    candidate = `Skill encoding the "${label}" procedure`;
    nextAction = `Draft a skill with the write-a-skill skill that captures the "${label}" procedure so it does not need to be re-derived.`;
  } else {
    return null;
  }

  return {
    candidate,
    kind,
    tell,
    theme,
    sessions: tasks.length,
    recordIds: tasks.map((task) => task.recordId).filter(Boolean).slice(0, 10),
    frictionScoreTotal,
    frictionScoreAvg: round2(frictionScoreTotal / tasks.length),
    expectedDelta: expectedDelta({ totalExtraTurns, totalTokens, kind }),
    nextAction,
    evidence: tasks.slice(0, 3).map((task) => ({
      recordId: task.recordId,
      runtime: task.runtime,
      title: task.title,
      score: task.score,
      reasons: task.reasons
    }))
  };
}

function mostCommonDominantTool(tasks) {
  const counts = new Map();
  for (const task of tasks) {
    if (task.dominantTool) counts.set(task.dominantTool, (counts.get(task.dominantTool) || 0) + 1);
  }
  let best = null;
  let bestCount = 0;
  for (const [name, count] of counts) {
    if (count > bestCount) {
      best = name;
      bestCount = count;
    }
  }
  return best;
}

function expectedDelta({ totalExtraTurns, totalTokens, kind }) {
  // The reducible signal is the back-and-forth ROUNDS (a skill trims friction +
  // re-derivation, not every token). Round count is an UPPER bound. The token figure
  // describes the SIZE of the affected work as context — it is NOT claimed as a
  // guaranteed token saving (a session's full token count is mostly real work).
  const where = `the clustered ${kind === "skill" ? "sessions" : "tasks"}`;
  const saves = totalExtraTurns > 0 ? `up to ~${totalExtraTurns} back-and-forth rounds` : "re-derivation next time";
  const context = totalTokens > 0 ? ` (${where} totaled ${formatTokens(totalTokens)})` : ` across ${where}`;
  return `Could cut ${saves}${context}.`;
}

function formatTokens(tokens) {
  return tokens >= 1000000 ? `~${(tokens / 1000000).toFixed(1)}M tokens` : `~${Math.round(tokens / 1000)}k tokens`;
}

function findUnknownToolHint(failures) {
  for (const failure of failures) {
    const text = typeof failure === "string" ? failure : JSON.stringify(failure || "");
    if (UNKNOWN_TOOL_PATTERN.test(text)) {
      return text.slice(0, 200);
    }
  }
  return null;
}

function dominantTool(record) {
  const counts = new Map();
  const timeline = record.trace?.toolTimeline;
  if (Array.isArray(timeline)) {
    for (const step of timeline) {
      const name = typeof step?.tool === "string" ? step.tool : null;
      if (name) counts.set(name, (counts.get(name) || 0) + 1);
    }
  }
  if (!counts.size && Array.isArray(record.toolSources)) {
    for (const source of record.toolSources) {
      const name = typeof source?.name === "string" ? source.name : (typeof source === "string" ? source : null);
      if (name) counts.set(name, (counts.get(name) || 0) + 1);
    }
  }
  let best = null;
  let bestCount = 0;
  for (const [name, count] of counts) {
    if (count > bestCount) {
      best = name;
      bestCount = count;
    }
  }
  return best;
}

function taskKeywords(record) {
  const text = [record.title, record.prompt]
    .map(cleanKeywordSource)
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  const words = text.match(/[a-z][a-z0-9-]{2,}/g) || [];
  const counts = new Map();
  for (const word of words) {
    if (STOPWORDS.has(word)) continue;
    counts.set(word, (counts.get(word) || 0) + 1);
  }
  // Keep a wider set (not just top 3) so a shared theme word like "review" survives
  // even when it is not the single most frequent word within one title.
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 8)
    .map(([word]) => word);
}

function cleanKeywordSource(value) {
  const source = String(value || "");
  if (CODEX_REQUEST_ASSESSMENT.test(source)) return "";
  const cleaned = source
    .replace(RECOMMENDED_PLUGINS_BLOCK, " ")
    .replace(/\[\$([a-z0-9_-]+)\]\([^)]+\)/gi, "$1")
    // A pasted link contributes no theme, only its own debris ("https", the
    // host, the slug). Windows paths were already stripped below for the same
    // reason; URLs are the other half of that noise.
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/\b[a-z]:[\\/][^\s)]+/gi, " ");
  return /^\s*<recommended_plugins>/i.test(cleaned) ? "" : cleaned;
}

function tokenTotalOf(metrics) {
  const usage = metrics.tokenUsage;
  if (!usage || typeof usage !== "object") {
    return numberOr(metrics.tokenTotal, null);
  }
  const direct = numberOr(usage.total ?? usage.totalTokens ?? usage.total_tokens, null);
  if (direct !== null) return direct;
  const input = numberOr(usage.input ?? usage.inputTokens ?? usage.prompt_tokens, null);
  const output = numberOr(usage.output ?? usage.outputTokens ?? usage.completion_tokens, null);
  return input !== null || output !== null ? (input || 0) + (output || 0) : null;
}

function recordedMs(record) {
  const raw = record?.recordedAt || record?.generatedAt;
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function parseNow(value) {
  if (!value) return Date.now();
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function bounded(value, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return min;
  return Math.min(max, Math.max(min, number));
}

function numberOr(value, fallback = 0) {
  if (value === undefined || value === null || value === "") return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function round2(value) {
  return Math.round(Number(value) * 100) / 100;
}

function countBy(items, getter) {
  return items.reduce((counts, item) => {
    const key = getter(item);
    counts[key] = (counts[key] || 0) + 1;
    return counts;
  }, {});
}
