---
name: changes-since-last-run
description: Compare current repo, automation, telemetry, or maintenance state against the previous run. Use when the user asks what changed since last run, asks for a delta, reruns a maintenance pass, reviews recurring automation output, or needs only new failures/proposals since the prior recorded state.
---

# Changes Since Last Run

## Workflow

1. Find the last-run anchor before reading broad context:
   - automation memory: `C:\Users\dev\.codex\automations\<automation-id>\memory.md`
   - repo state: `git status --short`, recent commits, and generated state files
   - Shared Brain OS: latest records in `data\dream-runs.jsonl`, `data\agent-run-events.jsonl`, `data\skill-gap-reviews.jsonl`, and queue status
2. Extract concrete comparison keys: run id, timestamp, command, record count, project count, queue count, failing phase, proposal id, or changed file path.
3. Inspect only the files and logs needed to compare those keys. Prefer scripts, JSONL tailing, SQLite queries, or `rg` over loading large transcripts.
4. Separate:
   - new since last run,
   - unchanged carryover,
   - resolved since last run,
   - stale or superseded items.
5. Do not treat generated telemetry or raw transcripts as durable memory. Promote only compact, source-backed summaries through the governed Shared Brain OS path.
6. If the delta reveals a real failure, fix only the narrow failing surface and rerun the failed command plus the requested suite.

## Useful Commands

```powershell
git status --short
Get-Content -LiteralPath data\dream-runs.jsonl -Tail 3
Get-Content -LiteralPath data\skill-gap-reviews.jsonl -Tail 3
rg "\*\*Status:\*\* (proposed|approved|applied)" "C:\Users\dev\Documents\Obsidian Vault\02-Areas\Knowledge Promotion Queue.md"
```

## Reporting

Lead with the delta, not the full history. For each changed item, include the prior value, current value, evidence path, and whether action is required.
