# AGENTS.md

Hard rules for AI agents working in this repository:

## Scope

- Follow `docs/spec-en.md` as the implementation spec.
- Do not redesign the product into a global platform, A2A system, web app, or generic orchestrator.
- Build only the MVP needed for the owner's personal workflow.

## Authority

- Authority must stay one-way: `manager -> worker` and `manager -> observer`.
- Never allow `worker -> manager`.
- Never allow worker self-escalation or policy mutation.
- Enforce authority in code and state transitions, not only in prompts.

## Visibility

- Every task and worker must include `owner_session_id`.
- Default visibility is session-owned.
- Cross-session access requires explicit attach.
- Shared state is for recovery, not default global visibility.

## Sandbox

- Do not bypass Codex sandboxing.
- Every task must declare `cwd`, `allowed_paths`, `forbidden_paths`, `allowed_tools`, `sandbox_profile`, and `test_commands`.
- If blocked, return structured status such as `blocked_by_policy`.
- Do not auto-escalate.

## Code Shape

- Keep implementation direct and concrete in MVP.
- Keep runner interfaces thin for future adapters.
- Do not add wide abstractions, plugin systems, or design for imaginary backends.
- Do not hard-code personal paths, repo-specific assumptions, or machine-specific behavior in core logic.

## Execution Boundary

- Workers must not auto-commit, auto-merge, or auto-push.
- Workers return structured artifacts, logs, statuses, and patch references.
- The manager is the reviewer of record and decides whether to apply changes.

## Failure Handling

- Failures must be structured and inspectable.
- Do not swallow errors.
- Do not replace missing evidence with guessed success.
