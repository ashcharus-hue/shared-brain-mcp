import path from "node:path";
import { backupFile } from "./audit.mjs";
import { config, exists } from "./core.mjs";
import { runPythonJson, runPythonJsonPayload } from "./python-sqlite-adapter.mjs";
import { redactSensitiveText } from "./safety.mjs";

const MEMORY_CACHE_READ_NAMESPACES = ["user-memory", "user-profile"];

// Cache consolidation for the nightly dream pass. The memory cache is
// "cache-from-sources" (rebuildable, never canonical), so tidying it is safe.
// Two reversible operations, both done as status flips - NEVER deletes - so a
// mistaken consolidation is undone by flipping status back, and recall (which
// filters status='active') simply stops returning them in the meantime:
//   - dedupe: identical content under multiple keys in the same namespace ->
//     keep the newest, mark the rest 'archived'
//   - age (opt-in via maxAgeDays): active entries older than the cutoff -> 'archived'
// Durable knowledge is untouched - this only ever moves CACHE rows between
// statuses, never promotes, merges, or removes anything in a source-of-truth
// store (that stays with the council / promotion queue per governance).
export function consolidateMemoryCache({ dryRun = true, maxAgeDays = null, namespaces = MEMORY_CACHE_READ_NAMESPACES, dbPaths = null, now = null } = {}) {
  const dbs = (dbPaths ? dbPaths.map((item) => path.resolve(item)) : memoryDatabaseCandidates()).filter(exists);
  const code = `
import json, sqlite3, sys, time
payload = json.loads(sys.argv[1])
db = payload["db"]
namespaces = payload["namespaces"]
dry = bool(payload["dryRun"])
max_age_days = payload.get("maxAgeDays")
now = int(payload.get("now") or (time.time() * 1000))
conn = sqlite3.connect(db)
conn.row_factory = sqlite3.Row
try:
    placeholders = ",".join(["?"] * len(namespaces))
    rows = conn.execute(
        "select id, namespace, key, content, updated_at from memory_entries where namespace in (" + placeholders + ") and status='active'",
        namespaces
    ).fetchall()
    groups = {}
    for row in rows:
        groups.setdefault((row["namespace"], row["content"]), []).append(row)
    dedupe_ids = []
    for items in groups.values():
        if len(items) > 1:
            items.sort(key=lambda r: (r["updated_at"] or 0), reverse=True)
            dedupe_ids.extend(r["id"] for r in items[1:])
    dedupe_set = set(dedupe_ids)
    age_ids = []
    if isinstance(max_age_days, (int, float)) and max_age_days > 0:
        cutoff = now - int(max_age_days * 86400000)
        for row in rows:
            if (row["updated_at"] or 0) < cutoff and row["id"] not in dedupe_set:
                age_ids.append(row["id"])
    applied = False
    if not dry and (dedupe_ids or age_ids):
        with conn:
            if dedupe_ids:
                conn.executemany("update memory_entries set status='archived' where id=?", [(i,) for i in dedupe_ids])
            if age_ids:
                conn.executemany("update memory_entries set status='archived' where id=?", [(i,) for i in age_ids])
        applied = True
    print(json.dumps({"db": db, "active": len(rows), "deduped": len(dedupe_ids), "aged": len(age_ids), "applied": applied, "dryRun": dry}))
finally:
    conn.close()
`;
  const databases = [];
  for (const db of dbs) {
    // Only back up when we are about to actually write.
    const backup = !dryRun ? backupFile(db, "memory-cache-consolidate") : null;
    try {
      const out = runPythonJsonPayload(code, { db, namespaces, dryRun, maxAgeDays, now }, { timeoutMs: 60000, label: "memory cache consolidate" });
      databases.push({ ...out, backup });
    } catch (error) {
      databases.push({ db, error: error.message, backup });
    }
  }
  const totals = databases.reduce(
    (acc, item) => ({ deduped: acc.deduped + (item.deduped || 0), aged: acc.aged + (item.aged || 0) }),
    { deduped: 0, aged: 0 }
  );
  return { ok: databases.every((item) => !item.error), dryRun, maxAgeDays, totals, databases };
}

