import fs from "node:fs";
import path from "node:path";
import { backupFile } from "./audit.mjs";
import {
  config,
  ensureDir,
  exists,
  fileStamp,
  metadataBlock,
  nowIso,
  replaceUpdatedFrontmatter,
  SKIP_DIRS,
  slug,
  TEXT_FILE_EXTENSIONS,
  toPosix
} from "./core.mjs";
import { runPythonJson, runPythonJsonPayload, runPythonText } from "./python-sqlite-adapter.mjs";
import { semanticExpansion } from "./semantic.mjs";

function isTextFile(file) {
  const ext = path.extname(file).toLowerCase();
  if (!TEXT_FILE_EXTENSIONS.has(ext)) {
    return false;
  }
  try {
    return fs.statSync(file).size <= 1024 * 1024;
  } catch {
    return false;
  }
}

function queryTerms(query) {
  return semanticExpansion(query);
}

function snippet(content, query, expansion = queryTerms(query)) {
  const terms = expansion.expandedTerms || [];
  const lower = content.toLowerCase();
  const lowerQuery = query.toLowerCase();
  const termIndexes = terms.map((term) => lower.indexOf(term)).filter((index) => index >= 0);
  const phraseIndex = lower.indexOf(lowerQuery);
  const index = phraseIndex >= 0 ? phraseIndex : (termIndexes.length ? Math.min(...termIndexes) : 0);
  const start = Math.max(0, index - 160);
  const end = Math.min(content.length, (index < 0 ? 0 : index) + Math.max(lowerQuery.length, 80) + 220);
  return content.slice(start, end).replace(/\s+/g, " ").trim();
}

function scoreTextMatch({ content, file, root, query, expansion }) {
  const terms = expansion.expandedTerms || [];
  const originalTerms = expansion.originalTerms || [];
  const lower = content.toLowerCase();
  const relPath = toPosix(path.relative(root, file)).toLowerCase();
  const title = path.basename(file, path.extname(file)).toLowerCase();
  const lowerQuery = query.toLowerCase();
  const exactPhrase = lower.includes(lowerQuery) || relPath.includes(lowerQuery);
  const hits = terms.filter((term) => lower.includes(term) || relPath.includes(term) || title.includes(term));
  const originalHits = originalTerms.filter((term) => lower.includes(term) || relPath.includes(term) || title.includes(term));
  const requiredHits = terms.length <= 2 ? 1 : Math.min(2, terms.length);
  if (!exactPhrase && hits.length < requiredHits) {
    return null;
  }
  if (!exactPhrase && originalTerms.length > 1 && !originalHits.length) {
    return null;
  }
  const titleHits = originalTerms.filter((term) => title.includes(term)).length;
  const pathHits = originalTerms.filter((term) => relPath.includes(term)).length;
  const expandedOnlyHits = Math.max(0, hits.length - originalHits.length);
  const score = (exactPhrase ? 18 : 0) + originalHits.length * 6 + expandedOnlyHits + titleHits * 5 + pathHits * 2;
  return { score, exactPhrase, tokenHits: hits.length, originalHits: originalHits.length };
}

export function searchFiles(root, query, label, limit) {
  const results = [];
  if (!exists(root)) {
    return results;
  }
  const expansion = queryTerms(query);
  if (!expansion.expandedTerms.length && !String(query || "").trim()) {
    return results;
  }
  // Coerce limit defensively: an undefined/NaN limit would otherwise make
  // maxScanned NaN and skip the whole scan, and slice(0, NaN) returns nothing.
  const safeLimit = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 20;
  const stack = [root];
  let scanned = 0;
  const maxScanned = Math.max(2000, safeLimit * 250);
  while (stack.length && scanned < maxScanned) {
    const dir = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) {
          stack.push(full);
        }
        continue;
      }
      if (!entry.isFile() || !isTextFile(full)) {
        continue;
      }
      scanned += 1;
      let content = "";
      try {
        content = fs.readFileSync(full, "utf8");
      } catch {
        continue;
      }
      const match = scoreTextMatch({ content, file: full, root, query, expansion });
      if (match) {
        results.push({
          store: label,
          path: toPosix(path.relative(root, full)),
          absolutePath: toPosix(full),
          snippet: snippet(content, query, expansion),
          score: match.score,
          match: {
            exactPhrase: match.exactPhrase,
            tokenHits: match.tokenHits,
            originalHits: match.originalHits
          }
        });
      }
    }
  }
  return results
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
    .slice(0, safeLimit);
}

