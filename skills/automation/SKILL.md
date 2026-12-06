---
name: automation
description: Run, inspect, repair, or update local Codex automations and recurring Shared Brain OS maintenance jobs. Use when the task mentions an Automation ID, automation memory, cron/rrule status, retired jobs, recurring maintenance, scheduled worker prompts, or changing a Codex automation command.
---

# Automation

## Workflow

1. Identify the automation id, working directory, and requested scope from the prompt or from `C:\Users\dev\.codex\automations\<automation-id>\automation.toml`.
2. Read `C:\Users\dev\.codex\automations\<automation-id>\memory.md` if it exists. Create it only when the current run is itself an automation and no memory file exists yet.
3. Check the real workspace before acting: `git status --short`, relevant package scripts, and any automation-specific state files.
4. Run the automation's verification commands exactly when they are specified. Prefer `npm.cmd` on Windows for npm workflows.
5. If a command fails, diagnose narrowly and make the smallest safe fix within the automation's declared workspace or service boundary. Do not restart unrelated jobs or revive retired automations.
6. After any fix, rerun the failed command first, then the full requested verification suite.
7. Before finishing, append a compact run note to the automation memory with timestamp, commands run, fixes applied, backup/provenance paths, and remaining risk.

## Updating Automation State

- Use app automation tooling when available for create/update/delete operations. If only local TOML is available, inspect current state first and keep edits minimal.
- Preserve explicit retired status unless the operator directly asks to reinstate a job.
- Treat unrelated active automations as delegated workers. Do not pause, delete, or rewrite them while fixing one automation.
- For Shared Brain OS jobs, route durable knowledge through the promotion queue or front-door scripts rather than writing raw transcript content to memory.

## Reporting

Report:
- verification status and exact commands,
- telemetry or ingestion status,
- durable writes and backups,
- automation/cron status,
- applied fixes,
- items needing operator approval,
- remaining risk.

Keep the report short enough to scan, and include absolute local file links for changed files.
