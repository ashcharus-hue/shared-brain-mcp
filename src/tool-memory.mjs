import { audit } from "./audit.mjs";
import { config, fileStamp, slug } from "./core.mjs";
import { refreshMemoryCacheFromIndex, searchMemory, storeMemory } from "./memory-sync.mjs";
import { redactSensitiveText } from "./safety.mjs";

export async function toolSyncMemory(args) {
  const items = Array.isArray(args.items) && args.items.length ? args.items : [
    {
      key: "shared-brain/front-door-policy",
      value: "Shared Brain OS is the first path for Codex durable knowledge reads, searches, writes, routing, proposals, and promotions."
    },
    {
      key: "shared-brain/memory-cache-role",
      value: "Memory cache is a fast cache from durable sources; Obsidian, LLM Wiki, MemPalace, Knowledge Graph, skills, and logs remain the source stores."
    }
  ];
  const includePii = args.redactPii === false ? false : true;
  const stored = [];
  const skipped = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const hasTitleOrKey = (item && (item.key || (typeof item.title === "string" && item.title.trim())));
    const rawValue = item && (item.value || item.content);
    if (!hasTitleOrKey || !rawValue || !String(rawValue).trim()) {
      skipped.push({ index: i, reason: !hasTitleOrKey ? "missing key/title" : "empty value" });
      continue;
    }
    const key = item.key || `shared-brain/${slug(item.title)}-${fileStamp()}-${i}`;
    const value = redactSensitiveText(String(rawValue), { includePii });
    const output = storeMemory(key, value, item.tags || "shared-brain,cache,user-memory");
    stored.push({ key, output: output.trim().slice(0, 6000) });
  }
  // No explicit items = a full refresh: policy items plus every index section
  // dated within the cache window.
  const refreshed = Array.isArray(args.items) && args.items.length
    ? null
    : refreshMemoryCacheFromIndex({ maxAgeDays: Number(config.policy?.memoryCacheMaxAgeDays) || 30 });
  const verification = searchMemory("Shared Brain OS front door durable knowledge", 3);
  if (!verification.some((entry) => entry.key === "shared-brain/front-door-policy")) {
    throw new Error("Memory cache sync verification failed: shared-brain/front-door-policy was not retrievable.");
  }
  const event = audit({
    action: "sync-memory",
    destination: "memory cache",
    source: args.source || "durable Shared Brain OS policy",
    reason: args.reason || "Refresh memory cache from approved durable sources.",
    confidence: args.confidence || "high",
    agent: args.agent,
    target: "memory cache",
    backup: null
  });
  return { ok: true, stored, skipped, ...(refreshed ? { refreshed: { candidates: refreshed.candidates, stored: refreshed.stored, ok: refreshed.ok } } : {}), verification, audit: event };
}