export function searchMemory(query, limit) {
  const direct = searchMemoryDatabases(query, limit);
  return direct;
}

export function searchMemoryBatch(requests) {
  if (!requests.length) {
    return new Map();
  }
  const direct = searchMemoryDatabasesBatch(requests);
  return direct;
}

export function storeMemory(key, value, tags = "shared-brain,cache") {
  const direct = upsertMemoryDatabases(key, value, tags);
  if (!direct.length || !direct.some((entry) => !entry.error)) {
    throw new Error(`Memory cache direct sync failed for ${key}: ${JSON.stringify(direct)}`);
  }
  if (direct.some((entry) => entry.error)) {
    throw new Error(`Memory cache partial sync failed for ${key}: ${JSON.stringify(direct)}`);
  }
  return `[DIRECT-SQLITE]\n${JSON.stringify(direct, null, 2)}`;
}

function memoryDatabaseCandidates() {
  const configured = Array.isArray(config.paths.memoryDatabases) ? config.paths.memoryDatabases : [];
  return [...new Set(configured.map((item) => path.resolve(item)))].filter(exists);
}

function upsertMemoryDatabases(key, value, tags) {
  const dbs = memoryDatabaseCandidates();
  const results = [];
  const code = `
import hashlib, json, sqlite3, sys, time
db, key, value, tags = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
entry_id = "shared_brain_" + hashlib.sha256(("user-memory:" + key).encode("utf-8")).hexdigest()[:24]
now = int(time.time() * 1000)
metadata = json.dumps({"source": "shared-brain-os", "cache_role": "cache-from-sources"})
tag_json = json.dumps([part.strip() for part in tags.split(",") if part.strip()])
conn = sqlite3.connect(db)
try:
    with conn:
        conn.execute("""
            insert into memory_entries(id, key, namespace, content, type, embedding, embedding_model, embedding_dimensions, tags, metadata, updated_at, status)
            values (?, ?, 'user-memory', ?, 'semantic', null, 'direct-sqlite', null, ?, ?, ?, 'active')
            on conflict(namespace, key) do update set
                content = excluded.content,
                tags = excluded.tags,
                metadata = excluded.metadata,
                updated_at = excluded.updated_at,
                status = 'active'
        """, (entry_id, key, value, tag_json, metadata, now))
    conn.execute("pragma wal_checkpoint(full)")
    row = conn.execute("select key, length(content) as bytes from memory_entries where namespace='user-memory' and key=?", (key,)).fetchone()
    print(json.dumps({"db": db, "key": row[0], "bytes": row[1]} if row else {"db": db, "error": "missing after upsert"}))
finally:
    conn.close()
`;
  for (const db of dbs) {
    const backup = backupFile(db, "memory-cache");
    try {
      const output = runPythonJson(code, [db, key, value, tags], { timeoutMs: 30000, label: "memory cache upsert" });
      results.push({ ...output, backup });
    } catch (error) {
      results.push({ db, error: error.message, backup });
    }
  }
  return results;
}

function searchMemoryDatabases(query, limit) {
  const dbs = memoryDatabaseCandidates();
  const code = `
import json, re, sqlite3, sys
db, query, limit, namespaces_text = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4]
namespaces = json.loads(namespaces_text)
terms = [term for term in re.findall(r"[a-z0-9]+", query.lower()) if len(term) > 1]
conn = sqlite3.connect(db)
conn.row_factory = sqlite3.Row
rows = []
try:
    placeholders = ",".join(["?"] * len(namespaces))
    candidates = conn.execute("""
        select key, namespace, content, tags, updated_at
        from memory_entries
        where namespace in (""" + placeholders + """)
          and status = 'active'
        order by updated_at desc
        limit 500
    """, namespaces).fetchall()
    scored = []
    for row in candidates:
        haystack = " ".join([row["key"] or "", row["content"] or "", row["tags"] or ""]).lower().replace("-", " ")
        score = sum(1 for term in terms if term in haystack)
        if score:
            scored.append((score, row))
    scored.sort(key=lambda item: (-item[0], -(item[1]["updated_at"] or 0)))
    for score, row in scored[:limit]:
        rows.append({
            "store": "memoryCache",
            "db": db,
            "key": row["key"],
            "namespace": row["namespace"],
            "score": score,
            "snippet": row["content"][:500],
            "tags": row["tags"],
            "updated_at": row["updated_at"]
        })
    print(json.dumps(rows))
finally:
    conn.close()
`;
  const results = [];
  for (const db of dbs) {
    try {
      results.push(...runPythonJson(code, [db, query, String(limit), JSON.stringify(MEMORY_CACHE_READ_NAMESPACES)], { timeoutMs: 30000, label: "memory cache search" }));
    } catch (error) {
      results.push({ store: "memoryCache", db, error: error.message });
    }
    if (results.filter((entry) => !entry.error).length >= limit) {
      break;
    }
  }
  return results.slice(0, limit);
}

