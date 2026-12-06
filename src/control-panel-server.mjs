import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ROOT_DIR } from "./core.mjs";
import { toolRecall } from "./tool-retrieval.mjs";
import { toolSearch, toolStatus } from "./tool-query.mjs";
import {
  readAutomationStatus,
  readDreamRuns
} from "./dream-maintenance.mjs";
import {
  toolHealth,
  toolPrep,
  toolReviewQueue
} from "./tool-maintenance.mjs";
import { toolOptimize } from "./optimization-analyzer.mjs";
import {
  buildDashboardDiagnostics,
  buildMaintainerDashboardSnapshot,
  dashboardEvents as snapshotDashboardEvents,
  runDashboardDream,
  runDashboardRepair
} from "./maintainer-dashboard-snapshot.mjs";

const PUBLIC_DIR = path.join(ROOT_DIR, "public");
const INDEX_FILE = path.join(PUBLIC_DIR, "control-panel.html");
const TOKEN_PLACEHOLDER = "__PANEL_TOKEN__";
const STATIC_TYPES = new Map([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "application/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".png", "image/png"],
  [".webp", "image/webp"],
  [".svg", "image/svg+xml"],
  [".ico", "image/x-icon"]
]);

// ---------------------------------------------------------------------------
// Security gate (audit 2026-06-16). The control panel is a LOCAL web front end
// to a system that can write durable knowledge and run autonomous maintenance,
// so it is protected against the localhost-control-plane threats:
//   - DNS-rebinding: every route requires a loopback Host header.
//   - CSRF / cross-origin POST: /api requests require a custom X-Panel-Token
//     header (a per-launch secret only the same-origin page can read; a cross-
//     site page cannot set a custom header without a CORS preflight the server
//     never approves); state-changing POSTs also reject a foreign Origin and
//     require a JSON content-type (kills the text/plain "simple request" path).
//   - Local processes / other accounts: the token gate covers all /api routes.
// The index/static shell is served token-less (it carries the token to the page)
// but is still loopback-gated, so a rebound origin can never read the token.

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "0000:0000:0000:0000:0000:0000:0000:0001"]);

// True iff the Host header names a loopback address (port ignored). Defeats
// DNS-rebinding, where the browser sends the attacker's hostname as Host.
export function isLoopbackHost(hostHeader) {
  if (typeof hostHeader !== "string" || !hostHeader.trim()) return false;
  let host = hostHeader.trim().toLowerCase();
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    host = end > 0 ? host.slice(1, end) : host.slice(1);
  } else {
    host = host.split(":")[0];
  }
  return LOOPBACK_HOSTS.has(host);
}

function tokenEquals(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string") return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

// Decide whether an /api request is allowed. Returns { ok } or { ok:false,
// status, reason }. Self-contained (re-checks Host) so it is the single gate a
// caller must pass; exported for direct unit testing.
export function checkApiAccess(req, token) {
  const headers = (req && req.headers) || {};
  const method = (req && req.method) || "GET";
  if (!isLoopbackHost(headers.host)) {
    return { ok: false, status: 403, reason: "forbidden: non-loopback host" };
  }
  if (!tokenEquals(headers["x-panel-token"], token)) {
    return { ok: false, status: 401, reason: "unauthorized: missing or invalid panel token" };
  }
  if (method !== "GET" && method !== "HEAD") {
    const origin = headers.origin;
    if (typeof origin === "string" && origin && origin !== `http://${headers.host}`) {
      return { ok: false, status: 403, reason: "forbidden: cross-origin request" };
    }
    if (!/^application\/json\b/i.test(String(headers["content-type"] || ""))) {
      return { ok: false, status: 415, reason: "unsupported media type: application/json required" };
    }
  }
  return { ok: true };
}

// Defense-in-depth response headers for every response.
export function secureHeaders(extra = {}) {
  return {
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "content-security-policy": "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    ...extra
  };
}

// Only the explicit queue-review fields may come from the (untrusted) request
// body; provenance is set server-side by the caller. Prevents argument injection
// and prototype pollution via the body.
export function pickQueueArgs(body) {
  const out = {};
  if (body && typeof body === "object" && !Array.isArray(body)) {
    // destination/nextAction/reason are legitimate queue-review fields the client
    // sends on approve/reject; toolReviewQueue sanitizes them via oneLineField, so
    // the allowlist must pass them (their absence silently dropped the operator's
    // memory-type/destination choice — regression from the security hardening).
    for (const key of ["action", "proposalId", "proposalTitle", "status", "destination", "nextAction", "reason", "limit", "includeClosed"]) {
      if (Object.prototype.hasOwnProperty.call(body, key)) out[key] = body[key];
    }
  }
  return out;
}

// Clamp a request `limit` to a sane positive integer. A negative/zero/NaN value
// falls back to the default; a huge value is capped so an unbounded query cannot
// force a full-file read / large allocation (audit findings CP-13/17/20).
export function clampLimit(raw, fallback, max = 2000) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(Math.floor(n), max);
}

