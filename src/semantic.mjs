// Query words that carry no topic. Token overlap weights every surviving
// term equally, so a question word left in here counts as much as the real
// subject: "what did we decide about X" used to rank any long note that says
// "we ... decide ... about" above the note about X.
export const STOPWORDS = new Set([
  "a", "about", "after", "again", "all", "also", "am", "an", "and", "any", "are", "as", "at",
  "be", "been", "before", "but", "by", "can", "could", "did", "do", "does", "done",
  "for", "from", "get", "got", "had", "has", "have", "he", "her", "here", "him", "his", "how",
  "i", "if", "in", "into", "is", "it", "its", "just", "know", "like", "me", "my",
  "need", "no", "not", "now", "of", "on", "one", "or", "our", "out", "over",
  "she", "should", "so", "some", "still", "than", "that", "the", "their", "them", "then",
  "there", "these", "they", "this", "those", "to", "up", "us", "want", "was", "we", "were",
  "what", "when", "where", "which", "who", "why", "will", "with", "would", "yet", "you", "your"
]);

const CONCEPTS = [
  {
    name: "blockers",
    terms: ["delay", "delayed", "blocked", "blocker", "risk", "failed", "failing", "missing", "broken", "stale", "open", "loop", "next", "action", "follow", "pending"]
  },
  {
    name: "subscriptions",
    terms: ["subscription", "subscriptions", "billing", "purchase", "revenuecat", "entitlement", "restore", "premium", "plus", "pro", "google", "play"]
  },
  {
    name: "local-development",
    terms: ["local", "dev", "development", "server", "localhost", "port", "npm", "next", "verify", "http", "browser"]
  },
  {
    name: "security",
    terms: ["security", "secret", "credential", "token", "api", "key", "privacy", "pii", "redact", "leak", "quota", "race", "exploit"]
  },
  {
    name: "memory-routing",
    terms: ["memory", "remember", "recall", "route", "routing", "promote", "promotion", "queue", "obsidian", "wiki", "mempalace", "graph", "kg"]
  },
  {
    name: "projects",
    terms: ["project", "repo", "repository", "workspace", "codex", "session", "root", "path", "ledger", "registry"]
  },
  {
    name: "verification",
    terms: ["test", "tests", "verify", "verification", "qa", "smoke", "golden", "screenshot", "browser", "console", "check"]
  },
  {
    name: "indexing",
    terms: ["index", "indexed", "indexing", "stale", "fresh", "rebuild", "incremental", "changed", "changes", "write", "writes"]
  },
  {
    name: "decisions",
    terms: ["decision", "decided", "chose", "chosen", "why", "option", "options", "rationale", "revisit"]
  }
];

export function tokenize(text) {
  return String(text || "")
    .toLowerCase()
    .match(/[a-z0-9]+/g)
    ?.filter((term) => term.length > 1 && !STOPWORDS.has(term)) || [];
}

export function semanticExpansion(query) {
  const originalTerms = [...new Set(tokenize(query))];
  const queryText = ` ${String(query || "").toLowerCase()} `;
  const matchedConcepts = [];
  const expanded = new Set(originalTerms);

  for (const concept of CONCEPTS) {
    const hits = concept.terms.filter((term) => originalTerms.includes(term) || queryText.includes(` ${term} `));
    if (!hits.length) {
      continue;
    }
    matchedConcepts.push({ name: concept.name, hits, terms: concept.terms });
    for (const term of concept.terms) {
      expanded.add(term);
    }
  }

  return {
    originalTerms,
    expandedTerms: [...expanded],
    concepts: matchedConcepts
  };
}

export function semanticTextScore(text, query) {
  const haystack = String(text || "").toLowerCase().replace(/[-_]/g, " ");
  const expansion = semanticExpansion(query);
  const originalHits = expansion.originalTerms.filter((term) => haystack.includes(term)).length;
  const expandedHits = expansion.expandedTerms.filter((term) => haystack.includes(term)).length;
  const conceptHits = expansion.concepts.filter((concept) => concept.terms?.some?.((term) => haystack.includes(term))).length;
  const overlap = expansion.originalTerms.length ? originalHits / expansion.originalTerms.length : 0;
  const semanticOverlap = expansion.expandedTerms.length ? expandedHits / expansion.expandedTerms.length : 0;

  return {
    originalHits,
    expandedHits,
    conceptHits,
    score: Math.min(1, overlap * 0.7 + semanticOverlap * 0.25 + Math.min(0.1, conceptHits * 0.03))
  };
}
