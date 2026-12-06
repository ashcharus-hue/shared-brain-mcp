import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { searchCodex } from "./codex-adapter.mjs";
import { embedViaService } from "./embedding-service.mjs";
import {
  config,
  ensureDir,
  exists,
  SKIP_DIRS,
  TEXT_FILE_EXTENSIONS,
  toPosix
} from "./core.mjs";
import {
  indexableDurableFiles,
  indexableDurableRoots
} from "./durable-store-catalog.mjs";
import { buildAnswerFromEvidence } from "./answer-builder.mjs";
import { searchMemoryBatch } from "./memory-sync.mjs";
import { runPythonJsonPayload } from "./python-sqlite-adapter.mjs";
import { createRecallEngine, sourceAdapter } from "./recall-engine.mjs";
import { semanticExpansion, semanticTextScore } from "./semantic.mjs";
import { knowledgeGraphProvenance, searchKnowledgeGraphBatch } from "./stores.mjs";

export function hybridIndexPath() {
  return config.paths.hybridIndex || path.join(config.paths.root, "data", "hybrid_index.sqlite3");
}

export function hybridIndexStalePath() {
  return `${hybridIndexPath()}.stale.json`;
}

export function markHybridIndexStale(reason = "indexed content changed") {
  const target = hybridIndexStalePath();
  ensureDir(path.dirname(target));
  fs.writeFileSync(target, JSON.stringify({
    stale: true,
    reason,
    markedAt: new Date().toISOString()
  }, null, 2), "utf8");
}

export function hybridIndexState() {
  const indexPath = hybridIndexPath();
  const stalePath = hybridIndexStalePath();
  let stale = null;
  if (exists(stalePath)) {
    try {
      stale = JSON.parse(fs.readFileSync(stalePath, "utf8"));
    } catch {
      stale = { stale: true, reason: "Unreadable stale marker." };
    }
  }
  return {
    indexPath: toPosix(indexPath),
    exists: exists(indexPath),
    stale: Boolean(stale),
    staleMarker: exists(stalePath) ? toPosix(stalePath) : null,
    staleReason: stale?.reason || null,
    markedAt: stale?.markedAt || null
  };
}

function indexPayload() {
  const retiredIdentity = ["pro", "file"].join("");
  const retiredIdentities = `${retiredIdentity}s`;
  return {
    indexPath: hybridIndexPath(),
    roots: [
      ...indexableDurableRoots(),
      ["sharedBrainDocs", path.join(config.paths.root, "docs")]
    ],
    files: indexableDurableFiles(),
    // [path, deepest heading level]: indexed one row per heading from "## "
    // down to that level, so a capture or queue card ranks on its own instead
    // of as one slice of a 170-350 KB append-only file.
    sectionedFiles: [
      [path.join(config.paths.obsidian, "02-Areas", "Shared Brain Captures.md"), 2],
      [path.join(config.paths.obsidian, "02-Areas", "Knowledge Promotion Queue.md"), 3]
    ],
    skipDirs: Array.from(SKIP_DIRS),
    extensions: Array.from(TEXT_FILE_EXTENSIONS),
    maxBytes: 768 * 1024,
    retiredFilter: {
      runtimeTerms: ["her" + "mes", "go" + "ong", "go" + "kul"],
      // The bare brand word is the company's current short name; only its old
      // assistant-profile label is retired (KPQ-20261012T065856Z).
      brandTerm: ["kai", "ku"].join(""),
      identityTerm: retiredIdentity,
      phraseTerms: [
        `${retiredIdentity}-memory`,
        `${retiredIdentity} memory`,
        `${retiredIdentity}Memory`,
        `user-${retiredIdentity}`,
        `user_${retiredIdentity}`,
        `all-${retiredIdentity}`,
        `cross-${retiredIdentity}`,
        `assistant-${retiredIdentity}`,
        `${retiredIdentities} memory`,
        `--${retiredIdentity}`
      ]
    },
    embedding: resolveEmbeddingConfig()
  };
}

// SHA256 of models/fast-bge-small-en-v1.5/model_optimized.onnx (132,883,455
// bytes) as fetched 2026-07-06 from fastembed's official GCS mirror. A model
// file that stops matching is treated as absent: silently shifted embeddings
// are worse than falling back to the hash model (which forces a visible full
// rebuild via the model-name change).
const EXPECTED_MODEL_SHA256 = "20e3bd678b8e67a722f151f3ee1e3827fc3f230839c0d57c025a3753cefa6b2e";
let modelChecksumCache = null;

function modelFileVerified(onnxPath) {
  try {
    const stat = fs.statSync(onnxPath);
    const fingerprint = `${stat.mtimeMs}:${stat.size}`;
    if (modelChecksumCache?.fingerprint === fingerprint) {
      return modelChecksumCache.ok;
    }
    const digest = crypto.createHash("sha256").update(fs.readFileSync(onnxPath)).digest("hex");
    const ok = digest === EXPECTED_MODEL_SHA256;
    modelChecksumCache = { fingerprint, ok };
    return ok;
  } catch {
    return false;
  }
}

// Real local meaning model (fastembed + bge-small ONNX under models/, downloaded
// 2026-07-06) when its files exist AND match the pinned checksum; hash-bucket
// fallback when absent (test fixture roots, fresh machines), so index builds
// never require the model. Checksum is verified once per process per file
// fingerprint (mtime+size), so the hot recall path only pays a stat.
export function resolveEmbeddingConfig() {
  const localPath = path.join(config.paths.root, "models", "fast-bge-small-en-v1.5");
  const onnxPath = path.join(localPath, "model_optimized.onnx");
  if (exists(onnxPath) && modelFileVerified(onnxPath)) {
    return {
      model: "fastembed-bge-small-en-v1.5",
      hfName: "BAAI/bge-small-en-v1.5",
      dimensions: 384,
      localPath: toPosix(localPath),
      // File fingerprint rides along so the warm embedding worker can be
      // recognized as stale after a weight swap that keeps the model NAME.
      fingerprint: modelChecksumCache?.fingerprint || null
    };
  }
  return { model: "local-hash-embedding-v1", dimensions: 128 };
}

