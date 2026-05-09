# Technical Plan

This file is a compact engineering reference for the current repository direction.

## Source of Truth

- human-facing design: `docs/solution-cn.md`
- AI-facing execution contract: `docs/spec-en.md`
- implementation guardrails: `CLAUDE.md`

## Current Architecture

The current system is intentionally narrow:

- `Codex` is the only manager
- one optional `Codex` supervisor subagent may perform supervision work
- `ClaudeRunner` is the first concrete worker runner
- the MCP server owns session identity for each server instance
- local storage is the durable source of truth for task lifecycle artifacts
- rules and reconciliation stay deterministic and local

## Control-Plane Responsibilities

The server is responsible for:

- session-owned task creation
- worker dispatch
- local persistence of state, logs, events, and results
- deterministic convergence for obvious runtime cases
- notification inbox generation
- explicit attach for recovery

The server is not responsible for:

- planning
- autonomous review
- automatic merge or release actions
- global orchestration visibility
- primary high-frequency supervision

## Accepted Minimal Closed Loop

Current accepted end-to-end path:

1. `delegate_task`
2. optional `Codex` supervisor subagent supervision
3. worker execution in subordinate harness
4. output-driven runtime updates
5. local result / event / log persistence
6. manager inspection through MCP
7. explicit accept / reject / cancel / apply actions

## Stable Runtime Semantics

Currently accepted semantics include:

- `permission_request` is structured, queryable, and manager-visible
- cancellation is authoritative and survives late process exit
- notifications are local, session-scoped, and deduplicated
- watchdog refresh is driven by real worker output
- healthy tasks with no rule match remain active and untouched

## Known Limits

Deliberate current limits:

- no true push wake-up into a live Codex conversation
- no cross-instance watch recovery
- meaningful progress is only partially hardened
- advisory logic exists but is still a focused next-step area, not a finished story
- direct thread delivery remains research, not accepted runtime behavior

## Extension Policy

Keep runtime behavior fixed and narrow.

Allow future extension only through thin, explicit seams such as:

- additional worker providers
- additional task kinds
- additional manager wake-up delivery mechanisms

Current workflow rule:

- the preferred supervision loop is `manager -> one supervisor`
- supervisor recursion is forbidden
- server-side sweep/reconcile remains a safety net, not the primary manager loop

Do not pre-build a platform abstraction layer before those needs are real.