export function searchKnowledgeGraph(query, limit) {
  if (!exists(config.paths.knowledgeGraph)) {
    return [];
  }
  const expandedQuery = semanticExpansion(query).expandedTerms.join(" ");
  // SQL LIKE filtering over the WHOLE tables (no recency cap: any old fact stays
  // findable), then one hop out from matched entities so graph links are
  // actually used at retrieval time.
  const code = `
import datetime, json, re, sqlite3, sys
db, q, expanded, limit = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4])
terms = sorted(set(term for term in re.findall(r"[a-z0-9]+", expanded.lower()) if len(term) > 1))
lower_q = q.lower()
today = datetime.date.today()
historical = bool(re.search(r"\\b(then|before|previously|historical|history|old|as of|was true)\\b|20\\d{2}-\\d{2}-\\d{2}", lower_q))
def parse_iso_date(value):
    text = str(value or "").strip()
    if not text:
        return None
    candidates = [text, text[:10], text[:19].replace("T", " ")]
    for candidate in candidates:
        for fmt in ("%Y-%m-%d", "%Y/%m/%d", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d %H:%M:%S"):
            try:
                return datetime.datetime.strptime(candidate, fmt).date()
            except Exception:
                pass
    return None
conn = sqlite3.connect(db)
conn.row_factory = sqlite3.Row
scored = []
def flagged_entity(row):
    try:
        props = json.loads(row["properties"] or "{}")
    except Exception:
        props = {}
    status = str(props.get("review_status") or props.get("status") or "").lower()
    return bool(props.get("poisoned") is True or props.get("quarantined") is True or status in {"poisoned", "quarantined"})
def flagged_triple(row):
    status = str(row["review_status"] or "").lower() if "review_status" in row.keys() else ""
    poisoned = bool(row["poisoned"]) if "poisoned" in row.keys() else False
    quarantined = bool(row["quarantined"]) if "quarantined" in row.keys() else False
    return poisoned or quarantined or status in {"poisoned", "quarantined"}
def score(haystack):
    text = haystack.lower()
    exact = lower_q and lower_q in text
    hits = sum(1 for term in terms if term in text)
    if not exact and hits == 0:
        return 0
    return (12 if exact else 0) + hits * 2
def like_where(columns):
    hay = "lower(" + " || ' ' || ".join("coalesce(" + c + ", '')" for c in columns) + ")"
    clauses, params = [], []
    for term in terms:
        clauses.append(hay + " like ?")
        params.append("%" + term + "%")
    if lower_q:
        clauses.append(hay + " like ?")
        params.append("%" + lower_q + "%")
    if not clauses:
        return "1=0", []
    return "(" + " or ".join(clauses) + ")", params
def expired(row):
    valid_to = str(row["valid_to"] or "") if "valid_to" in row.keys() else ""
    valid_to_date = parse_iso_date(valid_to)
    return bool(valid_to and valid_to_date and valid_to_date < today and not historical)
ent_where, ent_params = like_where(["id", "name", "type", "properties"])
for row in conn.execute("select id, name, type, properties from entities where " + ent_where + " order by rowid desc limit 4000", ent_params):
    if flagged_entity(row):
        continue
    haystack = " ".join(str(row[key] or "") for key in row.keys())
    row_score = score(haystack)
    if row_score:
        item = dict(row)
        item.update({"store": "knowledgeGraph", "kind": "entity", "snippet": (row["properties"] or "")[:300], "score": row_score})
        scored.append(item)
cols = [row[1] for row in conn.execute("pragma table_info(triples)").fetchall()]
select_cols = ", ".join(cols)
text_cols = [c for c in ["id", "subject", "predicate", "object", "source_file", "owner", "knowledge_type", "memory_type", "review_status", "valid_from", "valid_to", "created_at"] if c in cols]
tri_where, tri_params = like_where(text_cols)
seen_ids = set()
# order by rowid desc: the 4000-row cap must keep the NEWEST rows when a
# common token over-matches, not an arbitrary (oldest-first) slice.
for row in conn.execute("select " + select_cols + " from triples where " + tri_where + " order by rowid desc limit 4000", tri_params):
    if flagged_triple(row) or expired(row):
        continue
    haystack = " ".join(str(row[key] or "") for key in row.keys())
    row_score = score(haystack)
    if row_score:
        item = dict(row)
        item.update({"store": "knowledgeGraph", "kind": "triple", "score": row_score})
        scored.append(item)
        seen_ids.add(str(row["id"]))
scored.sort(key=lambda item: item.get("score", 0), reverse=True)
top = scored[:limit]
hop = []
for item in [x for x in top if x.get("kind") == "entity"][:5]:
    for key in {str(item.get("id") or ""), str(item.get("name") or "")} - {""}:
        for row in conn.execute("select " + select_cols + " from triples where lower(subject) = lower(?) or lower(object) = lower(?) limit 10", (key, key)):
            if str(row["id"]) in seen_ids or flagged_triple(row) or expired(row):
                continue
            seen_ids.add(str(row["id"]))
            hop_item = dict(row)
            hop_item.update({"store": "knowledgeGraph", "kind": "triple", "score": max(1, round(item["score"] * 0.6)), "retrievalNote": "one-hop from entity " + str(item.get("name") or item.get("id") or "")})
            hop.append(hop_item)
combined = top + hop
combined.sort(key=lambda item: item.get("score", 0), reverse=True)
print(json.dumps(combined[:limit]))
`;
  try {
    return runPythonJson(code, [config.paths.knowledgeGraph, query, expandedQuery, String(limit)], { label: "knowledge graph search" });
  } catch (error) {
    return [{ store: "knowledgeGraph", error: error.message }];
  }
}

