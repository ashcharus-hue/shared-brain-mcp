# Shared Brain OS Reference

This reference keeps detailed implementation notes out of the always-loaded README while preserving the knowledge for retrieval.

## Durable Stores

Shared Brain OS coordinates these stores:

- Obsidian vault: durable human-readable notes, project registry, activity log, promotion queue, and resource pages.
- Shared Brain LLM Wiki: retrievable procedures and durable doctrine owned by Shared Brain OS.
- MemPalace and Knowledge Graph: durable graph-backed facts and relations.
- Codex local memory registry: Codex-readable project and preference knowledge.
- Shared Brain memory-cache cache: configured SQLite recall cache only, never an auto-discovered project-local `.swarm` or local memory database.
- Skills: procedural knowledge loaded by skill tools when needed.
- JSONL logs: audit, benchmark, telemetry, design benchmark, context packet, and router events.

## Retrieval

Hybrid recall uses local SQLite FTS, local hashed vectors, Knowledge Graph search, memory-cache cache search, project registry signals, and Codex Desktop signals. Evidence is deduped before final context assembly and fused with RRF-style ranking, semantic expansion, source weighting, and a bounded title/path intent boost for canonical concept-page queries.

Current recall excludes expired, superseded, poisoned, or quarantined facts unless the query is explicitly historical. Historical recall can answer what was true at a prior time without letting stale facts compete with current state.

## State-Governed Memory

Knowledge is separated into:

- Semantic facts: stable claims about users, projects, tools, standards, or systems.
- Episodic events: what happened in a run, benchmark, audit, or repair loop.
- Procedural instructions: reusable workflows and operating rules.
- Current state: active facts that should win over historical/superseded facts.

KG writes include source, confidence, owner, valid_from, valid_to, supersedes, quality_score, knowledge_type, memory_type, review_status, poison/quarantine flags, and provenance metadata.

## Design Brain

Design Brain is an executable gate, not only doctrine. It checks:

- Design memory recall.
- Product/design context.
- Component/resource provenance.
- License and allowed-use evidence.
- Rendered screenshots.
- Responsive viewport evidence.
- Console and accessibility checks.
- Visual score rubric.
- Context packet id.
- Visual diff and repair-loop status.
- Benchmark/result recording.

External design and component resources are ingredient sources. Codex retrieves ideas, component snippets, install commands, prompts, or assets, then implements and verifies locally.

## Agent Primitive Routing

Use the smallest primitive that can do the job:

- Core prompt: identity, safety, durable routing policy, always-needed rules.
- Skills/wiki/context packets: sometimes-needed doctrine and procedures.
- Tools/scripts: executable actions and evidence.
- MCP: governed shared surfaces used by multiple agents.
- Subagents: parallel exploration, deep research, independent review, or isolated expert reasoning.

Avoid long permanent prompts, unnecessary MCP routes, casual subagents, and tool-wrapped subagents that lose observability.

## Intelligence Registry

The registry tracks OpenAI, Claude, Gemini/Vertex, Mistral, DeepSeek, Qwen, Cohere, xAI, Perplexity, Bedrock, Vercel AI Gateway, local/open-weight models, Codex CLI, NotebookLM, Playwright, Figma, shadcn, 21st.dev, Storybook-style tools, and eval frameworks.

Tracked capability fields include context window, vision, tool calling, structured output, cost, latency, license, configured status, probe result, and last-verified date. External providers are marked `unconfigured` when credentials are absent; local tools are checked live.

## Context Packets

`shared_brain_context_packet` compiles traceable context before serious work. It records:

- Budget rules and selected-character count.
- Include and reject reasons.
- Source diversity.
- Recency and authority signals.
- Deduped evidence.
- KG/memory/project links.
- Temporal mode.
- Design context when relevant: brand, product type, user job, design system, reference components, layout constraints, data realism, accessibility target, and forbidden slop patterns.

## Optimization Analyzer

