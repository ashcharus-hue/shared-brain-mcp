// Council vote adapters (Phase 1 unit 1.2 — see docs/phase1-build-plan.md).
//
// Sources ONE vote from Claude (`claude -p`) and ONE from Codex (`codex exec`),
// each as a structured {decision, confidence, reasoning}. These two votes feed
// decideConsensus() in council-consensus.mjs — the only path to a durable write
// is a unanimous, confident PROMOTE, so this layer is fail-closed by design:
//
//   any failure mode -> a "no-vote" (vote = null) -> consensus holds.
//
// Failure modes that ALL degrade to a no-vote (never a wrong promote):
//   - the CLI cannot be launched / errors           (spawn error)
//   - the run exceeds its timeout                    (timer forces a result)
//   - the run exits non-zero                         (code !== 0)
//   - output exceeds the size cap                    (runaway -> killed)
//   - the reply is not EXACTLY one clean JSON object (strict parse -> null)
//   - the parsed object has no valid decision        (parseVote -> null)
//   - the card itself is hostile and throws          (try/catch -> no-vote)
//
// SECURITY — the card text is UNTRUSTED (it comes from the Obsidian promotion
// queue). Two defenses:
//   1. It is passed to each CLI on STDIN, never on the command line, so card
//      content can never break argument quoting or inject a shell command.
//   2. Vote extraction is STRICT: the agent's answer, after stripping an
//      optional ```json fence, must parse WHOLE as a single JSON object. We do
//      NOT scan free-form text for "the first JSON object" — the prompt contains
//      the untrusted card verbatim, so an agent that quotes the card, drafts and
//      self-corrects, or reasons in prose before answering would otherwise have a
//      stray object mistaken for its vote. Anything that is not one clean object
//      fails closed. (Hardened by an adversarial fan-out, 2026-06-15: closed
//      three "first-object-wins" spurious-vote holes and a timeout-hang hole.)
//
// Independence: getClaudeVote and getCodexVote each bind their own distinct CLI
// runner, so the two votes structurally come from two different agents.
// collectVotes never shares one runner across both sides. Tests inject fake
// runners; the real runners are never exercised by `npm test`.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const DEFAULT_TIMEOUT_MS = 120000;
// Card fields are capped before they reach an agent: a runaway card cannot bloat
// the prompt (and the prompt rides stdin, so this is about focus, not safety).
const MAX_FIELD_CHARS = 4000;
const MAX_CARD_CHARS = 12000;
// Cap captured agent output; a runaway stream is killed and treated as failure.
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
// Cap how much agent output we attempt to parse (defense against huge input).
const MAX_SCAN_CHARS = 200000;
// Reasoning is advisory and only logged; keep it bounded.
const MAX_REASONING_CHARS = 2000;

const VALID_DECISIONS = new Set(["promote", "reject", "hold"]);
const VALID_CONFIDENCES = new Set(["high", "medium", "low"]);

// ---------------------------------------------------------------------------
// Prompt construction (pure)
// ---------------------------------------------------------------------------