function searchMemoryDatabasesBatch(requests) {
  const dbs = memoryDatabaseCandidates();
  const output = new Map(requests.map((request) => [request.key, []]));
  const code = `
import json, re, sqlite3, sys
db, payload_text, namespaces_text = sys.argv[1], sys.argv[2], sys.argv[3]
requests = json.loads(payload_text)
namespaces = json.loads(namespaces_text)
conn = sqlite3.connect(db)
conn.row_factory = sqlite3.Row
out = {}
try:
    placeholders = ",".join(["?"] * len(namespaces))
    candidates = conn.execute("""
        select key, namespace, content, tags, updated_at
        from memory_entries
        where namespace in (""" + placeholders + """)
          and status = 'active'
        order by updated_at desc
        limit 500
    """, namespaces).fetchall()
    for request in requests:
        terms = [term for term in re.findall(r"[a-z0-9]+", request["query"].lower()) if len(term) > 1]
        scored = []
        for row in candidates:
            haystack = " ".join([row["key"] or "", row["content"] or "", row["tags"] or ""]).lower().replace("-", " ")
            score = sum(1 for term in terms if term in haystack)
            if score:
                scored.append((score, row))
        scored.sort(key=lambda item: (-item[0], -(item[1]["updated_at"] or 0)))
        rows = []
        for score, row in scored[:int(request["limit"])]:
            rows.append({
                "store": "memoryCache",
                "db": db,
                "key": row["key"],
                "namespace": row["namespace"],
                "score": score,
                "snippet": row["content"][:500],
                "tags": row["tags"],
                "updated_at": row["updated_at"]
            })
        out[request["key"]] = rows
    print(json.dumps(out))
finally:
    conn.close()
`;
  for (const db of dbs) {
    try {
      const payload = requests.map((request) => ({ key: request.key, query: request.query, limit: request.limit }));
      const raw = runPythonJson(code, [db, JSON.stringify(payload), JSON.stringify(MEMORY_CACHE_READ_NAMESPACES)], { timeoutMs: 120000, label: "memory cache batch search" });
      for (const request of requests) {
        const current = output.get(request.key) || [];
        if (current.length >= request.limit) {
          continue;
        }
        current.push(...(raw[request.key] || []));
        output.set(request.key, current.slice(0, request.limit));
      }
    } catch (error) {
      for (const request of requests) {
        const current = output.get(request.key) || [];
        if (current.length < request.limit) {
          current.push({ store: "memoryCache", db, error: error.message });
          output.set(request.key, current);
        }
      }
    }
  }
  return output;
}

export function readMemoryDatabases(key) {
  const dbs = memoryDatabaseCandidates();
  const code = `
import json, sqlite3, sys
db, key, namespaces_text = sys.argv[1], sys.argv[2], sys.argv[3]
namespaces = json.loads(namespaces_text)
conn = sqlite3.connect(db)
conn.row_factory = sqlite3.Row
try:
    placeholders = ",".join(["?"] * len(namespaces))
    rows = conn.execute(
        "select key, namespace, content, tags, metadata, updated_at from memory_entries where namespace in (" + placeholders + ") and key=? and status='active' order by case namespace when 'user-memory' then 0 else 1 end, updated_at desc",
        [*namespaces, key]
    ).fetchall()
    print(json.dumps([dict(row) for row in rows]))
finally:
    conn.close()
`;
  const results = [];
  for (const db of dbs) {
    try {
      const values = runPythonJson(code, [db, key, JSON.stringify(MEMORY_CACHE_READ_NAMESPACES)], { timeoutMs: 30000, label: "memory cache read" });
      for (const value of values || []) {
        results.push({ db, ...value });
      }
    } catch (error) {
      results.push({ db, error: error.message });
    }
  }
  return results;
}

