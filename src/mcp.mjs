import readline from "node:readline";
import { SERVER_INFO } from "./core.mjs";

/* SPEAKS BOTH MCP ERAS (2026-12-03).
   MCP 2026-07-28 dropped the initialize handshake: every request carries its
   protocol version in params._meta, servers MUST answer server/discover, and
   a modern-only client cannot use a server that only knows initialize. This
   server is "dual-era": an initialize request is served as before (legacy),
   and a request carrying the modern _meta keys is served statelessly. */
export const MODERN_VERSIONS = Object.freeze(["2026-07-28"]);
export const LEGACY_VERSIONS = Object.freeze(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);
export const SUPPORTED_VERSIONS = Object.freeze([...MODERN_VERSIONS, ...LEGACY_VERSIONS]);
const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const SERVER_INFO_KEY = "io.modelcontextprotocol/serverInfo";
const UNSUPPORTED_PROTOCOL_VERSION = -32022;
const LIST_TTL_MS = 5 * 60 * 1000;
const CAPABILITIES = Object.freeze({ tools: { listChanged: false } });
const INSTRUCTIONS = "Shared Brain OS: cross-agent memory for Claude, Antigravity and Codex. "
  + "At session start call shared_brain_handoff resume for the project; before editing files another agent may be "
  + "working on, call shared_brain_claim; at session end call shared_brain_handoff save.";

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function sendError(id, code, message, data) {
  send({ jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } });
}

/** The version a request declares, or null for a legacy (handshake) request. */
export function requestedVersion(params) {
  const v = params?._meta?.[VERSION_KEY];
  return typeof v === "string" && v ? v : null;
}

/** Modern results carry resultType and the server's identity; legacy ones are unchanged. */
export function shapeResult(result, modernVersion, { cacheable = false } = {}) {
  if (!modernVersion) return result;
  return {
    ...result,
    resultType: "complete",
    ...(cacheable ? { ttlMs: LIST_TTL_MS, cacheScope: "private" } : {}),
    _meta: { ...(result?._meta || {}), [SERVER_INFO_KEY]: SERVER_INFO }
  };
}

function toolText(result) {
  return typeof result === "string" ? result : JSON.stringify(result, null, 2);
}

export function createMcpHandler({ tools, callTool, write = send }) {
  const reply = (id, result) => write({ jsonrpc: "2.0", id, result });
  const fail = (id, code, message, data) =>
    write({ jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } });

  return async function handleRequest(request) {
    const { id, method, params } = request || {};
    const isNotification = id === undefined;
    try {
      if (isNotification) return; // JSON-RPC notifications (including notifications/initialized) must never receive a reply.

      const version = requestedVersion(params);
      if (version && !SUPPORTED_VERSIONS.includes(version)) {
        fail(id, UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", {
          supported: [...SUPPORTED_VERSIONS], requested: version
        });
        return;
      }

      if (method === "server/discover") {
        reply(id, {
          resultType: "complete",
          supportedVersions: [...SUPPORTED_VERSIONS],
          capabilities: CAPABILITIES,
          instructions: INSTRUCTIONS,
          ttlMs: LIST_TTL_MS,
          cacheScope: "private",
          _meta: { [SERVER_INFO_KEY]: SERVER_INFO }
        });
        return;
      }
      if (method === "initialize") {
        // Legacy handshake: agree on the client's version when we know it.
        const asked = params?.protocolVersion;
        reply(id, {
          protocolVersion: LEGACY_VERSIONS.includes(asked) ? asked : LEGACY_VERSIONS[0],
          capabilities: CAPABILITIES,
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS
        });
        return;
      }
      const modern = version && MODERN_VERSIONS.includes(version) ? version : null;

      if (method === "ping") {
        reply(id, shapeResult({}, modern));
        return;
      }
      if (method === "tools/list") {
        reply(id, shapeResult({ tools }, modern, { cacheable: true }));
        return;
      }
      if (method === "tools/call") {
        const name = params?.name;
        const args = params?.arguments || {};
        try {
          const result = await callTool(name, args);
          reply(id, shapeResult({ content: [{ type: "text", text: toolText(result) }] }, modern));
        } catch (error) {
          // A failing tool is a tool result the model can read and correct,
          // not a protocol error (MCP SEP-1303).
          console.error(error.stack || error.message);
          reply(id, shapeResult({ content: [{ type: "text", text: error.message }], isError: true }, modern));
        }
        return;
      }
      fail(id, -32601, `Method not found: ${method}`);
    } catch (error) {
      console.error(error.stack || error.message);
      if (!isNotification) fail(id, -32000, error.message);
    }
  };
}

export function startMcpServer({ tools, callTool }) {
  const handleRequest = createMcpHandler({ tools, callTool });
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    let request;
    try {
      request = JSON.parse(trimmed);
    } catch (error) {
      sendError(null, -32700, `Parse error: ${error.message}`);
      return;
    }
    if (Array.isArray(request)) {
      if (!request.length) {
        sendError(null, -32600, "Invalid Request: empty JSON-RPC batch");
        return;
      }
      for (const item of request) {
        await handleRequest(item);
      }
      return;
    }
    await handleRequest(request);
  });
}