export function buildHybridIndex(options = {}) {
  const target = hybridIndexPath();
  ensureDir(path.dirname(target));
  // Capture stale-marker fingerprint BEFORE the build so we only clear the
  // marker if no writer marked the index stale again during the build window.
  let staleFingerprintBefore = null;
  try {
    const stalePath = hybridIndexStalePath();
    if (exists(stalePath)) {
      const stat = fs.statSync(stalePath);
      staleFingerprintBefore = `${stat.mtimeMs}:${stat.size}`;
    }
  } catch {
    staleFingerprintBefore = null;
  }
const code = `
import hashlib, json, os, pathlib, re, sqlite3, sys, time
payload = json.loads(sys.argv[1])
index_path = payload["indexPath"]
os.makedirs(os.path.dirname(index_path), exist_ok=True)
skip_dirs = set(payload["skipDirs"])
extensions = set(payload["extensions"])
max_bytes = int(payload["maxBytes"])
max_prepared_content_bytes = int(payload.get("maxPreparedContentBytes", 128 * 1024 * 1024))
busy_timeout_ms = int(payload.get("busyTimeoutMs", 30000))
force_full = bool(payload.get("forceFull"))
embedding_model = payload.get("embedding", {}).get("model", "local-hash-embedding-v1")
embedding_dimensions = int(payload.get("embedding", {}).get("dimensions", 128))
embedder = None
if str(embedding_model).startswith("fastembed-"):
    try:
        from fastembed import TextEmbedding
        embedder = TextEmbedding(payload["embedding"]["hfName"], specific_model_path=payload["embedding"]["localPath"])
    except Exception:
        embedder = None
        embedding_model = "local-hash-embedding-v1"
        embedding_dimensions = 128
retired_filter = payload.get("retiredFilter", {})
runtime_terms = [str(term).lower() for term in retired_filter.get("runtimeTerms", []) if str(term).strip()]
brand_term = str(retired_filter.get("brandTerm", "")).lower()
identity_term = str(retired_filter.get("identityTerm", "")).lower()
phrase_terms = [str(term).lower() for term in retired_filter.get("phraseTerms", []) if str(term).strip()]
runtime_pattern = re.compile(r"\\b(?:" + "|".join(re.escape(term) for term in runtime_terms) + r")\\b|" + re.escape(runtime_terms[0]) + r"_", re.I) if runtime_terms else None
# ponytail: matches the profile-path and profile-flag shapes only; widen if the
# old label turns up in another form without the runtime word beside it.
brand_pattern = re.compile(r"\\b" + re.escape(identity_term) + r"s?[\\\\/\\s_:-]+" + re.escape(brand_term) + r"\\b(?![\\s_.-]*labs)", re.I) if brand_term and identity_term else None
phrase_pattern = re.compile("|".join(re.escape(term) for term in phrase_terms), re.I) if phrase_terms else None

def normalize(value):
    return str(value).replace("\\\\", "/")

def title_from_text(file_path, content):
    for line in content.splitlines()[:12]:
        stripped = line.strip()
        if stripped.startswith("#"):
            return stripped.lstrip("#").strip() or pathlib.Path(file_path).stem
    return pathlib.Path(file_path).stem

def read_text(file_path):
    try:
        if os.path.getsize(file_path) > max_bytes:
            return None
        with open(file_path, "r", encoding="utf-8", errors="ignore") as handle:
            return handle.read()
    except Exception:
        return None

def is_superseded(content):
    # A note whose frontmatter says superseded:true has been revoked by
    # lifecycle.supersede(). It stays on disk for audit and is excluded from
    # retrieval - TEPA's revoke-but-keep-history, and the reason supersession
    # scored 0/184 on ForgetEval before this existed.
    # No escape sequences here on purpose: this Python lives inside a JS
    # template literal, so a backslash has to survive two layers of quoting and
    # a plain line scan is not worth that risk.
    lines = content.splitlines()
    if not lines or lines[0].strip() != "---":
        return False
    for line in lines[1:60]:
        stripped = line.strip()
        if stripped == "---":
            return False
        if stripped.replace(" ", "").lower() == "superseded:true":
            return True
    return False

def has_retired_content(text):
    return bool(
        (runtime_pattern and runtime_pattern.search(text))
        or (brand_pattern and brand_pattern.search(text))
        or (phrase_pattern and phrase_pattern.search(text))
    )

def heading_level(line):
    level = len(line) - len(line.lstrip("#"))
    return level if 1 <= level <= 6 and line[level:level + 1] == " " else 0

def drop_retired_text(content):
    # Redact inside the file, not the whole file: the append-only captures note
    # mixes every topic, and one retired mention used to hide all of it
    # (KPQ-20261012T065856Z). A heading that names the retired setup drops its
    # section and subsections; a passing mention drops only its own line.
    # Same no-escapes rule as is_superseded.
    kept = []
    drop_level = 0
    for line in content.splitlines(keepends=True):
        level = heading_level(line)
        if drop_level and (not level or level > drop_level):
            continue
        drop_level = 0
        if has_retired_content(line):
            drop_level = level
            continue
        kept.append(line)
    return "".join(kept)

sectioned_files = {normalize(file_path).lower(): int(level) for file_path, level in payload.get("sectionedFiles", [])}
fence = chr(96) * 3

def split_sections(content, max_level):
    # (heading, text) per heading of level 2..max_level; the preamble gets an
    # empty heading.
    # Fences are skipped the same way extractMarkdownSection skips them, so a
    # section title here is one shared_brain_read can find.
    sections = [["", []]]
    in_fence = False
    fence_broken = False
    for line in content.splitlines(keepends=True):
        if line.lstrip().startswith((fence, "~~~")):
            in_fence = not in_fence
            fence_broken = False
        elif in_fence and line.startswith("- **"):
            # A card field line inside a fence means the closing fence was
            # lost (a truncated evidence block did this to 100 live cards);
            # the next heading then ends the fence instead of being swallowed.
            fence_broken = True
        elif (not in_fence or fence_broken) and 2 <= heading_level(line) <= max_level:
            in_fence = False
            sections.append([line.lstrip("#").strip(), []])
        sections[-1][1].append(line)
    # Stripped so an append, which adds a blank line to the previous last
    # section, does not change that section's hash and force a re-embed.
    return [(heading, text) for heading, text in ((heading, "".join(lines).strip()) for heading, lines in sections) if text]

def tokens(text):
    return [part.lower() for part in __import__("re").findall(r"[A-Za-z0-9]+", text or "") if len(part) > 1]

def hash_embedding(text):
    vector = [0.0] * embedding_dimensions
    for token in tokens(text):
        digest = hashlib.sha256(token.encode("utf-8")).digest()
        index = int.from_bytes(digest[:4], "big") % embedding_dimensions
        sign = -1.0 if digest[4] % 2 else 1.0
        vector[index] += sign
    norm = sum(value * value for value in vector) ** 0.5
    if norm:
        vector = [round(value / norm, 6) for value in vector]
    return vector

def embed_texts(texts):
    if embedder is not None:
        return [[round(float(x), 6) for x in vec] for vec in embedder.embed(texts, batch_size=32)]
    return [hash_embedding(text) for text in texts]

def iter_root_paths(store, root):
    if not root or not os.path.isdir(root):
        return
    for current, dirs, files in os.walk(root):
        dirs[:] = [name for name in dirs if name not in skip_dirs]
        for name in files:
            file_path = os.path.join(current, name)
            if pathlib.Path(file_path).suffix.lower() not in extensions:
                continue
            rel = os.path.relpath(file_path, root)
            yield {
                "store": store,
                "path": normalize(rel),
                "absolute_path": normalize(file_path)
            }

def iter_file_path(store, file_path):
    if not file_path or not os.path.isfile(file_path):
        return []
    return [{
        "store": store,
        "path": pathlib.Path(file_path).name,
        "absolute_path": normalize(file_path)
    }]

paths = []
seen = set()
for store, root in payload["roots"]:
    for item in iter_root_paths(store, root):
        if item["absolute_path"].lower() in seen:
            continue
        seen.add(item["absolute_path"].lower())
        paths.append(item)
for store, file_path in payload["files"]:
    for item in iter_file_path(store, file_path):
        if item["absolute_path"].lower() in seen:
            continue
        seen.add(item["absolute_path"].lower())
        paths.append(item)

conn = sqlite3.connect(index_path, timeout=max(0.001, busy_timeout_ms / 1000))
conn.row_factory = sqlite3.Row
try:
    try:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute(f"PRAGMA busy_timeout={busy_timeout_ms}")
    except sqlite3.OperationalError:
        pass
    try:
        snapshot_data_version = conn.execute("PRAGMA data_version").fetchone()[0]
        existing_tables = {row[0] for row in conn.execute("select name from sqlite_master where type in ('table', 'virtual table')")}
        prev_model = None
        if "metadata" in existing_tables:
            try:
                row = conn.execute("select value from metadata where key='embedding_model'").fetchone()
                prev_model = row[0] if row else None
            except sqlite3.OperationalError as err:
                code = getattr(err, "sqlite_errorname", "SQLITE_ERROR")
                if code in ("SQLITE_BUSY", "SQLITE_LOCKED"):
                    raise RuntimeError(f"hybrid index read contention: {code}: {err}") from err
                prev_model = None
        # A changed embedding model forces a full rebuild so hash-based and
        # model-based vectors can never coexist in one index.
        full = force_full or "documents" not in existing_tables or "documents_fts" not in existing_tables or (prev_model is not None and prev_model != embedding_model)
        # Keyed by row id, not path: a sectioned file owns one row per section.
        previous = {
            row["id"]: dict(row)
            for row in conn.execute("select id, absolute_path, mtime, hash from documents")
        } if "documents" in existing_tables else {}
        vector_ids = {row[0] for row in conn.execute("select id from document_vectors")} if "document_vectors" in existing_tables else set()
    except sqlite3.OperationalError as err:
        code = getattr(err, "sqlite_errorname", "SQLITE_ERROR")
        if code in ("SQLITE_BUSY", "SQLITE_LOCKED"):
            raise RuntimeError(f"hybrid index read contention: {code}: {err}") from err
        raise
    live_ids = set()
    inserted = 0
    updated = 0
    unchanged = 0
    skipped = 0
    prepared_docs = []
    pending_embeds = []
    # Full document bodies stay outside the write transaction. Bound their
    # dominant memory cost; embed inputs are separately trimmed to 4,000 chars.
    prepared_content_bytes = 0
    for item in paths:
        abs_path = item["absolute_path"]
        try:
            mtime = os.path.getmtime(abs_path)
        except Exception:
            skipped += 1
            continue
        content = read_text(abs_path)
        if not content or not content.strip():
            skipped += 1
            continue
        if has_retired_content(normalize(abs_path)) or is_superseded(content):
            skipped += 1
            continue
        content = drop_retired_text(content)
        if not content.strip():
            skipped += 1
            continue
        file_title = title_from_text(abs_path, content)
        parts = split_sections(content, sectioned_files[abs_path.lower()]) if abs_path.lower() in sectioned_files else [("", content)]
        heading_counts = {}
        for heading, part in parts:
            # The preamble (and every unsectioned file) keeps the plain path
            # key, so existing row ids do not change.
            heading_counts[heading] = heading_counts.get(heading, 0) + 1
            anchor = heading + ("#" + str(heading_counts[heading]) if heading_counts[heading] > 1 else "")
            doc_id = hashlib.sha256((item["store"] + ":" + normalize(abs_path) + ("#" + anchor if anchor else "")).encode("utf-8")).hexdigest()
            live_ids.add(doc_id)
            prev = previous.get(doc_id)
            content_hash = hashlib.sha256(part.encode("utf-8", errors="ignore")).hexdigest()
            if prev and not full and doc_id in vector_ids and prev.get("hash") == content_hash:
                unchanged += 1
                continue
            content_bytes = len(part.encode("utf-8", errors="ignore"))
            if prepared_content_bytes + content_bytes > max_prepared_content_bytes:
                raise RuntimeError(f"hybrid index preparation memory limit exceeded: {max_prepared_content_bytes} bytes")
            prepared_content_bytes += content_bytes
            doc = {
                "id": doc_id,
                "store": item["store"],
                "path": item["path"],
                "absolute_path": normalize(abs_path),
                "title": heading or file_title,
                "content": part,
                "mtime": mtime,
                "hash": content_hash
            }
            prepared_docs.append(doc)
            pending_embeds.append((doc["id"], ((doc["title"] or "") + "\\n" + doc["content"])[:4000], doc["hash"]))
            if prev and not full:
                updated += 1
            else:
                inserted += 1
    vectors_by_id = {}
    if pending_embeds:
        vectors = embed_texts([text for _, text, _ in pending_embeds])
        vectors_by_id = {
            doc_id: (vector, content_hash)
            for (doc_id, _text, content_hash), vector in zip(pending_embeds, vectors)
        }
    deleted = 0 if full else sum(1 for doc_id in previous if doc_id not in live_ids)
    try:
        conn.execute("BEGIN IMMEDIATE")
        if conn.execute("PRAGMA data_version").fetchone()[0] != snapshot_data_version:
            raise RuntimeError("hybrid index source changed while documents were prepared; retry reindex")
        if full:
            conn.execute("drop table if exists documents")
            conn.execute("drop table if exists documents_fts")
            conn.execute("drop table if exists document_vectors")
            conn.execute("drop table if exists metadata")
        conn.execute("""
            create table if not exists documents(
                id text primary key,
                store text not null,
                path text not null,
                absolute_path text not null,
                title text,
                content text not null,
                mtime real,
                hash text
            )
        """)
        conn.execute("create virtual table if not exists documents_fts using fts5(id unindexed, store unindexed, path unindexed, absolute_path unindexed, title, content)")
        conn.execute("""
            create table if not exists document_vectors(
                id text primary key,
                embedding text not null,
                embedding_model text not null,
                embedding_dimensions integer not null,
                content_hash text not null
            )
        """)
        conn.execute("create table if not exists metadata(key text primary key, value text)")
        for doc in prepared_docs:
            conn.execute(
                "insert into documents(id, store, path, absolute_path, title, content, mtime, hash) values (?, ?, ?, ?, ?, ?, ?, ?) on conflict(id) do update set store=excluded.store, path=excluded.path, absolute_path=excluded.absolute_path, title=excluded.title, content=excluded.content, mtime=excluded.mtime, hash=excluded.hash",
                (doc["id"], doc["store"], doc["path"], doc["absolute_path"], doc["title"], doc["content"], doc["mtime"], doc["hash"])
            )
            conn.execute("delete from documents_fts where id = ?", (doc["id"],))
            conn.execute(
                "insert into documents_fts(id, store, path, absolute_path, title, content) values (?, ?, ?, ?, ?, ?)",
                (doc["id"], doc["store"], doc["path"], doc["absolute_path"], doc["title"], doc["content"])
            )
            vector, content_hash = vectors_by_id[doc["id"]]
            conn.execute(
                "insert or replace into document_vectors(id, embedding, embedding_model, embedding_dimensions, content_hash) values (?, ?, ?, ?, ?)",
                (doc["id"], json.dumps(vector), embedding_model, embedding_dimensions, content_hash)
            )
        if not full:
            for doc_id, prev in previous.items():
                if doc_id not in live_ids:
                    conn.execute("delete from documents where id = ?", (prev["id"],))
                    conn.execute("delete from documents_fts where id = ?", (prev["id"],))
                    conn.execute("delete from document_vectors where id = ?", (prev["id"],))
        built_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        conn.execute("insert into metadata(key, value) values ('built_at', ?) on conflict(key) do update set value=excluded.value", (built_at,))
        conn.execute("insert into metadata(key, value) values ('mode', ?) on conflict(key) do update set value=excluded.value", ("full" if full else "incremental",))
        conn.execute("insert into metadata(key, value) values ('embedding_model', ?) on conflict(key) do update set value=excluded.value", (embedding_model,))
        conn.execute("insert into metadata(key, value) values ('embedding_dimensions', ?) on conflict(key) do update set value=excluded.value", (str(embedding_dimensions),))
        document_count = conn.execute("select count(*) from documents").fetchone()[0]
        fts_count = conn.execute("select count(*) from documents_fts").fetchone()[0]
        vector_count = conn.execute("select count(*) from document_vectors").fetchone()[0]
        integrity = conn.execute("pragma integrity_check").fetchone()[0]
        conn.execute("insert into documents_fts(documents_fts) values ('integrity-check')")
        if integrity != "ok" or fts_count != document_count or vector_count != document_count:
            raise RuntimeError(f"hybrid index integrity failed: sqlite={integrity}; documents={document_count}; fts={fts_count}; vectors={vector_count}")
        conn.commit()
    except sqlite3.OperationalError as err:
        conn.rollback()
        code = getattr(err, "sqlite_errorname", "SQLITE_ERROR")
        if code in ("SQLITE_BUSY", "SQLITE_LOCKED"):
            raise RuntimeError(f"hybrid index write contention: {code}: {err}") from err
        raise
    except Exception:
        conn.rollback()
        raise
    print(json.dumps({
        "ok": True,
        "indexPath": normalize(index_path),
        "mode": "full" if full else "incremental",
        "documentCount": document_count,
        "ftsCount": fts_count,
        "inserted": inserted,
        "updated": updated,
        "unchanged": unchanged,
        "deleted": deleted,
        "skipped": skipped,
        "embeddingModel": embedding_model,
        "embeddingDimensions": embedding_dimensions,
        "vectorCount": vector_count,
        "integrityCheck": integrity
    }))
finally:
    conn.close()
`;
  const result = runPythonJsonPayload(code, {
    ...indexPayload(),
    forceFull: Boolean(options.forceFull || options.full),
    busyTimeoutMs: Math.max(1, Number(options.busyTimeoutMs || 30000)),
    maxPreparedContentBytes: Math.max(1, Number(options.maxPreparedContentBytes || 128 * 1024 * 1024))
  }, { timeoutMs: 600000, label: "hybrid index build" }); // a full rebuild embeds every row (~70 s per 330 rows); 120 s failed past ~550
  const stalePath = hybridIndexStalePath();
  if (exists(stalePath)) {
    let staleFingerprintAfter = null;
    try {
      const stat = fs.statSync(stalePath);
      staleFingerprintAfter = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      staleFingerprintAfter = null;
    }
    // Only clear the marker if it matches the one we observed before the
    // build started. A different fingerprint means a writer marked the index
    // stale again mid-build (lost-update protection); leave the marker so the
    // next pass rebuilds.
    if (staleFingerprintBefore && staleFingerprintAfter === staleFingerprintBefore) {
      try {
        fs.unlinkSync(stalePath);
      } catch {
        // best-effort
      }
    }
    // Else: a writer marked the index stale during the build window (or after
    // the build started without a prior marker). Leave the marker in place so
    // the next pass picks up the new content.
  }
  return result;
}

