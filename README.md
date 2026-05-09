# codex-manager-adapter

Local-first manager adapter for Codex to delegate bounded coding work to a subordinate harness.

This repository is intentionally narrow:

- `Codex` is the only manager
- the MCP server is a proxy, filter, rules engine, state converger, and noise reducer
- subordinate workers execute bounded tasks and return evidence
- the first execution harness is `Claude CLI/Desktop`
- the default worker model for this workflow is `DeepSeek V4 Flash 231B`

It is a personal but shareable geek tool, not a general agent platform, not an autonomous planner, and not a SaaS product.

## What Problem It Solves

This project replaces copy/paste delegation with a local control loop:

- Codex creates a structured task
- a subordinate worker executes in a bounded sandbox
- task state, logs, events, and results are stored locally
- Codex reviews the evidence and decides whether to accept, reject, cancel, or apply the patch

The goal is to keep the manager context clean while still preserving a human-queryable execution trail.

## Intervention Log

The server now writes a clean control-plane feed for manual supervision:

- global feed: `$CODEX_STORE_ROOT/logs/manager-feed.jsonl`
- per-session feed: `$CODEX_STORE_ROOT/logs/sessions/<owner_session_id>.jsonl`

This feed is intentionally low-noise. It records only major lifecycle milestones such as:

- task accepted by the control plane
- worker started
- `permission_request`
- `completed`, `failed`, `cancelled`, `blocked_by_policy`
- `suspected_stall`, `no_progress`, `advisory_needed`
- archive and notification acknowledgement

Use this feed first when deciding whether to manually intervene. For full evidence, fall through to the existing detailed records:

- task event trail: `tasks/<task_id>/events.jsonl`
- structured result: `tasks/<task_id>/result.json`
- raw worker output: `worker-output/<worker_id>/output.txt`

Verified after MCP server restart: both global and per-session feeds cleanly record `task_created`, `worker_started`, `task_completed`, `task_blocked`, `archive`, and notification acknowledgement.

## Current Workflow

The preferred workflow now has three layers:

1. `Codex` main thread handles planning and final acceptance
2. one optional `Codex` supervisor subagent handles delegation, inspection, and follow-up
3. the subordinate worker executes the bounded task

Rules:

- supervisor recursion is forbidden
- maximum visible supervision depth is one layer: `manager -> supervisor`
- downstream workers may optionally use internal subagents, but must still return a single manager-readable outcome

## Current Minimal Closed Loop

The current MVP checkpoint supports this end-to-end flow:

1. `delegate_task` creates a session-owned task and starts a worker
2. the worker runs through `Claude CLI/Desktop`
3. runtime phase, raw output, events, and structured results are persisted locally
4. Codex can inspect status via MCP tools such as:
   - `list_my_tasks`
   - `get_task_result`
   - `inspect_task_logs`
   - `get_task_events`
   - `list_notifications`
5. Codex can converge common cases through:
   - `terminate_worker`
   - `reconcile_tasks`
   - `reject_task`
   - `apply_task_patch`
   - `archive_task`

## Current Capabilities

Implemented and accepted today:

- session-owned task and worker visibility
- explicit `attach_task` for cross-session recovery
- local result, log, and event persistence
- structured `permission_request` outcome
- authoritative cancellation semantics
- local notification inbox with acknowledge flow
- watchdog and reconciliation rules for deterministic local control-plane handling
- session-owned mutation guards on task reads and writes
- lightweight manager skill source in `skills/codex-manager/SKILL.md`

## Current MCP Tool Surface

Core tools currently exposed by the server:

- worker lifecycle: `spawn_worker`, `delegate_task`, `terminate_worker`
- task visibility: `list_my_tasks`, `get_task_result`, `inspect_task_logs`, `get_task_events`
- recovery and review: `attach_task`, `apply_task_patch`, `reject_task`, `archive_task`
- notifications and control-plane: `list_notifications`, `acknowledge_notification`, `reconcile_tasks`

## Boundaries

This repository does not currently try to be any of the following:

- a general multi-agent platform
- an `A2A` implementation
- a web dashboard
- a cloud orchestration service
- an autonomous reviewer or planner
- automatic merge, push, or release automation

The server remains deterministic and local. Codex decides; workers execute.

The server is not the primary supervision loop. Preferred supervision lives in the Codex workflow itself, optionally through one supervisor subagent. Server-side reconcile remains a safety net.

## Current Status

Current MVP checkpoint:

- the minimal local delegation loop is working
- common blocking states are queryable by humans
- logs and evidence are preserved locally
- the intended manager workflow is now documented through the repo skill source
- some supervision remains intentionally manual or semi-manual, especially waking the manager conversation when no push delivery exists

Recent thread experiments established a stricter delivery boundary:

- `wait_agent` resumes because the manager thread is actively waiting
- subagent completion may appear as a thread event
- an idle Codex main thread does not auto-resume just because that event arrives
- MCP inbox notifications remain query-only and do not inject a thread event

So the current workflow must treat automatic manager wake-up as unproven.

Current wake strategy:

- short waits (same-turn answer expected): use explicit `wait_agent`
- medium/long tasks: default to supervisor-first + heartbeat — the supervisor polls MCP state and collects evidence; the main thread wakes on a heartbeat timer to decide whether to continue or act
- manual user wake-up is a fallback reserved for manager-action states when no verified delivery bridge exists (`permission_request`, `blocked_by_policy`, `suspected_stall`, `no_progress`, `advisory_needed`, final patch ready)
- do not involve the human just because background work exists

Post-restart verification confirmed that the clean control-plane feed now records major milestones such as `task_created`, `worker_started`, `task_completed`, `task_blocked`, `task_archived`, and `notification_acknowledged`.

## Next Target

The next engineering target is narrow:

- stabilize the non-terminal advisory path for unresolved active tasks
- harden the distinction between output liveness and meaningful progress
- keep advisory signals manager-visible without reintroducing noise or swallowing real terminal results
- continue researching whether a live Codex thread can be externally awakened without expensive polling

## Lifecycle Cleanliness

Keep the two history surfaces separate:

- the MCP server feed should stay clean and decision-oriented across historical sessions
- full worker artifacts stay available for audit, debugging, and recovery

The server feed is authoritative for adapter-side and `Claude CLI/Desktop` worker lifecycle only. `Codex` supervisor subagent lifecycle still lives in the Codex thread transcript and should be summarized there rather than mixed into raw server logs.

## Documents

- human design notes: `docs/solution-cn.md`
- AI execution spec: `docs/spec-en.md`
- technical direction: `docs/technical-plan.md`
- current delivery focus: `docs/execution-plan.md`
- delivery / wake-up research: `docs/delivery-research.md`
- manager skill source: `skills/codex-manager/SKILL.md`