function json(res, status, payload) {
  res.writeHead(status, secureHeaders({ "content-type": "application/json; charset=utf-8" }));
  res.end(JSON.stringify(payload, null, 2));
}

function serveIndex(res, token) {
  const html = fs.readFileSync(INDEX_FILE, "utf8").split(TOKEN_PLACEHOLDER).join(token);
  res.writeHead(200, secureHeaders({ "content-type": "text/html; charset=utf-8" }));
  res.end(html);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let byteLength = 0;
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      // Count BYTES, not UTF-16 code units: a multi-byte UTF-8 body can be
      // several times its string length in memory, so a char-based cap fails
      // to bound real bytes received.
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      byteLength += buf.length;
      if (byteLength > 1024 * 1024) {
        settle(reject, new Error("Request body too large."));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on("error", (err) => settle(reject, err));
    req.on("end", () => {
      if (settled) return;
      const data = Buffer.concat(chunks).toString("utf8");
      if (!data.trim()) {
        settle(resolve, {});
        return;
      }
      try {
        settle(resolve, JSON.parse(data));
      } catch (error) {
        settle(reject, error);
      }
    });
  });
}

function servePublicFile(req, res, url) {
  if (req.method !== "GET" || url.pathname.startsWith("/api/")) {
    return false;
  }
  const requestedPath = decodeURIComponent(url.pathname);
  const normalizedPath = path.normalize(requestedPath).replace(/^([/\\])+/, "");
  const filePath = path.resolve(PUBLIC_DIR, normalizedPath);
  if (!filePath.startsWith(`${PUBLIC_DIR}${path.sep}`)) {
    return false;
  }
  // statSync can throw on a race (file removed between existsSync and statSync)
  // or on a permission error; treat any failure as 'not a servable file'
  // rather than letting it bubble to the route() 500 handler.
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return false;
    }
  } catch {
    return false;
  }
  // Resolve symlinks and re-check containment, so a symlink inside public/ cannot
  // point at and serve a file outside the web root (audit finding CP-12).
  try {
    const realRoot = fs.realpathSync(PUBLIC_DIR);
    const realFile = fs.realpathSync(filePath);
    if (realFile !== realRoot && !realFile.startsWith(`${realRoot}${path.sep}`)) {
      return false;
    }
  } catch {
    return false;
  }
  // The index is served only through the token-injecting path, never as a raw
  // static file (otherwise the token placeholder would leak unreplaced).
  if (path.extname(filePath).toLowerCase() === ".html") {
    return false;
  }
  const contentType = STATIC_TYPES.get(path.extname(filePath).toLowerCase()) || "application/octet-stream";
  res.writeHead(200, secureHeaders({ "content-type": contentType }));
  // Attach an error listener BEFORE piping: an unhandled stream 'error' on a
  // long-lived server takes the whole control-panel daemon down. Headers
  // already fired, so the best we can do is log and destroy the socket.
  const stream = fs.createReadStream(filePath);
  stream.on("error", (err) => {
    try {
      console.error("[control-panel] static stream error:", err && err.stack ? err.stack : err);
    } catch {}
    try { res.destroy(err); } catch {}
  });
  stream.pipe(res);
  return true;
}