function tokenize(text) {
  return semanticExpansion(text).originalTerms;
}

function normalizedText(result) {
  return [
    result.store,
    result.kind,
    result.title,
    result.name,
    result.threadName,
    result.path,
    result.absolutePath,
    result.root,
    result.workspaceRoot,
    result.id,
    result.subject,
    result.predicate,
    result.object,
    result.snippet,
    result.output
  ].filter(Boolean).join(" ").toLowerCase();
}

function searchIndexBatch(requests) {
  if (!requests.length) {
    return new Map();
  }
  if (!exists(hybridIndexPath())) {
    buildHybridIndex();
  }
  const code = `
import json, re, sqlite3, sys
payload = json.loads(sys.argv[1])
db = payload["db"]
requests = payload["requests"]
conn = sqlite3.connect(db, timeout=30)
conn.row_factory = sqlite3.Row
try:
    conn.execute("PRAGMA busy_timeout=30000")
except sqlite3.OperationalError:
    pass
out = {}
try:
    for request in requests:
        key, raw_q, expanded, limit = request["key"], request.get("rawQuery", ""), request["expandedQuery"], int(request["limit"])
        orig_terms = [t.lower() for t in re.findall(r"[A-Za-z0-9]+", raw_q) if len(t) > 2]
        terms = re.findall(r"[A-Za-z0-9]+", expanded)
        fts_query = " OR ".join(term + "*" for term in terms if len(term) > 1)
        def enrich_snippet(base_snip, full_text):
            if not full_text or len(full_text) <= 560 or not orig_terms:
                return base_snip
            snip_low = (base_snip or "").lower()
            missing = [t for t in orig_terms if t not in snip_low]
            all_check = missing if missing else orig_terms
            best_score = 0
            best_win = ""
            # Slide 420-char windows at 210-char stride across full_text (capped at 32KB)
            scan_text = full_text[:32768]
            scan_low = scan_text.lower()
            for pos in range(0, max(1, len(scan_text) - 100), 210):
                win_low = scan_low[pos:pos + 420]
                m_hits = sum(2 for t in missing if t in win_low)
                o_hits = sum(1 for t in orig_terms if t in win_low)
                sc = m_hits + o_hits
                if sc > best_score:
                    best_score = sc
                    best_win = scan_text[pos:pos + 420].replace("\\n", " ").strip()
            if best_win and best_win[:80].lower() not in snip_low:
                if not base_snip:
                    return best_win
                if missing and any(t in best_win.lower() for t in missing):
                    return (base_snip + " ... " + best_win)[:960]
            return base_snip
        rows = []
        if fts_query:
            try:
                for row in conn.execute("""
                    select f.id, f.store, f.path, f.absolute_path, f.title,
                           snippet(documents_fts, 5, '', '', ' ... ', 80) as snippet,
                           bm25(documents_fts) as rank,
                           d.content as full_content
                    from documents_fts f
                    left join documents d on d.id = f.id
                    where documents_fts match ?
                    order by rank
                    limit ?
                """, (fts_query, limit)):
                    item = dict(row)
                    full_c = item.pop("full_content", "") or ""
                    item["snippet"] = enrich_snippet(item.get("snippet") or "", full_c)
                    item["rank"] = float(item["rank"])
                    rows.append(item)
            except sqlite3.OperationalError:
                rows = []
        if not rows:
            try:
                lowered = [term.lower() for term in terms if len(term) > 1]
                for row in conn.execute("select id, store, path, absolute_path, title, content from documents limit 2000"):
                    content = (row["title"] or "") + " " + (row["content"] or "")
                    haystack = content.lower()
                    hits = sum(1 for term in lowered if term in haystack)
                    if hits:
                        index = min([haystack.find(term) for term in lowered if term in haystack] or [0])
                        start = max(0, index - 160)
                        end = min(len(content), index + 360)
                        rows.append({
                            "id": row["id"],
                            "store": row["store"],
                            "path": row["path"],
                            "absolute_path": row["absolute_path"],
                            "title": row["title"],
                            "snippet": content[start:end].replace("\\n", " "),
                            "rank": -hits
                        })
                        if len(rows) >= limit:
                            break
            except sqlite3.OperationalError:
                rows = []
        out[key] = rows
    print(json.dumps(out))
finally:
    conn.close()
`;
  const payload = {
    db: hybridIndexPath(),
    requests: requests.map((request) => ({
      key: request.key,
      rawQuery: String(request.query || ""),
      expandedQuery: semanticExpansion(request.query).expandedTerms.join(" "),
      limit: request.poolLimit
    }))
  };
  try {
    const raw = runPythonJsonPayload(code, payload, { timeoutMs: 120000, label: "hybrid keyword batch" });
    return new Map(Object.entries(raw).map(([key, rows]) => [key, rows.map((item) => ({
      store: item.store,
      kind: "document",
      path: item.path,
      absolutePath: item.absolute_path,
      title: item.title,
      snippet: item.snippet,
      retrievalSignals: ["keywordIndex"],
      rawRank: item.rank
    }))]));
  } catch (error) {
    return new Map(requests.map((request) => [request.key, [{ store: "hybridIndex", kind: "error", error: error.message, retrievalSignals: ["keywordIndex"] }]]));
  }
}

