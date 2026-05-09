import type { Task, ReasonCode } from './types.js';
import { getTask, getWorker } from './store.js';
import { deriveFacts, evaluateRules } from './rules.js';
import { applyDecision } from './applier.js';
import type { Watchdog } from './watchdog.js';
import type { RuleDecision } from './rules.js';

// ── Result ──────────────────────────────────────────────────────────────

export interface ReconcileResult {
  task_id: string;
  action: string;
  rule_id: string | null;
  reason_code?: ReasonCode;
  summary: string;
  matched: boolean;
}

// ── Orchestrator ────────────────────────────────────────────────────────

/**
 * Evaluate a single task through the facts → rules → applier pipeline.
 * Returns the decision and whether an action was taken.
 */
export async function reconcileTask(
  taskId: string,
  watchdog?: Watchdog,
): Promise<ReconcileResult> {
  const task = await getTask(taskId);
  if (!task) {
    return {
      task_id: taskId,
      action: 'task_missing',
      rule_id: null,
      reason_code: undefined,
      summary: 'Task record not found in store.',
      matched: false,
    };
  }

  // Derive facts
  const workerExists = task.worker_id ? !!(await getWorker(task.worker_id).catch(() => null)) : false;
  const facts = deriveFacts(task, workerExists);

  // Evaluate rules
  const decision = evaluateRules(facts);

  if (!decision.matched) {
    return {
      task_id: taskId,
      action: 'no_rule_matched',
      rule_id: null,
      reason_code: undefined,
      summary: 'No rule matched. Task remains in current state.',
      matched: false,
    };
  }

  // Apply the decision (idempotent)
  await applyDecision(taskId, decision, watchdog);

  return {
    task_id: taskId,
    action: decision.action ?? 'unknown',
    rule_id: decision.rule_id,
    reason_code: decision.reason_code ?? undefined,
    summary: decision.summary,
    matched: true,
  };
}

/**
 * Reconcile multiple tasks, returning results for all.
 */
export async function reconcileSessionTasks(
  tasks: Task[],
  watchdog?: Watchdog,
): Promise<ReconcileResult[]> {
  const results: ReconcileResult[] = [];
  for (const task of tasks) {
    const result = await reconcileTask(task.task_id, watchdog);
    results.push(result);
  }
  return results;
}
