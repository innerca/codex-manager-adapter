# Codex Manager Adapter Spec

## Positioning

This repository provides a local-first control layer for Codex to manage bounded subordinate work.

Current authority model:

- `Codex` is the only manager
- `Codex` may use one optional supervisor subagent
- the MCP server is deterministic infrastructure, not an autonomous planner
- subordinate workers execute and report evidence
- the first worker harness is `Claude CLI/Desktop`
- the default worker model in this workflow is `DeepSeek V4 Flash 231B`

## Current MVP Checkpoint

The accepted minimal closed loop is:

1. create and dispatch a session-owned task
2. optionally let one Codex supervisor subagent supervise the delegated task
3. execute it in a bounded local harness
4. persist runtime, logs, events, and structured result locally
5. let Codex inspect and decide what to do next

Working today:

- session-owned tasks and workers
- explicit cross-session recovery through `attach_task`
- local task results, raw logs, and event trail
- clean control-plane manager feed for major lifecycle milestones
- structured `permission_request`
- authoritative cancellation semantics
- local notifications with read acknowledgement
- deterministic watchdog and reconcile logic for obvious control-plane cases

Still intentionally manual or limited:

- no true push delivery into a live Codex conversation
- no cross-instance watch recovery
- no autonomous planning or review behavior inside the server
- direct live-thread wake-up remains unproven

## Core Rules

### 1. One-way authority

Authority only flows downward:

- `manager -> worker`
- `manager -> observer`

Never allow:

- `worker -> manager`
- `worker -> policy rewrite`
- `worker -> privilege escalation`
- `worker -> autonomous delegation`

Supervisor rule:

- at most one visible Codex supervisor subagent
- supervisor recursion is forbidden
- visible supervision depth is `manager -> supervisor`

### 2. Server scope

The server is allowed to be:

- proxy
- filter
- rules engine
- state converger
- noise reducer

The server is not allowed to become:

- planner
- reviewer of record
- generic orchestration platform
- speculative debugger

The preferred supervision path lives in the Codex workflow, not in aggressive server polling.

### 3. Evidence-first review

Workers do not decide acceptance.

They return evidence such as:

- summary
- raw output
- structured result
- patch / diff artifacts
- test evidence
- failure or blockage reason

Codex remains the reviewer of record.

## Tradeoffs

- local-first control and recovery, not service-grade continuity
- session-owned visibility by default, not ambient global sharing
- bounded wake budgets, not continuous supervision
- deterministic rules, not broad self-healing behavior
- durable remains over hidden cleanup
- explicit manager authority over worker autonomy

## Current Tool Surface

Current MCP tools:

- `spawn_worker`
- `delegate_task`
- `list_my_tasks`
- `list_my_workers`
- `get_task_result`
- `inspect_task_logs`
- `get_task_events`
- `inspect_manager_feed`
- `attach_task`
- `terminate_worker`
- `apply_task_patch`
- `reject_task`
- `archive_task`
- `list_notifications`
- `acknowledge_notification`
- `reconcile_tasks`

## State Model

Shared state is local-first and human-queryable.

Representative records:

- task state
- worker state
- clean manager feed
- result.json
- event trail
- raw worker output
- session-scoped notification inbox

The clean manager feed is for manual supervision, not detailed debugging:

- global: `$CODEX_STORE_ROOT/logs/manager-feed.jsonl`
- per-session: `$CODEX_STORE_ROOT/logs/sessions/<owner_session_id>.jsonl`

It should stay low-noise and decision-oriented across historical sessions. Detailed evidence remains in task events and raw worker output.

Default visibility is session-owned. Cross-session access must be explicit.

### Failure contract

The adapter is a tool, not a service. So failure handling is intentionally conservative.

Rules:

- keep state transitions direct and inspectable
- do not replace missing evidence with guessed success
- do not treat heuristic diagnosis as execution truth
- do not add background self-healing behavior that mutates history

Status classification:

- execution-truth states: `completed`, `failed`, `cancelled`, `blocked_by_policy`
- worker-returned manager-action state: `permission_request`
- diagnostic states only: `suspected_stall`, `no_progress`, `advisory_needed`

Diagnostic states exist to tell the manager “look here”, not to claim the worker definitely failed. If later concrete evidence arrives, concrete evidence wins.

Failure remains contract:

- a meaningful failure path should leave a task status
- it should leave a structured result when possible
- it should append an event
- it should append a control-plane feed record
- it should notify the manager only when action is justified

If the adapter cannot safely reconcile without guessing, it should stop at durable remains and let the manager or operator decide.

## Sandbox Rule

Workers execute under declared sandbox policy.

Current policy shape includes:

- `cwd`
- `allowed_paths`
- `forbidden_paths`
- `allowed_tools`
- `test_commands`
- `sandbox_profile`

If blocked, the worker must report a structured blockage such as `permission_request` or policy failure. It does not self-escalate.

## Next Target

The next engineering target is not broader automation. It is tighter control semantics:

- stabilize the non-terminal advisory path for unresolved active tasks
- harden meaningful-progress tracking
- keep manager-facing signals visible without turning healthy tasks into noise
- keep researching whether live-thread wake-up is possible without expensive polling

Tradeoff:

- this design prefers truthfulness over seamlessness
- some failed or ambiguous tasks will remain as inspectable remains instead of being auto-repaired
- this increases manual cleanup in edge cases, but avoids service-like hidden behavior and fake certainty

## Delivery Reality

Current local experiments establish these facts:

- `wait_agent` resumes because the manager thread is already waiting
- a completed subagent may inject an event into the current thread transcript
- an idle manager thread does not auto-resume just because that event arrives
- MCP inbox notifications remain queryable storage, not thread-resume triggers

So workflow must not assume automatic manager wake-up today.

Operational wake policy:

- if the manager needs a result in the same turn and the latency is expected to be short, use an explicit waiting path such as `wait_agent`, a short `sleep`, or one in-turn supervisor
- otherwise prefer `supervisor-first + heartbeat` with a bounded wake budget at `T+5`, `T+15`, `T+30`, `T+45`, and `T+90`
- at each wake, inspect only new evidence: unread notifications, terminal results, or explicit manager-action states
- if the task is only `running`, do not infer failure; schedule the next wake and continue
- if the task is still `running` at `T+90`, stop automatic continuation and leave durable state/inbox evidence for later manual handling
- manual user wake-up is a fallback for action-required states when no verified delivery bridge exists
- do not wake the human merely because a background task is still running

Wake-policy tradeoff:

- bounded wake budgets protect the main Codex thread from infinite supervision cost
- short tasks stay responsive because they can still be handled in-turn
- long-running tasks may finish after the last wake and wait in durable state until a later human check
- this is an intentional tradeoff in favor of context cost control over service-style continuous supervision

Post-restart verification confirmed that the clean feed records major control-plane milestones including `task_created`, `worker_started`, `task_completed`, `task_blocked`, `task_archived`, and `notification_acknowledged`.

## Deferred Extension Points

These may be added later, but are not implemented now:

- extra task kinds such as `review` or `validation`
- extra worker providers such as `codex-cli`, `opencode`, or `hermes`
- richer delivery mechanisms for manager wake-up
