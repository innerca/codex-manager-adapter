---
name: codex-manager
description: Use when Codex should act as the manager for codex-manager-adapter delegated work across sessions and projects. This skill teaches the narrow manager workflow: short tasks may stay in the main thread, but the default for non-trivial work is supervisor-first with one-way authority from manager to worker.
---

# Codex Manager

Use this skill when work is driven through `codex-manager-adapter`.

## Role

- `Codex` is the only manager.
- The MCP server is infrastructure: proxy, filter, rules engine, state converger, noise reducer.
- Workers execute bounded tasks and return evidence.

Do not treat the server as a planner or generic orchestrator.

## Workflow

Default to this split:

1. If the task is genuinely short, do it directly in the main Codex thread.
2. Otherwise default to one supervisor subagent: `manager -> supervisor`.
3. The supervisor decides whether to delegate, sends a narrow prompt, and keeps sandbox bounds explicit.
4. Check evidence through:
   - `list_notifications`
   - `get_task_result`
   - `inspect_task_logs`
   - `get_task_events`
5. Decide the manager action:
   - continue
   - `apply_task_patch`
   - `reject_task`
   - `terminate_worker`
   - `archive_task`

Treat `supervisor-first` as the default operating mode for medium or long tasks, context-heavy execution, background monitoring, or anything that benefits from separating planning from ongoing inspection.

Use direct work only for short tasks where delegation overhead is not justified, such as tiny edits, quick reads, or high-judgment decisions that should stay in the main Codex thread.

Do not assume the main Codex thread will auto-resume from an idle state when the supervisor finishes.

## Wake Strategy

- Use `wait_agent` only when the manager needs a short-turn answer in this turn.
- Otherwise use `supervisor-first + heartbeat`: the supervisor watches MCP state; the main thread wakes on a timer and decides whether to continue waiting or act.
- Use manual user wake-up only for manager-action states with no verified delivery bridge:
  - `permission_request`
  - `blocked_by_policy`
  - `suspected_stall`
  - `no_progress`
  - `advisory_needed`
  - final patch/result ready for acceptance

## Supervisor Rule

- `Codex` may use one supervisor subagent.
- Supervisor recursion is forbidden.
- Maximum visible supervision depth is one layer: `manager -> supervisor`.
- The supervisor is the default execution path for non-trivial delegated work.
- The supervisor may delegate, inspect, and report, but not replace the manager's final judgment.

## Worker Rule

- Downstream workers may optionally use internal subagents.
- Internal decomposition is optional, not required.
- Internal decomposition must never weaken the return contract.
- The worker must always converge to a manager-readable outcome such as `completed`, `failed`, `permission_request`, `blocked_by_policy`, `suspected_stall`, or `no_progress`.

## Evidence Rule

Do not trust summaries alone. If evidence and summary disagree, trust evidence.

Verify blockers and failures against MCP state, especially:

- `permission_request`
- `suspected_stall`
- `no_progress`

Read the clean manager feed first when deciding whether to intervene. Use it as the low-noise control-plane summary, then drill into task events and raw logs only when needed.

- Global feed: `$CODEX_STORE_ROOT/logs/manager-feed.jsonl`
- Per-session feed: `$CODEX_STORE_ROOT/logs/sessions/<owner_session_id>.jsonl`

## Authority Rule

Authority stays one-way:

- manager -> worker
- manager -> observer

Workers must not self-escalate permissions, rewrite policy, create managers, or auto-merge/auto-push.

## Delivery Reality

Notifications are queryable through MCP. Current experiments show:

- `wait_agent` resumes because the manager thread is already waiting
- a subagent completion may be injected into the thread transcript
- an idle main Codex thread does not auto-resume just because that event arrived
- MCP inbox notifications do not inject a thread event at all; they must be queried

So after background work, check `list_notifications` or `get_task_result` unless a verified delivery bridge exists in the current environment.

Keep lifecycle views clean:

- the MCP server manager feed should capture only major worker/control-plane milestones
- full task events and raw worker output remain the detailed audit trail
- Codex supervisor subagent lifecycle belongs in the Codex thread/transcript, not mixed into noisy server output
