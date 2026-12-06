import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const serverPath = path.resolve(projectRoot, "server.mjs");
const CONSUMER_TOOLS = [
  "shared_brain_status",
  "shared_brain_search",
  "shared_brain_recall",
  "shared_brain_read",
  "shared_brain_remember",
  "shared_brain_improve",
  "shared_brain_supersede",
  "shared_brain_request_forget",
  "shared_brain_design_gate",
  "shared_brain_context_packet",
  "shared_brain_handoff"
];

function startServer(env = {}) {
  const child = spawn(process.execPath, [serverPath], {
    stdio: ["pipe", "pipe", "pipe"],
    cwd: projectRoot,
    env: { ...process.env, ...env }
  });

  let id = 1;
  let stdoutBuffer = "";
  const pending = new Map();

  function request(method, params = {}) {
    const requestId = id++;
    const payload = { jsonrpc: "2.0", id: requestId, method, params };
    child.stdin.write(JSON.stringify(payload) + "\n");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error(`Timed out waiting for ${method}`));
      }, 10000);
      pending.set(requestId, { resolve, reject, timer });
    });
  }

  child.stdout.on("data", (chunk) => {
    stdoutBuffer += chunk.toString("utf8");
    const lines = stdoutBuffer.split(/\r?\n/);
    stdoutBuffer = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      const entry = pending.get(message.id);
      if (!entry) continue;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.reject(new Error(message.error.message));
      else if (message.result?.isError) entry.reject(new Error(message.result.content?.[0]?.text || "Tool error"));
      else entry.resolve(message.result);
    }
  });

  child.stderr.on("data", (chunk) => process.stderr.write(chunk));
  child.on("error", (error) => {
    for (const [requestId, entry] of pending) {
      pending.delete(requestId);
      clearTimeout(entry.timer);
      entry.reject(new Error(`MCP smoke server failed to start: ${error.message}`));
    }
  });
  child.on("exit", () => {
    for (const [requestId, entry] of pending) {
      pending.delete(requestId);
      clearTimeout(entry.timer);
      entry.reject(new Error("MCP smoke server exited before replying"));
    }
  });

  return {
    request,
    close() {
      child.kill();
    }
  };
}

async function withServer(env, fn) {
  const server = startServer(env);
  try {
    return await fn(server.request);
  } finally {
    server.close();
  }
}

const full = await withServer({ SHARED_BRAIN_TOOL_SURFACE: "full" }, async (request) => {
  const init = await request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "smoke", version: "0" } });
  const list = await request("tools/list");
  const status = await request("tools/call", { name: "shared_brain_status", arguments: {} });
  const tools = list.tools.map((tool) => tool.name);
  assert.ok(tools.includes("shared_brain_status"));
  assert.ok(tools.includes("shared_brain_optimize"));
  assert.ok(tools.includes("shared_brain_health"));
  assert.ok(tools.includes("shared_brain_source_ingest"));
  return { init, toolCount: tools.length, status };
});

const consumer = await withServer({ SHARED_BRAIN_TOOL_SURFACE: "consumer" }, async (request) => {
  await request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "smoke-consumer", version: "0" } });
  const list = await request("tools/list");
  const tools = list.tools.map((tool) => tool.name);
  assert.deepEqual([...tools].sort(), [...CONSUMER_TOOLS].sort());
  assert.ok(!tools.includes("shared_brain_optimize"));
  assert.ok(!tools.includes("shared_brain_health"));
  assert.ok(!tools.includes("shared_brain_source_ingest"));
  assert.ok(!tools.includes("shared_brain_answer_diagnostic"));
  await request("tools/call", { name: "shared_brain_status", arguments: {} });
  return { toolCount: tools.length, tools };
});

console.log(JSON.stringify({ full, consumer }, null, 2));
