# Shared Brain OS Mechanism Spec

This spec hardens the existing JS/MCP Shared Brain OS. It is not a greenfield Python rewrite.

Optimizer recommendations are report-only: recommend changes, not apply them unless the user explicitly approves implementation.

## Scope

Shared Brain OS provides:

- Governed durable knowledge access for Codex and local Shared Brain stores.
- Deterministic memory classification guidance.
- Authority and conflict policy across stores.
- Traceable context packets.
- Explicit Design Brain gates.
- Telemetry and optimization reports.
- Retrieval-evidence diagnostics and v1 contract stability reporting.
- Answer-grounding diagnostics for report-only v2 answer/prose checks.
- Tool-routing guidance for choosing the smallest useful local primitive.

Long-term memory governance uses these memory types: semantic facts,
episodic events, procedural instructions, current state, and historical state.

Shared Brain OS does not:

- Make LLM calls by itself.
- Execute arbitrary user tasks by itself.
- Auto-apply optimizer recommendations; optimizer recommendations are report-only, recommend changes, not apply them unless the user approves implementation.
- Replace Codex, Obsidian, the Shared Brain LLM Wiki, or the Knowledge Graph.
- Treat memory cache as canonical truth.

## Public Interfaces

Agents should use MCP tools or npm scripts, not internal modules.

Primary MCP tools:

- `shared_brain_governance`: dry-run classification, authority, quarantine, and optional KG conflict preflight.
- `shared_brain_context_packet`: compile selected/rejected evidence with reasons.
- `shared_brain_design_gate`: preflight/QA Design Brain gate.
- `shared_brain_write`: provenance-backed durable write.
- `shared_brain_remember`: lifecycle write; ambiguous knowledge becomes a proposal.
- `shared_brain_source_ingest`: source/license ingest or quarantine.
- `shared_brain_optimize`: report-only analyzer.
- `shared_brain_answer_diagnostic`: report-only v2 answer grounding and faithfulness diagnostic.

Internal modules may change; tool schemas are the agent-facing contract.

## Retrieval Diagnostics Contract

V1 retrieval diagnostics grade evidence only: whether expected evidence was found, ranked, selected, rejected, stale, noisy, weak, or missing. Golden retrieval runs write one JSONL diagnostic record per question. Ad hoc recall writes diagnostics only when `recordDiagnostics:true` is supplied.

The trend reporter groups `data/retrieval-diagnostics.jsonl` by query, status, failure mode, recent transitions, and v1 stability. V1 should be frozen only when the stability view has enough clean golden runs and no blocking, repeated-weak, noisy, newly failing, newly weak, or unstable questions in the freeze window.

V1 was frozen on 2026-06-09 after 10 clean post-calibration golden runs. The freeze window had 860 passed question-runs, 0 warnings, 0 blocking failures, 0 repeated weak questions, 0 noisy questions, and 0 unstable questions.

Answer/prose grading is out of scope for v1. If added, it must use `diagnosticVersion:2` and a separate answer-generation contract so retrieval trend history remains comparable.

## Answer Diagnostics Contract

V2 answer diagnostics grade supplied prose against selected or recalled evidence. They are report-only by default and write to `data/answer-diagnostics.jsonl`, not to the frozen v1 retrieval diagnostic stream.

V2 status values cover `passed`, `unsupported-claim`, `forbidden-claim`, `missing-required-answer-evidence`, `answerability-mismatch`, and `weak-grounding`. The first v2 scope is groundedness and faithfulness only. Style, helpfulness, elegance, and general answer quality are intentionally out of scope until the v2 evidence contract has calibration history.

`answer:diagnostics:golden` is the calibration gate for that status contract. It runs fixed fixtures for every v2 status and end-to-end query -> retrieved evidence -> canonical answer fixtures. It exits non-zero only when the grader disagrees with the expected status or failure mode. It does not append to `data/answer-diagnostics.jsonl` unless `record=true` is explicitly supplied; compact run summaries go to `data/answer-diagnostic-golden-runs.jsonl`.

