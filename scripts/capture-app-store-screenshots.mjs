import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { addDesignExemplar, listDesignExemplars } from "../src/design-exemplars.mjs";
import { ensureDir, nowIso, slug, toPosix } from "../src/core.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = parseArgs(process.argv.slice(2));
const outputDir = path.resolve(root, args.output || path.join("data", "design-exemplar-screenshots"));

const exemplar = listDesignExemplars({ status: "approved" }).find((item) => item.id === args.id);
if (!exemplar) throw new Error(`Approved exemplar not found: ${args.id}`);
if (!args.appStoreUrl) throw new Error("--app-store-url is required.");

const html = await fetchText(args.appStoreUrl);
const candidates = extractAppStoreScreenshots(html);
let limit;
if (args.limit === undefined) {
  limit = candidates.length;
} else {
  if (!Number.isInteger(args.limit) || args.limit < 1) {
    throw new Error(`--limit must be a positive integer (got ${args.limit}).`);
  }
  limit = args.limit;
}
const selected = candidates.slice(0, limit);
if (!selected.length) throw new Error(`No App Store screenshots found for ${args.appStoreUrl}`);

const base = slug(exemplar.id.replace("/", "-"));
const dir = path.join(outputDir, exemplar.category);
ensureDir(dir);

const screenshots = [];
for (let index = 0; index < selected.length; index += 1) {
  const url = selected[index];
  const ext = extensionFromUrl(url);
  const file = path.join(dir, `${base}-appstore-screen-${String(index + 1).padStart(2, "0")}-of-${String(selected.length).padStart(2, "0")}.${ext}`);
  const bytes = await fetchBytes(url);
  fs.writeFileSync(file, bytes);
  screenshots.push({
    path: toPosix(path.relative(root, file)),
    sourceUrl: url,
    appStoreUrl: args.appStoreUrl,
    coverageMode: "app-store-screenshot-set",
    screenIndex: index + 1,
    screenCount: selected.length,
    viewport: "mobile-app-store",
    capturedAt: nowIso(),
    capturedUrl: args.appStoreUrl,
    tool: "app-store-screenshot-extractor",
    verified: true,
    clean: true,
    bytes: bytes.length,
    notes: "Official App Store product screenshot; full mobile screen/state asset."
  });
}

const existing = Array.isArray(exemplar.screenshots)
  ? exemplar.screenshots.filter((item) => item.coverageMode !== "app-store-screenshot-set")
  : [];

if (args.attach) {
  addDesignExemplar({
    ...exemplar,
    screenshots: [...existing, ...screenshots],
    status: "approved",
    approvedBy: exemplar.approvedBy || "operator"
  });
}

const result = {
  ok: true,
  id: exemplar.id,
  appStoreUrl: args.appStoreUrl,
  count: screenshots.length,
  screenshots
};

if (args.quiet) {
  console.log(`ok ${result.id} ${result.count}`);
} else {
  console.log(JSON.stringify(result, null, 2));
}

function extractAppStoreScreenshots(html) {
  const rawUrls = [...html.matchAll(/https:\/\/[^"'\\\s]+mzstatic\.com[^"'\\\s<>)]+/g)]
    .map((match) => match[0].replace(/&amp;/g, "&").replace(/[);]+$/g, ""));
  const bySource = new Map();
  for (const url of rawUrls) {
    if (!isScreenshotUrl(url)) continue;
    const key = url.replace(/\/\d+x\d+bb(?:-\d+)?\.(?:webp|jpg|png).*$/i, "");
    const previous = bySource.get(key);
    if (!previous || scoreUrl(url) > scoreUrl(previous)) bySource.set(key, url);
  }
  return [...bySource.values()].sort((a, b) => naturalScreenshotOrder(a).localeCompare(naturalScreenshotOrder(b)));
}

function isScreenshotUrl(url) {
  const match = url.match(/\/(\d+)x(\d+)bb(?:-\d+)?\.(?:webp|jpg|png)(?:$|\?)/i);
  if (!match) return false;
  const width = Number(match[1]);
  const height = Number(match[2]);
  const longSide = Math.max(width, height);
  const shortSide = Math.min(width, height);
  if (longSide < 500 || shortSide < 280) return false;
  const aspect = longSide / shortSide;
  return aspect >= 1.2 && aspect <= 2.4;
}

function scoreUrl(url) {
  const sizeMatch = url.match(/\/(\d+)x(\d+)bb(?:-\d+)?/i);
  const pixels = sizeMatch ? Number(sizeMatch[1]) * Number(sizeMatch[2]) : 0;
  const jpgPenalty = /\.jpg(?:$|\?)/i.test(url) ? -1 : 0;
  return pixels + jpgPenalty;
}

function naturalScreenshotOrder(url) {
  return decodeURIComponent(url).split("/").slice(-2).join("/");
}

function extensionFromUrl(url) {
  const match = url.match(/\.(webp|jpg|jpeg|png)(?:$|\?)/i);
  return (match?.[1] || "webp").toLowerCase().replace("jpeg", "jpg");
}

async function fetchText(url) {
  const response = await fetch(url, { headers: { "user-agent": "Mozilla/5.0" } });
  if (!response.ok) throw new Error(`Failed to fetch ${url}: ${response.status}`);
  return response.text();
}

async function fetchBytes(url) {
  const response = await fetch(url, { headers: { "user-agent": "Mozilla/5.0" } });
  if (!response.ok) throw new Error(`Failed to download ${url}: ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

function parseArgs(rawArgs) {
  const parsed = { attach: false };
  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index];
    if (arg === "--attach") parsed.attach = true;
    else if (arg === "--quiet") parsed.quiet = true;
    else if (arg.startsWith("--id=")) parsed.id = arg.slice("--id=".length);
    else if (arg === "--id") parsed.id = rawArgs[++index];
    else if (arg.startsWith("--app-store-url=")) parsed.appStoreUrl = arg.slice("--app-store-url=".length);
    else if (arg === "--app-store-url") parsed.appStoreUrl = rawArgs[++index];
    else if (arg.startsWith("--limit=")) parsed.limit = Number(arg.slice("--limit=".length));
    else if (arg === "--limit") parsed.limit = Number(rawArgs[++index]);
    else if (arg.startsWith("--output=")) parsed.output = arg.slice("--output=".length);
    else if (arg === "--output") parsed.output = rawArgs[++index];
  }
  return parsed;
}
