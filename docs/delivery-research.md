# Delivery Research

## Goal

Evaluate how `codex-manager-adapter` could wake a live `Codex` manager thread when a delegated task finishes.

This document separates:

- notification storage: already implemented
- notification delivery: still under investigation

## Current Facts

### Implemented locally

- task completion creates a local notification inbox entry
- the manager can query inbox state with `list_notifications`
- the manager can inspect status, logs, events, and results after wake-up
- the server writes a clean control-plane manager feed for manual intervention checks

### Available local control surface

From the current local tool surface in this environment:

- we have heartbeat/automation support attached to the current thread
- we do **not** have a visible tool that posts an arbitrary message into a specified `Codex` thread on demand

That means the current environment clearly supports:

- queryable inbox
- thread-attached heartbeat wake-up

It does **not** yet prove direct thread delivery from the MCP server into a chosen live thread.

It also means a practical fallback already exists outside the server:

- keep the server as source-of-truth infrastructure
- let one `Codex` supervisor subagent perform targeted follow-up
- avoid fixed high-frequency polling in the main manager thread

## Experiment Results

Recent local experiments established a more precise boundary:

- `wait_agent` resumes correctly because the main thread is already blocked on an explicit wait
- a completed subagent may inject a `<subagent_notification>` into the thread transcript
- if the main thread is idle, that injected event does not automatically schedule a new assistant turn
- `codex-manager-adapter` completion notifications land in MCP inbox storage only; they do not inject a thread event

This means there are currently two separate layers:

- delivery: event or inbox state becomes observable
- scheduling: the main manager thread is actually resumed

Delivery exists. Idle-thread auto-resume is still unproven and should be treated as absent.

## External Signals

### Official Codex automation behavior

OpenAI’s Codex automations documentation says some automations can return to the same conversation and continue from its existing context, and it notes that local automations work best while the laptop is awake and Codex is running. This strongly supports thread-attached wake-up as a viable fallback path.

Source:

- https://openai.com/academy/codex-automations/

### Official Codex thread model

OpenAI’s “Working with Codex” docs describe a thread as the conversation unit and confirm that multiple tasks can run in parallel without interrupting one another. This supports the idea that wake-up must target a specific thread rather than a global session.

Source:

- https://openai.com/academy/working-with-codex/

### Official App Server direction

OpenAI’s App Server post describes thread lifecycle, persistence, bidirectional JSON-RPC, and stable server notifications for rich clients. This suggests a future direct-delivery path may exist when integrating through the Codex App Server or a client built on it.

Important limit: this is **not** proof that the current `codex-manager-adapter` MCP server can directly inject a message into an already-running local Codex app thread. It only shows that richer thread/event primitives exist deeper in the Codex stack.

Source:

- https://openai.com/index/unlocking-the-codex-harness/

## Option A: Direct Thread Delivery

### Definition

When a delegated task changes into a manager-relevant state, the system delivers a short structured wake-up message directly into the target manager thread.

Example states:

- `completed`
- `failed`
- `permission_request`
- `suspected_stall`
- `no_progress`

### Pros

- best UX
- lowest steady-state token cost
- no periodic wake-up churn
- fastest path for small tasks

### Cons

- highest implementation uncertainty
- likely requires a supported thread-targeted client or App Server integration
- needs delivery ack, retry, and failure bookkeeping

### Current feasibility judgment

**Unproven.**

Based on the current local tool surface, there is no exposed thread-message delivery tool we can directly call from this workflow today.

It may still be possible through a deeper Codex/App Server integration, but that requires separate protocol-level investigation.

## Option B: Heartbeat / Automation Wake-Up

### Definition

Create a thread-attached heartbeat that periodically wakes the same manager thread, checks delegated task state, and continues acceptance when a result is ready.

### Pros

- uses an existing, visible capability
- no special thread-post API required
- straightforward fallback path

### Cons

- every heartbeat wake-up re-enters thread context
- high frequency increases token/context cost
- low frequency delays small-task acceptance
- can become noisy if used as blunt polling

### Cost judgment

Heartbeat wake-up is workable only if it is sparse and rule-driven.

It should **not** become:

- per-task constant polling
- high-frequency wake-up for healthy running tasks
- a substitute for direct delivery if direct delivery later becomes available

### Recommended heartbeat policy if used

- schedule only for active delegated tasks that need follow-up
- use coarse first checks, not sub-minute churn
- wake only for high-value states
- back off when the task is still healthy-running
- stop once the task is completed, failed, cancelled, or explicitly archived

## Recommended Near-Term Direction

### Priority order

1. keep the local inbox as the source of truth
2. treat direct thread delivery as the preferred end-state
3. use one `Codex` supervisor subagent as the preferred workflow fallback
4. use heartbeat wake-up only as a bounded infrastructure fallback

### Why

- inbox already works
- direct delivery has the right long-term cost model
- a supervisor subagent keeps the main manager thread cleaner than timer-driven wake-ups
- heartbeat is available now, but too expensive to become the default forever
- the clean manager feed gives humans a low-noise place to decide whether manual intervention is needed

## What To Investigate Next

To validate Option A, answer these questions:

1. Can a stable target thread identifier be captured and stored at delegation time?
2. Is there an officially supported local interface for posting a wake-up or message into that thread?
3. Can that interface be called from the MCP server or a thin local bridge?
4. If delivery fails, can the failure be observed and retried instead of silently dropping?

## Recommended Scope For The Next Implementation Spike

Do **not** implement a full delivery system yet.

Instead, do a narrow spike that:

- maps available thread identifiers
- confirms whether direct thread delivery is exposed at all
- documents the exact contract if it exists
- otherwise defines a minimal fallback order:
  1. supervisor-first workflow
  2. heartbeat only when necessary, with explicit cost limits