export function searchKnowledgeGraphBatch(requests) {
  if (!requests.length || !exists(config.paths.knowledgeGraph)) {
    return new Map(requests.map((request) => [request.key, []]));
  }
  // Mirrors searchKnowledgeGraph: whole-table SQL LIKE filtering (no recency
  // cap) plus a one-hop expansion from matched entities, batched per request.
  const code = `
import datetime, json, re, sqlite3, sys
payload = json.loads(sys.argv[1])
db = payload["db"]
requests = payload["requests"]
today = datetime.date.today()
def parse_iso_date(value):
    text = str(value or "").strip()
    if not text:
        return None
    candidates = [text, text[:10], text[:19].replace("T", " ")]
    for candidate in candidates:
        for fmt in ("%Y-%m-%d", "%Y/%m/%d", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d %H:%M:%S"):
            try:
                return datetime.datetime.strptime(candidate, fmt).date()
            except Exception:
                pass
    return None
conn = sqlite3.connect(db)
conn.row_factory = sqlite3.Row
out = {}
def flagged_entity(row):
    try:
        props = json.loads(row["properties"] or "{}")
    except Exception:
        props = {}
    status = str(props.get("review_status") or props.get("status") or "").lower()
    return bool(props.get("poisoned") is True or props.get("quarantined") is True or status in {"poisoned", "quarantined"})
def flagged_triple(row):
    status = str(row["review_status"] or "").lower() if "review_status" in row.keys() else ""
    poisoned = bool(row["poisoned"]) if "poisoned" in row.keys() else False
    quarantined = bool(row["quarantined"]) if "quarantined" in row.keys() else False
    return poisoned or quarantined or status in {"poisoned", "quarantined"}
def score(haystack, lower_q, terms):
    text = haystack.lower()
    exact = lower_q and lower_q in text
    hits = sum(1 for term in terms if term in text)
    if not exact and hits == 0:
        return 0
    return (12 if exact else 0) + hits * 2
def like_where(columns, terms, lower_q):
    hay = "lower(" + " || ' ' || ".join("coalesce(" + c + ", '')" for c in columns) + ")"
    clauses, params = [], []
    for term in terms:
        clauses.append(hay + " like ?")
        params.append("%" + term + "%")
    if lower_q:
        clauses.append(hay + " like ?")
        params.append("%" + lower_q + "%")
    if not clauses:
        return "1=0", []
    return "(" + " or ".join(clauses) + ")", params
try:
    cols = [row[1] for row in conn.execute("pragma table_info(triples)").fetchall()]
    select_cols = ", ".join(cols)
    text_cols = [c for c in ["id", "subject", "predicate", "object", "source_file", "owner", "knowledge_type", "memory_type", "review_status", "valid_from", "valid_to", "created_at"] if c in cols]
    for request in requests:
        q, expanded, limit = request["query"], request["expandedQuery"], int(request["limit"])
        terms = sorted(set(term for term in re.findall(r"[a-z0-9]+", expanded.lower()) if len(term) > 1))
        lower_q = q.lower()
        historical = bool(re.search(r"\\b(then|before|previously|historical|history|old|as of|was true)\\b|20\\d{2}-\\d{2}-\\d{2}", lower_q))
        def expired(row):
            valid_to = str(row["valid_to"] or "") if "valid_to" in row.keys() else ""
            valid_to_date = parse_iso_date(valid_to)
            return bool(valid_to and valid_to_date and valid_to_date < today and not historical)
        scored = []
        seen_ids = set()
        ent_where, ent_params = like_where(["id", "name", "type", "properties"], terms, lower_q)
        for row in conn.execute("select id, name, type, properties from entities where " + ent_where + " order by rowid desc limit 4000", ent_params):
            if flagged_entity(row):
                continue
            haystack = " ".join(str(row[key] or "") for key in row.keys())
            row_score = score(haystack, lower_q, terms)
            if row_score:
                item = dict(row)
                item.update({"store": "knowledgeGraph", "kind": "entity", "snippet": (row["properties"] or "")[:300], "score": row_score})
                scored.append(item)
        tri_where, tri_params = like_where(text_cols, terms, lower_q)
        # Newest-first under the cap, same as the single-query variant.
        for row in conn.execute("select " + select_cols + " from triples where " + tri_where + " order by rowid desc limit 4000", tri_params):
            if flagged_triple(row) or expired(row):
                continue
            haystack = " ".join(str(row[key] or "") for key in row.keys())
            row_score = score(haystack, lower_q, terms)
            if row_score:
                item = dict(row)
                item.update({"store": "knowledgeGraph", "kind": "triple", "score": row_score})
                scored.append(item)
                seen_ids.add(str(row["id"]))
        scored.sort(key=lambda item: item.get("score", 0), reverse=True)
        top = scored[:limit]
        hop = []
        for item in [x for x in top if x.get("kind") == "entity"][:5]:
            for key in {str(item.get("id") or ""), str(item.get("name") or "")} - {""}:
                for row in conn.execute("select " + select_cols + " from triples where lower(subject) = lower(?) or lower(object) = lower(?) limit 10", (key, key)):
                    if str(row["id"]) in seen_ids or flagged_triple(row) or expired(row):
                        continue
                    seen_ids.add(str(row["id"]))
                    hop_item = dict(row)
                    hop_item.update({"store": "knowledgeGraph", "kind": "triple", "score": max(1, round(item["score"] * 0.6)), "retrievalNote": "one-hop from entity " + str(item.get("name") or item.get("id") or "")})
                    hop.append(hop_item)
        combined = top + hop
        combined.sort(key=lambda item: item.get("score", 0), reverse=True)
        out[request["key"]] = combined[:limit]
    print(json.dumps(out))
finally:
    conn.close()
`;
  const payload = {
    db: config.paths.knowledgeGraph,
    requests: requests.map((request) => ({
      key: request.key,
      query: request.query,
      expandedQuery: semanticExpansion(request.query).expandedTerms.join(" "),
      limit: request.poolLimit
    }))
  };
  try {
    const raw = runPythonJsonPayload(code, payload, { timeoutMs: 120000, label: "knowledge graph batch search" });
    return new Map(Object.entries(raw));
  } catch (error) {
    return new Map(requests.map((request) => [request.key, [{ store: "knowledgeGraph", error: error.message }]]));
  }
}