// One process and one backup per database for a whole batch; the per-key
// storeMemory path backs up the database on every call.
export function storeMemoryBatch(rows) {
  const dbs = memoryDatabaseCandidates();
  const code = `
import hashlib, json, sqlite3, sys, time
payload = json.loads(sys.argv[1])
db = payload["db"]
now = int(time.time() * 1000)
metadata = json.dumps({"source": "shared-brain-os", "cache_role": "cache-from-sources"})
conn = sqlite3.connect(db)
stored = 0
try:
    with conn:
        for row in payload["rows"]:
            entry_id = "shared_brain_" + hashlib.sha256(("user-memory:" + row["key"]).encode("utf-8")).hexdigest()[:24]
            conn.execute("""
                insert into memory_entries(id, key, namespace, content, type, embedding, embedding_model, embedding_dimensions, tags, metadata, updated_at, status)
                values (?, ?, 'user-memory', ?, 'semantic', null, 'direct-sqlite', null, ?, ?, ?, 'active')
                on conflict(namespace, key) do update set
                    content = excluded.content,
                    tags = excluded.tags,
                    metadata = excluded.metadata,
                    updated_at = excluded.updated_at,
                    status = 'active'
            """, (entry_id, row["key"], row["value"], json.dumps(row["tags"]), metadata, now))
            stored += 1
    conn.execute("pragma wal_checkpoint(full)")
    print(json.dumps({"db": db, "stored": stored}))
finally:
    conn.close()
`;
  const results = [];
  for (const db of dbs) {
    const backup = backupFile(db, "memory-cache");
    try {
      results.push({ ...runPythonJsonPayload(code, { db, rows }, { timeoutMs: 60000, label: "memory cache batch upsert" }), backup });
    } catch (error) {
      results.push({ db, error: error.message, backup });
    }
  }
  return results;
}

// The cache is "cache-from-sources" but had no producer: the dream pass only
// archived rows past memoryCacheMaxAgeDays, so by June 2026 every row was
// archived and the channel returned nothing. Source = the hybrid index, which
// already holds every note per section with retired text removed. Rows dated
// within maxAgeDays (date from the section title, else file mtime) are
// upserted; consolidation then ages them out as their sources fall outside
// the window, so the cache is a rolling "what changed recently" layer.
export function refreshMemoryCacheFromIndex({ maxAgeDays = 30, limit = 200, indexPath = null } = {}) {
  const index = indexPath || config.paths.hybridIndex || path.join(config.paths.root, "data", "hybrid_index.sqlite3");
  if (!exists(index)) {
    return { ok: false, skipped: "hybrid index missing", candidates: 0, stored: 0 };
  }
  const code = `
import json, re, sqlite3, sys, time
payload = json.loads(sys.argv[1])
cutoff = time.time() - float(payload["maxAgeDays"]) * 86400
skip = ("index.md", "log.md")
conn = sqlite3.connect("file:" + payload["index"] + "?mode=ro", uri=True)
conn.row_factory = sqlite3.Row
iso = re.compile(r"(\\d{4}-\\d\\d-\\d\\d)T(\\d\\d):(\\d\\d):(\\d\\d)")
kpq = re.compile(r"KPQ-(\\d{4})(\\d\\d)(\\d\\d)T(\\d\\d)(\\d\\d)(\\d\\d)Z")
rows = []
try:
    for row in conn.execute("select store, path, title, content, mtime from documents where store in ('obsidian', 'llmWiki')"):
        p = (row["path"] or "").replace(chr(92), "/")
        if p in skip or "Activity Log" in p or "Project Registry" in p:
            continue
        title = row["title"] or ""
        m = iso.search(title)
        k = kpq.search(title)
        if m:
            stamp = time.mktime(time.strptime(m.group(1) + " " + m.group(2) + m.group(3) + m.group(4), "%Y-%m-%d %H%M%S"))
        elif k:
            stamp = time.mktime(time.strptime("".join(k.groups()), "%Y%m%d%H%M%S"))
        else:
            stamp = float(row["mtime"] or 0)
        if stamp < cutoff:
            continue
        rows.append({"store": row["store"], "path": p, "title": title, "content": (row["content"] or "")[:2000], "stamp": stamp})
    rows.sort(key=lambda r: r["stamp"], reverse=True)
    print(json.dumps(rows[: int(payload["limit"])]))
finally:
    conn.close()
`;
  const candidates = runPythonJsonPayload(code, { index, maxAgeDays, limit }, { timeoutMs: 60000, label: "memory cache refresh select" });
  const rows = candidates.map((row) => ({
    key: `index:${row.store}:${row.path}#${row.title}`.slice(0, 300),
    value: redactSensitiveText(`${row.title}\n${row.content}`, { includePii: true }),
    tags: ["shared-brain", "cache", "user-memory", "index", row.store]
  }));
  const written = rows.length ? storeMemoryBatch(rows) : [];
  const stored = written.reduce((total, item) => total + (Number(item.stored) || 0), 0);
  return { ok: !written.some((item) => item.error), candidates: candidates.length, stored, databases: written };
}