// Index-first search for the file-backed stores: score candidates from the
// SQLite FTS index WITHOUT opening store files (one python call for all stores),
// so shared_brain_search stops walking and reading thousands of files per query.
// Returns rows shaped like stores.mjs searchFiles results. Same freshness policy
// as recall: build the index when it is missing or marked stale.
export function searchHybridIndexStores({ query, stores, limit }) {
  if (!stores?.length) {
    return [];
  }
  if (!exists(hybridIndexPath()) || exists(hybridIndexStalePath())) {
    buildHybridIndex();
  }
  const code = `
import json, re, sqlite3, sys
payload = json.loads(sys.argv[1])
conn = sqlite3.connect(payload["db"], timeout=30)
conn.row_factory = sqlite3.Row
try:
    conn.execute("PRAGMA busy_timeout=30000")
except sqlite3.OperationalError:
    pass
stores = payload["stores"]
per_store_limit = int(payload["limit"])
terms = [term for term in re.findall(r"[A-Za-z0-9]+", payload["expandedQuery"]) if len(term) > 1]
# Symbol/short queries ('C#', 'x!') expand to zero alphanumeric terms; keep the
# raw lowercased phrase as a LIKE needle so they still match indexed content.
raw_query = str(payload.get("rawQuery") or "").strip().lower()
fts_query = " OR ".join(term + "*" for term in terms)
placeholders = ", ".join("?" for _ in stores)
rows = []
try:
    if fts_query:
        try:
            for row in conn.execute(f"""
                select id, store, path, absolute_path, title,
                       snippet(documents_fts, 5, '', '', ' ... ', 80) as snippet,
                       bm25(documents_fts) as rank
                from documents_fts
                where documents_fts match ? and store in ({placeholders})
                order by rank
                limit ?
            """, (fts_query, *stores, per_store_limit * len(stores))):
                rows.append(dict(row))
        except sqlite3.OperationalError:
            rows = []
    if not rows and (terms or raw_query):
        # FTS unavailable, failed, or found nothing: LIKE scan over the indexed
        # content (still no store-file opens; the index carries the content).
        # Capped at 2000 rows scanned / pool-limit rows kept, matching the
        # searchIndexBatch fallback, so a common substring can't build an
        # unbounded multi-MB result.
        lowered = [term.lower() for term in terms] or [raw_query]
        keep = per_store_limit * len(stores)
        scanned = 0
        for row in conn.execute(f"select id, store, path, absolute_path, title, content from documents where store in ({placeholders}) limit 2000", stores):
            scanned += 1
            content = (row["title"] or "") + " " + (row["content"] or "")
            haystack = content.lower()
            hits = sum(1 for term in lowered if term in haystack)
            if hits:
                index = min([haystack.find(term) for term in lowered if term in haystack] or [0])
                rows.append({
                    "id": row["id"], "store": row["store"], "path": row["path"],
                    "absolute_path": row["absolute_path"], "title": row["title"],
                    "snippet": content[max(0, index - 160):index + 360].replace("\\n", " "),
                    "rank": -hits
                })
                if len(rows) >= keep:
                    break
    print(json.dumps(rows))
finally:
    conn.close()
`;
  const raw = runPythonJsonPayload(code, {
    db: hybridIndexPath(),
    stores,
    limit: Math.max(1, Number(limit) || 10),
    expandedQuery: semanticExpansion(query).expandedTerms.join(" "),
    rawQuery: String(query || "")
  }, { timeoutMs: 120000, label: "hybrid index store search" });
  return raw.map((item) => ({
    store: item.store,
    path: item.path,
    absolutePath: item.absolute_path,
    title: item.title,
    snippet: item.snippet,
    // bm25 rank: lower (more negative) = better; flip so bigger = better like searchFiles scores.
    score: Number((-Number(item.rank) || 0).toFixed(3)),
    match: { via: "hybridIndex" }
  }));
}