// Neutralize untrusted card content so it cannot forge the prompt's own card
// delimiters or open/close a code fence that confuses the judging agent. This is
// defense in depth — the real safety guarantees are stdin isolation and strict
// vote parsing — but it is nearly free.
function sanitizeCardText(s) {
  return s
    .replace(/```/g, "'''")
    .replace(/^[ \t]*---[ \t]*(END[ \t]+)?CARD[ \t]*---[ \t]*$/gim, "[card delimiter removed]");
}

// Read a card field defensively: a hostile getter that throws, or a non-string
// value, degrades to "" rather than propagating. Never trusts the card to be
// well-behaved (it may be an in-process object, not just parsed JSON).
function safeField(card, key) {
  try {
    const v = card == null ? undefined : card[key];
    let s;
    if (typeof v === "string") s = v;
    else if (v == null) return "";
    else s = String(v);
    return sanitizeCardText(s.slice(0, MAX_FIELD_CHARS));
  } catch {
    return "";
  }
}

// Build the deterministic vote prompt for a promotion-queue card. Pure and
// total — it never throws (every field read is guarded), so a malformed card
// still yields a prompt and the agent still votes (or the parse fails closed).
// An optional `lens` ({ name, question }) focuses the voice on one specific
// concern (the 8-voice panel runs the base voice plus a Skeptic/Critic/Pragmatist
// lens per model); it only adds an emphasis line — the output shape, card framing,
// and sanitization are unchanged, so the strict vote parser is unaffected.
export function buildVotePrompt(card, lens) {
  const id = safeField(card, "id") || "(unknown id)";
  const title = safeField(card, "title");
  const source = safeField(card, "source");
  const evidence = safeField(card, "evidence");
  const destination = safeField(card, "destination");
  const reason = safeField(card, "reason");
  const confidence = safeField(card, "confidence");
  const section = safeField(card, "section");

  const lensName = lens && typeof lens.name === "string" ? safeField({ n: lens.name }, "n") : "";
  const lensQuestion = lens && typeof lens.question === "string" ? safeField({ q: lens.question }, "q") : "";
  const lensLines = (lensName && lensQuestion)
    ? [`Evaluate ONLY through this lens — ${lensName}: ${lensQuestion} Let that question drive your vote.`, ""]
    : [];

  const header = [
    "You are one independent voice on a multi-voice council that decides whether a",
    "proposed piece of knowledge should be PROMOTED into the durable shared brain.",
    "A promotion is only applied if the voices independently and confidently agree",
    "to promote, so vote conservatively: when unsure, do not promote.",
    "",
    "Decide ONE of:",
    "  promote - the knowledge is correct, durable, and worth keeping",
    "  reject  - it is wrong, redundant, ephemeral, or unsafe to keep",
    "  hold    - you cannot decide confidently from what is shown",
    "",
    ...lensLines,
    "Judge ONLY from the card below. Do not run commands, browse, or fetch anything.",
    "Do NOT restate, quote, or echo the card. Output ONLY the JSON object below —",
    "no prose, no code fence, no extra text. Exactly one object, in this shape:",
    '  {"decision":"promote|reject|hold","confidence":"high|medium|low","reasoning":"one short sentence"}',
    "",
    "--- CARD ---"
  ].filter((l) => l !== "");

  const body = [
    `id: ${id}`,
    title ? `title: ${title}` : "",
    source ? `source: ${source}` : "",
    destination ? `proposed destination: ${destination}` : "",
    reason ? `reason: ${reason}` : "",
    confidence ? `submitter confidence: ${confidence}` : "",
    evidence ? `evidence: ${evidence}` : "",
    section ? `\nraw card:\n${section}` : ""
  ].filter((l) => l !== "");

  const footer = "--- END CARD ---";
  // Cap the card BODY so the closing delimiter (and the prompt's instructions)
  // are never sliced off by an oversized `section`. The header + footer are
  // small fixed boilerplate; the body is where untrusted size lives.
  const headerText = header.join("\n");
  const bodyText = body.join("\n").slice(0, MAX_CARD_CHARS);
  return `${headerText}\n${bodyText}\n${footer}`;
}

// ---------------------------------------------------------------------------
// Output parsing (pure, fail-closed, STRICT single-object)
// ---------------------------------------------------------------------------

function safeJsonParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// Strip a single surrounding ```json ... ``` (or bare ``` ... ```) fence, if the
// WHOLE text is exactly that fence. Returns the inner text, trimmed.
function stripCodeFence(text) {
  const t = text.trim();
  const m = /^```[a-zA-Z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n?```$/.exec(t);
  return m ? m[1].trim() : t;
}

// Parse text that must be EXACTLY one JSON object (optionally wrapped in a single
// code fence). Returns the plain object, or null if the text is anything other
// than one clean object. JSON.parse already requires the WHOLE string to be
// valid JSON, so trailing/leading prose, a second object, or a quoted stray
// object all fail here -> null -> no-vote -> the council holds. This is the
// load-bearing defense against the untrusted card supplying the vote.
export function extractJsonObject(text) {
  if (typeof text !== "string") return null;
  // An overlong reply is not a clean single object. Do NOT slice-then-parse:
  // truncation could cut off trailing junk and manufacture a valid parse out of
  // a reply that, whole, is garbage. Reject it outright (-> no-vote -> hold).
  if (text.length > MAX_SCAN_CHARS) return null;
  const inner = stripCodeFence(text);
  if (!inner.startsWith("{")) return null;
  const parsed = safeJsonParse(inner);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  return null;
}

// Validate a candidate object into a normalized vote {decision, confidence,
// reasoning}, or null. Mirrors council-consensus.normalizeVote's contract: the
// decision is the load-bearing field (a valid string is required); confidence
// conservatively defaults to "low" when missing/invalid so an unknown-confidence
// promote can never auto-apply. Only own, primitive fields are trusted.
export function parseVote(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  let rawDecision;
  try {
    rawDecision = obj.decision;
  } catch {
    return null;
  }
  if (typeof rawDecision !== "string") return null;
  const decision = rawDecision.toLowerCase().trim();
  if (!VALID_DECISIONS.has(decision)) return null;

  let confidence = "low";
  try {
    const rawConfidence = obj.confidence;
    if (typeof rawConfidence === "string") {
      const c = rawConfidence.toLowerCase().trim();
      if (VALID_CONFIDENCES.has(c)) confidence = c;
    }
  } catch {
    confidence = "low";
  }

  let reasoning = "";
  try {
    if (typeof obj.reasoning === "string") reasoning = obj.reasoning.slice(0, MAX_REASONING_CHARS);
  } catch {
    reasoning = "";
  }

  return { decision, confidence, reasoning };
}

// Claude `-p --output-format json --json-schema ...` returns the validated vote
// in `structured_output`. Older clients may return the model text in `result`.
// If structured_output is present but invalid, fail closed instead of falling
// back to a planted result string.
export function parseClaudeOutput(stdout) {
  if (typeof stdout !== "string") return null;
  const envelope = safeJsonParse(stdout);
  // `claude -p --output-format json` ALWAYS returns a result envelope and the
  // model's answer is the `result` STRING. We therefore require a SUCCESS
  // envelope and read ONLY `result` — we never read a top-level field of the
  // envelope. That closes the hole where an error/garbled envelope carrying a
  // stray top-level `decision` (e.g. {"type":"error","decision":"promote"})
  // would otherwise be parsed as a vote (Codex re-review 2026-06-15).
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return null;
  if (envelope.type !== "result" || envelope.is_error === true) return null;
  if (Object.prototype.hasOwnProperty.call(envelope, "structured_output")) {
    return parseVote(envelope.structured_output);
  }
  if (typeof envelope.result !== "string") return null;
  return parseVote(extractJsonObject(envelope.result));
}

// Codex `exec` writes its final agent message (captured cleanly via the `-o`
// last-message file, and constrained by `--output-schema` in the real runner).
// Strict-parse it for the vote object.
export function parseCodexOutput(stdout) {
  if (typeof stdout !== "string") return null;
  return parseVote(extractJsonObject(stdout));
}

// Antigravity `agy --print --output-format json --json-schema ...` returns a
// result envelope whose validated vote is in `structured_output`, with the raw
// model text in `response`. Same discipline as parseClaudeOutput: require a
// SUCCESS envelope and read only the answer fields, never a top-level field of
// the envelope, so a failed envelope carrying a stray `decision` is not a vote.
// The CLI exits 0 on eligibility/auth failures, so the envelope status is the
// only trustworthy success signal here.
export function parseAntigravityOutput(stdout) {
  if (typeof stdout !== "string") return null;
  const envelope = safeJsonParse(stdout);
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return null;
  if (String(envelope.status || "").toUpperCase() !== "SUCCESS") return null;
  if (Object.prototype.hasOwnProperty.call(envelope, "structured_output")) {
    return parseVote(envelope.structured_output);
  }
  if (typeof envelope.response !== "string") return null;
  return parseVote(extractJsonObject(envelope.response));
}

// ---------------------------------------------------------------------------
// Process runner (real bridge) — never called by the test suite
// ---------------------------------------------------------------------------

function quoteCmd(value) {
  const text = String(value);
  return `"${text.replace(/"/g, '""')}"`;
}

