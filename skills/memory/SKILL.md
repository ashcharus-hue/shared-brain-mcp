---
name: memory
description: Route memory safely before and after Codex or Shared Brain OS work. Use when the task mentions Automation ID, automation memory, previous runs, since last run, continue, resume, promotion queue, durable memory, Shared Brain OS, or when repo history matters.
---

# Memory

## Purpose

Use this skill to stop re-learning context and to keep unsafe or low-value content out of durable memory.

## Trigger

Use when any of these appear:
- `Automation ID:`
- `automation memory`
- `since last run`
- `continue`
- `resume`
- `previous run`
- `promotion queue`
- `durable memory`
- `Shared Brain OS`
- a broad project-status question where past decisions matter

## Read Order

1. If the task has `Automation ID: <id>`, read:
   `C:\Users\dev\.codex\automations\<id>\memory.md`
2. If the file is missing and this is an automation run, create it.
3. If repo history matters, inspect local project facts next:
   - `git status --short`
   - relevant JSONL tails
   - relevant queue cards
   - repo-local skills or docs named by the task
4. Use broad transcript or rollout-summary scans only when the smaller sources do not answer the question.

## Safe Memory Rules

- Do not promote raw transcripts.
- Do not promote credentials, tokens, private personal data, or copied secrets.
- Do not promote low-confidence guesses.
- Do not promote broad noisy themes like `what`, `can`, `any`, `app`, or `https` without human review.
- Prefer compact summaries with source paths, command names, ids, and timestamps.
- Use the promotion queue for review-only candidates.
- Mark duplicate review cards stale or applied only when an existing skill or durable note already covers the theme.

## Automation Run Pattern

1. Read automation memory first.
2. Run the exact requested command.
3. Validate the expected success field, usually `ok: true`.
4. Report recorded, skipped, selected, proposal, and error counts.
5. If a narrow safe fix is required, make the smallest verifiable fix and rerun the failed command.
6. Do not auto-promote queue cards.
7. Append a short run note to automation memory.

## Automation Memory Note

Append this shape:

```text
## <current ISO time>
- Ran <command> in <cwd>.
- Result <success/failure summary>.
- Key ids and paths: <record ids, queue ids, report paths>.
- Fixes applied: <none or short list>.
- Follow-up: <operator decision or next command>.
```

## Reporting

Report:
- what memory was read,
- what command or work ran,
- success or failure,
- key ids and paths,
- what was written,
- what was intentionally not promoted.

Keep report short.