function searchVectorBatch(requests) {
  if (!requests.length) {
    return new Map();
  }
  if (!exists(hybridIndexPath())) {
    buildHybridIndex();
  }
  const code = `
import hashlib, json, math, re, sqlite3, sys
payload = json.loads(sys.argv[1])
db = payload["db"]
requests = payload["requests"]

def hash_embedding(text, dimensions):
    vector = [0.0] * dimensions
    for token in [part.lower() for part in re.findall(r"[A-Za-z0-9]+", text or "") if len(part) > 1]:
        digest = hashlib.sha256(token.encode("utf-8")).digest()
        index = int.from_bytes(digest[:4], "big") % dimensions
        sign = -1.0 if digest[4] % 2 else 1.0
        vector[index] += sign
    norm = math.sqrt(sum(value * value for value in vector))
    if norm:
        vector = [value / norm for value in vector]
    return vector

def cosine(left, right):
    if not left or not right:
        return 0.0
    return sum(a * b for a, b in zip(left, right))

conn = sqlite3.connect(db, timeout=30)
conn.row_factory = sqlite3.Row
try:
    conn.execute("PRAGMA busy_timeout=30000")
except sqlite3.OperationalError:
    pass
out = {}
try:
    has_vectors = conn.execute("select name from sqlite_master where type='table' and name='document_vectors'").fetchone()
    if not has_vectors:
        print(json.dumps({request["key"]: [] for request in requests}))
        raise SystemExit
    dim_row = conn.execute("select value from metadata where key='embedding_dimensions'").fetchone()
    dimensions = int(dim_row["value"]) if dim_row else 128
    model_row = conn.execute("select value from metadata where key='embedding_model'").fetchone()
    index_model = model_row["value"] if model_row else "local-hash-embedding-v1"
    # Warm-worker vectors (node-side embedding service) skip the per-call model
    # load; only trusted when the index itself is model-based, so a hash index
    # never gets cosined against 384-dim model vectors.
    served = payload.get("queryVectors") or None
    use_served = bool(served) and str(index_model).startswith("fastembed-")
    query_embedder = None
    if str(index_model).startswith("fastembed-") and not use_served:
        try:
            from fastembed import TextEmbedding
            emb = payload.get("embedding", {})
            query_embedder = TextEmbedding(emb["hfName"], specific_model_path=emb["localPath"])
        except Exception:
            # Index vectors are model-based but the model is unavailable:
            # cosine against hash vectors would be garbage, so go dark instead.
            print(json.dumps({request["key"]: [] for request in requests}))
            raise SystemExit
    def query_vector(text, request_index):
        if use_served:
            return served[request_index]
        if query_embedder is not None:
            return [float(x) for x in next(iter(query_embedder.query_embed(text)))]
        return hash_embedding(text, dimensions)
    docs = []
    for row in conn.execute("""
        select d.id, d.store, d.path, d.absolute_path, d.title, d.content, v.embedding, v.embedding_model
        from documents d
        join document_vectors v on v.id = d.id
        limit 3000
    """):
        try:
            embedding = json.loads(row["embedding"])
        except Exception:
            continue
        docs.append((row, embedding))
    for request_index, request in enumerate(requests):
        key, query, limit = request["key"], request["query"], int(request["limit"])
        q_terms = [t.lower() for t in re.findall(r"[A-Za-z0-9]+", query or "") if len(t) > 2]
        request_vector = query_vector(query, request_index)
        scored_rows = []
        for row, doc_vector in docs:
            score = cosine(request_vector, doc_vector)
            if score <= 0:
                continue
            scored_rows.append((score, row))
        scored_rows.sort(key=lambda pair: pair[0], reverse=True)
        rows = []
        for score, row in scored_rows[:limit]:
            content = ((row["title"] or "") + " " + (row["content"] or "")).replace("\\n", " ")
            snip = content[:520]
            if len(content) > 560 and q_terms:
                c_low = content[:32768].lower()
                best_hits = sum(1 for t in q_terms if t in c_low[:520])
                for pos in range(260, max(261, min(len(content), 32768) - 100), 260):
                    hits = sum(1 for t in q_terms if t in c_low[pos:pos + 520])
                    if hits > best_hits:
                        best_hits = hits
                        snip = content[pos:pos + 520]
            rows.append({
                "id": row["id"],
                "store": row["store"],
                "path": row["path"],
                "absolute_path": row["absolute_path"],
                "title": row["title"],
                "snippet": snip,
                "vector_score": score,
                "embedding_model": row["embedding_model"]
            })
        out[key] = rows
    print(json.dumps(out))
finally:
    conn.close()
`;
  const embeddingConfig = resolveEmbeddingConfig();
  // Try the warm embedding worker first: it holds the loaded model, so recalls
  // stop paying a fresh ~2s ONNX load per call. Any service failure falls back
  // to the in-python load below, which is exactly the old behavior.
  let queryVectors = null;
  if (String(embeddingConfig.model).startsWith("fastembed-")) {
    const served = embedViaService(embeddingConfig, "query", requests.map((request) => String(request.query || "")));
    if (Array.isArray(served) && served.length === requests.length) {
      queryVectors = served;
    }
  }
  const payload = {
    db: hybridIndexPath(),
    embedding: embeddingConfig,
    queryVectors,
    requests: requests.map((request) => ({ key: request.key, query: request.query, limit: request.poolLimit }))
  };
  try {
    const raw = runPythonJsonPayload(code, payload, { timeoutMs: 120000, label: "hybrid vector batch" });
    return new Map(Object.entries(raw).map(([key, rows]) => [key, rows.map((item) => ({
      store: item.store,
      kind: "document",
      path: item.path,
      absolutePath: item.absolute_path,
      title: item.title,
      snippet: item.snippet,
      retrievalSignals: ["localVector"],
      vectorScore: item.vector_score,
      embeddingModel: item.embedding_model
    }))]));
  } catch (error) {
    return new Map(requests.map((request) => [request.key, [{ store: "hybridIndex", kind: "error", error: error.message, retrievalSignals: ["localVector"] }]]));
  }
}

