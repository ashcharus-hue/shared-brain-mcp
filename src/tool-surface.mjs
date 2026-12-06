import { createToolCatalog } from "./tool-catalog.mjs";

const READ_ONLY_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
});

const REVERSIBLE_WRITE_ANNOTATIONS = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false
});

const IDEMPOTENT_WRITE_ANNOTATIONS = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
});

function resolveToolAnnotations(mode = "write") {
  if (mode === "read") return READ_ONLY_ANNOTATIONS;
  if (mode === "idempotent-write") return IDEMPOTENT_WRITE_ANNOTATIONS;
  return REVERSIBLE_WRITE_ANNOTATIONS;
}

export function createToolSurface(toolSchemas, entries) {
  const schemaByName = new Map(toolSchemas.map((schema) => [schema.name, schema]));
  const duplicateNames = findDuplicates(entries.map((entry) => entry.name));
  if (duplicateNames.length) {
    throw new Error(`Duplicate tool surface entries: ${duplicateNames.join(", ")}`);
  }

  const handlers = {};
  const metadata = new Map();
  const annotatedSchemas = [];
  for (const entry of entries) {
    const schema = schemaByName.get(entry.name);
    if (!schema) {
      throw new Error(`Tool surface entry has no schema: ${entry.name}`);
    }
    if (typeof entry.handler !== "function") {
      throw new Error(`Tool surface entry has no handler: ${entry.name}`);
    }
    const annotations = entry.annotations || resolveToolAnnotations(entry.mutability || "write");
    handlers[entry.name] = entry.handler;
    metadata.set(entry.name, {
      command: entry.command || null,
      domain: entry.domain || null,
      contract: entry.contract || null,
      surface: entry.surface || "maintainer"
    });
    annotatedSchemas.push({
      ...schema,
      annotations: schema.annotations || annotations
    });
  }
  for (const schema of toolSchemas) {
    if (!metadata.has(schema.name)) {
      annotatedSchemas.push(schema);
    }
  }

  const catalog = createToolCatalog(annotatedSchemas, handlers);
  const names = catalog.tools.map((tool) => tool.name);
  return {
    ...catalog,
    names,
    // Filters only the advertised tool list; callTool dispatches every tool
    // regardless of mode so existing callers never break.
    advertisedTools(mode = "full") {
      if (String(mode).toLowerCase() !== "consumer") {
        return catalog.tools;
      }
      return catalog.tools.filter((tool) => metadata.get(tool.name)?.surface === "consumer");
    },
    metadata(name) {
      return metadata.get(name) || null;
    },
    manifest() {
      return catalog.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        ...metadata.get(tool.name)
      }));
    }
  };
}

export function toolSurfaceEntry(name, handler, metadata = {}) {
  return { name, handler, ...metadata };
}

function findDuplicates(items) {
  const seen = new Set();
  const duplicates = new Set();
  for (const item of items) {
    if (seen.has(item)) {
      duplicates.add(item);
    }
    seen.add(item);
  }
  return [...duplicates];
}