export function resolveRunnerCommand(command, { env = process.env, platform = process.platform } = {}) {
  const name = String(command || "").trim();
  if (platform !== "win32" || !name || /[\\/]/.test(name) || path.extname(name)) return name;

  const pathApi = path.win32;
  const pathValue = env.PATH || env.Path || env.path || "";
  const pathEntries = String(pathValue).split(platform === "win32" ? ";" : path.delimiter).filter(Boolean);
  const extensions = String(env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);

  for (const entry of pathEntries) {
    for (const extension of extensions) {
      const candidate = pathApi.resolve(entry, `${name}${extension}`);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // Keep searching PATH. Missing and inaccessible candidates both fail closed.
      }
    }
  }
  return name;
}

// Force-kill a child AND its descendants, and release its stdio. On Windows a
// plain child.kill() only reaps the cmd.exe wrapper; an orphaned grandchild
// (the real agent) can keep the inherited stdout pipe open, which would stop the
// 'close' event from ever firing. taskkill /T reaps the whole tree; destroying
// the streams and unref'ing lets us move on regardless.
function killTree(child) {
  try { child.kill(); } catch { /* already gone */ }
  const pid = child && child.pid;
  if (pid && process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      killer.on("error", () => { /* taskkill unavailable */ });
      killer.unref();
    } catch { /* ignore */ }
  }
  try { child.stdout?.destroy(); } catch { /* ignore */ }
  try { child.stderr?.destroy(); } catch { /* ignore */ }
  try { child.unref(); } catch { /* ignore */ }
}

