import type { Task, ReasonCode } from './types.js';
import {
  startingTimeoutMs, runningSilenceTimeoutMs,
  maxValidationAttempts, maxNoProgressStallMs,
  enableOrphanWorkerRule, enableNoProgressRule,
  enableRepeatedValidationFailureRule, enableSilenceStallRules,
} from './policy.js';
import { isTerminal } from './task-builder.js';

// ── Facts ───────────────────────────────────────────────────────────────

/**
 * Normalized facts derived from a task and its optional worker.
 * Pure data — no side effects, no async.
 */
export interface TaskFacts {
  task_id: string;
  task_missing: boolean;
  task_terminal: boolean;
  task_archived: boolean;
  worker_id: string | null;
  worker_missing: boolean;
  time_since_created_ms: number;
  time_since_started_ms: number | null;
  time_since_last_output_ms: number | null;
  phase: string | null;
  validation_attempt_count: number;
  consecutive_validation_failures: number;
  files_changed_since_last_attempt: boolean | null;
  has_meaningful_progress: boolean;
  has_any_output: boolean;
}

/**
 * Derive facts from a task and optional worker-has-been-checked signal.
 * Pure function — no IO, no side effects.
 */
export function deriveFacts(
  task: Task | null,
  workerExists: boolean,
): TaskFacts {
  const now = Date.now();
  const created = task ? new Date(task.created_at).getTime() : now;
  const rt = task?.runtime;

  return {
    task_id: task?.task_id ?? 'missing',
    task_missing: task === null,
    task_terminal: task ? isTerminal(task.status) || !!task.archived : true,
    task_archived: task?.archived ?? false,
    worker_id: task?.worker_id ?? null,
    worker_missing: !!task?.worker_id && !workerExists,
    time_since_created_ms: now - created,
    time_since_started_ms: rt?.started_at ? now - new Date(rt.started_at).getTime() : null,
    time_since_last_output_ms: rt?.last_output_at ? now - new Date(rt.last_output_at).getTime() : null,
    phase: rt?.phase ?? null,
    validation_attempt_count: task?.validation?.validation_attempts ?? 0,
    consecutive_validation_failures: task?.validation?.last_validation_outcome === 'failed'
      ? (task.validation.validation_attempts || 1) : 0,
    files_changed_since_last_attempt: task?.validation?.files_changed_since_last_validation ?? null,
    has_meaningful_progress: !!task?.validation?.last_meaningful_progress_at,
    has_any_output: !!rt?.last_output_at,
  };
}

// ── Rule decision ───────────────────────────────────────────────────────

export type RuleAction = 'converge_stall' | 'converge_no_progress' | 'escalate_upward' | 'raise_advisory';

export interface RuleDecision {
  matched: boolean;
  rule_id: string | null;
  reason_code: ReasonCode | null;
  summary: string;
  action: RuleAction | null;
  terminal: boolean;
  notify: boolean;
  prune_watch: boolean;
}

const NO_MATCH: RuleDecision = {
  matched: false,
  rule_id: null,
  reason_code: null,
  summary: '',
  action: null,
  terminal: false,
  notify: false,
  prune_watch: false,
};

// ── Rules ───────────────────────────────────────────────────────────────

export type Rule = (facts: TaskFacts) => RuleDecision;

/**
 * Orphan worker: task references a worker that no longer exists in the store.
 */
export const orphanWorkerRule: Rule = (facts: TaskFacts): RuleDecision => {
  if (!enableOrphanWorkerRule()) return NO_MATCH;
  if (facts.task_terminal || facts.task_missing || facts.task_archived) return NO_MATCH;
  if (facts.worker_id && facts.worker_missing) {
    return {
      matched: true,
      rule_id: 'orphan_worker',
      reason_code: 'orphan_worker',
      summary: `Worker record '${facts.worker_id}' referenced by task is missing from store.`,
      action: 'converge_stall',
      terminal: true,
      notify: true,
      prune_watch: true,
    };
  }
  return NO_MATCH;
};

/**
 * Starting timeout: task stuck in 'starting' phase with no output beyond threshold.
 */
