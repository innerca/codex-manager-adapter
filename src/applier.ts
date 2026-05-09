import type { TaskResult, ReasonCode } from './types.js';
import {
  getTask, updateTask, getWorker, updateWorker,
  saveResult, appendEvent, ensureNotificationForTask,
  updateTaskRuntime,
  appendControlPlaneLogForTask,
} from './store.js';
import { isTerminal } from './task-builder.js';
import type { RuleDecision, RuleAction } from './rules.js';
import { Watchdog } from './watchdog.js';

// ── Applier ─────────────────────────────────────────────────────────────

/**
 * Translate a RuleDecision into side effects.
 *
 * Three action types:
 * - converge_stall / converge_no_progress → terminal, kills task+worker
 * - raise_advisory → non-terminal, saves result + event + notification but
 *   does NOT kill task or worker, does NOT prune watch
 * - escalate_upward → no-op (deprecated path)
 */
export async function applyDecision(
  taskId: string,
  decision: RuleDecision,
  watchdog?: Watchdog,
): Promise<void> {
  if (!decision.matched) return;
  if (decision.action === 'escalate_upward') return;

  const task = await getTask(taskId);
  if (!task) return;
  if (isTerminal(task.status)) return; // Idempotent

  const now = new Date().toISOString();

  // ── Non-terminal advisory path ──────────────────────────────────────
  if (decision.action === 'raise_advisory') {
    if (task.status === 'advisory_needed') return; // Idempotent — already raised

    await updateTask(taskId, { status: 'advisory_needed', updated_at: now });

    // Save advisory result (non-terminal — no convergence, no worker kill)
    const advisoryResult: TaskResult = {
      task_id: taskId,
      status: 'advisory_needed',
      summary: decision.summary,
      artifacts: [],
      metadata: {
        runner_id: 'rules-engine',
        model: 'unknown',
        started_at: task.created_at,
        completed_at: now,
      },
      reason_code: decision.reason_code ?? undefined,
    };
    await saveResult(taskId, advisoryResult);

    await appendEvent(taskId, 'advisory_raised', {
      reason: decision.summary,
      reason_code: decision.reason_code,
      rule_id: decision.rule_id,
    });
    await appendControlPlaneLogForTask(taskId, {
      source: 'rules_engine',
      kind: 'task_advisory',
      status: 'advisory_needed',
      summary: decision.summary,
      requires_manager_action: true,
      details: {
        rule_id: decision.rule_id,
        reason_code: decision.reason_code,
      },
    });
    if (decision.notify) {
      await ensureNotificationForTask(taskId, 'task_advisory');
    }
    return;
  }

  // ── Terminal convergence path ───────────────────────────────────────
  const targetStatus = actionToStatus(decision.action);
  const eventType = actionToEventType(decision.action);
  const notifKind = actionToNotificationKind(decision.action);

  // 1. Converge task state
  await updateTask(taskId, { status: targetStatus, updated_at: now });
  await updateTaskRuntime(taskId, { phase: 'done', finished_at: now });

  // 2. Converge worker state only for concrete failure outcomes.
  // Heuristic task outcomes such as suspected_stall / no_progress must not
  // claim the worker process has definitively failed while it may still exit later.
  if (task.worker_id && targetStatus === 'failed') {
    const worker = await getWorker(task.worker_id);
    if (worker && !isTerminal(worker.status)) {
      await updateWorker(task.worker_id, { status: 'failed', updated_at: now });
    }
  }

  // 3. Save structured result
  const result: TaskResult = {
    task_id: taskId,
    status: targetStatus,
    summary: decision.summary,
    artifacts: [],
    metadata: {
      runner_id: 'rules-engine',
      model: 'unknown',
      started_at: task.created_at,
      completed_at: now,
    },
    reason_code: decision.reason_code ?? undefined,
  };
  await saveResult(taskId, result);

  // 4. Append event
  await appendEvent(taskId, eventType, {
    reason: decision.summary,
    reason_code: decision.reason_code,
    rule_id: decision.rule_id,
  });
  await appendControlPlaneLogForTask(taskId, {
    source: 'rules_engine',
    kind: notifKind === 'task_stalled'
      ? 'task_stalled'
      : notifKind === 'task_no_progress'
      ? 'task_no_progress'
      : 'task_failed',
    status: targetStatus,
    summary: decision.summary,
    requires_manager_action: true,
    details: {
      rule_id: decision.rule_id,
      reason_code: decision.reason_code,
    },
  });

  // 5. Create notification (deduped by task_id + kind)
  if (decision.notify) {
    await ensureNotificationForTask(taskId, notifKind);
  }

  // 6. Prune watch if requested
  if (decision.prune_watch && watchdog) {
    watchdog.unregister(taskId);
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────

function actionToStatus(
  action: RuleAction | null,
): 'suspected_stall' | 'no_progress' | 'failed' {
  if (action === 'converge_no_progress') return 'no_progress';
  if (action === 'converge_stall') return 'suspected_stall';
  return 'failed';
}

function actionToEventType(
  action: RuleAction | null,
): 'stall_detected' | 'no_meaningful_progress' | 'task_failed' | 'result_saved' {
  if (action === 'converge_no_progress') return 'no_meaningful_progress';
  if (action === 'converge_stall') return 'stall_detected';
  return 'result_saved';
}

function actionToNotificationKind(
  action: RuleAction | null,
): 'task_stalled' | 'task_no_progress' | 'task_failed' {
  if (action === 'converge_no_progress') return 'task_no_progress';
  if (action === 'converge_stall') return 'task_stalled';
  return 'task_failed';
}