export function readKnowledgeGraph(idOrName) {
  const code = `
import sqlite3, json, sys
db, key = sys.argv[1], sys.argv[2]
conn = sqlite3.connect(db)
conn.row_factory = sqlite3.Row
entity = conn.execute("select * from entities where id = ? or name = ?", (key, key)).fetchone()
triple = conn.execute("select * from triples where id = ?", (key,)).fetchone()
out = {"entity": dict(entity) if entity else None, "triple": dict(triple) if triple else None}
print(json.dumps(out, indent=2))
`;
  return runPythonText(code, [config.paths.knowledgeGraph, String(idOrName)], { label: "knowledge graph read" });
}

// Provenance chain for a fact: every stored revision of (subject [, predicate])
// in time order, so "why do you believe X" returns a traceable chain - each
// link carries its own source, when it was observed, its validity window, what
// it superseded, confidence, and review state - instead of a single opaque
// score. Pure read; never mutates the graph. The triples table already records
// all of this per row (writes mostly append with fresh ids), so this surfaces
// history that was being stored but never exposed.
export function knowledgeGraphProvenance({ subject, predicate = null, object = null, limit = 50, includeFlagged = false, dbPath = null } = {}) {
  if (!subject || !String(subject).trim()) {
    throw new Error("knowledgeGraphProvenance requires a subject.");
  }
  const graphPath = dbPath || config.paths.knowledgeGraph;
  if (!exists(graphPath)) {
    return { subject: String(subject), predicate, object, chain: [], revisions: 0 };
  }
  const code = `
import json, sqlite3, sys
payload = json.loads(sys.argv[1])
db = payload["db"]
subject = payload["subject"]
predicate = payload.get("predicate")
obj = payload.get("object")
limit = int(payload.get("limit") or 50)
include_flagged = bool(payload.get("includeFlagged"))
conn = sqlite3.connect(db)
conn.row_factory = sqlite3.Row
cols = [row[1] for row in conn.execute("pragma table_info(triples)").fetchall()]
def col(row, name):
    return row[name] if name in row.keys() else None
def flagged(row):
    status = str(col(row, "review_status") or "").lower()
    return bool(col(row, "poisoned")) or bool(col(row, "quarantined")) or status in {"poisoned", "quarantined"}
# Case-insensitive subject match; optional predicate / object filters.
where = ["lower(subject) = lower(?)"]
params = [subject]
if predicate:
    where.append("lower(predicate) = lower(?)")
    params.append(predicate)
if obj:
    where.append("lower(object) = lower(?)")
    params.append(obj)
sql = "select " + ", ".join(cols) + " from triples where " + " and ".join(where)
rows = list(conn.execute(sql, params))
def sort_key(row):
    # Oldest -> newest by when the fact was observed, falling back to insertion order.
    return (str(col(row, "observed_at") or col(row, "extracted_at") or ""), col(row, "rowid") or 0)
rows.sort(key=sort_key)
chain = []
for row in rows:
    if flagged(row) and not include_flagged:
        continue
    chain.append({
        "id": col(row, "id"),
        "predicate": col(row, "predicate"),
        "object": col(row, "object"),
        "source": col(row, "source_file"),
        "observedAt": col(row, "observed_at"),
        "recordedAt": col(row, "extracted_at"),
        "validFrom": col(row, "valid_from"),
        "validTo": col(row, "valid_to"),
        "supersedes": col(row, "supersedes"),
        "confidence": col(row, "confidence"),
        "owner": col(row, "owner"),
        "reviewStatus": col(row, "review_status"),
        "poisoned": bool(col(row, "poisoned")),
        "quarantined": bool(col(row, "quarantined")),
    })
chain = chain[-limit:]
# The current belief is the newest link with no valid_to in the past (best effort:
# the last link wins, since rows are time-ordered and supersession sets valid_to).
current = chain[-1] if chain else None
print(json.dumps({
    "subject": subject,
    "predicate": predicate,
    "object": obj,
    "revisions": len(chain),
    "current": current,
    "chain": chain,
}))
conn.close()
`;
  try {
    return runPythonJsonPayload(
      code,
      { db: graphPath, subject: String(subject), predicate, object, limit, includeFlagged },
      { label: "knowledge graph provenance" }
    );
  } catch (error) {
    return { subject: String(subject), predicate, object, chain: [], revisions: 0, error: error.message };
  }
}

