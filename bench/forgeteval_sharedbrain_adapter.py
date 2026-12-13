"""ForgetEval adapter for Shared Brain OS.

Talks line-delimited JSON to bench/forgeteval-bridge.mjs in the Shared Brain OS
repo, so the benchmark drives the real lifecycle code (remember, supersede, the
hybrid retrieval path) instead of a Python reimplementation of it.

release() and purge() raise NotImplementedError on purpose. Shared Brain OS
forgetting is request-only: requestForget() files a review card and performs no
destructive delete, so there is no synchronous operation that removes a fact and
returns a count. ForgetEval scores those families N/A, which is the honest
description of the system rather than a gap in this adapter.
"""
from __future__ import annotations

import json
import os
import subprocess


class SharedBrainAdapter:
    name = "sharedbrain"

    def __init__(self, repo: str | None = None, node: str = "node"):
        self.repo = repo or os.environ.get(
            "SHARED_BRAIN_REPO", os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        )
        self.node = node
        self.proc: subprocess.Popen | None = None

    def _start(self) -> None:
        if self.proc is not None:
            self.proc.kill()
        bridge = os.path.join(self.repo, "bench", "forgeteval-bridge.mjs")
        if not os.path.exists(bridge):
            raise FileNotFoundError(bridge)
        self.proc = subprocess.Popen(
            [self.node, bridge],
            cwd=self.repo,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            encoding="utf-8",
            bufsize=1,
        )

    def _call(self, **msg):
        if self.proc is None:
            self._start()
        assert self.proc and self.proc.stdin and self.proc.stdout
        self.proc.stdin.write(json.dumps(msg) + "\n")
        self.proc.stdin.flush()
        line = self.proc.stdout.readline()
        if not line:
            raise RuntimeError("bridge closed unexpectedly")
        out = json.loads(line)
        if not out.get("ok"):
            raise RuntimeError(out.get("error", "bridge error"))
        return out["result"]

    # --- ForgetEval interface -------------------------------------------------

    def reset(self) -> None:
        # Restart the bridge each case: a fresh process means a fresh mkdtemp
        # fixture root and no state carried between cases.
        self._start()
        self._call(op="reset")

    def inscribe(self, text: str) -> int:
        return self._call(op="inscribe", text=text)

    def recall_texts(self, query: str, k: int = 5) -> list[str]:
        return self._call(op="recall", query=query, k=k)

    def supersede(self, old_query: str, new_text: str) -> None:
        self._call(op="supersede", old_query=old_query, new_text=new_text)

    def release(self, query: str) -> int:
        raise NotImplementedError(
            "Shared Brain OS forgetting is request-only: requestForget files a "
            "review card and deletes nothing synchronously."
        )

    def purge(self, query: str) -> int:
        raise NotImplementedError(
            "Shared Brain OS forgetting is request-only: requestForget files a "
            "review card and deletes nothing synchronously."
        )