// Spawn a command, pipe `input` to stdin, capture stdout, enforce a timeout and
// an output cap, and NEVER throw — every outcome resolves to a uniform result:
//   { ok, stdout, stderr, code, timedOut, error }
// ok is true only on a clean exit-0 that did not time out or overflow. CRUCIAL:
// the timeout and the overflow both settle the promise THEMSELVES (they do not
// rely on a 'close' event a stuck agent can withhold), so the promise is
// guaranteed to settle within ~timeoutMs no matter how the child misbehaves.
// On Windows only .cmd/.bat launchers need cmd.exe. Native executables resolve
// through PATH directly, preserving each argument byte-for-byte.
export function spawnCapture(command, args, { input = "", timeoutMs = DEFAULT_TIMEOUT_MS, cwd, env } = {}) {
  return new Promise((resolve) => {
    const useShell = /\.(cmd|bat)$/i.test(command);
    const runTarget = useShell ? (process.env.ComSpec || "cmd.exe") : command;
    const shellCommand = command.replace(/\//g, "\\");
    const runArgs = useShell
      ? ["/d", "/c", ["call", quoteCmd(shellCommand), ...args.map(quoteCmd)].join(" ")]
      : args;

    let stdout = "";
    let stderr = "";
    let outBytes = 0;
    let timedOut = false;
    let settled = false;

    let child;
    try {
      // In the shell path we have already quoted every argument for cmd.exe, so
      // Node must pass the command line through VERBATIM — otherwise Node re-quotes
      // it and flags like "-e" / "-s" arrive as the literal string `"-e"` and the
      // program never sees them. (Verbatim only applies to the cmd-wrapped path.)
      const spawnOpts = { windowsHide: true, cwd: cwd || process.cwd(), ...(env ? { env } : {}) };
      if (useShell) spawnOpts.windowsVerbatimArguments = true;
      child = spawn(runTarget, runArgs, spawnOpts);
    } catch (err) {
      resolve({ ok: false, stdout: "", stderr: "", code: null, timedOut: false, error: err.message });
      return;
    }

    let timer = null;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(res);
    };

    timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      // Settle ourselves — do NOT wait for 'close', which a child holding the
      // stdout pipe can withhold forever.
      finish({ ok: false, stdout, stderr, code: null, timedOut: true, error: "timeout" });
    }, timeoutMs);

    // Set UTF-8 encoding on the streams so Node's StringDecoder buffers any
    // multibyte char whose bytes straddle two pipe chunks. Without this, a per-
    // chunk `.toString('utf8')` turns the split bytes into U+FFFD replacement
    // chars and the strict JSON parser then drops what would have been a valid
    // vote. Now each 'data' event is already a string with whole code points.
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      outBytes += Buffer.byteLength(chunk, "utf8");
      if (outBytes <= MAX_OUTPUT_BYTES) {
        stdout += chunk;
      } else if (!settled) {
        // Runaway output -> kill the tree and settle now (fail closed).
        killTree(child);
        finish({ ok: false, stdout, stderr, code: null, timedOut: false, error: "output-overflow" });
      }
    });
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 65536) stderr += chunk;
    });
    child.on("error", (err) => {
      finish({ ok: false, stdout, stderr, code: null, timedOut, error: err.message });
    });
    child.on("close", (code) => {
      const ok = code === 0 && !timedOut;
      finish({ ok, stdout, stderr, code, timedOut, error: timedOut ? "timeout" : code === 0 ? null : `exit ${code}` });
    });

    if (child.stdin) {
      child.stdin.on("error", () => { /* ignore EPIPE if the child exits early */ });
      child.stdin.end(input);
    }
  });
}

