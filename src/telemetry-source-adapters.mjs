import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { exists, slug, toPosix } from "./core.mjs";
import { readJsonl } from "./evidence-ledger.mjs";
import { normalizeTelemetryRecord } from "./telemetry-records.mjs";

const CODEX_JSONL_TELEMETRY_SCHEMA_VERSION = 3;
const CODEX_JSONL_PARSER_REVISION = 4;
const CLAUDE_JSONL_TELEMETRY_SCHEMA_VERSION = 1;
const ANTIGRAVITY_JSONL_TELEMETRY_SCHEMA_VERSION = 1;
const CODEX_JSONL_STREAM_CHUNK_BYTES = 1024 * 1024;
export const CODEX_EXPECTED_UNKNOWN_TOOL_FIXTURE_MARKER = "[shared-brain-test-fixture:expected-unknown-tool]";

export function isCodexExpectedTestFixtureOutput(text) {
  const value = String(text || "");
  return value.includes(CODEX_EXPECTED_UNKNOWN_TOOL_FIXTURE_MARKER)
    && /Unknown tool:\s*nope\b/i.test(value);
}

export function isGenericCodexSessionTheme(value) {
  const theme = safeTheme(value || "codex-session");
  return /^(?:codex-session|codex-jsonl-run|codex-run|session|run|proceed|continue)$/.test(theme);
}

export function collectTelemetrySourceRecords(args = {}) {
  const records = [];
  const errors = [];
  collectLegacyRecords(args, records, errors);
  collectCodexRecords(args, records, errors);
  collectClaudeRecords(args, records, errors);
  collectAntigravityRecords(args, records, errors);
  return { records, errors };
}

function collectLegacyRecords(args, records, errors) {
  const legacyPromptSizePayload = isPromptSizePayload(args.legacyPromptSize)
    ? args.legacyPromptSize
    : (args.legacyPromptSizeJson || args.legacyPromptSizePayload);
  const legacyToolSurfaceText = args.legacyToolSurfaceText || args.legacyToolsListText;
  const hasProvidedInsights = Boolean(args.legacyInsightsText);
  const hasProvidedPromptSize = Boolean(legacyPromptSizePayload);
  const hasProvidedToolSurface = Boolean(legacyToolSurfaceText);
  if (!hasProvidedInsights && !hasProvidedPromptSize && !hasProvidedToolSurface) {
    if (args.legacy === true) {
      errors.push({
        runtime: "legacy",
        source: "retired-runtime",
        message: "No legacy telemetry payloads were supplied."
      });
    }
    return;
  }

  if (hasProvidedInsights) {
    try {
      records.push(recordLegacyInsights(args.legacyInsightsText, {
        days: args.days,
        source: "provided-text"
      }));
    } catch (error) {
      errors.push({ runtime: "legacy", source: "provided-text", message: error.message });
    }
  }

  if (hasProvidedPromptSize) {
    try {
      records.push(recordLegacyPromptSize(legacyPromptSizePayload, { source: "provided-json" }));
    } catch (error) {
      errors.push({ runtime: "legacy", source: "provided-json", message: error.message });
    }
  }

  if (hasProvidedToolSurface) {
    try {
      records.push(recordLegacyToolSurface(legacyToolSurfaceText, { source: "provided-text", platform: args.platform || "cli" }));
    } catch (error) {
      errors.push({ runtime: "legacy", source: "provided-text", message: error.message });
    }
  }
}

function collectCodexRecords(args, records, errors) {
  const codexPaths = normalizeArray(args.codexJsonlPath || args.codexJsonlPaths || args.codexEventPath || args.codexEventPaths);
  for (const codexPath of codexPaths) {
    try {
      records.push(recordCodexJsonl(codexPath));
    } catch (error) {
      errors.push({ runtime: "codex", source: toPosix(String(codexPath)), message: error.message });
    }
  }
  if (Array.isArray(args.codexEvents) && args.codexEvents.length) {
    try {
      records.push(recordCodexEvents(args.codexEvents, { source: "provided-events" }));
    } catch (error) {
      errors.push({ runtime: "codex", source: "provided-events", message: error.message });
    }
  }
}

function collectClaudeRecords(args, records, errors) {
  const claudePaths = normalizeArray(args.claudeJsonlPath || args.claudeJsonlPaths || args.claudeEventPath || args.claudeEventPaths);
  for (const claudePath of claudePaths) {
    try {
      records.push(recordClaudeJsonl(claudePath));
    } catch (error) {
      errors.push({ runtime: "claude", source: toPosix(String(claudePath)), message: error.message });
    }
  }
  if (Array.isArray(args.claudeEvents) && args.claudeEvents.length) {
    try {
      records.push(recordClaudeEvents(args.claudeEvents, { source: "provided-events" }));
    } catch (error) {
      errors.push({ runtime: "claude", source: "provided-events", message: error.message });
    }
  }
}

function collectAntigravityRecords(args, records, errors) {
  const agyPaths = normalizeArray(args.antigravityJsonlPath || args.antigravityJsonlPaths || args.agyJsonlPath || args.agyJsonlPaths);
  for (const agyPath of agyPaths) {
    try {
      records.push(recordAntigravityJsonl(agyPath));
    } catch (error) {
      errors.push({ runtime: "antigravity", source: toPosix(String(agyPath)), message: error.message });
    }
  }
  if (Array.isArray(args.antigravityEvents) && args.antigravityEvents.length) {
    try {
      records.push(recordAntigravityEvents(args.antigravityEvents, { source: "provided-events" }));
    } catch (error) {
      errors.push({ runtime: "antigravity", source: "provided-events", message: error.message });
    }
  }
}

