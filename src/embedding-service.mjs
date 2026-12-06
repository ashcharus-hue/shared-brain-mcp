// Warm local embedding worker: a detached python process that loads the
// fastembed/bge ONNX model ONCE and serves embed requests over a loopback
// socket, so recalls stop paying a fresh ~2s model load per call. Everything
// here is best-effort: any failure returns null and callers fall back to the
// old per-call in-python model load, so behavior without the worker is
// byte-identical to before it existed.
//
// Lifecycle: the worker binds 127.0.0.1 on a random port, writes
// models/.embedding-service.json (gitignored with the model files), and exits
// on its own after 10 idle minutes, removing the port file only if it still
// owns it. A stale port file just makes one client call fail, which respawns.
// ponytail: one worker per machine, last spawn wins the port file; the loser
// idles out. Per-session workers if concurrent spawn races ever matter.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { config } from "./core.mjs";
import { runPythonJsonPayload } from "./python-sqlite-adapter.mjs";

const WORKER_CODE = `
import json, os, socket, sys, threading, time
cfg = json.loads(sys.argv[1])
from fastembed import TextEmbedding
model = TextEmbedding(cfg["hfName"], specific_model_path=cfg["localPath"])
server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
server.bind(("127.0.0.1", 0))
server.listen(8)
port = server.getsockname()[1]
tmp = cfg["portFile"] + ".tmp"
with open(tmp, "w", encoding="utf-8") as fh:
    json.dump({"port": port, "pid": os.getpid(), "model": cfg["model"], "fingerprint": cfg.get("fingerprint")}, fh)
os.replace(tmp, cfg["portFile"])
last = time.time()
def reap():
    while True:
        time.sleep(30)
        if time.time() - last > 600:
            try:
                with open(cfg["portFile"], "r", encoding="utf-8") as fh:
                    if json.load(fh).get("pid") == os.getpid():
                        os.remove(cfg["portFile"])
            except Exception:
                pass
            os._exit(0)
threading.Thread(target=reap, daemon=True).start()
while True:
    conn, _ = server.accept()
    last = time.time()
    # Per-connection timeout: a peer that connects and sends nothing (port
    # scanner, security probe) must not wedge the single-threaded loop.
    conn.settimeout(10)
    try:
        buf = b""
        while not buf.endswith(b"\\n"):
            data = conn.recv(65536)
            if not data:
                break
            buf += data
        req = json.loads(buf.decode("utf-8"))
        texts = req.get("texts") or []
        if req.get("kind") == "query":
            vectors = [[float(x) for x in v] for v in model.query_embed(texts)]
        else:
            vectors = [[float(x) for x in v] for v in model.embed(texts)]
        conn.sendall((json.dumps({"ok": True, "vectors": vectors}) + "\\n").encode("utf-8"))
    except Exception as error:
        try:
            conn.sendall((json.dumps({"ok": False, "error": str(error)}) + "\\n").encode("utf-8"))
        except Exception:
            pass
    finally:
        conn.close()
`;

const CLIENT_CODE = `
import json, socket, sys
payload = json.loads(sys.argv[1])
try:
    with open(payload["portFile"], "r", encoding="utf-8") as fh:
        info = json.load(fh)
    # A worker loaded from DIFFERENT model bytes (weights upgraded, same model
    # name) must not serve vectors: names alone cannot detect a weight swap.
    if payload.get("fingerprint") and info.get("fingerprint") != payload["fingerprint"]:
        raise RuntimeError("worker fingerprint mismatch (stale model weights)")
    with socket.create_connection(("127.0.0.1", int(info["port"])), timeout=3) as sock:
        sock.settimeout(20)
        sock.sendall((json.dumps({"kind": payload["kind"], "texts": payload["texts"]}) + "\\n").encode("utf-8"))
        chunks = []
        while True:
            data = sock.recv(65536)
            if not data:
                break
            chunks.append(data)
            if data.endswith(b"\\n"):
                break
    print(b"".join(chunks).decode("utf-8").strip() or json.dumps({"ok": False, "error": "empty response"}))
except Exception as error:
    print(json.dumps({"ok": False, "error": str(error)}))
`;