export function writeKnowledgeGraph(args) {
  const payload = {
    entity: args.entity || null,
    triple: args.triple || null,
    source: args.source,
    confidence: Number(args.confidence) || 1,
    owner: args.owner || args.agent || null,
    quality_score: args.quality_score ?? args.qualityScore ?? null,
    knowledge_type: args.knowledge_type || args.knowledgeType || null,
    content: args.content || "",
    observed_at: args.observed_at || args.observedAt || null,
    valid_from: args.valid_from || args.validFrom || null,
    valid_to: args.valid_to || args.validTo || null,
    supersedes: args.supersedes || null,
    review_status: args.review_status || args.reviewStatus || null,
    poisoned: Boolean(args.poisoned),
    quarantined: Boolean(args.quarantined),
    memory_type: args.memory_type || args.memoryType || null,
    state_scope: args.state_scope || args.stateScope || null
  };
  const code = `
import datetime, sqlite3, json, sys, uuid
db = sys.argv[1]
payload = json.loads(sys.stdin.read())
conn = sqlite3.connect(db)
def ensure_column(table, name, ddl):
    cols = [row[1] for row in conn.execute(f"pragma table_info({table})").fetchall()]
    if name not in cols:
        conn.execute(f"alter table {table} add column {name} {ddl}")
def normalized_confidence(value):
    try:
        return float(value)
    except Exception:
        return 1.0
def clean_props(value):
    return value if isinstance(value, dict) else {}
def put_if_present(props, key, *values):
    for value in values:
        if value is not None and value != "":
            props[key] = value
            return
try:
    with conn:
        ensure_column("triples", "observed_at", "text")
        ensure_column("triples", "supersedes", "text")
        ensure_column("triples", "owner", "text")
        ensure_column("triples", "quality_score", "real")
        ensure_column("triples", "knowledge_type", "text")
        ensure_column("triples", "review_status", "text")
        ensure_column("triples", "poisoned", "integer default 0")
        ensure_column("triples", "quarantined", "integer default 0")
        ensure_column("triples", "memory_type", "text")
        ensure_column("triples", "state_scope", "text")
        if payload.get("entity"):
            ent = payload["entity"]
            ent_id = ent.get("id") or "ent_" + uuid.uuid4().hex
            props = clean_props(ent.get("properties"))
            reserved = {"id", "name", "type", "properties"}
            for key, value in ent.items():
                if key not in reserved and value is not None and value != "":
                    props[key] = value
            put_if_present(props, "source", ent.get("source"), payload.get("source"))
            put_if_present(props, "confidence", ent.get("confidence"), payload.get("confidence"))
            put_if_present(props, "owner", ent.get("owner"), payload.get("owner"))
            put_if_present(props, "quality_score", ent.get("quality_score"), ent.get("qualityScore"), payload.get("quality_score"))
            put_if_present(props, "knowledge_type", ent.get("knowledge_type"), ent.get("knowledgeType"), payload.get("knowledge_type"))
            put_if_present(props, "review_status", ent.get("review_status"), ent.get("reviewStatus"), payload.get("review_status"))
            put_if_present(props, "memory_type", ent.get("memory_type"), ent.get("memoryType"), payload.get("memory_type"))
            put_if_present(props, "state_scope", ent.get("state_scope"), ent.get("stateScope"), payload.get("state_scope"))
            if ent.get("poisoned") is not None or payload.get("poisoned"):
                props["poisoned"] = bool(ent.get("poisoned") or payload.get("poisoned"))
            if ent.get("quarantined") is not None or payload.get("quarantined"):
                props["quarantined"] = bool(ent.get("quarantined") or payload.get("quarantined"))
            for key in ["observed_at", "valid_from", "valid_to", "supersedes"]:
                value = ent.get(key) or payload.get(key)
                if value:
                    props[key] = value
            conn.execute(
                "insert or replace into entities(id, name, type, properties) values (?, ?, ?, ?)",
                (ent_id, ent.get("name", ent_id), ent.get("type", "unknown"), json.dumps(props))
            )
            print(json.dumps({"kind": "entity", "id": ent_id}))
        elif payload.get("triple"):
            tri = payload["triple"]
            tri_id = tri.get("id") or "tri_" + uuid.uuid4().hex
            observed_at = tri.get("observed_at") or payload.get("observed_at") or datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
            valid_from = tri.get("valid_from") or payload.get("valid_from")
            valid_to = tri.get("valid_to") or payload.get("valid_to")
            supersedes = tri.get("supersedes") or payload.get("supersedes")
            owner = tri.get("owner") or payload.get("owner")
            quality_score = tri.get("quality_score") if tri.get("quality_score") is not None else tri.get("qualityScore")
            if quality_score is None:
                quality_score = payload.get("quality_score")
            knowledge_type = tri.get("knowledge_type") or tri.get("knowledgeType") or payload.get("knowledge_type")
            review_status = tri.get("review_status") or tri.get("reviewStatus") or payload.get("review_status")
            poisoned = 1 if (tri.get("poisoned") or payload.get("poisoned")) else 0
            quarantined = 1 if (tri.get("quarantined") or payload.get("quarantined")) else 0
            memory_type = tri.get("memory_type") or tri.get("memoryType") or payload.get("memory_type")
            state_scope = tri.get("state_scope") or tri.get("stateScope") or payload.get("state_scope")
            if not (poisoned or quarantined):
                for ent_id in [tri["subject"], tri["object"]]:
                    conn.execute(
                        "insert or ignore into entities(id, name, type, properties) values (?, ?, ?, ?)",
                        (ent_id, ent_id, "unknown", "{}")
                    )
            conn.execute(
                "insert or replace into triples(id, subject, predicate, object, valid_from, valid_to, confidence, source_file, extracted_at, observed_at, supersedes, owner, quality_score, knowledge_type, review_status, poisoned, quarantined, memory_type, state_scope) values (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (tri_id, tri["subject"], tri["predicate"], tri["object"], valid_from, valid_to, normalized_confidence(tri.get("confidence") or payload.get("confidence", 1)), payload.get("source", "shared-brain"), observed_at, supersedes, owner, quality_score, knowledge_type, review_status, poisoned, quarantined, memory_type, state_scope)
            )
            print(json.dumps({"kind": "triple", "id": tri_id, "observed_at": observed_at, "valid_from": valid_from, "valid_to": valid_to, "supersedes": supersedes, "owner": owner, "quality_score": quality_score, "knowledge_type": knowledge_type, "review_status": review_status, "poisoned": poisoned, "quarantined": quarantined, "memory_type": memory_type, "state_scope": state_scope}))
        else:
            raise SystemExit("Expected entity or triple payload.")
finally:
    conn.close()
`;
  return runPythonText(code, [config.paths.knowledgeGraph], { label: "knowledge graph write", input: JSON.stringify(payload) });
}