`shared_brain_optimize` reads benchmark records, design benchmark records, agent-run telemetry, context packets, retrieval diagnostics, and answer diagnostics. It reports:

- Highest-token tasks.
- High-cost tasks.
- Slow tasks.
- Failures and repair loops.
- Low quality runs.
- Oversized context packets.
- Prompt bloat candidates.
- Prompt footprint.
- Tool-surface overload.
- MCP overuse.
- Missing subagent observability.
- Wrong primitive choices.
- Blocking or weak retrieval evidence diagnostics from `data/retrieval-diagnostics.jsonl`.
- Retrieval diagnostic trends: repeatedly weak, newly failing, fixed, noisy, newly weak, and unstable questions.
- Retrieval diagnostic stability: whether v1 has enough clean golden runs to freeze, or whether calibration should continue.
- Answer diagnostic warnings: unsupported claims, forbidden claims, missing answer evidence, answerability mismatches, and weak grounding from `data/answer-diagnostics.jsonl`.
- Answer diagnostic source split: separate trend summaries for `golden-answer-generation`, `answer-builder-shadow`, and `ad-hoc-live` records.
- Answer-builder shadow trends: repeated weak or unsupported generated answers, newly warning/blocking fixtures, fixed fixtures, noisy fixtures, and readiness to record report-only live answer diagnostics.

V1 retrieval diagnostics were frozen on 2026-06-09 after 10 clean post-calibration golden runs. The freeze window had 860 passed question-runs, 0 warnings, 0 blocking failures, 0 repeated weak questions, 0 noisy questions, and 0 unstable questions. Generation/prose grading must use `diagnosticVersion: 2`.

V2 answer diagnostics are report-only at first. They grade groundedness and faithfulness against selected evidence, not style, eloquence, or holistic answer quality.

`npm.cmd run answer:diagnostics:golden` is the v2 calibration harness. It checks fixed fixtures for passed, unsupported, forbidden, missing-required-evidence, answerability-mismatch, and weak-grounding behavior, plus end-to-end query -> retrieved evidence -> canonical answer checks. It writes compact golden run summaries to `data/answer-diagnostic-golden-runs.jsonl` while keeping full answer diagnostics out of `data/answer-diagnostics.jsonl` unless `record=true`.

`npm.cmd run answer:generation:golden` is the first real v2 answer-behavior bridge. It retrieves evidence for golden questions, applies canonical generated answers, records one v2 answer diagnostic per question to `data/answer-diagnostics.jsonl`, and fails if a canonical answer no longer grades as expected. In `strict=true` mode, only `forbidden-claim` and `answerability-mismatch` block. Expected unsupported and weak-grounding control records are marked as controls and excluded from default answer trend and optimizer views.

`npm.cmd run answer:builder:shadow` is the generated-answer shadow harness. It uses the same stable golden questions, skips canonical negative controls by default, builds an extractive answer from retrieved evidence, grades that generated answer with v2 diagnostics, and writes compact run history to `data/answer-builder-shadow-runs.jsonl`. It does not write live answer diagnostics unless `recordDiagnostics=true` is supplied, so generated-answer calibration can proceed without destabilizing canonical controls.

`npm.cmd run answer:builder:trends` reads `data/answer-builder-shadow-runs.jsonl` as the live-answer calibration bridge. It groups generated-answer shadow diagnostics by fixture/query/status/failure mode, reports repeated weak or unsupported answers, newly warning/blocking fixtures, fixed fixtures, noisy fixtures, and a readiness status for opt-in `recordDiagnostics=true` scheduling.

After shadow trends report `ready-for-live-diagnostic-recording`, `npm.cmd run agent:upgrade-check` runs the shadow harness with `recordDiagnostics=true` in report-only mode. Manual `npm.cmd run answer:builder:shadow` remains non-recording unless the caller explicitly opts in.