// Reversibly archive specific cache keys (e.g. `index:obsidian:02-Areas/Shared Brain Captures.md#<heading>`)
// when a governed forget/retraction removes or renames an indexed section, preventing
// stale cache-from-sources rows from leaking into recall before the 30-day age window.
export function archiveMemoryCacheKeys(keys = [], { namespaces = MEMORY_CACHE_READ_NAMESPACES, dbPaths = null } = {}) {
  const normalizedKeys = Array.from(new Set(
    (Array.isArray(keys) ? keys : [keys])
      .map((item) => String(item || "").trim().slice(0, 300))
      .filter(Boolean)
  ));
  if (!normalizedKeys.length) {
    return { ok: true, archived: 0, databases: [] };
  }
  const dbs = (dbPaths ? dbPaths.map((item) => path.resolve(item)) : memoryDatabaseCandidates()).filter(exists);
  if (!dbs.length) {
    return { ok: true, archived: 0, databases: [] };
  }
  const code = `
import json, sqlite3, sys, time
payload = json.loads(sys.argv[1])
db = payload["db"]
keys = payload["keys"]
namespaces = payload["namespaces"]
now = int(time.time() * 1000)
conn = sqlite3.connect(db)
try:
    ns_placeholders = ",".join(["?"] * len(namespaces))
    key_placeholders = ",".join(["?"] * len(keys))
    params = [*namespaces, *keys]
    rows = conn.execute(
        "select id from memory_entries where namespace in (" + ns_placeholders + ") and key in (" + key_placeholders + ") and status='active'",
        params
    ).fetchall()
    ids = [r[0] for r in rows]
    if ids:
        with conn:
            conn.executemany("update memory_entries set status='archived', updated_at=? where id=?", [(now, i) for i in ids])
        conn.execute("pragma wal_checkpoint(full)")
    print(json.dumps({"db": db, "archived": len(ids)}))
finally:
    conn.close()
`;
  const databases = [];
  for (const db of dbs) {
    const backup = backupFile(db, "memory-cache-forget");
    try {
      const out = runPythonJsonPayload(code, { db, keys: normalizedKeys, namespaces }, { timeoutMs: 30000, label: "memory cache archive keys" });
      databases.push({ ...out, backup });
    } catch (error) {
      databases.push({ db, error: error.message, backup });
    }
  }
  const archived = databases.reduce((sum, item) => sum + (Number(item.archived) || 0), 0);
  return { ok: !databases.some((item) => item.error), archived, databases };
}