// YAML frontmatter for a store that requires it. Scalars are quoted only when
// they could otherwise be misread; list values are emitted as YAML flow lists,
// which is the shape wiki/SCHEMA.md and every existing curated page already use.
function renderFrontmatter(fields) {
  // Quote anything that is not plainly safe. A hand-rolled "quote only if it
  // starts with a structural character" rule produced invalid YAML on
  // 2026-09-03 for a title containing both a colon and double quotes
  // (`Editorial copy rule: say "a spreadsheet"...`). JSON's string form is a valid
  // YAML double-quoted scalar, so escaping is delegated to JSON.stringify
  // rather than re-derived here.
  const SAFE = /^[A-Za-z0-9][A-Za-z0-9 _./-]*$/;
  const scalar = (value) => {
    const flat = String(value).replace(/\s+/g, " ").trim();
    return SAFE.test(flat) ? flat : JSON.stringify(flat);
  };
  const lines = ["---"];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value)) {
      const items = value.filter((v) => v !== undefined && v !== null && String(v).trim() !== "").map(scalar);
      if (items.length) lines.push(`${key}: [${items.join(", ")}]`);
    } else {
      lines.push(`${key}: ${scalar(value)}`);
    }
  }
  lines.push("---");
  return lines.join("\n");
}

export function appendMarkdown(target, args) {
  ensureDir(path.dirname(target));
  const existed = exists(target);
  if (args.mode === "create" && existed) {
    throw new Error(`Refusing create because target already exists: ${target}`);
  }
  const backup = backupFile(target, "content-write");
  const title = args.title || "Shared Brain Entry";
  const block = [
    "",
    `## ${title} - ${nowIso()}`,
    "",
    metadataBlock(args),
    "",
    String(args.content || "").trim(),
    ""
  ].join("\n");
  if (!existed) {
    // Exclusive create closes the TOCTOU between the existed check and the
    // write: if another process raced us and created the file first, the
    // `wx` flag throws EEXIST instead of silently overwriting their content.
    try {
      // A store with a schema (the LLM Wiki) needs frontmatter on the page from
      // the moment it is created: added later it is always added by hand, and
      // before 2026-09-03 it simply never was, so every promoted page failed the
      // wiki's own required-key check. Callers without a schema pass nothing and
      // get the previous behaviour unchanged.
      const head = args.frontmatter ? `${renderFrontmatter(args.frontmatter)}\n` : "";
      fs.writeFileSync(target, `${head}# ${title}\n${block}`, { encoding: "utf8", flag: "wx" });
    } catch (error) {
      if (error && error.code === "EEXIST") {
        const current = fs.readFileSync(target, "utf8");
        writeFileAtomic(target, replaceUpdatedFrontmatter(current).replace(/\s*$/, "\n") + block);
      } else {
        throw error;
      }
    }
  } else {
    const current = fs.readFileSync(target, "utf8");
    // Temp-file + rename so a crash mid-write can't truncate the durable
    // store. writeFileSync truncates the target before writing the new
    // bytes, leaving an empty/partial file on power loss; rename is atomic
    // on the same filesystem.
    writeFileAtomic(target, replaceUpdatedFrontmatter(current).replace(/\s*$/, "\n") + block);
  }
  return { target, backup };
}