function portFilePath() {
  return path.join(config.paths.root, "models", ".embedding-service.json");
}

// On-disk marker for a spawn attempt that never produced a live worker
// (python launcher broken, fastembed not importable). One-shot processes
// (dream pass, benchmarks, CLI recalls) start fresh every run, so without a
// durable marker each of them would pay the full spawn+poll penalty.
function failureMarkerPath() {
  return path.join(config.paths.root, "models", ".embedding-service-failed.json");
}

function recentSpawnFailure() {
  try {
    const marker = JSON.parse(fs.readFileSync(failureMarkerPath(), "utf8"));
    return Date.now() - Number(marker.at || 0) < 10 * 60 * 1000;
  } catch {
    return false;
  }
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function callClient(embeddingConfig, kind, texts) {
  try {
    const response = runPythonJsonPayload(CLIENT_CODE, {
      portFile: portFilePath(),
      fingerprint: embeddingConfig.fingerprint || null,
      kind,
      texts
    }, { timeoutMs: 30000, label: "embedding service client" });
    if (response?.ok && Array.isArray(response.vectors)) {
      try { fs.unlinkSync(failureMarkerPath()); } catch {}
      return response.vectors;
    }
    return null;
  } catch {
    return null;
  }
}

function startWorker(embeddingConfig) {
  const child = spawn(config.commands.python, ["-c", WORKER_CODE, JSON.stringify({
    hfName: embeddingConfig.hfName,
    localPath: embeddingConfig.localPath,
    model: embeddingConfig.model,
    fingerprint: embeddingConfig.fingerprint || null,
    portFile: portFilePath()
  })], { detached: true, stdio: "ignore", windowsHide: true });
  // Without a listener, an async launch failure (launcher missing, EACCES)
  // emits an unhandled 'error' event and kills the whole node process —
  // this module's contract is that every failure degrades to null.
  child.on("error", () => {});
  child.unref();
}

// Respawn is rate-limited, not once-only: the worker idles out after 10
// minutes, and a long-lived MCP server must be able to bring it back.
let lastSpawnAt = 0;

// kind: "query" (bge query prompt) | "passage" (document embedding).
// Returns an array of vectors aligned with `texts`, or null on any failure.
export function embedViaService(embeddingConfig, kind, texts) {
  if (!String(embeddingConfig?.model || "").startsWith("fastembed-") || !texts?.length) {
    return null;
  }
  try {
    if (fs.existsSync(portFilePath())) {
      const first = callClient(embeddingConfig, kind, texts);
      if (first) {
        return first;
      }
    }
    if (Date.now() - lastSpawnAt < 60000 || recentSpawnFailure()) {
      return null;
    }
    lastSpawnAt = Date.now();
    // The existing port file (if any) just failed us — stale or mismatched.
    // Remove it so the poll below only ever talks to the fresh worker.
    try { fs.unlinkSync(portFilePath()); } catch {}
    startWorker(embeddingConfig);
    // The worker needs one model load (~2s) before it writes its port file;
    // poll on the file (cheap stat, no python spawn) and only call the client
    // once the fresh worker is up. Give up -> record the failure so fresh
    // one-shot processes skip this whole dance for the next 10 minutes.
    for (let attempt = 0; attempt < 24; attempt += 1) {
      sleepMs(250);
      if (!fs.existsSync(portFilePath())) {
        continue;
      }
      const again = callClient(embeddingConfig, kind, texts);
      if (again) {
        return again;
      }
      break;
    }
    try {
      fs.writeFileSync(failureMarkerPath(), JSON.stringify({ at: Date.now(), model: embeddingConfig.model }), "utf8");
    } catch {}
    return null;
  } catch {
    return null;
  }
}