export const startingTimeoutRule: Rule = (facts: TaskFacts): RuleDecision => {
  if (!enableSilenceStallRules()) return NO_MATCH;
  if (facts.task_terminal || facts.task_missing || facts.task_archived) return NO_MATCH;
  if (facts.phase !== 'starting' || facts.time_since_started_ms === null) return NO_MATCH;

  const threshold = startingTimeoutMs();
  if (!facts.has_any_output && facts.time_since_started_ms > threshold) {
    return {
      matched: true,
      rule_id: 'starting_timeout',
      reason_code: 'starting_timeout',
      summary: `Task has been in 'starting' phase for ${Math.round(facts.time_since_started_ms / 1000)}s with zero output (threshold: ${threshold / 1000}s).`,
      action: 'converge_stall',
      terminal: true,
      notify: true,
      prune_watch: true,
    };
  }

  // Has some output but started long ago and now silent
  if (facts.time_since_last_output_ms !== null
    && facts.time_since_started_ms > threshold
    && facts.time_since_last_output_ms > runningSilenceTimeoutMs()) {
    return {
      matched: true,
      rule_id: 'starting_timeout',
      reason_code: 'starting_timeout',
      summary: `Task has been in 'starting' for ${Math.round(facts.time_since_started_ms / 1000)}s, last output ${Math.round(facts.time_since_last_output_ms / 1000)}s ago (threshold: ${runningSilenceTimeoutMs() / 1000}s).`,
      action: 'converge_stall',
      terminal: true,
      notify: true,
      prune_watch: true,
    };
  }

  return NO_MATCH;
};

/**
 * Running stale output: task in 'running' phase without recent output.
 */
export const runningStaleOutputRule: Rule = (facts: TaskFacts): RuleDecision => {
  if (!enableSilenceStallRules()) return NO_MATCH;
  if (facts.task_terminal || facts.task_missing || facts.task_archived) return NO_MATCH;
  if (facts.phase !== 'running') return NO_MATCH;

  // Has output but stale
  if (facts.time_since_last_output_ms !== null && facts.time_since_last_output_ms > runningSilenceTimeoutMs()) {
    return {
      matched: true,
      rule_id: 'running_stale_output',
      reason_code: 'running_stale_output',
      summary: `Task has been in 'running' with no output for ${Math.round(facts.time_since_last_output_ms / 1000)}s (threshold: ${runningSilenceTimeoutMs() / 1000}s).`,
      action: 'converge_stall',
      terminal: true,
      notify: true,
      prune_watch: true,
    };
  }

  // Running but never produced output
  if (!facts.has_any_output && facts.time_since_created_ms > startingTimeoutMs()) {
    return {
      matched: true,
      rule_id: 'running_stale_output',
      reason_code: 'running_stale_output',
      summary: `Task in 'running' with no output records for ${Math.round(facts.time_since_created_ms / 1000)}s.`,
      action: 'converge_stall',
      terminal: true,
      notify: true,
      prune_watch: true,
    };
  }

  return NO_MATCH;
};

/**
 * No meaningful progress after repeated validation failures.
 */
export const noMeaningfulProgressRule: Rule = (facts: TaskFacts): RuleDecision => {
  if (!enableNoProgressRule()) return NO_MATCH;
  if (facts.task_terminal || facts.task_missing || facts.task_archived) return NO_MATCH;
  if (facts.validation_attempt_count === 0) return NO_MATCH;

  // Bounded retry exhausted with no file changes
  if (facts.validation_attempt_count >= maxValidationAttempts()) {
    if (facts.files_changed_since_last_attempt === false) {
      return {
        matched: true,
        rule_id: 'no_meaningful_progress',
        reason_code: 'no_meaningful_progress',
        summary: `Validation failed ${facts.validation_attempt_count} times with no file changes.`,
        action: 'converge_no_progress',
        terminal: true,
        notify: true,
        prune_watch: true,
      };
    }

    if (!enableRepeatedValidationFailureRule()) return NO_MATCH;
    return {
      matched: true,
      rule_id: 'bounded_retry_exhausted',
      reason_code: 'bounded_retry_exhausted',
      summary: `Validation exhausted after ${facts.validation_attempt_count} attempts (max: ${maxValidationAttempts()}).`,
      action: 'converge_no_progress',
      terminal: true,
      notify: true,
      prune_watch: true,
    };
  }

  // Still within retry bound but retrying without progress
  if (!enableRepeatedValidationFailureRule()) return NO_MATCH;
  if (facts.consecutive_validation_failures > 0 && facts.has_meaningful_progress) {
    const threshold = maxNoProgressStallMs();
    if (facts.time_since_last_output_ms !== null && facts.time_since_last_output_ms > threshold) {
      return {
        matched: true,
        rule_id: 'repeated_validation_failure',
        reason_code: 'repeated_validation_failure',
        summary: `Validation keeps failing with no output for ${Math.round(facts.time_since_last_output_ms / 1000)}s.`,
        action: 'converge_no_progress',
        terminal: true,
        notify: true,
        prune_watch: true,
      };
    }
  }

  return NO_MATCH;
};

