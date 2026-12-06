export function createRecallEngine({ ensureReady, adapters, buildResponse, normalizeRequest = defaultNormalizeRecallRequest }) {
  const sourceAdapters = Array.isArray(adapters) ? adapters : [];
  return {
    recall(args = {}) {
      return this.recallBatch([args])[0];
    },
    recallBatch(items = []) {
      const requests = items.map((item, index) => normalizeRequest(item, index));
      if (!requests.length) {
        return [];
      }
      ensureReady?.(items);
      const byKey = new Map(requests.map((request) => [request.key, []]));
      for (const adapter of sourceAdapters) {
        let results;
        try {
          results = adapter.searchBatch(requests);
        } catch (error) {
          // A throwing adapter must degrade to a visible channel error, not
          // kill the whole batch or vanish silently.
          results = new Map(requests.map((request) => [request.key, [{
            store: adapter.name,
            kind: "error",
            error: error.message,
            retrievalSignals: [adapter.name]
          }]]));
        }
        for (const request of requests) {
          const current = byKey.get(request.key) || [];
          current.push(...(results.get(request.key) || []));
          byKey.set(request.key, current);
        }
      }
      return requests.map((request) => buildResponse(request, byKey.get(request.key) || []));
    }
  };
}

export function sourceAdapter(name, searchBatch) {
  return {
    name,
    searchBatch(requests) {
      const result = searchBatch(requests);
      if (result instanceof Map) {
        return result;
      }
      throw new Error(`Recall adapter ${name} must return a Map keyed by recall request key.`);
    }
  };
}

export function defaultNormalizeRecallRequest(args = {}, index = 0) {
  const query = String(args.query || "").trim();
  if (!query) {
    throw new Error("query is required");
  }
  const limit = Math.max(1, Math.min(Number(args.limit) || 8, 25));
  const minConfidence = Math.max(0, Math.min(Number(args.minConfidence) || 0.34, 1));
  return {
    key: `q${index}`,
    query,
    limit,
    minConfidence,
    poolLimit: Math.max(limit * 3, 12),
    composeAnswer: Boolean(args.composeAnswer)
  };
}
