# User Manual

This repository provides a local-first control plane for Codex to delegate bounded coding tasks to a subordinate worker harness.

It is intentionally narrow:

- Codex is the only manager
- the MCP server stores state, logs, events, notifications, and convergence outcomes
- workers execute bounded tasks and return evidence

## Core Workflow

1. Codex creates a task with explicit sandbox bounds.
2. The adapter starts a worker and persists task state locally.
3. The worker returns evidence such as logs, summaries, and optional patch artifacts.
4. Codex reviews the evidence and decides what to do next.

Use direct work for short tasks. For medium or long tasks, default to `supervisor-first`.

## Wake Strategy

- Use `wait_agent` only when the answer is expected in the same turn and the wait should stay short.
- Otherwise use `supervisor-first + heartbeat`: the supervisor watches task state and the main thread wakes on a timer for the next decision.
- Manual user wake-up is fallback only for manager-action states when no verified delivery bridge exists.

## MCP Tools

Worker lifecycle:

- `spawn_worker`
- `delegate_task`
- `terminate_worker`

Inspection:

- `list_my_tasks`
- `get_task_result`
- `inspect_task_logs`
- `get_task_events`
- `list_notifications`

Manager actions:

- `acknowledge_notification`
- `reconcile_tasks`
- `reject_task`
- `apply_task_patch`
- `archive_task`

Recovery:

- `attach_task`

## Task Outcomes

Workers and rules converge to manager-readable outcomes such as:

- `completed`
- `failed`
- `cancelled`
- `blocked_by_policy`
- `permission_request`
- `suspected_stall`
- `no_progress`
- `advisory_needed`

## Local Evidence

The adapter keeps a low-noise control-plane feed for intervention decisions:

- global feed: `$CODEX_STORE_ROOT/logs/manager-feed.jsonl`
- per-session feed: `$CODEX_STORE_ROOT/logs/sessions/<owner_session_id>.jsonl`

Use the clean feed first. Drill into detailed records only when needed:

- task events: `tasks/<task_id>/events.jsonl`
- structured result: `tasks/<task_id>/result.json`
- raw worker output: `worker-output/<worker_id>/output.txt`

## Boundaries

- workers must not auto-commit, auto-merge, or auto-push
- workers do not self-escalate permissions
- authority stays one-way: `manager -> worker`
- the adapter is not a general multi-agent platform

## Public vs Private Docs

Committed docs are meant for users and automations working with this repository.

Local design notes or working documents should live under `docs/work/`, which is ignored by git.
