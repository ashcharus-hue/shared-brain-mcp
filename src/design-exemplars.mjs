import path from "node:path";
import { config, nowIso, slug, toPosix } from "./core.mjs";
import { appendJsonl, readJsonl } from "./evidence-ledger.mjs";

const EXEMPLAR_STATUSES = ["proposed", "approved", "retired"];

export function designExemplarsPath() {
  return path.join(config.paths.root, "data", "design-exemplars.jsonl");
}

export function addDesignExemplar(args = {}, options = {}) {
  const target = options.target || designExemplarsPath();
  const rawCategory = String(args.category || "").trim();
  if (!rawCategory) {
    throw new Error("category is required for a design exemplar (for example: school-website, fitness-app, saas-landing).");
  }
  const category = slug(rawCategory);
  const name = String(args.name || "").trim();
  if (!name) {
    throw new Error("name is required for a design exemplar.");
  }
  const source = String(args.source || args.url || "").trim();
  if (!source) {
    throw new Error("source or url is required for a design exemplar; exemplars without provenance cannot be approved.");
  }
  const status = String(args.status || "proposed").toLowerCase();
  if (!EXEMPLAR_STATUSES.includes(status)) {
    throw new Error(`status must be one of: ${EXEMPLAR_STATUSES.join(", ")}.`);
  }
  if (status === "approved" && !args.approvedBy) {
    throw new Error("approved exemplars need approvedBy; exemplar approval is an operator decision.");
  }
  const record = {
    id: args.id || `${category}/${slug(name)}`,
    recordedAt: nowIso(),
    category,
    name,
    url: args.url || null,
    source,
    screenshots: Array.isArray(args.screenshots) ? args.screenshots : [],
    patterns: args.patterns && typeof args.patterns === "object" ? args.patterns : {},
    license: args.license || null,
    notes: args.notes || "",
    status,
    proposedBy: args.proposedBy || "agent",
    approvedBy: status === "approved" ? args.approvedBy : null,
    approvedAt: status === "approved" ? nowIso() : null
  };
  appendJsonl(target, record);
  return { ok: true, path: toPosix(target), record };
}

export function approveDesignExemplar({ id, approvedBy } = {}, options = {}) {
  const target = options.target || designExemplarsPath();
  if (!id) {
    throw new Error("id is required to approve a design exemplar.");
  }
  if (!approvedBy) {
    throw new Error("approvedBy is required; exemplar approval is an operator decision.");
  }
  const existing = listDesignExemplars({}, { target }).find((exemplar) => exemplar.id === id);
  if (!existing) {
    throw new Error(`No design exemplar found with id ${id}.`);
  }
  const record = {
    ...existing,
    status: "approved",
    approvedBy,
    approvedAt: nowIso(),
    recordedAt: nowIso()
  };
  appendJsonl(target, record);
  return { ok: true, path: toPosix(target), record };
}

export function listDesignExemplars({ category, status } = {}, options = {}) {
  const target = options.target || designExemplarsPath();
  const merged = new Map();
  for (const record of readJsonl(target)) {
    if (!record || !record.id) continue;
    merged.set(record.id, { ...(merged.get(record.id) || {}), ...record });
  }
  let results = [...merged.values()];
  if (category) {
    const normalized = slug(String(category));
    results = results.filter((exemplar) => exemplar.category === normalized);
  }
  if (status) {
    const normalized = String(status).toLowerCase();
    results = results.filter((exemplar) => exemplar.status === normalized);
  }
  return results;
}

export function exemplarCoverage(category, options = {}) {
  const normalized = slug(String(category || ""));
  const all = listDesignExemplars({ category: normalized }, options);
  return {
    category: normalized,
    total: all.length,
    approved: all.filter((exemplar) => exemplar.status === "approved").length,
    proposed: all.filter((exemplar) => exemplar.status === "proposed").length,
    exemplars: all.map(({ id, name, status, url }) => ({ id, name, status, url }))
  };
}