`answer:diagnostics:trends` reads live answer diagnostics separately from golden calibration summaries. Expected non-passing golden fixture statuses must not count as live optimizer answer warnings. It also returns source-aware trend reports for `golden-answer-generation`, `answer-builder-shadow`, and `ad-hoc-live` records so calibration controls, generated shadow answers, and manual diagnostics remain comparable but distinct. The v2 readiness gate defaults to 15 clean golden runs. After readiness, only `forbidden-claim` and `answerability-mismatch` may become blocking statuses; `unsupported-claim`, `missing-required-answer-evidence`, and `weak-grounding` remain warning-only until a later calibrated contract version.

`answer:generation:golden` is the first real answer-generation eval surface. It uses real retrieval for golden questions, grades canonical generated answers against selected evidence, and records v2 diagnostics automatically with source `golden-answer-generation`. This automatic recording is limited to golden runs; normal ad hoc answer diagnostics remain opt-in. `strict=true` runs with `reportOnly:false`, but only `forbidden-claim` and `answerability-mismatch` are blocking. Expected unsupported and weak-grounding negative controls are marked `expectedControl:true` and filtered out of default live answer-warning trends.

`answer:builder:shadow` is the generated-answer shadow surface. It runs query -> retrieved evidence -> generated extractive answer -> v2 diagnostic while leaving canonical answer goldens as stable controls. It skips expected negative controls by default, writes compact run summaries to `data/answer-builder-shadow-runs.jsonl`, and writes live diagnostics only when `recordDiagnostics=true` is supplied. Shadow warnings are calibration signal, not enforcement.

`answer:builder:trends` is the shadow-history review layer. It reads `data/answer-builder-shadow-runs.jsonl`, classifies generated-answer fixtures as repeatedly weak, repeatedly unsupported, newly warning/blocking, fixed, noisy, or unstable, and reports whether enough clean shadow runs exist to enable opt-in report-only live diagnostic recording.

Once `answer:builder:trends` reports `ready-for-live-diagnostic-recording`, the scheduled upgrade gate may invoke `answer:builder:shadow` with `recordDiagnostics=true` while keeping `reportOnly=true`. This records generated-answer shadow diagnostics without changing answer enforcement. Manual shadow runs still require explicit opt-in to write live answer diagnostics.

## Store Authority

Authority order for current facts:

1. Knowledge Graph current facts with validity, supersession, confidence, owner, and review metadata.
2. Shared Brain LLM Wiki procedures for approved reusable doctrine.
3. Obsidian durable notes for human-readable decisions, project notes, and source digests.
4. JSONL logs for episodic audit, benchmark, telemetry, design, retrieval diagnostic, and router evidence.
5. Memory cache for fast recall copied from durable sources.
6. Codex local memory for local hints and project/user memory.

Rules:

- Quarantined or poisoned knowledge never wins recall.
- Current KG facts beat historical/expired facts for current queries.
- Historical queries may retrieve expired facts, but must label them historical.
- Memory cache is a cache, not canonical truth.
- Conflicts are surfaced or quarantined; Shared Brain does not silently merge contradictory current facts.
- Optimizer recommendations are report-only unless a user explicitly asks an agent to implement them.

## Memory Classification

Valid memory types:

- `semantic_fact`: stable relationship, preference, location, ownership, usage, or typed fact.
- `episodic_event`: single run, session, benchmark, audit, failure, repair, or completed task event.
- `procedural_instruction`: reusable procedure, policy, workflow, checklist, gate, or operating doctrine.
- `current_state`: active/current installed/configured/enabled/project/tool status.
- `state_historical`: historical, superseded, expired, replaced, or no-longer-current state.

Classification is deterministic pattern matching. No LLM call is used.

If one rule matches, Shared Brain can attach `memoryType` and `knowledgeType`.
If multiple rules match, the item is ambiguous and should become a proposal or quarantine item unless the caller supplies an explicit `memoryType`.
If no rule matches, the caller should supply a type or route to review.

## Conflict Policy

Conflicting current KG triples have the same subject and predicate, a different
object, and are quarantined by default unless an explicit allow-conflict
multi-value path is used.