// Every front-door markdown write also drops a one-line entry into the store's
// index.md, so the human catalogue cannot silently drift from what was written.
// Lines collect newest-first under an auto-maintained "Recent writes (auto)"
// heading; curation can move them into the curated sections later. Best-effort
// by design: a catalogue failure must never block the knowledge write itself.
export function appendIndexCatalogueLine(storeRoot, { title, relPath, description }) {
  try {
    const target = path.join(storeRoot, "index.md");
    if (!exists(target)) {
      return null;
    }
    const backup = backupFile(target, "index-catalogue-line");
    const cleanTitle = String(title || "Shared Brain Entry").replace(/[\[\]\r\n]/g, " ").trim();
    const cleanDescription = String(description || "").replace(/\s+/g, " ").trim().slice(0, 160);
    const posixRel = toPosix(relPath);
    const isWikiRoot = Boolean(config.paths.llmWiki)
      && path.resolve(storeRoot).toLowerCase() === path.resolve(config.paths.llmWiki).toLowerCase();
    const linkToken = isWikiRoot
      ? `[[${posixRel.replace(/\.md$/i, "")}|${cleanTitle}]]`
      : `[${cleanTitle}](${posixRel})`;
    const line = `- ${nowIso().slice(0, 10)} ${linkToken}${cleanDescription ? ` — ${cleanDescription}` : ""}`;
    let current = fs.readFileSync(target, "utf8");
    if (current.includes(line)) {
      return { target, backup, line, deduped: true };
    }
    const marker = "## Recent writes (auto)";
    // Function replacements: the line embeds user content, and string
    // replacements interpret $-patterns ($&, $', $\`, $$), silently splicing
    // file content into the catalogue.
    if (current.includes(marker)) {
      current = current.replace(marker, () => `${marker}\n${line}`);
    } else {
      current = current.replace(/\s*$/, () => `\n\n${marker}\n${line}\n`);
    }
    writeFileAtomic(target, replaceUpdatedFrontmatter(current));
    return { target, backup, line };
  } catch {
    return null;
  }
}

// Write `content` to `target` via a sibling temp file + rename so a crash
// mid-write can't truncate the existing file. Same filesystem keeps the
// rename atomic on both POSIX and Windows.
export function writeFileAtomic(target, content) {
  const dir = path.dirname(target);
  const base = path.basename(target);
  const tmp = path.join(dir, `.${base}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, content, "utf8");
  try {
    fs.renameSync(tmp, target);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

export function buildProposalCard(args, id) {
  const evidence = proposalField("Evidence", args.content || args.evidence || "Not provided.");
  return [
    "",
    `### ${id} - ${args.title || "Shared Brain proposal"}`,
    "",
    "- **Status:** proposed",
    `- **Source:** ${args.source || "shared-brain"}`,
    evidence,
    `- **Proposed destination:** ${args.proposedDestination || args.destination || "Obsidian"}`,
    `- **Reason:** ${args.reason || "Not provided."}`,
    `- **Confidence:** ${args.confidence || "medium"}`,
    "- **Approval status:** awaiting review",
    `- **Next action:** ${args.nextAction || "Review and decide whether to promote."}`
  ].join("\n");
}