const CLAUDE_VOTE_SCHEMA = {
  type: "object",
  properties: {
    decision: { type: "string", enum: ["promote", "reject", "hold"] },
    confidence: { type: "string", enum: ["high", "medium", "low"] },
    reasoning: { type: "string" }
  },
  required: ["decision", "confidence", "reasoning"],
  additionalProperties: false
};

export function buildClaudeRunnerArgs({ model, includeJsonSchema = true } = {}) {
  const args = [
    "-p",
    "--safe-mode",
    "--tools", "",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--no-chrome",
    "--max-turns", "1",
    "--output-format", "json"
  ];
  if (includeJsonSchema) args.push("--json-schema", JSON.stringify(CLAUDE_VOTE_SCHEMA));
  args.push("--permission-mode", "plan", "--strict-mcp-config");
  if (model) {
    if (!/^[A-Za-z0-9._:-]+$/.test(String(model))) {
      throw new Error("Claude model name contains unsafe shell characters");
    }
    args.push("--model", model);
  }
  return args;
}

export function buildClaudeRunnerEnv({ timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const outerTimeoutMs = Math.max(3000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
  return {
    API_TIMEOUT_MS: String(Math.max(1000, outerTimeoutMs - ADAPTER_GRACE_MS)),
    CLAUDE_CODE_MAX_RETRIES: "0"
  };
}

// Real Claude runner: bounded non-interactive JSON, prompt on stdin.
// `--permission-mode plan` runs Claude READ-ONLY — it can reason, read, and
// explore but cannot edit files or otherwise change state — so untrusted card
// text in the prompt can never induce a side effect. This is the Claude-side
// equivalent of the Codex runner's `-s read-only` sandbox (Codex review
// 2026-06-15, before shadow mode goes live). The vote is a pure judgment over
// the card text; no tools needed.
async function realClaudeRunner(prompt, { timeoutMs, cwd, model } = {}) {
  const command = resolveRunnerCommand("claude");
  // cmd.exe cannot safely preserve the embedded quotes in a JSON-schema
  // argument. The .cmd/.bat fallback keeps strict whole-result parsing but
  // omits that one optional CLI constraint; native executables keep it.
  const args = buildClaudeRunnerArgs({ model, includeJsonSchema: !/\.(cmd|bat)$/i.test(command) });
  const runnerTimeoutMs = timeoutMs || DEFAULT_TIMEOUT_MS;
  return spawnCapture(command, args, {
    input: prompt,
    timeoutMs: runnerTimeoutMs,
    cwd,
    env: { ...process.env, ...buildClaudeRunnerEnv({ timeoutMs: runnerTimeoutMs }) }
  });
}

// The shape Codex is constrained to emit as its final message (so the captured
// last-message file is pure JSON and the strict parser accepts it).
const CODEX_VOTE_SCHEMA = {
  type: "object",
  properties: {
    decision: { type: "string", enum: ["promote", "reject", "hold"] },
    confidence: { type: "string", enum: ["high", "medium", "low"] },
    reasoning: { type: "string" }
  },
  // Structured-output (response_format) requires EVERY property to be listed in
  // `required` alongside additionalProperties:false — so all three are required.
  required: ["decision", "confidence", "reasoning"],
  additionalProperties: false
};

// Track temp files this process created so a Ctrl-C / crash exit between create
// and cleanup does not leak them in os.tmpdir() forever. The set is per-process
// in-memory only; nothing is persisted.
const CODEX_TMP_FILES = new Set();
let codexCleanupHookInstalled = false;
function installCodexCleanupHook() {
  if (codexCleanupHookInstalled) return;
  codexCleanupHookInstalled = true;
  const sweep = () => {
    for (const f of CODEX_TMP_FILES) {
      try { fs.unlinkSync(f); } catch { /* best effort */ }
    }
    CODEX_TMP_FILES.clear();
  };
  process.on("exit", sweep);
  // SIGINT/SIGTERM also exits Node; sweep then rethrow the default behaviour by
  // exiting with the conventional code so we do not silently swallow signals.
  process.on("SIGINT", () => { sweep(); process.exit(130); });
  process.on("SIGTERM", () => { sweep(); process.exit(143); });
}

// Try to unlink a temp file now, retrying briefly if Windows still holds it
// open (EBUSY/EPERM) because a killed grandchild process hasn't fully released
// the handle yet. Drops the path from the cleanup set on success.
function unlinkTempEventually(file) {
  const attempt = (tries) => {
    try {
      fs.unlinkSync(file);
      CODEX_TMP_FILES.delete(file);
    } catch (err) {
      const code = err && err.code;
      if ((code === "EBUSY" || code === "EPERM" || code === "EACCES") && tries > 0) {
        setTimeout(() => attempt(tries - 1), 250).unref?.();
      } else if (code === "ENOENT") {
        CODEX_TMP_FILES.delete(file);
      }
      // Other errors: leave the path tracked so the exit hook can sweep it.
    }
  };
  attempt(8); // ~2s of retries; the exit hook is the final safety net.
}

// Real Codex runner: `codex exec` under the read-only sandbox, prompt on stdin,
// final message constrained by `--output-schema` and captured via `-o`. The temp
// files are best-effort deleted, with retries for Windows handle release and a
// process-exit sweeper as a final safety net. Returns stdout = the final message
// when available, else the raw stdout, so the shared strict parser handles both.
async function realCodexRunner(prompt, { timeoutMs, cwd, model } = {}) {
  installCodexCleanupHook();
  const id = crypto.randomUUID();
  const tmpOut = path.join(os.tmpdir(), `council-codex-${id}.txt`);
  const tmpSchema = path.join(os.tmpdir(), `council-codex-schema-${id}.json`);
  CODEX_TMP_FILES.add(tmpOut);
  CODEX_TMP_FILES.add(tmpSchema);
  try { fs.writeFileSync(tmpSchema, JSON.stringify(CODEX_VOTE_SCHEMA), "utf8"); } catch { /* parser still fails closed */ }
  const args = ["exec", "--skip-git-repo-check", "--color", "never", "-s", "read-only", "--ephemeral", "--output-schema", tmpSchema, "-o", tmpOut];
  if (model) args.push("-m", model);
  args.push("-"); // read the prompt from stdin
  const res = await spawnCapture("codex.cmd", args, { input: prompt, timeoutMs, cwd });
  let message = "";
  try { message = fs.readFileSync(tmpOut, "utf8"); } catch { /* no last-message file */ }
  unlinkTempEventually(tmpOut);
  unlinkTempEventually(tmpSchema);
  const stdout = message && message.trim() ? message : res.stdout;
  return { ...res, stdout };
}

// Real Antigravity runner: `agy --print` in `--mode plan` (read-only, the agy
// equivalent of Codex's `-s read-only` sandbox), final message constrained by
// `--json-schema` and returned inside the `--output-format json` envelope.
//
// SECURITY — this is the ONE runner that puts the prompt on the command line
// rather than stdin, because agy's stdin path (`--input-format stream-json`)
// does not accept a plain prompt. The invariant the stdin rule protects still
// holds by a different mechanism: `agy` resolves to a native .exe, so
// spawnCapture takes the no-shell path and Node passes each argv element to
// CreateProcess verbatim — untrusted card text cannot break quoting or reach a
// shell. The length guard below keeps the prompt well inside the Windows
// command-line limit; an oversized prompt fails closed to a no-vote.
const ANTIGRAVITY_MAX_PROMPT_CHARS = 8000;
const ANTIGRAVITY_ATTEMPTS = 3;
// Below this much remaining budget a retry cannot finish, so the loop stops
// rather than starting an attempt the outer guard will cut off mid-flight.
const ANTIGRAVITY_MIN_ATTEMPT_MS = 15000;
const ANTIGRAVITY_BACKOFF_MS = 1000;

async function realAntigravityRunner(prompt, { timeoutMs, cwd, model } = {}) {
  if (typeof prompt !== "string" || prompt.length > ANTIGRAVITY_MAX_PROMPT_CHARS) {
    return { ok: false, stdout: "", stderr: "", code: null, timedOut: false, error: "prompt too large for the antigravity runner" };
  }
  installCodexCleanupHook();
  const id = crypto.randomUUID();
  const tmpSchema = path.join(os.tmpdir(), `council-antigravity-schema-${id}.json`);
  CODEX_TMP_FILES.add(tmpSchema);
  try { fs.writeFileSync(tmpSchema, JSON.stringify(CODEX_VOTE_SCHEMA), "utf8"); } catch { /* parser still fails closed */ }
  const runnerTimeoutMs = timeoutMs || DEFAULT_TIMEOUT_MS;
  if (model && !/^[A-Za-z0-9._:-]+$/.test(String(model))) {
    throw new Error("Antigravity model name contains unsafe shell characters");
  }
  const buildArgs = (budgetMs) => {
    const args = [
      "--print", prompt,
      "--mode", "plan",
      "--output-format", "json",
      "--json-schema", tmpSchema,
      "--disable-slash-commands",
      "--print-timeout", `${Math.max(1, Math.round(budgetMs / 1000))}s`
    ];
    if (model) args.push("--model", model);
    return args;
  };
  // The eligibility check in front of every agy run fails transiently on a reset
  // connection (observed 4 times in a row on 2026-08-19, then succeeded). It
  // exits 0 while doing so, so the error text is the only signal. Retry that one
  // failure; every other outcome is returned as-is and fails closed upstream.
  //
  // Retries share ONE budget — getVote's settleWithin cuts the whole runner off
  // at ~timeoutMs, so attempts that ignored the deadline would never actually
  // run. A failed eligibility check returns in ~2s, which is what leaves room
  // for a second and third try inside the same budget.
  const deadline = Date.now() + runnerTimeoutMs;
  let res = null;
  for (let attempt = 0; attempt < ANTIGRAVITY_ATTEMPTS; attempt += 1) {
    const remaining = deadline - Date.now();
    if (remaining < ANTIGRAVITY_MIN_ATTEMPT_MS) break;
    res = await spawnCapture(resolveRunnerCommand("agy"), buildArgs(remaining), { timeoutMs: remaining, cwd });
    const transient = `${res.stdout || ""}${res.stderr || ""}`.includes("Eligibility check failed");
    if (!transient) break;
    res = { ...res, ok: false, error: "antigravity eligibility check failed" };
    await new Promise((resolve) => { setTimeout(resolve, ANTIGRAVITY_BACKOFF_MS).unref?.(); });
  }
  unlinkTempEventually(tmpSchema);
  return res || { ok: false, stdout: "", stderr: "", code: null, timedOut: false, error: "no antigravity attempt fit in the vote budget" };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function truncate(text, max = 4000) {
  if (typeof text !== "string") return "";
  return text.length > max ? text.slice(0, max) : text;
}

function noVote(agent, durationMs, error, raw) {
  return { agent, ok: false, vote: null, error: error || "no-vote", durationMs, raw: truncate(raw) };
}

// Grace beyond the runner's own timeout: the real runner (spawnCapture) settles
// itself at timeoutMs, so this only catches a custom/injected runner that
// ignores its timeout entirely.
const ADAPTER_GRACE_MS = 2000;

// Run a runner thunk and GUARANTEE it settles within `ms`, never throwing: a
// synchronous throw, a rejected promise, or a runner that never settles all
// resolve to a uniform ok:false result. This makes the council's liveness
// independent of the runner implementation (defense in depth on top of the real
// runner's own timeout).
function settleWithin(thunk, ms) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(
      () => finish({ ok: false, stdout: "", stderr: "", code: null, timedOut: true, error: "adapter-timeout" }),
      ms
    );
    try {
      Promise.resolve(thunk()).then(
        (r) => finish(r),
        (e) => finish({ ok: false, stdout: "", stderr: "", code: null, timedOut: false, error: `runner threw: ${e && e.message ? e.message : e}` })
      );
    } catch (e) {
      finish({ ok: false, stdout: "", stderr: "", code: null, timedOut: false, error: `runner threw: ${e && e.message ? e.message : e}` });
    }
  });
}

