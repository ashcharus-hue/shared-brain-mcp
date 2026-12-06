import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const positionalPortArg = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
const requestedPort = Number(process.env.SHARED_BRAIN_PANEL_PORT || positionalPortArg || 8780);
// The control panel binds loopback-only by design; there is no host override
// (the old SHARED_BRAIN_PANEL_HOST only changed this probe URL, never the bind).
const url = `http://127.0.0.1:${requestedPort}/`;
const shouldOpenDefaultBrowser = process.argv.includes("--open-default-browser");

const existing = await probe(url);
let started = false;
let pid = null;

if (!existing.ok) {
  if (existing.status || existing.code !== "ECONNREFUSED") {
    throw new Error(`Port ${requestedPort} is not serving the Shared Brain OS command deck: ${existing.error || `HTTP ${existing.status}`}`);
  }
  const child = spawn(process.execPath, ["scripts/control-panel.mjs", String(requestedPort)], {
    cwd: root,
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  child.unref();
  started = true;
  pid = child.pid;
  await waitForHealthy(url);
}

const healthy = await probe(url);
if (!healthy.ok) {
  throw new Error(`Control panel did not become healthy at ${url}: ${healthy.error || healthy.status}`);
}

if (shouldOpenDefaultBrowser) {
  openDefaultBrowser(url);
}

console.log(JSON.stringify({
  ok: true,
  url,
  started,
  pid,
  status: healthy.status,
  title: healthy.title,
  openedDefaultBrowser: shouldOpenDefaultBrowser
}, null, 2));

async function waitForHealthy(target) {
  const startedAt = Date.now();
  let latest = null;
  while (Date.now() - startedAt < 15000) {
    latest = await probe(target);
    if (latest.ok) return latest;
    await delay(300);
  }
  throw new Error(`Timed out waiting for ${target}: ${latest?.error || latest?.status || "no response"}`);
}

async function probe(target) {
  try {
    const response = await fetch(target, { signal: AbortSignal.timeout(5000) });
    const text = await response.text();
    const title = text.match(/<title>(.*?)<\/title>/i)?.[1] || "";
    return {
      ok: response.ok && /Shared Brain OS Command Deck/i.test(text),
      status: response.status,
      title
    };
  } catch (error) {
    return { ok: false, error: error.message, code: error.cause?.code || "" };
  }
}

function openDefaultBrowser(target) {
  const platform = process.platform;
  if (platform === "win32") {
    spawn("cmd", ["/c", "start", "", target], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    return;
  }
  if (platform === "darwin") {
    spawn("open", [target], { detached: true, stdio: "ignore" }).unref();
    return;
  }
  spawn("xdg-open", [target], { detached: true, stdio: "ignore" }).unref();
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
