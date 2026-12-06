export function createToolCatalog(toolSchemas, handlers) {
  const catalog = new Map();
  for (const tool of toolSchemas) {
    if (catalog.has(tool.name)) {
      throw new Error(`Duplicate tool schema name: ${tool.name}`);
    }
    const handler = handlers[tool.name];
    if (typeof handler !== "function") {
      throw new Error(`Tool schema has no handler: ${tool.name}`);
    }
    catalog.set(tool.name, { ...tool, handler });
  }
  for (const name of Object.keys(handlers)) {
    if (!catalog.has(name)) {
      throw new Error(`Tool handler has no schema: ${name}`);
    }
  }
  return {
    tools: [...catalog.values()].map(({ handler, ...tool }) => tool),
    async callTool(name, args = {}) {
      const entry = catalog.get(name);
      if (!entry) {
        throw new Error(`Unknown tool: ${name}`);
      }
      return entry.handler(args);
    }
  };
}
