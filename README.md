# Shared Brain MCP

Shared Brain MCP (`shared-brain-mcp`) is a local-first Model Context Protocol (MCP) server for durable multi-agent memory, hybrid retrieval, file-edit locks, and cross-agent session handoffs across Claude Code, OpenAI Codex, and Antigravity.

Instead of locking notes inside an opaque vector store, Shared Brain indexes plain Markdown vaults, a local wiki, an entity-triple Knowledge Graph, and agent session logs while enforcing write backups, rollback safety, and temporal supersession.

## Architecture

```mermaid
flowchart LR
  subgraph Agents["MCP Clients"]
    CC["Claude Code / Desktop"]
    CX["OpenAI Codex"]
    AG["Antigravity"]
  end

  subgraph Server["Shared Brain MCP (Node.js JSON-RPC)"]
    TD["35 MCP Tools (12-Tool Consumer Mode)"]
    HR["Hybrid Retrieval + RRF Reranker"]
    GV["Governance & Supersession Engine"]
    HO["Session Handoffs & Expiring File Claims"]
  end

  subgraph Retrieval["Local Search & Embedding Channels"]
    FTS["SQLite FTS5 (BM25 + WAL + PRAGMA data_version)"]
    EMB["Persistent TCP Daemon (BAAI/bge-small-en-v1.5 ONNX)"]
    KG["SQLite Knowledge Graph (Temporal Triples)"]
    MD["Markdown Vault & Local Wiki"]
  end

  CC --> TD
  CX --> TD
  AG --> TD
  TD --> HR
  TD --> GV
  TD --> HO
  HR --> FTS
  HR --> EMB
  HR --> KG
  HR --> MD
  GV --> KG
  GV --> MD
```

## Core capabilities

1. **Five-channel hybrid retrieval (`src/hybrid-retrieval.mjs`):** Combines section-chunked SQLite `FTS5` BM25 lexical search, local `BAAI/bge-small-en-v1.5` dense ONNX embeddings, entity-triple Knowledge Graph traversal, memory cache lookup, and project/session signals. Results are merged with byte-exact chunk deduplication, channel-deduped Reciprocal Rank Fusion (RRF), cosine rescaling, and a `0.62` abstention floor. That floor was calibrated on a private question set that is not part of this repo, so treat it as a starting value and re-tune it on your own data.
2. **Zero-cold-start local embedding daemon (`src/embedding-service.mjs`):** Runs `fastembed` behind a loopback TCP daemon with SHA-256 weight verification and a 10-minute idle reaper, avoiding 2-second Python/ONNX model cold loads on interactive MCP calls. Falls back automatically to 128-dimension sign-hashed vectors when Python or ONNX weights are absent.
3. **Temporal memory governance (`src/knowledge-governance.mjs`):** Classifies writes into `semantic_fact`, `episodic_event`, `procedural_instruction`, `current_state`, and `state_historical`. Every mutation creates a timestamped pre-write backup, scans for accidental secrets, and supports `supersedes` revocation so outdated state never outranks current facts.
4. **Multi-agent coordination (`src/handoff.mjs`, `src/claims.mjs`):** Normalizes worktree, cloud-sandbox, and monorepo child paths to canonical repository roots so parallel coding agents share session handoffs (`shared_brain_handoff`) and expiring per-file edit locks (`shared_brain_claim`) without colliding.
5. **Tierable tool surface (`src/tool-schemas.mjs`):** Exposes 35 tools in full maintainer mode or narrows advertisement to 12 core consumer tools via `SHARED_BRAIN_TOOL_SURFACE=consumer` to keep agent prompt token overhead small.

## Quick start

Requirements: Node.js 20+ and Python 3.10+ (SQLite FTS5 and fallback vectors run via Python's standard-library `sqlite3` module; install `fastembed` optionally for dense ONNX vectors).

```bash
git clone https://github.com/ashcharus-hue/shared-brain-mcp.git
cd shared-brain-mcp
npm install
npm test
```

`config.json` is committed with working defaults (relative paths such as `./vault` and `./data`). Edit it in place, or keep your own copy elsewhere and point `SHARED_BRAIN_CONFIG` at it. `config.example.json` is the same file kept as a clean reference.

### Register as an MCP server

Claude Code (`~/.claude.json` or `claude mcp add`):

```json
{
  "mcpServers": {
    "shared-brain": {
      "command": "node",
      "args": ["/absolute/path/to/shared-brain-mcp/server.mjs"],
      "env": {
        "SHARED_BRAIN_TOOL_SURFACE": "consumer"
      }
    }
  }
}
```

## Verification and test suites

`npm test` runs 10 automated protocol, retrieval, governance, handoff, claim-locking, and telemetry rotation suites. Each suite writes only to its own temporary directory, not to the repo folder:

```bash
npm test
npm run governance:evals
```

Core suites in `scripts/`:
- `mcp-protocol-test.mjs`: JSON-RPC framing, tool schema validation, `ToolAnnotations`, and consumer/full surface filtering.
- `claims-test.mjs` & `handoff-discovery-test.mjs`: Monorepo vs. child-repo isolation, git worktree canonicalization, and expiring file-claim conflict detection.
- `project-identity-test.mjs` & `project-registry-identity-test.mjs`: Cross-environment path normalization and Knowledge Graph triple retirement.
- `test.mjs`: End-to-end indexing, FTS5 + vector RRF recall, secret redaction, backup/rollback safety, and governance quarantine checks.

## Repository layout

- `server.mjs`: MCP stdio JSON-RPC entry point.
- `src/hybrid-retrieval.mjs` & `src/recall-engine.mjs`: FTS5 indexing, vector search, RRF fusion, and confidence gating.
- `src/embedding-service.mjs`: Detached loopback TCP daemon for local ONNX embeddings.
- `src/knowledge-governance.mjs` & `src/stores.mjs`: Memory classification, authority hierarchy, backups, and supersession.
- `src/handoff.mjs` & `src/project-identity.mjs`: Cross-agent session discovery and worktree-safe project identity resolution.
- `scripts/`: Automated test suites, evaluation runners, and maintenance utilities.
- `docs/`: Mechanism specification and architecture reference.

## License

MIT License. Built by [Rajkumar Ashish Singh](https://kaikulabs.in).