Knowledge Graph conflict preflight checks new triples against existing non-expired, non-quarantined, non-poisoned triples with the same `subject` and `predicate`.

If the object differs:

- By default, the new triple is written with `quarantined=true` and `reviewStatus=quarantined`.
- It is stored for review but excluded from normal search/recall.
- A caller may pass `allowConflict=true` only when intentionally storing a known multi-value relation.

Existing expired/historical facts do not block current facts.

## Context Packet Algorithm

`shared_brain_context_packet`:

1. Builds a recall query from task, project, and design/routing doctrine terms.
2. Runs hybrid recall.
3. Rejects duplicate evidence chunks.
4. Rejects quarantined or poisoned evidence.
5. Rejects metadata-only evidence with no usable fact/snippet/procedure.
6. Greedily selects evidence until budget is reached.
7. Records include/reject reasons for every selected/rejected candidate.
8. Buckets selected evidence into semantic facts, episodic events, procedural instructions, and current state.
9. Adds authority policy, primitive-routing guidance, and design context when relevant.
10. Persists the packet to JSONL unless `record:false`.

It returns an empty evidence list when nothing is found; it does not fabricate.

## Design Gate Semantics

Design Brain gate modes:

- `preflight`: recall design doctrine and report required next evidence.
- `qa`, `record`, `benchmark`: enforce hard checks.

Product/design context and rendered evidence are mandatory for serious UI work.
Serious UI work starts from product/design context: brand, product type,
user job, design system, constraints, data realism, accessibility target,
reference components, and forbidden slop patterns.

For serious UI work, hard QA requires:

- screenshots,
- responsive or viewport evidence,
- interaction evidence,
- accessibility evidence,
- no console errors,
- complete 10-dimension score,
- score above threshold,
- context packet id,
- benchmark recording request,
- license evidence for copied resources,
- resolved visual-diff repair loop.

Gate result is PASS only when there are no hard fails and score threshold passes.
BLOCKED is final for the calling agent until repaired and rerun.

## Tool Routing

Routing follows the smallest-useful-primitive rule:

- Local filesystem/shell/browser/tests first for ordinary execution.
- Shared Brain MCP for durable knowledge, governance, recall, context packets, design gates, source ingest, telemetry, and optimization.
- Skills/wiki for sometimes-needed procedures.
- KG for current/historical structured facts.
- NotebookLM/web/source ingest for deep external research.
- Subagents only for parallel exploration, deep research, fresh independent review, or isolated expert reasoning.
- Removed Shared Brain OS media/orchestration toolsets remain retired; use available Codex/Desktop tools directly when a task needs them.

## Observer And Optimizer

Observer/optimizer logic:

- Logs and reports only.
- Does not auto-apply.
- Separates active actionable task issues from historical aggregate baselines.
- Reports high token/cost/latency, failures, repair loops, low quality, context waste, prompt bloat, prompt footprint, tool-surface overload, MCP overuse, missing subagent observability, and wrong primitive choices.

Recommendations are strings plus structured evidence. They require an explicit user/agent action to implement.

## Failure Modes

- Bad recall: add or update golden retrieval tests.
- Wrong primitive: record routing benchmark and update routing rules.
- Stale current fact: expire/supersede in KG.
- Conflicting current fact: quarantine or explicitly allow multi-value relation.
- Bad design: rerun QA after repair with screenshots and evidence.
- Missing license/source: quarantine source or block copied use.
- Oversized context packet: lower evidence limit, improve dedupe, or convert bulk into KG/wiki/skill.
- Prompt bloat: move sometimes-needed doctrine out of always-loaded prompt.

## Tests

Regression coverage should include:

- Deterministic classification positives, negatives, and ambiguous cases.
- KG conflict quarantine and allow-conflict override.
- Context packet include/reject reasons.
- Quarantined/poisoned exclusion.
- Current-vs-historical recall.
- Design Gate PASS/BLOCKED and missing-tool cases.
- Optimizer report-only behavior.
- Tool router guarded enable/disable behavior.