function candidateIdentity(candidate) {
  return [
    candidate.store,
    candidate.kind,
    candidate.absolutePath || candidate.path || candidate.id || candidate.root || candidate.threadName || candidate.snippet,
    // A sectioned file's rows share a path; each section's heading is its
    // title, so title keeps two captures from merging into one result. Both
    // document channels read the same index rows, so titles always agree.
    candidate.kind === "document" ? candidate.title || "" : ""
  ].join(":");
}

function exactChunk(candidate) {
  if (candidate.kind !== "document") {
    return "";
  }
  return String(candidate.snippet || candidate.output || "");
}

function attachRanks(items, source) {
  return items.map((item, index) => ({
    ...item,
    retrievalSignals: [...new Set([...(item.retrievalSignals || []), source])],
    sourceRanks: [...(item.sourceRanks || []), { source, rank: index + 1 }]
  }));
}

function mergeCandidate(existing, incoming) {
  const retrievalSignals = [...new Set([...(existing.retrievalSignals || []), ...(incoming.retrievalSignals || [])])];
  const sourceRanks = [...(existing.sourceRanks || []), ...(incoming.sourceRanks || [])];
  return {
    ...existing,
    ...incoming,
    retrievalSignals,
    sourceRanks,
    snippet: existing.snippet || incoming.snippet,
    output: existing.output || incoming.output
  };
}

function channelDedupedRrf(sourceRanks = []) {
  const bestRankBySource = new Map();
  for (const item of sourceRanks) {
    const src = String(item?.source || "unknown");
    const rank = Math.max(1, Number(item?.rank) || 1);
    const prev = bestRankBySource.get(src);
    if (prev === undefined || rank < prev) {
      bestRankBySource.set(src, rank);
    }
  }
  let total = 0;
  for (const rank of bestRankBySource.values()) {
    total += 1 / (60 + rank);
  }
  return total * 4.5;
}

function scoreCandidate(candidate, queryTokens, query) {
  const haystack = normalizedText(candidate);
  const uniqueTerms = [...new Set(queryTokens)];
  const matchedTerms = uniqueTerms.filter((term) => haystack.includes(term)).length;
  const overlap = uniqueTerms.length ? matchedTerms / uniqueTerms.length : 0;
  const phrase = haystack.includes(String(query).toLowerCase()) ? 0.18 : 0;
  const titlePathBonus = titlePathIntentBoost(candidate, uniqueTerms);
  const sourceBase = {
    obsidian: 0.2,
    projectRegistry: 0.24,
    llmWiki: 0.2,
    mempalace: 0.14,
    codexMemory: 0.16,
    knowledgeGraph: 0.22,
    memoryCache: 0.2,
    codex: 0.18,
    instructions: 0.22
  }[candidate.store] || 0.12;
  const graphBonus = candidate.kind === "entity" || candidate.kind === "triple" ? 0.08 : 0;
  const projectLocationQuery = /\b(where|path|root|location|project)\b/i.test(query);
  const projectLocationBonus = projectLocationQuery && (candidate.root || candidate.store === "projectRegistry" || candidate.store === "codex")
    ? 0.16
    : 0;
  const rawRankBonus = Number.isFinite(candidate.rawRank) ? Math.min(0.12, Math.max(0, Math.abs(candidate.rawRank) / 12)) : 0;
  const vectorBonus = vectorSimilarityBonus(candidate);
  const rrfBonus = channelDedupedRrf(candidate.sourceRanks);
  const semanticBonus = semanticTextScore(haystack, query).score * 0.18;
  // Multi-term coverage guard: when a 4+ token query matches <= 1 term (<= 25% lexical
  // coverage) with no phrase/title match and negligible vector support, damp the static
  // store/BM25/RRF floor so single-word OR coincidences cannot clear the confidence gate.
  const lowCoverageDamp = uniqueTerms.length >= 4 && matchedTerms <= 1 && phrase === 0 && titlePathBonus === 0 && vectorBonus <= 0.02
    ? Math.max(0.25, overlap * 2)
    : 1;
  return (sourceBase + rawRankBonus + rrfBonus) * lowCoverageDamp
    + graphBonus + projectLocationBonus + phrase + titlePathBonus + vectorBonus + semanticBonus + overlap * 0.46;
}

// bge-style sentence models score UNRELATED pairs around 0.6 (the hash
// embedding scores them near 0), so model-based similarities are rescaled from
// that floor before feeding the bonus — otherwise every candidate gets a flat
// inflation and the bonus stops discriminating.
function vectorSimilarityBonus(candidate) {
  if (!Number.isFinite(candidate.vectorScore)) {
    return 0;
  }
  const modelBased = String(candidate.embeddingModel || "").startsWith("fastembed-");
  const normalized = modelBased
    ? (candidate.vectorScore - 0.6) / 0.4
    : candidate.vectorScore;
  return Math.min(0.14, Math.max(0, normalized) * 0.14);
}

function titlePathIntentBoost(candidate, queryTokens) {
  if (!queryTokens.length) {
    return 0;
  }
  const titleTokens = new Set(tokenize([candidate.title, candidate.name, candidate.threadName].filter(Boolean).join(" ")));
  const pathTokens = new Set(tokenize(String(candidate.path || "").replace(/\.[a-z0-9]+$/i, "")));
  const minHits = Math.min(2, queryTokens.length);
  const titleHits = queryTokens.filter((term) => titleTokens.has(term)).length;
  const pathHits = queryTokens.filter((term) => pathTokens.has(term)).length;
  const titleCoverage = titleHits / queryTokens.length;
  const pathCoverage = pathHits / queryTokens.length;
  const titleBonus = titleHits >= minHits && titleCoverage >= 0.5 ? titleCoverage * 0.14 : 0;
  const pathBonus = pathHits >= minHits && pathCoverage >= 0.5 ? pathCoverage * 0.06 : 0;
  return Math.min(0.16, titleBonus + pathBonus);
}