async function route(req, res, ctx) {
  const { token } = ctx;
  try {
    // Parse the URL INSIDE the try: a malformed req.url makes `new URL` throw,
    // and without this guard the route() promise rejects unhandled, leaving
    // the socket hung until timeout and logging an unhandled-rejection.
    const url = new URL(req.url, "http://127.0.0.1");
    // Loopback Host gate on EVERY route (incl. the index that carries the token)
    // — blocks DNS-rebinding from even reading the page.
    if (!isLoopbackHost(req.headers.host)) {
      json(res, 403, { error: "forbidden" });
      return;
    }
    // Token + origin + content-type gate on all /api routes.
    if (url.pathname.startsWith("/api/")) {
      const access = checkApiAccess(req, token);
      if (!access.ok) {
        json(res, access.status, { error: access.reason });
        return;
      }
    }
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/control-panel.html")) {
      serveIndex(res, token);
      return;
    }
    if (servePublicFile(req, res, url)) {
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/status") {
      json(res, 200, await toolStatus());
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/snapshot") {
      json(res, 200, await buildMaintainerDashboardSnapshot({
        root: ROOT_DIR,
        diagnosticLimit: clampLimit(url.searchParams.get("diagnosticLimit"), 500),
        optimizeLimit: clampLimit(url.searchParams.get("optimizeLimit"), 80),
        queueLimit: clampLimit(url.searchParams.get("queueLimit"), 24),
        dreamLimit: clampLimit(url.searchParams.get("dreamLimit"), 8),
        eventLimit: clampLimit(url.searchParams.get("eventLimit"), 24)
      }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/health") {
      json(res, 200, await toolHealth({ writeDashboard: false }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/automations") {
      json(res, 200, readAutomationStatus());
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/dream-runs") {
      json(res, 200, { ok: true, runs: readDreamRuns({ limit: clampLimit(url.searchParams.get("limit"), 10) }) });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/events") {
      json(res, 200, {
        ok: true,
        events: snapshotDashboardEvents({ root: ROOT_DIR, limit: clampLimit(url.searchParams.get("limit"), 24) })
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/diagnostics") {
      const limit = clampLimit(url.searchParams.get("limit"), 500);
      json(res, 200, buildDashboardDiagnostics({ limit }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/optimize") {
      json(res, 200, toolOptimize({ limit: clampLimit(url.searchParams.get("limit"), 80) }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/queue") {
      json(res, 200, await toolReviewQueue({ action: "list", limit: clampLimit(url.searchParams.get("limit"), 20) }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/queue") {
      const body = await readBody(req);
      // Only allowlisted fields from the body; provenance is server-controlled
      // and placed AFTER so the body cannot override it.
      json(res, 200, await toolReviewQueue({
        ...pickQueueArgs(body),
        agent: "command-deck",
        source: "Command deck queue review"
      }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/dream") {
      json(res, 200, await runDashboardDream(await readBody(req)));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/search") {
      json(res, 200, await toolSearch(await readBody(req)));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/recall") {
      json(res, 200, await toolRecall(await readBody(req)));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/prep") {
      json(res, 200, await toolPrep(await readBody(req)));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/repair") {
      json(res, 200, await runDashboardRepair(await readBody(req)));
      return;
    }
    json(res, 404, { error: "Not found" });
  } catch (error) {
    // Never leak internal detail (filesystem paths, usernames, parser internals)
    // to the client; log it server-side instead.
    console.error("[control-panel] request error:", error && error.stack ? error.stack : error);
    json(res, 500, { error: "internal error" });
  }
}

function listen(port, host, ctx) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => route(req, res, ctx));
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}

export async function startControlPanel({ port = 8765, host = "127.0.0.1" } = {}) {
  // Per-launch secret: injected into the served page so the same-origin client
  // can send it as X-Panel-Token; a cross-site or local non-browser caller cannot
  // obtain it.
  const token = crypto.randomBytes(32).toString("hex");
  // Bind ONLY the requested port and fail loudly on conflict — never silently
  // move the control surface to another port where it could collide with (or be
  // shadowed by) an unrelated process (audit finding CP-18). Report the TRUE
  // bound port (matters when port === 0 for an ephemeral test bind).
  const server = await listen(Number(port), host, { token });
  const boundPort = server.address().port;
  return { server, host, port: boundPort, url: `http://${host}:${boundPort}/`, token };
}
