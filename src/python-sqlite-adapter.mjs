import { config } from "./core.mjs";
import { runCommand } from "./runtime.mjs";

export function runPythonText(code, args = [], options = {}) {
  return runCommand(config.commands.python, ["-c", code, ...args.map(String)], {
    timeout: Number(options.timeoutMs || options.timeout || 60000),
    input: options.input
  });
}

export function runPythonJson(code, args = [], options = {}) {
  const output = runPythonText(code, args, options);
  try {
    return JSON.parse(output);
  } catch (error) {
    const label = options.label || "python sqlite adapter";
    const preview = String(output || "").slice(0, 300).replace(/\s+/g, " ");
    throw new Error(`${label} returned invalid JSON: ${error.message}${preview ? ` (${preview})` : ""}`);
  }
}

// Payloads ride stdin instead of argv: large batches previously exceeded the
// Windows command-line length ceiling, failing whole retrieval channels. The
// shim rebuilds sys.argv so existing snippets keep reading sys.argv[1].
const STDIN_PAYLOAD_SHIM = 'import sys as _shim_sys\n_shim_sys.argv = [_shim_sys.argv[0] if _shim_sys.argv else "-c", _shim_sys.stdin.buffer.read().decode("utf-8")]\n';

export function runPythonJsonPayload(code, payload, options = {}) {
  return runPythonJson(STDIN_PAYLOAD_SHIM + code, [], { ...options, input: JSON.stringify(payload) });
}