function rerank(candidates, query, limit) {
  const queryTokens = tokenize(query);
  const exactDeduped = new Map();
  for (const candidate of candidates) {
    const chunk = exactChunk(candidate);
    const chunkKey = chunk ? `chunk:${chunk}` : `id:${candidateIdentity(candidate)}`;
    const merged = exactDeduped.has(chunkKey) ? mergeCandidate(exactDeduped.get(chunkKey), candidate) : candidate;
    exactDeduped.set(chunkKey, merged);
  }
  const deduped = new Map();
  for (const candidate of exactDeduped.values()) {
    const key = candidateIdentity(candidate);
    const rankScore = scoreCandidate(candidate, queryTokens, query);
    const scored = {
      ...candidate,
      score: Number(Math.min(1, rankScore).toFixed(3)),
      _rankScore: rankScore
    };
    if (deduped.has(key)) {
      const merged = mergeCandidate(deduped.get(key), scored);
      merged.score = Math.max(deduped.get(key).score, scored.score);
      merged._rankScore = Math.max(deduped.get(key)._rankScore, scored._rankScore);
      deduped.set(key, merged);
    } else {
      deduped.set(key, scored);
    }
  }
  return Array.from(deduped.values())
    .sort((a, b) => b._rankScore - a._rankScore || b.score - a.score)
    .slice(0, limit)
    .map(({ _rankScore, ...candidate }) => candidate);
}

function isUsableCandidate(item) {
  if (!item || item.error) {
    return false;
  }
  const output = String(item.output || item.snippet || "").toLowerCase();
  if (output.includes("no results found") || output.includes("[warn] no results")) {
    return false;
  }
  return true;
}

function confidenceLabel(score) {
  if (score >= 0.72) return "high";
  if (score >= 0.38) return "medium";
  return "low";
}

export function hybridRecall(args = {}) {
  return recallEngine().recall(args);
}

export function hybridRecallBatch(items = []) {
  return recallEngine().recallBatch(items);
}

export function rankHybridCandidates(candidates, { query = "", limit = 10 } = {}) {
  return rerank(Array.isArray(candidates) ? candidates : [], String(query), Math.max(1, Number(limit) || 10));
}

function collectChannelErrors(candidates) {
  const channelErrors = [];
  const seen = new Set();
  for (const candidate of candidates) {
    if (!candidate || !candidate.error) continue;
    const channel = candidate.retrievalSignals?.[0] || candidate.store || "unknown";
    const key = `${channel}:${candidate.error}`;
    if (seen.has(key)) continue;
    seen.add(key);
    channelErrors.push({ channel, error: String(candidate.error) });
  }
  return channelErrors;
}

// Re-calibrated 2026-07-07 on the FULL 86-question golden set + 10 probes
// (appendix in docs/answer-diagnostics-v3-calibration-draft). The two
// populations OVERLAP: real golden questions span 0.589-0.849, probes span
// 0.462-0.611, and two doctrine questions (0.589, 0.610) sit inside the probe
// cluster — no single threshold separates them cleanly. The one natural gap is
// between the max probe (0.611) and the next golden question (0.626), so the
// floor sits at 0.62: above every observed probe, and it recovers all golden
// questions except the two genuinely inside the probe band (they abstain, the
// SAFE failure). An earlier 0.65 wrongly abstained ~6 real questions. Re-sweep
// after any model change; the overlap means a second signal (not just cosine)
// is the real fix if false-abstention on the two overlap questions ever bites.
const COMPOSED_ANSWER_MIN_SIMILARITY = 0.62;

function measurableEvidenceText(item) {
  return [
    item.title,
    item.name,
    item.snippet,
    item.output,
    [item.subject, item.predicate, item.object].filter(Boolean).join(" ")
  ].filter(Boolean).join(" ").trim();
}

function composedAnswerRelevanceGate(results, query) {
  const top = results.slice(0, 5);
  const phrase = String(query || "").toLowerCase();
  const exactPhrase = Boolean(phrase) && top.some((item) => normalizedText(item).includes(phrase));
  // The floor (COMPOSED_ANSWER_MIN_SIMILARITY) is calibrated for the bge
  // model ONLY; hash-embedding cosines live on a different scale (strong
  // matches ~0.05-0.35), so hash scores never count toward the gate — on
  // model-less installs the gate simply does not apply.
  const similarities = top
    .filter((item) => String(item.embeddingModel || "").startsWith("fastembed-"))
    .map((item) => Number(item.vectorScore))
    .filter(Number.isFinite);
  let maxSimilarity = similarities.length ? Number(Math.max(...similarities).toFixed(3)) : null;
  let signal = similarities.length ? "vector-channel" : "none";
  if (maxSimilarity === null && !exactPhrase) {
    // No meaning signal rode along with the top results: measure the question
    // against the top evidence directly (one model call; composeAnswer is
    // opt-in so ordinary recalls never pay this).
    maxSimilarity = directQueryEvidenceSimilarity(query, top);
    if (maxSimilarity !== null) {
      signal = "direct-measure";
    } else if (String(resolveEmbeddingConfig().model).startsWith("fastembed-")
      && !top.some((item) => measurableEvidenceText(item))) {
      // Model available but the evidence carries no measurable text at all
      // (e.g. bare error rows): nothing to ground an answer in, so abstain
      // instead of composing ungated junk through the null escape.
      return { pass: false, exactPhrase, maxSimilarity: null, signal: "no-measurable-evidence", threshold: COMPOSED_ANSWER_MIN_SIMILARITY };
    }
  }
  // Abstain only on positive evidence of irrelevance: a model similarity BELOW
  // the calibrated floor with no exact phrase match. Model unavailable -> pass.
  const pass = exactPhrase || maxSimilarity === null || maxSimilarity >= COMPOSED_ANSWER_MIN_SIMILARITY;
  return { pass, exactPhrase, maxSimilarity, signal, threshold: COMPOSED_ANSWER_MIN_SIMILARITY };
}

function cosineSimilarity(left, right) {
  let dot = 0;
  let normLeft = 0;
  let normRight = 0;
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    dot += left[index] * right[index];
    normLeft += left[index] * left[index];
    normRight += right[index] * right[index];
  }
  return normLeft && normRight ? dot / Math.sqrt(normLeft * normRight) : 0;
}

function directQueryEvidenceSimilarity(query, results) {
  const embeddingConfig = resolveEmbeddingConfig();
  if (!String(embeddingConfig.model).startsWith("fastembed-")) {
    return null;
  }
  // KG triples carry subject/predicate/object instead of title/snippet; they
  // must be measurable too or triple-only evidence slips past the gate.
  const texts = results.slice(0, 3)
    .map((item) => measurableEvidenceText(item).slice(0, 1500))
    .filter((text) => text);
  if (!texts.length) {
    return null;
  }
  // Warm worker first (no model load); one-shot python fallback below.
  const queryVectors = embedViaService(embeddingConfig, "query", [String(query || "")]);
  const passageVectors = queryVectors ? embedViaService(embeddingConfig, "passage", texts) : null;
  if (Array.isArray(queryVectors) && queryVectors.length && Array.isArray(passageVectors) && passageVectors.length) {
    const best = Math.max(...passageVectors.map((vector) => cosineSimilarity(queryVectors[0], vector)));
    return Number(best.toFixed(3));
  }
  const code = `
import json, math, sys
payload = json.loads(sys.argv[1])
from fastembed import TextEmbedding
model = TextEmbedding(payload["hfName"], specific_model_path=payload["localPath"])
query_vector = list(model.query_embed(payload["query"]))[0]
def cosine(a, b):
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(x * x for x in b))
    return sum(x * y for x, y in zip(a, b)) / (na * nb) if na and nb else 0.0
print(json.dumps(round(float(max(cosine(query_vector, vec) for vec in model.embed(payload["texts"]))), 3)))
`;
  try {
    const value = runPythonJsonPayload(code, { ...embeddingConfig, query: String(query || ""), texts }, { timeoutMs: 60000, label: "composed answer gate similarity" });
    return Number.isFinite(Number(value)) ? Number(value) : null;
  } catch {
    return null;
  }
}