`npm.cmd run answer:diagnostics:trends` groups live answer diagnostics by query/status/failure mode and reads golden summary history separately. It also returns source reports for `golden-answer-generation`, `answer-builder-shadow`, and `ad-hoc-live`, so optimizer and dashboards can compare canonical answer controls, generated shadow answers, and human/ad hoc diagnostic calls without mixing them. The v2 readiness gate requires 15 clean golden runs by default. When ready, only `forbidden-claim` and `answerability-mismatch` should move toward enforcement; `unsupported-claim`, `missing-required-answer-evidence`, and `weak-grounding` remain warning-only.

Recommended fixes include using fewer docs, converting repeated prompt bulk into skills/KG facts/scripts, using local primitives instead of model context, avoiding MCP for one-off work, adding regression cases, and promoting useful lessons into durable knowledge.

## Retired Legacy Routing

Legacy Shared Brain OS media/orchestration/router records are historical provenance. Current workflows should use the active Shared Brain MCP/front door plus Codex/Desktop tools directly where they are the right primitive. For 21st.dev-style sources, only source/resource tools are allowed as ingredient sources. Builder/refiner/final-generation routes remain forbidden by policy.

## Public Scripts

- `npm.cmd test`
- `npm.cmd run golden`
- `npm.cmd run health`
- `npm.cmd run repair`
- `npm.cmd run reindex`
- `npm.cmd run design:gate`
- `npm.cmd run design:qa`
- `npm.cmd run design:tools`
- `npm.cmd run design:eval`
- `npm.cmd run design:benchmark`
- `npm.cmd run registry:check`
- `npm.cmd run context:compile`
- `npm.cmd run sources:ingest`
- `npm.cmd run benchmark`
- `npm.cmd run eval:bakeoff`
- `npm.cmd run telemetry:ingest`
- `npm.cmd run retrieval:diagnostics`
- `npm.cmd run answer:diagnostics`
- `npm.cmd run optimize`
- `npm.cmd run optimize:compact` emits only category, target ID, and governed next action. It omits finding evidence, prompts, titles, failure text, and transcript content.
- `npm.cmd run lock:diagnostics` checks temp write, hard-link, and cleanup beside agent-run and Dream lock paths with unique probe files. It never acquires or changes real locks. Sandbox `EPERM` plus one unchanged successful elevated retry identifies a sandbox restriction, not a lock-service defect.

## Upgrade History

- V2: hybrid recall, local FTS, KG/memory/Codex signals, confidence-gated recall.
- V3: semantic expansion, incremental index refresh, secret redaction, health repair, queue review, task prep, control panel, golden recall tests.
- V4: local hashed vectors, byte-exact dedupe, RRF-style fusion.
- V5: executable Design Brain gate, design-memory evals, benchmark result store, tool-surface validation.
- V6: MD-spec operating alignment across Codex AGENTS files and the Shared Brain LLM Wiki.
- V7: intelligence registry, state-governed memory, context packets, source ingest, hard Design Brain QA, telemetry.
- V8: agent primitive routing doctrine, video-derived lessons on prompt bloat, MCP sprawl, skill/tool/subagent boundaries, and eval-driven architecture changes.
- V9: optimization analyzer for measured token/cost/latency/failure/repair/tool-surface/context improvements.
- V10: retrieval diagnostics v1, trend reporting, optimizer integration, and freeze readiness for evidence-only retrieval grading.
- V11: answer diagnostics v2, report-only groundedness/faithfulness checks, separate answer diagnostic JSONL, and optimizer visibility.
- V12: answer diagnostics golden harness and upgrade-check calibration gate for v2 status behavior.
- V13: answer diagnostic trend reporting, separate v2 golden summary history, end-to-end answer goldens, and limited enforcement readiness.
- V14: golden answer generation path that records real query -> evidence -> canonical answer diagnostics automatically for golden runs only.
- V15: generated-answer shadow harness for query -> retrieved evidence -> extractive answer -> v2 diagnostic calibration, with separate compact run history.

## Retrieval Note

The `docs/` directory is indexed with the rest of Shared Brain OS, so agents can still retrieve detailed doctrine without permanently loading it into README-sized prompt context.