// Run one agent's vote. `runner(prompt, opts)` must resolve to a spawnCapture-
// shaped result (never throw); any unclean result, or any output without a
// valid vote, fails closed to a no-vote. The whole body is guarded so even an
// unexpected throw degrades to a no-vote rather than propagating.
async function getVote(agent, parse, runner, card, opts) {
  const started = Date.now();
  const elapsed = () => Date.now() - started;
  try {
    const prompt = buildVotePrompt(card, opts.lens);
    const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;
    const res = await settleWithin(
      () => runner(prompt, { timeoutMs, cwd: opts.cwd, model: opts.model }),
      timeoutMs + ADAPTER_GRACE_MS
    );
    if (!res || res.ok !== true || res.timedOut === true) {
      const why = !res ? "runner returned nothing" : res.timedOut ? "timeout" : (res.error || "agent run failed");
      return noVote(agent, elapsed(), why, res && res.stdout);
    }
    const vote = parse(res.stdout);
    if (!vote) return noVote(agent, elapsed(), "no valid vote in agent output", res.stdout);
    return { agent, ok: true, vote, error: null, durationMs: elapsed(), raw: truncate(res.stdout) };
  } catch (err) {
    return noVote(agent, elapsed(), `engine error: ${err && err.message ? err.message : err}`, null);
  }
}