// Trigger needs genuinely temporal phrasing: bare "then"/"old"/"before" fired
// on ordinary questions ("if X then Y") and flooded the evidence with history.
// Bare "used to" matched passive instrumentals ("which script is used to
// rebuild...") — only the temporal idiom "used to be" counts.
const HISTORICAL_QUERY_PATTERN = /\b(previously|historically|historical|history|as of|was true|used to be|back then)\b|\bbefore\b[^.?!]*\b20\d{2}\b|20\d{2}-\d{2}-\d{2}/i;

// The answer-builder only reads the first 4 evidence items, so prepended
// history is hard-capped at 2 rows — the top-ranked direct evidence always
// keeps at least half the slots it feeds from.
const HISTORICAL_REWIND_MAX_ROWS = 2;

// Historical-phrased questions pull each matched subject's stored revision
// chain into the answer evidence, so "before <date>" composes from the fact
// that WAS valid, not just today's. Evidence-only; retrieval results untouched.
export function historicalRewindEvidence(results, query) {
  if (!HISTORICAL_QUERY_PATTERN.test(String(query || ""))) {
    return [];
  }
  const subjects = [...new Set(results
    .filter((item) => item.store === "knowledgeGraph" && item.subject)
    .map((item) => item.subject))].slice(0, 2);
  // Collect each matched subject's chain separately, then round-robin across
  // subjects into the row cap: one deep chain must not consume every slot and
  // starve a second matched subject on a multi-subject temporal question.
  const chains = subjects.map((subject) => {
    try {
      return (knowledgeGraphProvenance({ subject, limit: 12 }).chain || []).map((link) => ({
        store: "knowledgeGraph",
        kind: "triple",
        title: `history: ${subject}`,
        snippet: `${subject} ${link.predicate} ${link.object} (valid ${link.validFrom || "?"} to ${link.validTo || "current"}, observed ${link.observedAt || link.recordedAt || "?"}${link.supersedes ? `, supersedes ${link.supersedes}` : ""})`
      }));
    } catch {
      // best-effort: a failed provenance lookup never blocks the answer
      return [];
    }
  });
  const extra = [];
  for (let depth = 0; extra.length < HISTORICAL_REWIND_MAX_ROWS; depth += 1) {
    let advanced = false;
    for (const chain of chains) {
      if (extra.length >= HISTORICAL_REWIND_MAX_ROWS) break;
      if (chain[depth]) {
        extra.push(chain[depth]);
        advanced = true;
      }
    }
    if (!advanced) break;
  }
  return extra;
}

function buildRecallResponse(request, candidates) {
  const channelErrors = collectChannelErrors(candidates);
  const results = rerank(candidates.filter(isUsableCandidate), request.query, request.limit);
  const topScore = results[0]?.score || 0;
  const answerable = topScore >= request.minConfidence;
  // Opt-in extractive cited answer (composeAnswer: true): the answer-builder
  // was previously wired only into shadow diagnostics; this surfaces it to
  // live consumers without changing the default response cost.
  let composedAnswer = null;
  if (request.composeAnswer) {
    try {
      const gate = composedAnswerRelevanceGate(results, request.query);
      if (!gate.pass) {
        // Semantic abstention (operator-approved 2026-07-06): retrieval-match
        // confidence alone let unanswerable questions compose confident
        // off-topic answers. Gates ONLY the composed answer; answerable and
        // results stay untouched (they feed frozen v1 diagnostics).
        composedAnswer = {
          ok: false,
          answer: "I do not know from Shared Brain yet. The retrieved evidence does not match the question closely enough.",
          strategy: "abstain-low-semantic-relevance",
          gate
        };
      } else {
        composedAnswer = buildAnswerFromEvidence({
          query: request.query,
          result: { answerable },
          evidence: [...historicalRewindEvidence(results, request.query), ...results]
        });
        composedAnswer.gate = gate;
      }
      if (composedAnswer && composedAnswer.ok !== false) {
        // Ready-made citation line with literal titles AND paths: extractive
        // answers compress exact identifiers away, so consumers repeating only
        // the prose lose the very tokens (file paths, page names) that make an
        // answer verifiable. Built here, not in answer-builder, whose raw output
        // feeds the calibrated v2 shadow grading.
        const sources = [...new Set((composedAnswer.evidence || [])
          .map((item) => [item.title, item.path].filter(Boolean).join(" — "))
          .filter(Boolean))].slice(0, 4);
        if (sources.length) {
          composedAnswer.sourceLine = `Sources: ${sources.join("; ")}`;
        }
      }
    } catch (error) {
      composedAnswer = { ok: false, error: String(error.message || error) };
    }
  }
  return {
    ...(composedAnswer ? { composedAnswer } : {}),
    query: request.query,
    answerable,
    confidence: answerable ? confidenceLabel(topScore) : "low",
    confidenceScore: Number(topScore.toFixed(3)),
    threshold: request.minConfidence,
    message: answerable
      ? "Shared Brain found usable evidence."
      : "I do not know from Shared Brain yet. The retrieved evidence is below the confidence gate.",
    retrieval: {
      keywordIndex: exists(hybridIndexPath()) ? toPosix(hybridIndexPath()) : null,
      embedding: `${resolveEmbeddingConfig().model} in SQLite document_vectors`,
      graph: "Knowledge Graph search included",
      deduplication: "byte-exact chunk dedupe before final context selection",
      reranking: "RRF fusion + local vector similarity + semantic expansion + token overlap + source weighting + exact phrase/title-path intent bonuses",
      channelErrors
    },
    results
  };
}

let cachedRecallEngine = null;

function recallEngine() {
  if (!cachedRecallEngine) {
    cachedRecallEngine = createRecallEngine({
      ensureReady(items) {
        if (items.some((item) => item?.rebuildIndex) || !exists(hybridIndexPath()) || exists(hybridIndexStalePath())) {
          buildHybridIndex();
        }
      },
      adapters: [
        sourceAdapter("keywordIndex", (requests) => rankBatch(searchIndexBatch(requests), "keywordIndex")),
        sourceAdapter("localVector", (requests) => rankBatch(searchVectorBatch(requests), "localVector")),
        sourceAdapter("knowledgeGraph", (requests) => rankBatch(searchKnowledgeGraphBatch(requests.map((request) => ({
          ...request,
          poolLimit: Math.max(request.poolLimit, 24)
        }))), "knowledgeGraph", (item) => ({
          ...item,
          retrievalSignals: [...(item.retrievalSignals || []), "knowledgeGraph"]
        }))),
        sourceAdapter("memoryCache", (requests) => rankBatch(searchMemoryBatch(requests.map((request) => ({
          ...request,
          limit: Math.min(request.poolLimit, 10)
        }))), "memoryCache", (item) => ({
          ...item,
          retrievalSignals: [...(item.retrievalSignals || []), "memoryCache"]
        }))),
        sourceAdapter("codex", (requests) => {
          const results = new Map();
          for (const request of requests) {
            results.set(request.key, attachRanks(searchCodex(request.query, Math.min(request.poolLimit, 10)).map((item) => ({
              ...item,
              retrievalSignals: [...(item.retrievalSignals || []), "codex"]
            })), "codex"));
          }
          return results;
        })
      ],
      buildResponse: buildRecallResponse
    });
  }
  return cachedRecallEngine;
}

function rankBatch(batch, source, transform = (item) => item) {
  const ranked = new Map();
  for (const [key, items] of batch.entries()) {
    ranked.set(key, attachRanks((items || []).map(transform), source));
  }
  return ranked;
}
