// SHARED BRAIN SPEAKS BOTH MCP ERAS (2026-12-03).
// Today's Claude, Antigravity and Codex use the initialize handshake; apps on
// MCP 2026-07-28 send the version on every request and probe with
// server/discover. A modern-only app could not use the old server at all.
import assert from "node:assert/strict";
import { createMcpHandler, SUPPORTED_VERSIONS } from "../src/mcp.mjs";

const out = [];
const tools = [{ name: "b_tool", inputSchema: { type: "object" } }, { name: "a_tool", inputSchema: { type: "object" } }];
const handle = createMcpHandler({
  tools,
  callTool: async (name) => { if (name === "boom") throw new Error("project is required"); return { ok: true, name }; },
  write: (m) => out.push(m)
});
const call = async (request) => { out.length = 0; await handle(request); return out[0]; };
const modern = (extra = {}) => ({ _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" }, ...extra });

// Legacy apps keep working exactly as before.
let r = await call({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
assert.equal(r.result.protocolVersion, "2025-06-18");
assert.equal((await call({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } })).result.protocolVersion, "2025-11-25");
r = await call({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
assert.deepEqual(r.result, { tools }, "legacy results are unchanged");
assert.equal(await call({ jsonrpc: "2.0", method: "notifications/initialized" }), undefined, "notifications get no reply");
console.log("PASS legacy handshake apps unchanged");

// Modern apps: discover, then stateless calls with no handshake.
r = await call({ jsonrpc: "2.0", id: "d1", method: "server/discover", params: modern() });
assert.equal(r.result.resultType, "complete");
assert.ok(r.result.supportedVersions.includes("2026-07-28") && r.result.supportedVersions.includes("2025-11-25"));
assert.ok(r.result.capabilities.tools);
assert.equal(r.result._meta["io.modelcontextprotocol/serverInfo"].name, "shared-brain-os");
assert.equal(typeof r.result.ttlMs, "number");
r = await call({ jsonrpc: "2.0", id: 4, method: "tools/list", params: modern() });
assert.equal(r.result.resultType, "complete");
assert.deepEqual(r.result.tools.map((t) => t.name), ["b_tool", "a_tool"], "same order every time");
assert.ok(r.result.ttlMs > 0 && r.result.cacheScope === "private", "list results say how long they may be cached");
r = await call({ jsonrpc: "2.0", id: 5, method: "tools/call", params: modern({ name: "a_tool", arguments: {} }) });
assert.equal(r.result.resultType, "complete");
assert.match(r.result.content[0].text, /"a_tool"/);
console.log("PASS modern apps: discover and calls with no handshake");

r = await call({ jsonrpc: "2.0", id: 6, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "1900-01-01" } } });
assert.equal(r.error.code, -32022);
assert.deepEqual(r.error.data, { supported: [...SUPPORTED_VERSIONS], requested: "1900-01-01" });
console.log("PASS an unknown version is refused with the versions we speak");

// A failing tool is a readable tool result, in both eras.
for (const params of [{ name: "boom", arguments: {} }, modern({ name: "boom", arguments: {} })]) {
  r = await call({ jsonrpc: "2.0", id: 7, method: "tools/call", params });
  assert.equal(r.error, undefined, "not a protocol error");
  assert.equal(r.result.isError, true);
  assert.equal(r.result.content[0].text, "project is required");
}
console.log("PASS a failing tool returns a readable error result");

r = await call({ jsonrpc: "2.0", id: 8, method: "nope", params: {} });
assert.equal(r.error.code, -32601);
console.log("MCP protocol tests passed.");
