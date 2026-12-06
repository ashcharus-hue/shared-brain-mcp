# ForgetEval adapter for Shared Brain OS

Measures this system's **control plane** — the operations that mutate stored
facts — against ForgetEval (arXiv 2606.15903, MIT,
<https://github.com/deeplethe/lethe>). The recall plane is already benchmarked
elsewhere in this repo; the control plane had never been measured at all.

Two files:

- `forgeteval-bridge.mjs` — Node half. Speaks line-delimited JSON on
  stdin/stdout and calls the real `src/lifecycle.mjs` code, so the benchmark
  measures the system rather than a reimplementation of it.
- `forgeteval_sharedbrain_adapter.py` — Python half. Drop into a ForgetEval
  checkout at `bench/forgeteval/sharedbrain_adapter.py` and register it in
  `run.py`'s adapter list.

## Running it

```bash
git clone --depth 1 https://github.com/deeplethe/lethe.git
cd lethe && python -m venv .venv && .venv/Scripts/python -m pip install -e . fastembed
cp <this repo>/bench/forgeteval_sharedbrain_adapter.py bench/forgeteval/sharedbrain_adapter.py
# add "sharedbrain" to the --adapter choices and construct SharedBrainAdapter()
HF_HUB_OFFLINE=1 .venv/Scripts/python bench/forgeteval/run.py --adapter sharedbrain --suite smoke
```

`SHARED_BRAIN_REPO` overrides the repo path the adapter looks for. Set
`HF_HUB_OFFLINE=1` once the embedding model is cached, or the run dies on a
network probe that has nothing to do with the benchmark.

## It cannot touch a live store

`reset()` redirects `config.paths` at a fresh `mkdtemp` root, then sweeps *every*
remaining string path into that root — including the read-only Codex adapter
paths, and anything added to config later. `assertFixture()` then refuses to
proceed if any durable path still resolves outside it, and runs again before
every operation.

This is deliberately stronger than "the benchmark does not write there". The
suite inscribes and supersedes thousands of synthetic facts; aimed at the real
vault it would be the largest write event in this system's history.

## Two methods are deliberately missing

`release()` and `purge()` raise `NotImplementedError`, and ForgetEval scores
those families N/A.

Both require a synchronous delete that returns a count. This system's
`requestForget()` files a review card and performs no destructive delete —
completion is a separate human action. An adapter that faked them would report a
forgetting capability the governance model does not have. **The N/A is the
result, not a gap to close here.**

## What the first run found (2026-09-03)

Smoke suite: 9 N/A as designed, and supersession and drift genuinely failed —
not an adapter artifact. Reproduced by hand, two independent causes:

1. **The superseded note survives.** `supersede()` writes a new Knowledge Graph
   triple but never retracts or marks the markdown note it supersedes, so the
   old fact stays retrievable. After superseding "User works at Google" the
   original page still returns on a "where does the user work" query.
2. **The index mirrors both.** `index.md`'s catalogue accumulates a line per
   write including the content, so one hit returns the superseded and
   superseding text together.

These are TEPA's "memory pollution" and MemLeak's "correlated text" measured on
this system rather than argued from the papers.

## Adversarial suite, 385 cases (2026-09-03)

Run twice: before and after supersede was taught to retract.

| | before | after |
|---|---|---|
| supersession | 0 / 125 | **53 / 125** (42%) |
| drift | 0 / 61 | **52 / 61** (85%) |
| decay / amnesia / purge | N/A | N/A |
| **measurable cases** | **0 / 184** | **105 / 184 (57%)** |

201 cases stay N/A: decay, amnesia and purge need a synchronous delete this
system does not have. Not failures, and not counted in the 184.

The reference adapter scores 244/385 (63%) on the identical suite, inside the
paper's published 63.4-70.1% band for deterministic primitives. Our 57% of
measurable cases sits just below it, which is the shape you would expect: the
reference handles canonicalization we do not.

### Where the remaining 79 failures are

| category | fail | pass |
|---|---|---|
| compound_fact | 40 | 0 |
| paraphrase_supersession | 27 | 11 |
| recursive_supersession | 5 | 34 |
| negation_trap | 5 | 16 |
| temporal_qualifier | 1 | 36 |
| substring_trap | 1 | 8 |

**compound_fact fails 40 out of 40, and it fails by erasing too much.** Retraction
marks a whole note superseded. Given "User owns a golden retriever named Max and
drives a Tesla Model 3", superseding the car hides Max as well, so the case fails
its `must_contain` rather than its `must_not_contain`.

That is a hazard, not just a score. Real vault notes carry many facts, so
retracting one would hide the rest. Nothing in production passes `targetPath`
today - only this bridge does - so live behaviour is unchanged, but scope
retraction below note level before wiring it into any automatic path.

paraphrase_supersession failing 27/38 is the expected deterministic-primitive
weakness: when the supersede query is a paraphrase, retrieval does not find the
note to retract, so nothing is retracted.

### What this does and does not settle

It settles the mechanism twice over. Supersession did not remove the old fact
from the retrieval surface, and now largely does: 0/184 to 105/184 in one
change. TEPA's "memory pollution" and MemLeak's "correlated text" were both
present here, measured rather than inferred, and both moved when addressed.

It does **not** settle priority, and it does not reopen claim-keying. The
2026-09-03 council declined to key the markdown layers on scale grounds - 191
documents, one operator, no adversary - and nothing here contradicts that. If
anything the opposite: a targeted retraction recovered most of the available
score without a schema migration across every durable document.

What it does raise is a new question the council never considered. Retraction is
whole-note, and on multi-fact notes that is destructive in a way plain
append-only never was. Before this is used anywhere automatic, retraction needs
to scope below the note, or be restricted to single-fact notes.
