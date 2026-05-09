# Execution Plan

This file describes the current delivery checkpoint and the next narrow target.

## Current Delivery Goal

The repository already targets a working local delegation loop where:

- one `Codex` session creates and supervises subordinate tasks
- one optional `Codex` supervisor subagent may handle delegated follow-up
- workers execute through `Claude CLI/Desktop`
- task ownership is session-scoped by default
- another session may recover only through explicit `attach_task`
- local evidence is sufficient for manager review

## Current MVP Checkpoint

Working end-to-end today:

- task delegation
- optional supervisor-first manager workflow
- clean manager-feed logging for intervention decisions
- local worker lifecycle persistence
- raw log inspection
- event trail inspection
- structured result retrieval
- local notification querying
- cancellation and permission-blockage handling
- deterministic reconcile entrypoint for obvious stuck cases

Still manual by design:

- waking the manager conversation after background completion
- deciding what to do with ambiguous active tasks
- approving or rejecting higher-risk changes
- direct thread wake-up is still not accepted as implemented behavior

Recent experiments narrowed that last point:

- subagent completion can be delivered into the thread transcript
- idle threads still do not auto-resume from that event
- MCP inbox completion remains storage-only and must be queried

## Next Target

The next target is to complete and harden the advisory path for unresolved active work.

That means:

- preserve non-terminal advisory semantics
- separate output liveness from meaningful progress
- avoid noisy fallback escalation for healthy tasks
- surface manager-facing signals without swallowing final worker outcomes
- keep delivery research narrow: prove direct wake-up or fall back to supervisor-first workflow

## Implementation Priority

1. harden advisory semantics for unresolved active tasks
2. harden meaningful-progress recording and interpretation
3. prove or reject direct wake-up feasibility without bloating the server role

## Review Rule

Reject changes that:

- broaden the repository into a platform
- let the server act like a planner
- let the worker self-escalate authority
- hide evidence or reduce inspectability
- introduce stale claims that exceed accepted behavior

## Definition of Done for This Checkpoint

This checkpoint is successful when:

- the minimal local delegation loop remains green
- docs reflect only accepted behavior
- the next target is explicit and narrow enough to hand to a cheaper executor