/**
 * Escalate upward / advisory: fires for tasks that have been in an active
 * state long enough that the manager should be aware, but where no convergence
 * rule has a confident match.
 *
 * Unlike converge_* rules this is NON-terminal — the task stays alive and
 * continues being watched. The manager receives a notification to inspect.
 */
export const unresolvedChurnRule: Rule = (facts: TaskFacts): RuleDecision => {
  if (facts.task_terminal || facts.task_missing || facts.task_archived) return NO_MATCH;

  // Require evidence of active churn: validation attempts or significant time
  const hasChurnEvidence = facts.validation_attempt_count > 0;
  const hasTimeEvidence = facts.time_since_started_ms !== null
    && facts.time_since_started_ms > startingTimeoutMs() * 2;

  if (!hasChurnEvidence && !hasTimeEvidence) return NO_MATCH;

  return {
    matched: true,
    rule_id: 'unresolved_churn',
    reason_code: 'unresolved_active_case',
    summary: facts.validation_attempt_count > 0
      ? `Task has ${facts.validation_attempt_count} validation attempt(s) without converging. Manager inspection recommended.`
      : `Task has been active for ${Math.round((facts.time_since_started_ms ?? 0) / 1000)}s without converging. Manager inspection recommended.`,
    action: 'raise_advisory',
    terminal: false,       // NOT terminal — task stays alive
    notify: true,           // Manager-visible notification
    prune_watch: false,     // Keep watching
  };
};

/**
 * Escalate upward (advisory-only fallback — called when no other rule matches).
 * Produces a raise_advisory for any active task that no convergence rule matched.
 */
export const escalateUpwardRule: Rule = (facts: TaskFacts): RuleDecision => {
  if (facts.task_terminal || facts.task_missing || facts.task_archived) return NO_MATCH;
  return {
    matched: true,
    rule_id: 'escalate_upward',
    reason_code: 'no_structured_result',
    summary: `Task is in '${facts.phase ?? 'unknown'}' state without converging. No rule matched.`,
    action: 'raise_advisory',
    terminal: false,
    notify: true,
    prune_watch: false,
  };
};

// ── Rule registry ───────────────────────────────────────────────────────

/**
 * All active rules in evaluation order.
 * First match wins — order matters.
 */
export const RULES: Rule[] = [
  orphanWorkerRule,
  startingTimeoutRule,
  runningStaleOutputRule,
  noMeaningfulProgressRule,
  unresolvedChurnRule,
];

/**
 * Evaluate all convergence / advisory rules against facts.
 * Returns the first matching decision, or NO_MATCH if no rule matched.
 *
 * No-match means the task is healthy-active with no convergence evidence.
 * The caller should leave it running and continue watching.
 *
 * Do NOT add a blanket fallback here. Advisory rules (unresolvedChurnRule)
 * require explicit evidence before raising the manager signal. Healthy tasks
 * with no matching rule must remain no-match so the caller leaves them alone.
 */
export function evaluateRules(facts: TaskFacts): RuleDecision {
  for (const rule of RULES) {
    const decision = rule(facts);
    if (decision.matched) return decision;
  }
  return NO_MATCH;
}
