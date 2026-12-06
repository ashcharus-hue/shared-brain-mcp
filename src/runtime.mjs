import { execFileSync } from "node:child_process";
import { config } from "./core.mjs";

export function runCommand(command, args, options = {}) {
  const useShell = /\.(cmd|bat)$/i.test(command);
  const runTarget = useShell ? process.env.ComSpec || "cmd.exe" : command;
  const shellCommand = command.replace(/\//g, "\\");
  const runArgs = useShell ? ["/d", "/c", ["call", shellCommand, ...args.map(quoteCmd)].join(" ")] : args;
  return execFileSync(runTarget, runArgs, {
    encoding: "utf8",
    ...(options.input === undefined ? {} : { input: options.input }),
    stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    windowsHide: true,
    // When routing through cmd.exe we pre-quote the full "/c \"call cmd args\""
    // string ourselves; without verbatim mode Node re-escapes each runArgs
    // element and mangles the already-quoted command line, so flags arrive as
    // literal quoted strings the child never sees. Matches spawnCapture in
    // council-engine.mjs.
    ...(useShell ? { windowsVerbatimArguments: true } : {}),
    timeout: options.timeout || 20000,
    // Batched adapters can return several MB of JSON; the 1 MB default
    // maxBuffer killed whole retrieval channels with ENOBUFS.
    maxBuffer: options.maxBuffer || 64 * 1024 * 1024,
    cwd: options.cwd || config.paths.root
  });
}

function quoteCmd(value) {
  const text = String(value);
  return `"${text.replace(/"/g, '""')}"`;
}