// Get Claude's vote. opts.runner overrides the real CLI runner (tests inject a
// fake); opts.timeoutMs / opts.cwd / opts.model tune the real runner.
export async function getClaudeVote(card, opts = {}) {
  const runner = opts.runner || realClaudeRunner;
  return getVote("claude", parseClaudeOutput, runner, card, { ...opts, model: opts.claudeModel || opts.model });
}

// Get Codex's vote. opts.runner overrides the real CLI runner.
export async function getCodexVote(card, opts = {}) {
  const runner = opts.runner || realCodexRunner;
  return getVote("codex", parseCodexOutput, runner, card, { ...opts, model: opts.codexModel || opts.model });
}

// Get Antigravity's vote. opts.runner overrides the real CLI runner.
export async function getAntigravityVote(card, opts = {}) {
  const runner = opts.runner || realAntigravityRunner;
  return getVote("antigravity", parseAntigravityOutput, runner, card, { ...opts, model: opts.antigravityModel || opts.model });
}

// The second council voice is Codex by default. An operator can swap the slot
// to Antigravity (opts.secondVoice = "antigravity", set from
// config.policy.councilSecondVoice by whichever pass builds voteOpts) when Codex
// is unavailable — e.g. its quota is exhausted. Only the runtime changes:
// independence still holds because the slot is never filled by Claude, and the
// returned vote carries the TRUE agent label, so verdicts, seals and ledgers
// name whoever actually voted.
export function secondVoiceName(opts = {}) {
  return String(opts.secondVoice || "codex").trim().toLowerCase() === "antigravity" ? "antigravity" : "codex";
}

export function secondVoiceFn(opts = {}) {
  return secondVoiceName(opts) === "antigravity" ? getAntigravityVote : getCodexVote;
}

// Collect both votes concurrently. Each agent uses its OWN runner — independence
// is structural: collectVotes never lets a single runner stand in for both
// sides. With no override each falls back to its distinct real CLI. Tests inject
// opts.claudeRunner / opts.codexRunner to drive each side separately. Returns
// { claude, codex } voteResults whose `.vote` fields are ready to hand straight
// to decideConsensus(claude.vote, codex.vote).
export async function collectVotes(card, opts = {}) {
  const claudeOpts = { ...opts, runner: opts.claudeRunner };
  const secondOpts = { ...opts, runner: opts.secondRunner || opts.codexRunner };
  const second = secondVoiceFn(opts);
  const [claude, codex] = await Promise.all([
    getClaudeVote(card, claudeOpts),
    second(card, secondOpts)
  ]);
  // `codex` stays the slot name every consumer already reads; `second` is the
  // same object under a runtime-neutral name. The agent label inside the vote
  // result is the one that reaches the record.
  return { claude, codex, second: codex };
}
