/**
 * Central configuration for rule thresholds and feature flags.
 * All values are read from env vars at call time for testability.
 * No rule logic here — only configuration.
 */

// ── Timing thresholds ────────────────────────────────────────────────────

/** How long a task can stay in 'starting' phase with zero output before being suspected stalled. */
export function startingTimeoutMs(): number {
  return Number(process.env.CODEX_STALL_STARTING_MS) || 120_000;
}

/** How long a task can stay in 'running' phase without new output before being suspected stalled. */
export function runningSilenceTimeoutMs(): number {
  return Number(process.env.CODEX_STALL_RUNNING_MS) || 300_000;
}

// ── Validation / retry bounds ───────────────────────────────────────────

/** Maximum validation attempts before bounded retry exhaustion. */
export function maxValidationAttempts(): number {
  return Number(process.env.CODEX_MAX_VALIDATION_ATTEMPTS) || 3;
}

/** How long without meaningful progress before repeated-validation-failure rule triggers. */
export function maxNoProgressStallMs(): number {
  return Number(process.env.CODEX_NO_PROGRESS_STALL_MS) || 300_000;
}

// ── Watch sweep ─────────────────────────────────────────────────────────

/** Base cooldown between sweep checks for a single watch entry. */
export function watchCooldownMs(): number {
  return Number(process.env.CODEX_WATCH_COOLDOWN_MS) || 15_000;
}

/** Maximum cooldown (exponential backoff cap). */
export function watchMaxCooldownMs(): number {
  return Number(process.env.CODEX_WATCH_MAX_COOLDOWN_MS) || 300_000;
}

/** Interval for the automatic sweep timer. */
export function sweepIntervalMs(): number {
  return Number(process.env.CODEX_SWEEP_INTERVAL_MS) || 30_000;
}

/** Consecutive idle sweeps before auto-pruning a watch entry. */
export function idlePruneLimit(): number {
  return Number(process.env.CODEX_WATCH_IDLE_PRUNE) || 10;
}

// ── Feature flags ───────────────────────────────────────────────────────

/** Enable orphan-worker detection rule. */
export function enableOrphanWorkerRule(): boolean {
  return process.env.CODEX_ENABLE_ORPHAN_WORKER_RULE !== 'false';
}

/** Enable no-progress / validation-failure rule. */
export function enableNoProgressRule(): boolean {
  return process.env.CODEX_ENABLE_NO_PROGRESS_RULE !== 'false';
}

/** Enable repeated-validation-failure sub-rule. */
export function enableRepeatedValidationFailureRule(): boolean {
  return process.env.CODEX_ENABLE_REPEATED_VALIDATION_RULE !== 'false';
}

/** Enable silence-based stall rules (starting timeout, running stale). */
export function enableSilenceStallRules(): boolean {
  return process.env.CODEX_ENABLE_SILENCE_STALL_RULES !== 'false';
}
