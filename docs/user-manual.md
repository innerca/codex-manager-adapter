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

- Use `wait_agent`, a short `sleep`, or one in-turn supervisor only when the answer is expected in the same turn and the wait should stay short.
- Otherwise use `supervisor-first + heartbeat` with a bounded wake budget at `T+5`, `T+15`, `T+30`, `T+45`, and `T+90`.
- At each wake, inspect only new evidence such as unread notifications, terminal results, or explicit manager-action states.
- If the task is only `running`, do not infer failure. Schedule the next wake and keep waiting.
- If the task is still `running` at `T+90`, stop automatic continuation and leave the durable state and inbox for later manual handling.
- Manual user wake-up is fallback only for manager-action states when no verified delivery bridge exists.

Wake-strategy tradeoff:

- short tasks stay fast because they can be handled in-turn
- non-short tasks use only a limited number of wakeups
- very long tasks are allowed to fall out of automatic continuation and wait in durable state
- this keeps context cost bounded, at the price of not supervising long-tail tasks forever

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
- `inspect_manager_feed`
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

Use them with this meaning:

- execution truth: `completed`, `failed`, `cancelled`, `blocked_by_policy`
- worker-returned manager action: `permission_request`
- diagnosis only: `suspected_stall`, `no_progress`, `advisory_needed`

Diagnostic states mean “the manager should inspect this”, not “the worker definitely failed”.

## Local Evidence

The adapter keeps a low-noise control-plane feed for intervention decisions:

- global feed: `$CODEX_STORE_ROOT/logs/manager-feed.jsonl`
- per-session feed: `$CODEX_STORE_ROOT/logs/sessions/<owner_session_id>.jsonl`

The session feed is also queryable through `inspect_manager_feed`.

Use the clean feed first. Drill into detailed records only when needed:

- task events: `tasks/<task_id>/events.jsonl`
- structured result: `tasks/<task_id>/result.json`
- raw worker output: `worker-output/<worker_id>/output.txt`

When a task fails or becomes ambiguous, the adapter aims to leave inspectable remains rather than auto-recover:

- task status
- structured result when available
- event trail
- control-plane feed entry
- notification only if manager action is justified

Failure-handling tradeoff:

- the adapter prefers truthfulness and inspectability over seamless recovery
- some ambiguous or failed tasks may need explicit later cleanup
- this avoids hidden service-like behavior and fake certainty

## Boundaries

- workers must not auto-commit, auto-merge, or auto-push
- workers do not self-escalate permissions
- authority stays one-way: `manager -> worker`
- the adapter is not a general multi-agent platform
- the adapter does not attempt service-style automatic recovery

## Public vs Private Docs

Committed docs are meant for users and automations working with this repository.

Local design notes or working documents should live under `docs/work/`, which is ignored by git.