function proposalField(name, value) {
  const text = String(value || "").trim() || "Not provided.";
  if (!/\r?\n/.test(text)) {
    return `- **${name}:** ${text}`;
  }
  return [
    `- **${name}:**`,
    "",
    "```text",
    text.replace(/```/g, "'''"),
    "```"
  ].join("\n");
}

export function updateQueueFile(transform) {
  const queue = config.paths.promotionQueue;
  ensureDir(path.dirname(queue));
  const backup = backupFile(queue, "promotion-queue");
  const current = exists(queue) ? fs.readFileSync(queue, "utf8") : "# Knowledge Promotion Queue\n\n## Active proposals\n";
  const updated = transform(replaceUpdatedFrontmatter(current));
  // Temp-file + rename so a crash between truncate and full write can't
  // leave the promotion queue empty or partial.
  writeFileAtomic(queue, updated);
  return { queue, backup };
}

export function parseProposalSection(text, identifier) {
  const needle = String(identifier || "").toLowerCase();
  const lines = text.split(/\r?\n/);
  const sections = [];
  let match = null;
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].startsWith("### ")) {
      continue;
    }
    let end = lines.length;
    for (let inner = index + 1; inner < lines.length; inner += 1) {
      if (lines[inner].startsWith("### ")) {
        end = inner;
        break;
      }
    }
    const heading = lines[index].replace(/^###\s+/, "").trim();
    const sec = {
      id: heading.split(" - ")[0].trim(),
      title: heading,
      section: lines.slice(index, end).join("\n")
    };
    // An id-exact match wins over a title-substring match, so once we have one we
    // can stop scanning the rest of the queue (avoids parsing every card to find one).
    if (sec.id.toLowerCase() === needle) {
      match = sec;
      break;
    }
    sections.push(sec);
    index = end - 1;
  }
  if (!match) {
    match = sections.find((item) => item.title.toLowerCase().includes(needle));
  }
  if (!match) {
    return null;
  }
  const section = match.section;
  const field = (name) => proposalSectionField(section, name);
  return {
    id: match.id,
    title: match.title,
    section,
    status: field("Status"),
    source: field("Source"),
    evidence: field("Evidence"),
    destination: field("Proposed destination"),
    reason: field("Reason"),
    confidence: field("Confidence"),
    nextAction: field("Next action"),
    authorAuthority: field("Author authority"),
    authorityClass: field("Authority class"),
    authorityIssued: field("Authority issued"),
    authoritySeal: field("Authority seal")
  };
}

// Replace one promotion-queue card's section, located by its EXACT id heading
// (not by a global string match, which could hit a duplicate/embedded copy of the
// section text). `transform(section)` returns the new section text. Returns the
// full new content, or null if the id is not found OR the transform did not change
// anything (a no-op flip) — so a caller can fail closed instead of silently
// "succeeding" without writing the status. Operates on the same line model as the
// parser, so the located section matches parseProposalSection's section byte-for-byte.
export function replaceProposalSectionById(content, id, transform) {
  const needle = String(id || "").trim().toLowerCase();
  if (!needle) return null;
  const lines = String(content).split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].startsWith("### ")) continue;
    const heading = lines[index].replace(/^###\s+/, "").trim();
    const headingId = heading.split(" - ")[0].trim();
    if (headingId.toLowerCase() !== needle) continue;
    let end = lines.length;
    for (let inner = index + 1; inner < lines.length; inner += 1) {
      if (lines[inner].startsWith("### ")) { end = inner; break; }
    }
    const section = lines.slice(index, end).join("\n");
    const replaced = transform(section);
    if (typeof replaced !== "string" || replaced === section) return null;
    return [...lines.slice(0, index), ...replaced.split("\n"), ...lines.slice(end)].join("\n");
  }
  return null;
}

export function proposalSectionField(section, name) {
  const lines = section.split(/\r?\n/);
  const start = lines.findIndex((line) => new RegExp(`^- \\*\\*${name}:\\*\\*\\s*(.*)$`, "i").test(line));
  if (start < 0) {
    return "";
  }
  const firstLine = lines[start].match(new RegExp(`^- \\*\\*${name}:\\*\\*\\s*(.*)$`, "i"))?.[1]?.trim() || "";
  const collected = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^- \*\*[^:]+:\*\*/.test(lines[index]) || lines[index].startsWith("### ")) {
      break;
    }
    collected.push(lines[index]);
  }
  const block = collected.join("\n").trim();
  if (!block) {
    return firstLine;
  }
  const fenced = block.match(/^```[^\n]*\n([\s\S]*?)\n```$/);
  return (fenced?.[1] || block).trim();
}

export function defaultWikiRawPath(title) {
  return `raw/shared-brain-${fileStamp()}-${slug(title)}.md`;
}