function sanitizeTelemetryTitle(raw) {
  const cleaned = String(raw || "")
    .replace(/\r?\n/g, " ")
    .replace(/^#+\s*/, "")
    .replace(/[*`]+/g, "")
    .replace(
      /\b(?:sk-[a-zA-Z0-9_-]{16,}|ghp_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|sbp_[a-zA-Z0-9_-]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?|Bearer\s+[A-Za-z0-9._-]{16,})\b/gi,
      "[REDACTED]"
    )
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  return cleaned.length > 120 ? `${cleaned.slice(0, 117)}...` : cleaned;
}

export function recordAntigravityJsonl(target) {
  const resolved = path.resolve(String(target));
  if (!exists(resolved)) {
    throw new Error(`Antigravity transcript JSONL file not found: ${target}`);
  }
  const posixSource = toPosix(resolved);
  const brainMatch = posixSource.match(/\/brain\/([0-9a-f-]{8,})\//i);
  const events = readJsonl(resolved);
  return recordAntigravityEvents(events, {
    source: posixSource,
    sessionId: brainMatch ? brainMatch[1] : null,
    sourceMtimeMs: fs.statSync(resolved).mtimeMs
  });
}

export function recordAntigravityEvents(events, options = {}) {
  const parsed = parseAntigravityEvents(events, options);
  const hasSource = Boolean(options.source) && options.source !== "provided-events";
  const idBasis = hasSource
    ? { schemaVersion: ANTIGRAVITY_JSONL_TELEMETRY_SCHEMA_VERSION, source: options.source, sourceMtimeMs: options.sourceMtimeMs || null, eventCount: events.length }
    : { schemaVersion: ANTIGRAVITY_JSONL_TELEMETRY_SCHEMA_VERSION, events };
  return normalizeTelemetryRecord({
    id: `telemetry:antigravity-jsonl:${contentHash(JSON.stringify(idBasis)).slice(0, 16)}`,
    runtime: "antigravity",
    source: options.source || "antigravity session",
    granularity: "session",
    title: parsed.title || "Antigravity session",
    model: parsed.model,
    platform: "ide",
    sessionId: parsed.sessionId,
    metrics: {
      tokenUsage: parsed.tokenUsage,
      cost: null,
      latencyMs: parsed.latencyMs,
      messages: parsed.assistantResponses,
      toolCalls: parsed.toolCalls,
      cache: parsed.cache,
      cachedTokens: parsed.cache.cachedTokens,
      conversation: parsed.conversation,
      verification: parsed.verification
    },
    trace: parsed.trace,
    verification: parsed.verification,
    passed: null,
    failures: parsed.failures,
    metadata: {
      eventCount: events.length,
      eventTypes: parsed.eventTypes,
      isSubagent: parsed.isSubagent,
      cwd: parsed.cwd || options.cwd || null,
      taskOutcome: "unknown",
      toolFailureCount: parsed.failures.length,
      rawKind: "antigravity-jsonl",
      telemetrySchemaVersion: ANTIGRAVITY_JSONL_TELEMETRY_SCHEMA_VERSION,
      latencyKind: "session-wall-clock"
    }
  });
}

export function parseAntigravityEvents(events, options = {}) {
  const tokenUsage = { input: 0, output: 0, total: 0 };
  let tokenSeen = false;
  const cache = { cachedTokens: 0, cacheHitRate: null };
  const conversation = { userTurns: 0, assistantResponses: 0, toolCalls: 0, toolResults: 0, toolErrors: 0, clarifyingQuestions: 0 };
  const failures = [];
  const eventTypes = {};
  const traceSteps = [];
  const toolTimeline = [];
  const verification = { screenshots: 0, browserChecks: 0, testCommands: 0, consoleChecks: 0, evals: 0 };
  let model = null;
  let sessionId = options.sessionId || null;
  let title = null;
  let isSubagent = false;
  let firstTimestamp = null;
  let lastTimestamp = null;

  for (let idx = 0; idx < events.length; idx += 1) {
    const event = events[idx];
    const type = String(event?.type || "unknown");
    eventTypes[type] = (eventTypes[type] || 0) + 1;
    const timestamp = eventTimestamp(event);
    if (timestamp) {
      firstTimestamp = firstTimestamp ? Math.min(firstTimestamp, timestamp) : timestamp;
      lastTimestamp = lastTimestamp ? Math.max(lastTimestamp, timestamp) : timestamp;
    }
    const contentText = typeof event?.content === "string" ? event.content : "";
    if (idx === 0 && event?.source === "SYSTEM" && /\[Message\][\s\S]*?sender=/i.test(contentText) && !/<USER_REQUEST>/i.test(contentText)) {
      isSubagent = true;
    }
    if (!title && contentText) {
      const reqMatch = contentText.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
      if (reqMatch) {
        const firstLine = reqMatch[1].split(/\r?\n/).map((l) => l.trim()).find(Boolean);
        title = sanitizeTelemetryTitle(firstLine);
      } else if (idx === 0) {
        const msgMatch = contentText.match(/\[Message\][\s\S]*?content=([\s\S]+)/i);
        if (msgMatch) {
          const firstLine = msgMatch[1].split(/\r?\n/).map((l) => l.trim()).find(Boolean);
          title = sanitizeTelemetryTitle(firstLine);
        }
      }
    }
    if (type === "USER_INPUT" && event?.source === "USER_EXPLICIT") {
      conversation.userTurns += 1;
    } else if (type === "PLANNER_RESPONSE" || event?.source === "MODEL") {
      if (typeof event?.model === "string" && event.model.trim()) {
        model ||= event.model.trim();
      }
      if (Number.isFinite(Number(event?.input_tokens)) || Number.isFinite(Number(event?.output_tokens))) {
        tokenSeen = true;
        conversation.assistantResponses += 1;
        tokenUsage.input += numberOr(event.input_tokens);
        tokenUsage.output += numberOr(event.output_tokens);
        cache.cachedTokens += numberOr(event.cache_read_tokens);
      }
      const calls = Array.isArray(event?.tool_calls) ? event.tool_calls : [];
      for (const tc of calls) {
        const tName = typeof tc?.name === "string" ? tc.name : null;
        conversation.toolCalls += 1;
        toolTimeline.push({
          timestamp: timestamp ? new Date(timestamp).toISOString() : null,
          type: "tool_call",
          tool: tName,
          status: null,
          durationMs: null
        });
        const argsStr = JSON.stringify(tc?.args || tc?.arguments || {}).toLowerCase();
        if (/screenshot/.test(tName || "") || /screenshot/.test(argsStr)) verification.screenshots += 1;
        if (/browser|playwright|localhost/.test(tName || "") || /playwright|localhost/.test(argsStr)) verification.browserChecks += 1;
        if (/console/.test(argsStr)) verification.consoleChecks += 1;
        if (/\beval\b|\bbenchmark\b|golden/.test(argsStr)) verification.evals += 1;
        if (/\bnpm(\.cmd)?\s+(run\s+)?test\b|\bnode\s+--test\b|\bpytest\b|\bvitest\b|playwright test/.test(argsStr)) {
          verification.testCommands += 1;
        }
        if (tName === "ask_question") conversation.clarifyingQuestions += 1;
      }
      if (calls.length === 0 && contentText && isClarifyingQuestion(contentText)) {
        conversation.clarifyingQuestions += 1;
      }
    }
    if (String(event?.status || "").toUpperCase() === "ERROR") {
      conversation.toolErrors += 1;
      failures.push(`Step ${event?.step_index ?? idx} (${type}) reported status ERROR`);
    }
    if (traceSteps.length < 500) {
      const firstTc = Array.isArray(event?.tool_calls) && event.tool_calls[0]?.name ? event.tool_calls[0].name : null;
      traceSteps.push({
        timestamp: timestamp ? new Date(timestamp).toISOString() : null,
        type,
        tool: firstTc,
        status: typeof event?.status === "string" ? event.status.toLowerCase() : null
      });
    }
  }

  if (tokenSeen) {
    tokenUsage.total = tokenUsage.input + tokenUsage.output;
  } else {
    tokenUsage.input = null;
    tokenUsage.output = null;
    tokenUsage.total = null;
  }
  if (cache.cachedTokens && (tokenUsage.input || tokenUsage.input === 0)) {
    const denominator = cache.cachedTokens + (tokenUsage.input || 0);
    if (denominator > 0) {
      cache.cacheHitRate = round2(cache.cachedTokens / denominator);
    }
  }
  return {
    tokenUsage,
    cache,
    conversation,
    assistantResponses: conversation.assistantResponses,
    toolCalls: conversation.toolCalls,
    model,
    sessionId,
    title,
    isSubagent,
    failures,
    eventTypes,
    verification,
    latencyMs: firstTimestamp && lastTimestamp && lastTimestamp > firstTimestamp ? lastTimestamp - firstTimestamp : null,
    trace: {
      startedAt: firstTimestamp ? new Date(firstTimestamp).toISOString() : null,
      endedAt: lastTimestamp ? new Date(lastTimestamp).toISOString() : null,
      steps: traceSteps,
      toolTimeline,
      cache,
      verification
    }
  };
}

export function recordLegacyInsights(text, options = {}) {
  const parsed = parseLegacyInsights(text);
  const periodSlug = slug([parsed.period?.start, parsed.period?.end, options.days || parsed.period?.label || "period"].filter(Boolean).join("-"));
  return normalizeTelemetryRecord({
    id: `telemetry:legacy-insights:${periodSlug}:${contentHash(text).slice(0, 12)}`,
    runtime: "legacy",
    source: options.source || "legacy insights",
    granularity: "aggregate",
    title: `Legacy insights (${parsed.period?.label || `${options.days || 7} days`})`,
    model: parsed.models[0]?.model || null,
    platform: parsed.platforms[0]?.platform || "cli",
    period: {
      days: Number(options.days || 0) || null,
      ...parsed.period
    },
    metrics: {
      sessions: parsed.overview.sessions,
      messages: parsed.overview.messages,
      toolCalls: parsed.overview.toolCalls,
      userMessages: parsed.overview.userMessages,
      tokenUsage: {
        input: parsed.overview.inputTokens,
        output: parsed.overview.outputTokens,
        total: parsed.overview.totalTokens
      },
      activeMinutes: parsed.overview.activeMinutes
    },
    toolSources: parsed.topTools.map((tool) => ({ name: tool.name, calls: tool.calls, percent: tool.percent })),
    passed: true,
    failures: [],
    metadata: {
      models: parsed.models,
      platforms: parsed.platforms,
      rawKind: "legacy-insights"
    }
  });
}

export function recordLegacyPromptSize(payload, options = {}) {
  const data = typeof payload === "string" ? JSON.parse(payload) : payload;
  const footprint = {
    systemPromptBytes: Number(data.system_prompt?.bytes || 0),
    systemPromptChars: Number(data.system_prompt?.chars || 0),
    skillsIndexBytes: Number(data.skills_index?.bytes || 0),
    skillsIndexChars: Number(data.skills_index?.chars || 0),
    memoryBytes: Number(data.memory?.bytes || 0),
    userMemoryBytes: Number(data.user_memory?.bytes || 0),
    toolSchemaBytes: Number(data.tools?.json_bytes || 0),
    toolCount: Number(data.tools?.count || 0)
  };
  footprint.totalBytes = footprint.systemPromptBytes + footprint.toolSchemaBytes;
  return normalizeTelemetryRecord({
    id: `telemetry:legacy-prompt-size:${slug(data.platform || "cli")}:${contentHash(JSON.stringify(data)).slice(0, 12)}`,
    runtime: "legacy",
    source: options.source || "legacy prompt-size",
    granularity: "prompt-footprint",
    title: `Legacy prompt footprint (${data.platform || "cli"})`,
    model: data.model || null,
    platform: data.platform || "cli",
    metrics: {
      promptFootprint: footprint
    },
    passed: true,
    failures: [],
    metadata: {
      sections: data.sections || [],
      rawKind: "legacy-prompt-size"
    }
  });
}

export function recordLegacyToolSurface(text, options = {}) {
  const parsed = parseLegacyToolSurface(text);
  const platform = options.platform || parsed.platform || "cli";
  return normalizeTelemetryRecord({
    id: `telemetry:legacy-tool-surface:${slug(platform)}:${contentHash(text).slice(0, 12)}`,
    runtime: "legacy",
    source: options.source || "legacy tools list",
    granularity: "tool-surface",
    title: `Legacy tool surface (${platform})`,
    platform,
    metrics: {
      toolSurface: {
        enabledToolsets: parsed.builtIn.filter((tool) => tool.enabled).length,
        disabledToolsets: parsed.builtIn.filter((tool) => !tool.enabled).length,
        enabledMcpServers: parsed.mcpServers.filter((server) => server.enabled).length,
        totalMcpServers: parsed.mcpServers.length
      }
    },
    passed: true,
    failures: [],
    toolSources: [
      ...parsed.builtIn.filter((tool) => tool.enabled).map((tool) => ({
        name: tool.name,
        kind: "builtin-toolset",
        status: "enabled",
        label: tool.label,
        category: classifyToolset(tool.name)
      })),
      ...parsed.mcpServers.filter((server) => server.enabled).map((server) => ({
        name: server.name,
        kind: "mcp-server",
        status: "enabled",
        label: server.status,
        category: classifyMcpServer(server.name)
      }))
    ],
    metadata: {
      rawKind: "legacy-tool-surface",
      builtIn: parsed.builtIn,
      mcpServers: parsed.mcpServers,
      disableCandidates: recommendDisableCandidates(parsed)
    }
  });
}

export function recordCodexJsonl(target) {
  const resolved = path.resolve(String(target));
  if (!exists(resolved)) {
    throw new Error(`Codex JSONL file not found: ${target}`);
  }
  const stat = fs.statSync(resolved);
  const streamState = createCodexJsonlStreamState();
  const parsed = parseCodexEvents(iterCodexJsonlEvents(resolved, streamState));
  const contentDigest = finishCodexJsonlStreamState(streamState);
  return buildCodexTelemetryRecord(parsed, {
    source: toPosix(resolved),
    sourceMtimeMs: stat.mtimeMs,
    sourceBytes: stat.size,
    eventCount: streamState.eventCount,
    idBasis: {
      schemaVersion: CODEX_JSONL_TELEMETRY_SCHEMA_VERSION,
      parserRevision: CODEX_JSONL_PARSER_REVISION,
      source: toPosix(resolved),
      sourceMtimeMs: stat.mtimeMs,
      sourceBytes: stat.size,
      eventCount: streamState.eventCount,
      contentDigest
    }
  });
}

export function recordCodexEvents(events, options = {}) {
  const parsed = parseCodexEvents(events);
  return buildCodexTelemetryRecord(parsed, {
    ...options,
    eventCount: events.length,
    idBasis: {
      schemaVersion: CODEX_JSONL_TELEMETRY_SCHEMA_VERSION,
      parserRevision: CODEX_JSONL_PARSER_REVISION,
      source: options.source || "provided-events",
      sourceMtimeMs: options.sourceMtimeMs || null,
      events
    }
  });
}

function createCodexJsonlStreamState() {
  return {
    eventCount: 0,
    hash: 0x811c9dc5
  };
}

function finishCodexJsonlStreamState(state) {
  return state.hash.toString(16).padStart(8, "0");
}

function* iterCodexJsonlEvents(target, state) {
  const fd = fs.openSync(target, "r");
  const decoder = new StringDecoder("utf8");
  const buffer = Buffer.alloc(CODEX_JSONL_STREAM_CHUNK_BYTES);
  let carry = "";
  let lineNumber = 0;
  try {
    while (true) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      carry += decoder.write(buffer.subarray(0, bytesRead));
      let newlineIndex = carry.indexOf("\n");
      while (newlineIndex !== -1) {
        const rawLine = carry.slice(0, newlineIndex);
        carry = carry.slice(newlineIndex + 1);
        lineNumber += 1;
        const event = parseCodexJsonlLine(rawLine, lineNumber, target, state);
        if (event) yield event;
        newlineIndex = carry.indexOf("\n");
      }
    }
    carry += decoder.end();
    if (carry) {
      lineNumber += 1;
      const event = parseCodexJsonlLine(carry, lineNumber, target, state);
      if (event) yield event;
    }
  } finally {
    fs.closeSync(fd);
  }
}

function parseCodexJsonlLine(rawLine, lineNumber, target, state) {
  const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
  if (!line.trim()) return null;
  state.hash = updateContentHash(state.hash, line);
  state.eventCount += 1;
  try {
    return JSON.parse(line);
  } catch (error) {
    throw new Error(`Invalid Codex JSONL at ${toPosix(target)}:${lineNumber}: ${error.message}`);
  }
}

function buildCodexTelemetryRecord(parsed, options = {}) {
  return normalizeTelemetryRecord({
    id: `telemetry:codex-jsonl:${contentHash(JSON.stringify(options.idBasis || {})).slice(0, 16)}`,
    runtime: "codex",
    source: options.source || "codex exec --json",
    granularity: "session",
    title: parsed.title || "Codex JSONL run",
    model: parsed.model,
    platform: "cli",
    sessionId: parsed.sessionId,
    metrics: {
      tokenUsage: parsed.tokenUsage,
      cost: parsed.costUsd !== null ? { usd: parsed.costUsd } : null,
      latencyMs: parsed.latencyMs,
      messages: parsed.messages,
      toolCalls: parsed.toolCalls,
      conversation: parsed.conversation,
      cache: parsed.cache,
      cachedTokens: parsed.cache.cachedTokens,
      verification: parsed.verification
    },
    trace: parsed.trace,
    verification: parsed.verification,
    passed: null,
    failures: parsed.failures,
    repairCount: parsed.repairCount,
    metadata: {
      eventCount: options.eventCount ?? parsed.eventCount ?? null,
      eventTypes: parsed.eventTypes,
      telemetrySchemaVersion: CODEX_JSONL_TELEMETRY_SCHEMA_VERSION,
      taskOutcome: "unknown",
      toolFailureCount: parsed.failures.length,
      sessionReview: parsed.sessionReview,
      rawKind: "codex-jsonl",
      sessionKind: parsed.sessionKind,
      cwd: parsed.cwd,
      latencyKind: "session-wall-clock",
      sourceBytes: options.sourceBytes ?? null
    }
  });
}

export function recordClaudeJsonl(target) {
  const resolved = path.resolve(String(target));
  if (!exists(resolved)) {
    throw new Error(`Claude transcript JSONL file not found: ${target}`);
  }
  const events = readJsonl(resolved);
  return recordClaudeEvents(events, {
    source: toPosix(resolved),
    sourceMtimeMs: fs.statSync(resolved).mtimeMs
  });
}

export function recordClaudeEvents(events, options = {}) {
  const parsed = parseClaudeEvents(events);
  const hasSource = Boolean(options.source) && options.source !== "provided-events";
  const idBasis = hasSource
    ? { schemaVersion: CLAUDE_JSONL_TELEMETRY_SCHEMA_VERSION, source: options.source, sourceMtimeMs: options.sourceMtimeMs || null, eventCount: events.length }
    : { schemaVersion: CLAUDE_JSONL_TELEMETRY_SCHEMA_VERSION, events };
  return normalizeTelemetryRecord({
    id: `telemetry:claude-jsonl:${contentHash(JSON.stringify(idBasis)).slice(0, 16)}`,
    runtime: "claude",
    source: options.source || "claude-code session",
    granularity: "session",
    title: parsed.title || "Claude Code session",
    model: parsed.model,
    platform: "cli",
    sessionId: parsed.sessionId,
    metrics: {
      tokenUsage: parsed.tokenUsage,
      cost: null,
      latencyMs: parsed.latencyMs,
      messages: parsed.assistantResponses,
      toolCalls: parsed.toolCalls,
      cache: parsed.cache,
      cachedTokens: parsed.cache.cachedTokens,
      cacheCreationTokens: parsed.cache.cacheCreationTokens,
      conversation: parsed.conversation,
      verification: parsed.verification
    },
    trace: parsed.trace,
    verification: parsed.verification,
    passed: null,
    failures: parsed.failures,
    metadata: {
      eventCount: events.length,
      eventTypes: parsed.eventTypes,
      cwd: parsed.cwd,
      gitBranch: parsed.gitBranch,
      version: parsed.version,
      taskOutcome: "unknown",
      toolFailureCount: parsed.failures.length,
      rawKind: "claude-jsonl",
      telemetrySchemaVersion: CLAUDE_JSONL_TELEMETRY_SCHEMA_VERSION,
      latencyKind: "session-wall-clock"
    }
  });
}

// Claude Code transcripts split one assistant turn into several JSONL lines
// (thinking / text / tool_use), every line repeating the same message.id and the
// same usage snapshot. Token usage must therefore be counted once per message.id,
// not summed across lines. User lines are either real human prompts or tool_result
// echoes; only the former count as back-and-forth turns.
export function parseClaudeEvents(events) {
  const tokenUsage = { input: 0, output: 0, total: 0 };
  let tokenSeen = false;
  const cache = { cachedTokens: 0, cacheCreationTokens: 0, cacheHitRate: null };
  const conversation = { userTurns: 0, assistantResponses: 0, toolCalls: 0, toolResults: 0, toolErrors: 0, clarifyingQuestions: 0 };
  const seenResponseIds = new Set();
  const assistantTurns = new Map();
  const failures = [];
  const eventTypes = {};
  const traceSteps = [];
  const toolTimeline = [];
  const verification = { screenshots: 0, browserChecks: 0, testCommands: 0, consoleChecks: 0, evals: 0 };
  let model = null;
  let sessionId = null;
  let cwd = null;
  let gitBranch = null;
  let version = null;
  let title = null;
  let firstTimestamp = null;
  let lastTimestamp = null;

  for (const event of events) {
    const type = String(event?.type || "unknown");
    eventTypes[type] = (eventTypes[type] || 0) + 1;
    const timestamp = eventTimestamp(event);
    if (timestamp) {
      firstTimestamp = firstTimestamp ? Math.min(firstTimestamp, timestamp) : timestamp;
      lastTimestamp = lastTimestamp ? Math.max(lastTimestamp, timestamp) : timestamp;
    }
    sessionId ||= typeof event?.sessionId === "string" ? event.sessionId : null;
    cwd ||= typeof event?.cwd === "string" ? event.cwd : null;
    gitBranch ||= typeof event?.gitBranch === "string" ? event.gitBranch : null;
    version ||= typeof event?.version === "string" ? event.version : null;
    if (type === "ai-title" && typeof event?.aiTitle === "string") title ||= event.aiTitle;
    if (type === "summary" && typeof event?.summary === "string") title ||= event.summary;

    const message = event?.message;
    if (type === "assistant" && message && typeof message === "object") {
      model ||= typeof message.model === "string" ? message.model : null;
      const responseId = message.id || event?.requestId || null;
      const usage = message.usage;
      if (responseId && !seenResponseIds.has(responseId)) {
        seenResponseIds.add(responseId);
        conversation.assistantResponses += 1;
        if (usage && typeof usage === "object") {
          tokenSeen = true;
          tokenUsage.input += numberOr(usage.input_tokens);
          tokenUsage.output += numberOr(usage.output_tokens);
          cache.cachedTokens += numberOr(usage.cache_read_input_tokens);
          cache.cacheCreationTokens += numberOr(usage.cache_creation_input_tokens);
        }
      }
      const turn = responseId ? (assistantTurns.get(responseId) || { hasToolUse: false, text: "" }) : null;
      for (const block of claudeContentBlocks(message.content)) {
        if (block?.type === "tool_use") {
          if (turn) turn.hasToolUse = true;
          conversation.toolCalls += 1;
          toolTimeline.push({
            timestamp: timestamp ? new Date(timestamp).toISOString() : null,
            type: "tool_use",
            tool: typeof block.name === "string" ? block.name : null,
            status: null,
            durationMs: null
          });
          accumulateClaudeVerification(verification, block);
        } else if (turn && block?.type === "text" && typeof block.text === "string") {
          turn.text += ` ${block.text}`;
        }
      }
      if (turn) assistantTurns.set(responseId, turn);
    } else if (type === "user" && message && typeof message === "object") {
      const blocks = claudeContentBlocks(message.content);
      const toolResultBlocks = blocks.filter((block) => block?.type === "tool_result");
      const isToolResult = toolResultBlocks.length > 0 || event?.toolUseResult !== undefined;
      if (isToolResult) {
        const counted = toolResultBlocks.length || 1;
        conversation.toolResults += counted;
        for (const block of toolResultBlocks) {
          if (block?.is_error) {
            conversation.toolErrors += 1;
            failures.push(claudeToolErrorMessage(block));
          }
        }
      } else if (!event?.isMeta && !event?.isSidechain) {
        conversation.userTurns += 1;
      }
    }

    if (traceSteps.length < 500) {
      traceSteps.push({
        timestamp: timestamp ? new Date(timestamp).toISOString() : null,
        type,
        tool: type === "assistant" ? firstToolName(message) : null,
        status: event?.isMeta ? "meta" : null
      });
    }
  }

  // An assistant turn that yields to the user with a question and no tool call is an
  // ambiguity signal distinct from raw user turns: the agent could not proceed
  // without disambiguation. This is the "clarifying-questions" friction signal.
  for (const turn of assistantTurns.values()) {
    if (!turn.hasToolUse && isClarifyingQuestion(turn.text)) conversation.clarifyingQuestions += 1;
  }

  if (tokenSeen) {
    tokenUsage.total = tokenUsage.input + tokenUsage.output;
  } else {
    tokenUsage.input = null;
    tokenUsage.output = null;
    tokenUsage.total = null;
  }
  if (cache.cachedTokens && (tokenUsage.input || tokenUsage.input === 0)) {
    // Claude's message.usage.input_tokens is the NON-cached fresh input; cache_read_input_tokens
    // is reported separately. Real hit rate = cached / (cached + fresh input), bounded to [0,1].
    const denominator = cache.cachedTokens + (tokenUsage.input || 0);
    if (denominator > 0) {
      cache.cacheHitRate = round2(cache.cachedTokens / denominator);
    }
  }
  return {
    tokenUsage,
    cache,
    conversation,
    assistantResponses: conversation.assistantResponses,
    toolCalls: conversation.toolCalls,
    model,
    sessionId,
    cwd,
    gitBranch,
    version,
    title,
    failures,
    eventTypes,
    verification,
    latencyMs: firstTimestamp && lastTimestamp && lastTimestamp > firstTimestamp ? lastTimestamp - firstTimestamp : null,
    trace: {
      startedAt: firstTimestamp ? new Date(firstTimestamp).toISOString() : null,
      endedAt: lastTimestamp ? new Date(lastTimestamp).toISOString() : null,
      steps: traceSteps,
      toolTimeline,
      cache,
      verification
    }
  };
}

// A clarifying question is a decision/2nd-person cue followed by a "?". Checking the
// tail of the turn keeps mid-message rhetorical questions ("Should we worry? No.") out.
const CLARIFYING_QUESTION_PATTERN = /\b(which|should i|do you|would you|could you|can you|want me to|do you want|shall i|which one|or should|prefer|clarify|confirm|let me know|a or b)\b[^?]{0,200}\?/i;

function isClarifyingQuestion(text) {
  if (!text) return false;
  const tail = text.length > 400 ? text.slice(-400) : text;
  return tail.includes("?") && CLARIFYING_QUESTION_PATTERN.test(tail);
}

function claudeContentBlocks(content) {
  if (Array.isArray(content)) {
    return content.filter((block) => block && typeof block === "object");
  }
  return [];
}

function firstToolName(message) {
  if (!message || typeof message !== "object") return null;
  for (const block of claudeContentBlocks(message.content)) {
    if (block?.type === "tool_use" && typeof block.name === "string") return block.name;
  }
  return null;
}

function claudeToolErrorMessage(block) {
  if (typeof block?.content === "string") return block.content.slice(0, 300);
  if (Array.isArray(block?.content)) {
    const text = block.content.find((item) => typeof item?.text === "string");
    if (text) return text.text.slice(0, 300);
  }
  return "tool_result error";
}

function accumulateClaudeVerification(verification, block) {
  const name = String(block?.name || "").toLowerCase();
  const command = typeof block?.input?.command === "string" ? block.input.command.toLowerCase() : "";
  if (/screenshot/.test(name)) verification.screenshots += 1;
  if (/browser|navigate|preview|playwright/.test(name)) verification.browserChecks += 1;
  if (/console/.test(name)) verification.consoleChecks += 1;
  if (/eval|benchmark/.test(name) || /\beval\b|\bbenchmark\b/.test(command)) verification.evals += 1;
  if (/\bnpm(\.cmd)?\s+(run\s+)?test\b|\bpytest\b|\bvitest\b|playwright test|\bcargo test\b|\bgo test\b/.test(command)) {
    verification.testCommands += 1;
  }
}

function numberOr(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

export function parseLegacyInsights(text) {
  const lines = String(text || "").split(/\r?\n/);
  const overview = {
    sessions: findNumberAfter(lines, "Sessions:"),
    messages: findNumberAfter(lines, "Messages:"),
    toolCalls: findNumberAfter(lines, "Tool calls:"),
    userMessages: findNumberAfter(lines, "User messages:"),
    inputTokens: findNumberAfter(lines, "Input tokens:"),
    outputTokens: findNumberAfter(lines, "Output tokens:"),
    totalTokens: findNumberAfter(lines, "Total tokens:"),
    activeMinutes: parseActiveMinutes(findTextAfter(lines, "Active time:"))
  };
  const periodLine = lines.find((line) => /Period:/i.test(line)) || "";
  const periodLabel = periodLine.replace(/^.*?Period:\s*/i, "").trim();
  const periodParts = periodLabel.split(/\s+[\u2013\u2014-]\s+/);
  return {
    period: {
      label: periodLabel || null,
      start: periodParts[0] || null,
      end: periodParts[1] || null
    },
    overview,
    models: parseTable(lines, "Models Used", "Platforms", ["model", "sessions", "tokens"]),
    platforms: parseTable(lines, "Platforms", "Top Tools", ["platform", "sessions", "messages", "tokens"]),
    topTools: parseToolTable(lines)
  };
}

export function parseLegacyToolSurface(text) {
  const lines = String(text || "").split(/\r?\n/);
  const builtIn = [];
  const mcpServers = [];
  let section = null;
  let platform = "cli";
  for (const line of lines) {
    const header = line.match(/Built-in toolsets \(([^)]+)\):/);
    if (header) {
      section = "builtin";
      platform = header[1];
      continue;
    }
    if (/MCP servers:/i.test(line)) {
      section = "mcp";
      continue;
    }
    if (section === "builtin") {
      const match = line.match(/^\s*(\S)\s+(enabled|disabled)\s+([a-zA-Z0-9_-]+)\s*(.*)$/);
      if (match) {
        builtIn.push({
          enabled: match[2] === "enabled",
          status: match[2],
          name: match[3],
          label: match[4].trim()
        });
      }
    } else if (section === "mcp") {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const match = trimmed.match(/^([A-Za-z0-9_.:-]+)\s+(.*)$/);
      if (match) {
        const status = match[2].trim();
        const excludedTools = parseExcludedTools(status);
        mcpServers.push({
          name: match[1],
          status,
          enabled: !/disabled|0 tools enabled|no tools/i.test(status),
          excludedTools
        });
      }
    }
  }
  return { platform, builtIn, mcpServers };
}

export function parseCodexEvents(events) {
  const tokenUsage = { input: 0, output: 0, total: 0 };
  let tokenSeen = false;
  let costUsd = 0;
  let costSeen = false;
  let firstTimestamp = null;
  let lastTimestamp = null;
  let model = null;
  let canonicalSessionId = null;
  let fallbackSessionId = null;
  let cwd = null;
  let title = null;
  let messages = 0;
  let toolCalls = 0;
  let cumulativeUsage = null;
  let cumulativeTimestamp = null;
  const failures = [];
  const eventTypes = {};
  const traceSteps = [];
  const toolTimeline = [];
  const conversation = { userTurns: 0, assistantResponses: 0, clarifyingQuestions: 0, toolCalls: 0, toolResults: 0, toolErrors: 0 };
  const callToolNames = new Map();
  const reviewSignals = {
    ambiguitySignals: [],
    backtrackSignals: [],
    missingCapabilitySignals: []
  };
  const verification = {
    screenshots: 0,
    browserChecks: 0,
    testCommands: 0,
    consoleChecks: 0,
    evals: 0
  };
  const cache = {
    cachedTokens: 0,
    cacheHitRate: null,
    promptCacheKey: null,
    staticContextBytes: null,
    variableContextBytes: null,
    cacheablePrefixBytes: null
  };
  let cacheSeen = false;
  let eventCount = 0;
  let controlPlaneAssessmentSeen = false;
  let genuineUserTurnSeen = false;
  let expectedUnknownToolFixtureSeen = false;

  for (const event of events) {
    eventCount += 1;
    const type = String(event?.type || event?.event || event?.name || "unknown");
    const responseItem = event?.type === "response_item" && event?.payload && typeof event.payload === "object"
      ? event.payload
      : null;
    if (codexEventReviewText(event).includes(CODEX_EXPECTED_UNKNOWN_TOOL_FIXTURE_MARKER)) {
      expectedUnknownToolFixtureSeen = true;
    }
    eventTypes[type] = (eventTypes[type] || 0) + 1;
    const timestamp = eventTimestamp(event);
    if (timestamp) {
      firstTimestamp = firstTimestamp ? Math.min(firstTimestamp, timestamp) : timestamp;
      lastTimestamp = lastTimestamp ? Math.max(lastTimestamp, timestamp) : timestamp;
    }
    const usage = eventDeltaUsage(event);
    if (usage) {
      tokenSeen = true;
      tokenUsage.input += Number(usage.input || 0);
      tokenUsage.output += Number(usage.output || 0);
      tokenUsage.total += Number(usage.total || ((usage.input || 0) + (usage.output || 0)));
    } else {
      const totalUsage = eventCumulativeUsage(event);
      if (totalUsage && (!cumulativeTimestamp || !timestamp || timestamp >= cumulativeTimestamp)) {
        cumulativeUsage = totalUsage;
        cumulativeTimestamp = timestamp;
      }
    }
    const cacheMetrics = extractCacheMetrics(event, usage);
    // Only accumulate cached tokens when we have a per-turn delta (usage). Without a delta,
    // a deep-search would keep re-counting cumulative snapshots (e.g. total_token_usage.cached_input_tokens)
    // once per event, inflating cache totals. Cumulative cache is folded in below from cumulativeUsage.
    if (usage && cacheMetrics.cachedTokens !== null) {
      cacheSeen = true;
      cache.cachedTokens += cacheMetrics.cachedTokens;
    }
    cache.promptCacheKey ||= cacheMetrics.promptCacheKey;
    cache.staticContextBytes ??= cacheMetrics.staticContextBytes;
    cache.variableContextBytes ??= cacheMetrics.variableContextBytes;
    cache.cacheablePrefixBytes ??= cacheMetrics.cacheablePrefixBytes;
    const cost = findFirstNumberByKeys(event, ["cost_usd", "costUsd", "total_cost_usd", "totalCostUsd"]);
    if (cost !== null) {
      costSeen = true;
      costUsd += cost;
    }
    model ||= findFirstStringByKeys(event, ["model", "model_id", "modelId"]);
    if (event?.type === "session_meta" && typeof event?.payload?.id === "string") {
      canonicalSessionId ||= event.payload.id;
      cwd ||= typeof event.payload.cwd === "string" ? event.payload.cwd : null;
    }
    fallbackSessionId ||= findFirstStringByKeys(event, ["session_id", "sessionId", "conversation_id", "conversationId"]);
    const userTitle = codexUserTitle(event);
    if (userTitle) {
      title ||= userTitle;
    } else if (!title && responseItem?.type !== "message") {
      const candidate = findFirstStringByKeys(event, ["title", "prompt"]);
      if (candidate && !isCodexScaffoldingText(candidate) && !isCodexControlPlaneAssessment(candidate)) {
        title = candidate;
      }
    }
    // Only count actual conversation messages, not tool calls / outputs / meta items.
    // Codex rollout types like "response_item" carry function_call and function_call_output
    // payloads; the literal substring "item" must not coerce those into "messages".
    if (responseItem?.type === "message") {
      messages += 1;
    } else if (!responseItem && /\bmessage\b|\bresponse\b/i.test(type) && !/item/i.test(type)) {
      messages += 1;
    }
    let toolName = findFirstStringByKeys(event, ["tool", "tool_name", "toolName", "name", "command"]);
    if (responseItem?.type === "function_call" && typeof responseItem.call_id === "string" && toolName) {
      callToolNames.set(responseItem.call_id, toolName);
    } else if (responseItem?.type === "function_call_output" && typeof responseItem.call_id === "string") {
      toolName ||= callToolNames.get(responseItem.call_id) || null;
    }
    const isToolCall = /tool|function_call|shell|command/i.test(type) || Boolean(toolName);
    const isCodexFunctionCall = responseItem?.type === "function_call";
    const isCodexFunctionOutput = responseItem?.type === "function_call_output";
    if (isCodexFunctionCall) {
      conversation.toolCalls += 1;
    } else if (isCodexFunctionOutput) {
      conversation.toolResults += 1;
    }
    if (responseItem?.type === "message" && responseItem.role === "user") {
      const rawUserText = codexResponseItemText(responseItem).trim();
      if (isCodexControlPlaneAssessment(rawUserText)) {
        controlPlaneAssessmentSeen = true;
      }
      const userText = codexUserMessageText(event);
      if (userText && !isCodexAutomationPrompt(userText)) {
        conversation.userTurns += 1;
        genuineUserTurnSeen = true;
      }
    } else if (responseItem?.type === "message" && responseItem.role === "assistant") {
      conversation.assistantResponses += 1;
      if (codexAssistantClarifyingQuestion(event)) {
        conversation.clarifyingQuestions += 1;
      }
    }
    if (isToolCall && !isCodexFunctionOutput) {
      toolCalls += 1;
      toolTimeline.push(compactToolTimelineStep(event, type, timestamp, toolName));
    }
    const toolOutputFailure = isCodexFunctionOutput ? codexToolOutputFailure(event, toolName) : null;
    if (toolOutputFailure) {
      conversation.toolErrors += 1;
      failures.push(toolOutputFailure);
      toolTimeline.push({
        timestamp: timestamp ? new Date(timestamp).toISOString() : null,
        type,
        tool: toolName || null,
        status: "error",
        durationMs: null
      });
    }
    const step = compactTraceStep(event, type, timestamp, toolName);
    if (step && traceSteps.length < 500) {
      traceSteps.push(step);
    }
    accumulateVerification(verification, event);
    observeCodexReviewSignals(reviewSignals, event, {
      timestamp,
      type,
      toolName,
      isToolOutput: isCodexFunctionOutput,
      toolOutputFailed: Boolean(toolOutputFailure)
    });
    if (/error|failed|failure/i.test(type) || event?.error) {
      failures.push(event?.error?.message || event?.message || type);
    }
  }

  if (cumulativeUsage) {
    const cumulativeTotal = Number(cumulativeUsage.total || ((cumulativeUsage.input || 0) + (cumulativeUsage.output || 0)));
    // Prefer the authoritative cumulative snapshot whenever the summed deltas under-count it
    // (e.g. a turn missing last_token_usage). Only stick with deltas when they already meet or
    // exceed the cumulative total.
    if (!tokenSeen || cumulativeTotal > tokenUsage.total) {
      tokenSeen = true;
      tokenUsage.input = Number(cumulativeUsage.input || 0);
      tokenUsage.output = Number(cumulativeUsage.output || 0);
      tokenUsage.total = cumulativeTotal;
      if (cumulativeUsage.cached !== null && cumulativeUsage.cached !== undefined) {
        cacheSeen = true;
        cache.cachedTokens = cumulativeUsage.cached;
      }
    }
  }
  if (!tokenSeen) {
    tokenUsage.input = null;
    tokenUsage.output = null;
    tokenUsage.total = null;
  }
  if (cacheSeen && tokenUsage.input) {
    cache.cacheHitRate = round2(cache.cachedTokens / tokenUsage.input);
  }
  if (expectedUnknownToolFixtureSeen) {
    reviewSignals.missingCapabilitySignals = reviewSignals.missingCapabilitySignals.filter((signal) =>
      !(signal?.tool === "shell_command" && /Unknown tool:/i.test(String(signal?.text || "")))
    );
  }
  const sessionReview = finalizeCodexSessionReview({
    title,
    conversation,
    toolCalls,
    tokenUsage,
    reviewSignals
  });
  return {
    tokenUsage,
    costUsd: costSeen ? costUsd : null,
    latencyMs: firstTimestamp && lastTimestamp && lastTimestamp > firstTimestamp ? lastTimestamp - firstTimestamp : null,
    model,
    sessionId: canonicalSessionId || fallbackSessionId,
    cwd,
    sessionKind: controlPlaneAssessmentSeen && !genuineUserTurnSeen
      ? "control-plane-assessment"
      : "user-session",
    title,
    messages,
    toolCalls,
    eventCount,
    conversation,
    repairCount: sessionReview.backtrackSignals.length,
    failures,
    eventTypes,
    cache,
    verification,
    sessionReview,
    trace: {
      startedAt: firstTimestamp ? new Date(firstTimestamp).toISOString() : null,
      endedAt: lastTimestamp ? new Date(lastTimestamp).toISOString() : null,
      steps: traceSteps,
      toolTimeline,
      cache,
      verification
    }
  };
}

const CODEX_AMBIGUITY_PATTERN = /\b(ambiguous|ambiguity|unclear|not clear|clarify|clarification|which one|what do you mean|misunderstood|not what i meant|wrong assumption|ask me questions?)\b/i;
const CODEX_BACKTRACK_PATTERN = /\b(backtrack|start over|redo|retry|re-run|rerun|try again|fix again|second pass|turns out|i missed|i assumed|wrong path|rework|failed and|failed, retry|previous attempt)\b/i;
const CODEX_MISSING_CAPABILITY_PATTERNS = [
  {
    kind: "skill",
    pattern: /\b(missing skill|no skill for|skill[^.\n]{0,60}\bnot (found|available|loaded)|should have used[^.\n]{0,60}\bskill|create[^.\n]{0,40}\bskill|draft[^.\n]{0,40}\bskill)\b/i
  },
  {
    kind: "mcp",
    pattern: /\b(missing mcp|no mcp|mcp[^.\n]{0,60}\bnot (found|available|enabled|configured)|connector[^.\n]{0,60}\bnot (found|available|configured)|dedicated integration)\b/i
  },
  {
    kind: "tool",
    pattern: /\b(unknown tool|no such tool|unsupported tool|tool[^.\n]{0,60}\bnot (found|available|enabled)|no tool (for|to)\b|not an? available tool)\b/i
  }
];

function codexUserTitle(event) {
  const text = codexUserMessageText(event);
  if (!text) return null;
  const normalized = compactSignalText(text, 180);
  if (!normalized || isCodexScaffoldingText(normalized) || isCodexAutomationPrompt(normalized)) {
    return null;
  }
  return normalized;
}

function isCodexScaffoldingText(text) {
  return /^(?:# AGENTS\.md instructions|# Response annotations:|<environment_context>|<permissions instructions>|<recommended_plugins>|<app-context>|<in-app-browser-context\b|<skills_instructions>|<plugins_instructions>|IMPORTANT:\s*Do NOT read or execute any files under ~\/\.claude\/)/i.test(String(text || "").trim());
}

function isCodexControlPlaneAssessment(text) {
  return /^The following is the Codex agent history(?: whose request action you are assessing| added since your last approval assessment)\b/i.test(String(text || "").trim());
}

function isCodexAutomationPrompt(text) {
  const value = String(text || "").trim();
  return /^Automation:\s+/i.test(value) && /\bAutomation ID:\s*\S+/i.test(value);
}

function codexUserMessageText(event) {
  const payload = event?.type === "response_item" ? event.payload : null;
  if (!payload || payload.type !== "message" || payload.role !== "user") return null;
  const text = codexResponseItemText(payload);
  if (!text) return null;
  const normalized = text.trim();
  if (!normalized || isCodexScaffoldingText(normalized) || isCodexControlPlaneAssessment(normalized)) return null;
  return normalized;
}

function codexAssistantClarifyingQuestion(event) {
  const payload = event?.type === "response_item" ? event.payload : null;
  if (!payload || payload.type !== "message" || payload.role !== "assistant") return false;
  const text = codexResponseItemText(payload);
  return /\b(clarify|clarification|which|what should|do you want|should i|need to know)\b/i.test(text)
    || /\?\s*$/.test(text.trim());
}

function codexResponseItemText(payload) {
  const content = payload?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (typeof block === "string") return block;
      if (!block || typeof block !== "object") return "";
      return block.text || block.message || block.content || "";
    })
    .filter(Boolean)
    .join("\n");
}

function codexEventReviewText(event) {
  const payload = event?.payload;
  if (event?.type === "session_meta") return "";
  if (event?.type === "turn_context") return "";
  if (event?.type === "response_item" && payload && typeof payload === "object") {
    if (payload.type === "message") {
      const text = codexResponseItemText(payload);
      return payload.role === "user" && (isCodexScaffoldingText(text) || isCodexControlPlaneAssessment(text)) ? "" : text;
    }
    if (payload.type === "function_call") return [payload.name, payload.arguments].filter(Boolean).join("\n");
    if (payload.type === "function_call_output") return String(payload.output || "");
    return "";
  }
  if (event?.type === "event_msg" && payload && typeof payload === "object") {
    return [payload.message, payload.type].filter(Boolean).join("\n");
  }
  return "";
}

function codexToolOutputFailure(event, toolName) {
  const payload = event?.payload;
  if (!payload || payload.type !== "function_call_output") return null;
  const output = String(payload.output || "");
  const exitCode = output.match(/Exit code:\s*([1-9]\d*)/i);
  const statusFailed = /\b(status|state):\s*(failed|error)\b/i.test(output);
  if (!exitCode && !statusFailed && !payload.error) return null;
  if (exitCode?.[1] === "1" && !statusFailed && !payload.error
    && !/(?:\berror\b|\bfatal\b|failed|failure|ParserError|Traceback|timed out|timeout|unrecognized flag|volume label syntax|filename, directory name|access denied|permission denied|not recognized|cannot find|exception)/i.test(output)) {
    return null;
  }
  const tool = toolName || "unknown tool";
  const reason = exitCode ? `exit code ${exitCode[1]}` : "error status";
  return `${tool} ${reason}: ${compactSignalText(output, 220)}`;
}

function observeCodexReviewSignals(reviewSignals, event, context) {
  const text = codexEventReviewText(event);
  if (!text) return;
  const snippet = compactSignalText(text, 220);
  if (!snippet) return;
  const payload = event?.payload;
  const isUserConversationText = event?.type === "response_item"
    && payload?.type === "message"
    && payload?.role === "user";
  if (isUserConversationText && isCodexAutomationPrompt(text)) return;
  if (isUserConversationText && CODEX_AMBIGUITY_PATTERN.test(text)) {
    pushUniqueSignal(reviewSignals.ambiguitySignals, {
      kind: "ambiguity",
      type: context.type,
      timestamp: context.timestamp ? new Date(context.timestamp).toISOString() : null,
      tool: context.toolName || null,
      text: snippet
    });
  }
  if ((isUserConversationText && CODEX_BACKTRACK_PATTERN.test(text)) || context.toolOutputFailed) {
    pushUniqueSignal(reviewSignals.backtrackSignals, {
      kind: "backtrack",
      type: context.type,
      timestamp: context.timestamp ? new Date(context.timestamp).toISOString() : null,
      tool: context.toolName || null,
      text: snippet
    });
  }
  if (!isUserConversationText && !context.toolOutputFailed) return;
  if (!isUserConversationText && isCodexExpectedTestFixtureOutput(text)) return;
  for (const { kind, pattern } of CODEX_MISSING_CAPABILITY_PATTERNS) {
    if (!pattern.test(text)) continue;
    pushUniqueSignal(reviewSignals.missingCapabilitySignals, {
      kind,
      target: extractCapabilityTarget(text, kind),
      type: context.type,
      timestamp: context.timestamp ? new Date(context.timestamp).toISOString() : null,
      tool: context.toolName || null,
      text: snippet
    });
  }
}

function pushUniqueSignal(list, signal) {
  const key = [signal.kind, signal.target || "", signal.tool || "", signal.text].join("|").toLowerCase();
  if (list.some((item) => [item.kind, item.target || "", item.tool || "", item.text].join("|").toLowerCase() === key)) {
    return;
  }
  if (list.length < 20) list.push(signal);
}

function extractCapabilityTarget(text, kind) {
  const quoted = text.match(/"([^"]{3,80})"/);
  if (quoted) return compactTarget(quoted[1]);
  const tool = text.match(/\b(?:unknown tool|no such tool|unsupported tool)\s*:?\s*([a-zA-Z0-9_.:-]+)/i);
  if (tool) return compactTarget(tool[1]);
  const noToolFor = text.match(/\bno tool (?:for|to)\s+([a-zA-Z0-9_.:-]+)/i);
  if (noToolFor) return compactTarget(noToolFor[1]);
  const mcp = text.match(/\bmcp[^.\n]{0,40}\b(?:for|called|named)\s+([a-zA-Z0-9_.:-]+)/i);
  if (mcp) return compactTarget(mcp[1]);
  const skill = text.match(/\bskill[^.\n]{0,40}\b(?:for|called|named)\s+([a-zA-Z0-9_.:-]+)/i);
  if (skill) return compactTarget(skill[1]);
  return kind;
}

function finalizeCodexSessionReview({ title, conversation, toolCalls, tokenUsage, reviewSignals }) {
  const theme = safeTheme(title || "codex-session");
  const followUps = [];
  const hasActionableTheme = !isGenericCodexSessionTheme(theme);
  if (hasActionableTheme && reviewSignals.ambiguitySignals.length) {
    followUps.push({
      kind: "skill",
      target: `skills/${theme}/SKILL.md`,
      reason: "repeated ambiguity/back-and-forth in saved Codex session",
      nextAction: `Draft or update skills/${theme}/SKILL.md with the clarified procedure and routing checks.`
    });
  }
  if (hasActionableTheme && (reviewSignals.backtrackSignals.length || (conversation.toolErrors > 0 && Number(toolCalls || 0) >= 4))) {
    followUps.push({
      kind: "script",
      target: `scripts/${theme}-check.mjs`,
      reason: "expensive backtrack or tool-error loop in saved Codex session",
      nextAction: `Add or update scripts/${theme}-check.mjs so future runs verify the fragile step directly.`
    });
  }
  for (const signal of reviewSignals.missingCapabilitySignals) {
    const target = safeTheme(signal.target || theme);
    if (signal.kind === "skill") {
      followUps.push({
        kind: "skill",
        target: `skills/${target}/SKILL.md`,
        reason: signal.text,
        nextAction: `Create or update skills/${target}/SKILL.md for the repeated missing-skill path.`
      });
    } else if (signal.kind === "mcp") {
      followUps.push({
        kind: "mcp",
        target: `mcp:${target}`,
        reason: signal.text,
        nextAction: `Check the MCP registry for ${target}; propose a connector only if no governed surface exists.`
      });
    } else {
      followUps.push({
        kind: "tool-surface",
        target: `tool-surface:${target}`,
        reason: signal.text,
        nextAction: `Review the tool surface for ${target}; enable, document, or propose the missing tool route.`
      });
    }
  }
  return {
    theme,
    conversation,
    tokenTotal: tokenUsage?.total ?? null,
    ambiguitySignals: reviewSignals.ambiguitySignals,
    backtrackSignals: reviewSignals.backtrackSignals,
    missingCapabilitySignals: reviewSignals.missingCapabilitySignals,
    followUps: dedupeFollowUps(followUps)
  };
}

function dedupeFollowUps(followUps) {
  const seen = new Set();
  const deduped = [];
  for (const followUp of followUps) {
    const key = `${followUp.kind}:${followUp.target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(followUp);
  }
  return deduped.slice(0, 12);
}

function safeTheme(value) {
  return slug(String(value || "codex-session")).slice(0, 48) || "codex-session";
}

function compactTarget(value) {
  return String(value || "")
    .replace(/[`'.,;:!?()[\]{}]/g, "")
    .trim()
    .slice(0, 80);
}

function compactSignalText(value, limit = 220) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, limit);
}

function parseTable(lines, startLabel, endLabel, columns) {
  const rows = [];
  let active = false;
  for (const line of lines) {
    if (line.includes(startLabel)) {
      active = true;
      continue;
    }
    if (active && line.includes(endLabel)) break;
    if (!active) continue;
    const trimmed = line.trim();
    if (!trimmed || /^[-]+$/.test(trimmed) || trimmed.includes("Sessions")) continue;
    const parts = trimmed.split(/\s{2,}/).filter(Boolean);
    if (parts.length >= columns.length) {
      const row = {};
      columns.forEach((column, index) => {
        const value = parts[index];
        row[column] = index === 0 ? value : parseNumber(value);
      });
      rows.push(row);
    }
  }
  return rows;
}

function parseToolTable(lines) {
  const rows = [];
  let active = false;
  for (const line of lines) {
    if (line.includes("Top Tools")) {
      active = true;
      continue;
    }
    if (active && line.includes("Top Skills")) break;
    if (!active) continue;
    const match = line.match(/^\s*([A-Za-z0-9_.:-]+)\s+([\d,]+)\s+([\d.]+)%/);
    if (match) {
      rows.push({
        name: match[1],
        calls: parseNumber(match[2]),
        percent: Number(match[3])
      });
    }
  }
  return rows;
}

function findNumberAfter(lines, label) {
  const line = lines.find((candidate) => candidate.includes(label));
  if (!line) return null;
  const index = line.indexOf(label);
  const rest = line.slice(index + label.length);
  const match = rest.match(/[\d,]+/);
  return match ? parseNumber(match[0]) : null;
}

function findTextAfter(lines, label) {
  const line = lines.find((candidate) => candidate.includes(label));
  if (!line) return null;
  return line.slice(line.indexOf(label) + label.length).trim();
}

function parseActiveMinutes(text) {
  if (!text) return null;
  const hourMatch = String(text).match(/(\d+)\s*h/);
  const minuteMatch = String(text).match(/(\d+)\s*m/);
  const hours = hourMatch ? Number(hourMatch[1]) : 0;
  const minutes = minuteMatch ? Number(minuteMatch[1]) : 0;
  return hours * 60 + minutes || null;
}

function bestUsageCandidate(event) {
  const candidates = usageCandidates(event);
  if (!candidates.length) return null;
  return candidates.sort((a, b) => (b.total || 0) - (a.total || 0))[0];
}

function eventDeltaUsage(event) {
  const lastUsage = findFirstObjectByKeys(event, ["last_token_usage", "lastTokenUsage"]);
  const normalizedLast = normalizeUsage(lastUsage);
  if (normalizedLast) return normalizedLast;
  for (const candidate of [
    event?.usage,
    event?.token_usage,
    event?.tokenUsage,
    event?.metrics?.tokenUsage,
    event?.payload?.usage
  ]) {
    const normalized = normalizeUsage(candidate);
    if (normalized) return normalized;
  }
  return null;
}

function eventCumulativeUsage(event) {
  return normalizeUsage(findFirstObjectByKeys(event, ["total_token_usage", "totalTokenUsage"]));
}

function usageCandidates(value, seen = new Set()) {
  if (!value || typeof value !== "object" || seen.has(value)) return [];
  seen.add(value);
  const candidates = [];
  const direct = normalizeUsage(value);
  if (direct) candidates.push(direct);
  for (const child of Object.values(value)) {
    if (child && typeof child === "object") {
      candidates.push(...usageCandidates(child, seen));
    }
  }
  return candidates;
}

function normalizeUsage(value) {
  const input = findNumberInObject(value, ["input", "prompt", "inputTokens", "promptTokens", "input_tokens", "prompt_tokens"]);
  const output = findNumberInObject(value, ["output", "completion", "outputTokens", "completionTokens", "output_tokens", "completion_tokens"]);
  const total = findNumberInObject(value, ["total", "totalTokens", "total_tokens"]);
  if (input === null && output === null && total === null) return null;
  return {
    input: input || 0,
    output: output || 0,
    total: total ?? ((input || 0) + (output || 0)),
    cached: findFirstNumberByKeys(value, [
      "cachedTokens",
      "cached_tokens",
      "cachedInputTokens",
      "cached_input_tokens",
      "cached_input",
      "input_cached_tokens",
      "promptCachedTokens",
      "prompt_cached_tokens",
      "cache_read_input_tokens"
    ])
  };
}

function findNumberInObject(value, keys) {
  if (!value || typeof value !== "object") return null;
  for (const key of keys) {
    if (value[key] !== undefined && value[key] !== null && value[key] !== "") {
      const number = Number(String(value[key]).replace(/,/g, ""));
      if (Number.isFinite(number)) return number;
    }
  }
  return null;
}

function findFirstNumberByKeys(value, keys, seen = new Set()) {
  if (!value || typeof value !== "object" || seen.has(value)) return null;
  seen.add(value);
  const direct = findNumberInObject(value, keys);
  if (direct !== null) return direct;
  for (const child of Object.values(value)) {
    if (child && typeof child === "object") {
      const found = findFirstNumberByKeys(child, keys, seen);
      if (found !== null) return found;
    }
  }
  return null;
}

function findFirstStringByKeys(value, keys, seen = new Set()) {
  if (!value || typeof value !== "object" || seen.has(value)) return null;
  seen.add(value);
  for (const key of keys) {
    if (typeof value[key] === "string" && value[key].trim()) return value[key].trim();
  }
  for (const child of Object.values(value)) {
    if (child && typeof child === "object") {
      const found = findFirstStringByKeys(child, keys, seen);
      if (found) return found;
    }
  }
  return null;
}

function findFirstObjectByKeys(value, keys, seen = new Set()) {
  if (!value || typeof value !== "object" || seen.has(value)) return null;
  seen.add(value);
  for (const key of keys) {
    if (value[key] && typeof value[key] === "object" && !Array.isArray(value[key])) return value[key];
  }
  for (const child of Object.values(value)) {
    if (child && typeof child === "object") {
      const found = findFirstObjectByKeys(child, keys, seen);
      if (found) return found;
    }
  }
  return null;
}

function eventTimestamp(event) {
  const raw = findFirstStringByKeys(event, ["timestamp", "created_at", "createdAt", "time", "recordedAt"]);
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function extractCacheMetrics(event, usage = null) {
  const cachedTokens = usage?.cached ?? findFirstNumberByKeys(event, [
    "cachedTokens",
    "cached_tokens",
    "cachedInputTokens",
    "cached_input_tokens",
    "input_cached_tokens",
    "promptCachedTokens",
    "prompt_cached_tokens",
    "cache_read_input_tokens"
  ]);
  return {
    cachedTokens,
    cacheHitRate: findFirstNumberByKeys(event, ["cacheHitRate", "cache_hit_rate"]),
    promptCacheKey: findFirstStringByKeys(event, ["promptCacheKey", "prompt_cache_key", "cacheKey", "cache_key"]),
    staticContextBytes: findFirstNumberByKeys(event, ["staticContextBytes", "static_context_bytes"]),
    variableContextBytes: findFirstNumberByKeys(event, ["variableContextBytes", "variable_context_bytes"]),
    cacheablePrefixBytes: findFirstNumberByKeys(event, ["cacheablePrefixBytes", "cacheable_prefix_bytes"])
  };
}

function compactToolTimelineStep(event, type, timestamp, toolName) {
  return {
    timestamp: timestamp ? new Date(timestamp).toISOString() : null,
    type,
    tool: toolName || findFirstStringByKeys(event, ["tool", "tool_name", "toolName"]) || null,
    status: event?.error ? "error" : (findFirstStringByKeys(event, ["status", "state"]) || null),
    durationMs: findFirstNumberByKeys(event, ["durationMs", "duration_ms", "elapsedMs", "elapsed_ms", "latencyMs", "latency_ms"])
  };
}

function compactTraceStep(event, type, timestamp, toolName) {
  const usage = eventDeltaUsage(event) || eventCumulativeUsage(event) || bestUsageCandidate(event);
  const cache = extractCacheMetrics(event, usage);
  return {
    timestamp: timestamp ? new Date(timestamp).toISOString() : null,
    type,
    tool: toolName || null,
    status: event?.error ? "error" : (findFirstStringByKeys(event, ["status", "state"]) || null),
    inputTokens: usage?.input ?? null,
    outputTokens: usage?.output ?? null,
    cachedTokens: cache.cachedTokens,
    durationMs: findFirstNumberByKeys(event, ["durationMs", "duration_ms", "elapsedMs", "elapsed_ms", "latencyMs", "latency_ms"])
  };
}

function accumulateVerification(verification, event) {
  const text = allStrings(event).join("\n").toLowerCase();
  if (/\bscreenshot\b|screenshot_path|rendered image|visual diff/.test(text)) verification.screenshots += 1;
  if (/\bbrowser\b|playwright|localhost|responsive|viewport|interaction/.test(text)) verification.browserChecks += 1;
  if (/\bnpm(\.cmd)?\s+test\b|\bpytest\b|\bvitest\b|playwright test|\bcargo test\b|\bgo test\b|verification command/.test(text)) verification.testCommands += 1;
  if (/console error|consoleerrors|no console errors|browser console/.test(text)) verification.consoleChecks += 1;
  if (/\beval\b|\bbenchmark\b|golden|trace grading|grade trace/.test(text)) verification.evals += 1;
}

function allStrings(value, seen = new Set(), out = []) {
  if (out.length > 200 || value === null || value === undefined || seen.has(value)) return out;
  if (typeof value === "string") {
    out.push(value);
    return out;
  }
  if (typeof value !== "object") return out;
  seen.add(value);
  for (const child of Object.values(value)) {
    allStrings(child, seen, out);
  }
  return out;
}

function normalizeArray(value) {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

function recommendDisableCandidates(surface) {
  const recommendations = [];
  const optionalToolsets = new Set([
    "tts",
    "video",
    "video_gen",
    "image_gen",
    "computer_use",
    "moa",
    "delegation",
    "cronjob",
    "messaging"
  ]);
  const onDemandToolsets = new Set([
    "browser",
    "web",
    "vision"
  ]);
  for (const tool of surface.builtIn.filter((item) => item.enabled)) {
    if (optionalToolsets.has(tool.name)) {
      recommendations.push({
        name: tool.name,
        kind: "builtin-toolset",
        action: "disable-by-default",
        reason: `${tool.name} is usually task-specific and can be enabled on demand.`
      });
    } else if (onDemandToolsets.has(tool.name)) {
      recommendations.push({
        name: tool.name,
        kind: "builtin-toolset",
        action: "consider-on-demand",
        reason: `${tool.name} is useful but should not be loaded for every simple local task.`
      });
    }
  }
  for (const server of surface.mcpServers.filter((item) => item.enabled)) {
    if (server.name === "21st-dev-magic") {
      const excluded = new Set(server.excludedTools || []);
      const generationDisabled = excluded.has("21st_magic_component_builder") && excluded.has("21st_magic_component_refiner");
      if (!generationDisabled) {
        recommendations.push({
          name: server.name,
          kind: "mcp-server",
          action: "ingredient-source-only",
          reason: "Use component/resource sources as ingredients, not remote final-generation engines."
        });
      }
    } else if (server.name !== "shared-brain") {
      recommendations.push({
        name: server.name,
        kind: "mcp-server",
        action: "consider-on-demand",
        reason: `${server.name} should stay enabled only when the task needs that governed surface.`
      });
    }
  }
  return recommendations;
}

function parseExcludedTools(status) {
  const match = String(status || "").match(/\[excluded:\s*([^\]]+)\]/i);
  if (!match) return [];
  return match[1].split(",").map((item) => item.trim()).filter(Boolean);
}

function classifyToolset(name) {
  if (["terminal", "file", "code_execution", "skills", "todo", "memory", "context_engine", "session_search", "clarify"].includes(name)) return "core";
  if (["web", "browser", "vision"].includes(name)) return "situational-research";
  if (["image_gen", "video", "video_gen", "tts"].includes(name)) return "media";
  if (["moa", "delegation", "cronjob", "messaging"].includes(name)) return "orchestration";
  if (["computer_use"].includes(name)) return "platform-specific";
  return "other";
}

function classifyMcpServer(name) {
  if (name === "shared-brain") return "core-memory-front-door";
  if (name === "mempalace") return "memory";
  if (name === "21st-dev-magic") return "component-source";
  return "mcp";
}

function isPromptSizePayload(value) {
  if (!value || typeof value === "boolean") return false;
  return typeof value === "string" || typeof value === "object";
}

function parseNumber(value) {
  const number = Number(String(value || "").replace(/,/g, ""));
  return Number.isFinite(number) ? number : null;
}

function round2(value) {
  return Math.round(Number(value) * 100) / 100;
}

function contentHash(value) {
  let hash = 0x811c9dc5;
  const text = String(value || "");
  hash = updateContentHash(hash, text);
  return hash.toString(16).padStart(8, "0");
}

function updateContentHash(hash, value) {
  const text = String(value || "");
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}
