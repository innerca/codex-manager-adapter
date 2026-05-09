import { spawn, type ChildProcess } from 'node:child_process';
import { appendFile, readFile } from 'node:fs/promises';
import type {
  Runner, RunnerCapabilities, Task, TaskResult,
  Worker, WorkerStatus,
  MemoryPack, NotificationKind,
  TaskStatus,
} from './types.js';
import { isTerminal } from './task-builder.js';
import type { Watchdog } from './watchdog.js';
import {
  saveWorker, getWorker, updateWorker,
  getWorkerOutputPath,
  getTask, updateTask, saveResult,
  appendEvent, updateTaskRuntime,
  ensureNotificationForTask,
  recordValidationAttempt, recordMeaningfulProgress,
  appendControlPlaneLogForTask,
} from './store.js';
import { normalizeWorkerOutput } from './normalizer.js';
import { ensureDir } from './utils.js';
import { dirname } from 'node:path';
import { createWorkerId } from './types.js';

// ── Config ──────────────────────────────────────────────────────────────────

export interface ClaudeRunnerConfig {
  command?: string;
  model?: string;
  /** Optional watchdog instance — if set, refresh() is called on real output. */
  watchdog?: Watchdog;
  /** How long to wait after SIGTERM before escalating to SIGKILL. */
  cancelGraceMs?: number;
  /** How long to wait after SIGKILL before treating cancellation as unconfirmed. */
  cancelKillWaitMs?: number;
}

const DEFAULT_CONFIG: Required<ClaudeRunnerConfig> = {
  command: 'claude',
  model: 'deepseek-v4-flash-231b',
  watchdog: undefined as unknown as Watchdog,
  cancelGraceMs: 2_000,
  cancelKillWaitMs: 2_000,
};

function resolveConfig(partial?: ClaudeRunnerConfig): Required<ClaudeRunnerConfig> {
  return {
    command: process.env.CODEX_WORKER_COMMAND || partial?.command || DEFAULT_CONFIG.command,
    model: process.env.CODEX_WORKER_MODEL || partial?.model || DEFAULT_CONFIG.model,
    watchdog: partial?.watchdog ?? DEFAULT_CONFIG.watchdog,
    cancelGraceMs: partial?.cancelGraceMs ?? DEFAULT_CONFIG.cancelGraceMs,
    cancelKillWaitMs: partial?.cancelKillWaitMs ?? DEFAULT_CONFIG.cancelKillWaitMs,
  };
}

// ── Prompt Builder ──────────────────────────────────────────────────────────

/**
 * Build a compact subordinate worker prompt from task instructions and
 * optional memory context. Includes sandbox boundaries and the structured
 * JSON result contract.
 */
export function buildWorkerPrompt(
  instructions: string,
  memoryPack?: MemoryPack,
  task?: Task,
): string {
  const sections: string[] = [];

  sections.push('# Codex Subordinate Worker Task\n');
  sections.push('You are a subordinate worker agent. Follow the instructions below precisely.');
  sections.push('');

  if (task) {
    sections.push(`## Task: ${task.title}`);
    if (task.description) sections.push(`\n${task.description}\n`);
    sections.push('');

    sections.push('## Sandbox Constraints');
    sections.push(`- Working directory: ${task.sandbox.cwd}`);
    sections.push(`- Allowed paths: ${task.sandbox.allowed_paths.join(', ') || '(inherit)'}`);
    sections.push(`- Forbidden paths: ${task.sandbox.forbidden_paths.join(', ') || '(none)'}`);
    sections.push(`- Allowed tools: ${task.sandbox.allowed_tools.join(', ')}`);
    sections.push(`- Sandbox profile: ${task.sandbox.sandbox_profile}`);
    sections.push('');
  }

  sections.push('## Instructions');
  sections.push(instructions);
  sections.push('');

  if (memoryPack && memoryPack.entries.length > 0) {
    sections.push('## Repo Context');
    sections.push(memoryPack.formatted);
    sections.push('');
  }

  sections.push('## Rules');
  sections.push('- Work within allowed paths and sandbox constraints.');
  sections.push('- Do not auto-commit, auto-merge, auto-push, or escalate privileges.');
  sections.push('- If blocked by policy, report it clearly. Do not fabricate results.');
  sections.push('');

  sections.push('## Output Format');
  sections.push('When finished, emit a JSON block on its own line:');
  sections.push('```json');
  sections.push('{');
  sections.push('  "status": "completed" | "failed" | "blocked_by_policy",');
  sections.push('  "summary": "brief description",');
  sections.push('  "files_changed": ["relative/path"],');
  sections.push('  "diffs": { "relative/path": "unified diff or change description" },');
  sections.push('  "logs": "execution output",');
  sections.push('  "test_results": "test output if applicable",');
  sections.push('  "blocked_reason": "why blocked (if applicable)"');
  sections.push('}');
  sections.push('```');

  return sections.join('\n');
}

// ── ClaudeRunner ────────────────────────────────────────────────────────────

export class ClaudeRunner implements Runner {
  readonly capabilities: RunnerCapabilities = {
    supports_artifacts: true,
    supports_cancel: true,
    supports_poll: true,
    max_concurrency: 1,
  };

  private config: Required<ClaudeRunnerConfig>;
  private active: Map<string, ChildProcess> = new Map();
  private cancelRequested: Set<string> = new Set();
  private cancelWaiters: Map<string, { promise: Promise<void>; resolve: () => void; reject: (err: Error) => void }> = new Map();
  private pendingOutputWrites: Map<string, Promise<void>> = new Map();

  constructor(config?: ClaudeRunnerConfig) {
    this.config = resolveConfig(config);
  }

  async start(task: Task): Promise<string> {
    const workerId = createWorkerId();
    const worker: Worker = {
      worker_id: workerId,
      owner_session_id: task.owner_session_id,
      task_id: task.task_id,
      status: 'idle',
      model: this.config.model,
      harness: 'claude-cli',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    await saveWorker(worker);
    return workerId;
  }

  async submit(workerId: string, instructions: string, memoryPack?: MemoryPack): Promise<void> {
    const worker = await getWorker(workerId);
    if (!worker) throw new Error(`Worker ${workerId} not found`);

    const task = worker.task_id ? await getTask(worker.task_id) : undefined;

    const outputPath = getWorkerOutputPath(workerId);
    await ensureDir(dirname(outputPath));

    const prompt = buildWorkerPrompt(instructions, memoryPack, task ?? undefined);

    const args: string[] = ['--model', this.config.model, '--print'];
    const proc = spawn(this.config.command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: task?.sandbox.cwd,
    });

    this.active.set(workerId, proc);

    // Register stream handlers BEFORE any async awaits so we don't miss early output
    const onChunk = (chunk: Buffer) => {
      const pending = this.pendingOutputWrites.get(workerId) || Promise.resolve();
      const next = pending
        .then(() => appendFile(outputPath, chunk))
        .catch(() => {});
      this.pendingOutputWrites.set(workerId, next);
    };
    proc.stdout.on('data', onChunk);
    proc.stderr.on('data', onChunk);

    if (worker.task_id) {
      await updateTaskRuntime(worker.task_id, { phase: 'starting', started_at: new Date().toISOString() });
      await appendEvent(worker.task_id, 'worker_started', { worker_id: workerId, model: this.config.model });
      await appendControlPlaneLogForTask(worker.task_id, {
        source: 'claude_runner',
        kind: 'worker_started',
        status: 'running',
        summary: `Claude worker started with model ${this.config.model}.`,
        requires_manager_action: false,
        worker_id: workerId,
        details: {
          harness: 'claude-cli',
          model: this.config.model,
        },
      });
    }
    await updateWorker(workerId, { status: 'running' });

    // Output-driven runtime tracking (no fabricating timer)
    let firstOutput = true;
    let lastActivityPersist = 0;
    const ACTIVITY_THROTTLE_MS = 2000;

    const onOutput = () => {
      if (!worker.task_id) return;
      const now = Date.now();

      // Refresh watchdog on any output (resets cooldown / idle count)
      if (this.config.watchdog) {
        this.config.watchdog.refresh(worker.task_id, new Date().toISOString());
      }

      if (firstOutput) {
        firstOutput = false;
        lastActivityPersist = now;
        updateTaskRuntime(worker.task_id, {
          phase: 'running',
          last_output_at: new Date().toISOString(),
        }).catch(() => {});
        appendEvent(worker.task_id, 'output_received', { worker_id: workerId }).catch(() => {});
      } else if (now - lastActivityPersist >= ACTIVITY_THROTTLE_MS) {
        lastActivityPersist = now;
        updateTaskRuntime(worker.task_id, {
          last_output_at: new Date().toISOString(),
        }).catch(() => {});
        appendEvent(worker.task_id, 'output_received', { worker_id: workerId }).catch(() => {});
      }
    };
    proc.stdout.on('data', onOutput);
    proc.stderr.on('data', onOutput);

    // Write prompt to stdin
    proc.stdin.write(prompt);
    proc.stdin.end();

    proc.on('exit', async (code) => {
      this.active.delete(workerId);

      if (this.cancelRequested.has(workerId)) {
        try {
          if (worker.task_id) {
            await this.finalizeCancellation(workerId, worker.task_id, code);
          } else {
            await updateWorker(workerId, { status: 'cancelled' });
          }
          this.resolveCancelWaiter(workerId);
        } catch (err) {
          this.rejectCancelWaiter(
            workerId,
            err instanceof Error ? err : new Error(String(err)),
          );
        } finally {
          this.cancelRequested.delete(workerId);
        }
        return;
      }

      // Terminal authority guard: if the manager (via cancel, reconcile, or other
      // convergence path) has already placed this task into a terminal or
      // decision-required state, the runner must not overwrite it.
      // Check both worker AND task status since cancel() sets task first.
      const [postExitWorker, currentTask] = await Promise.all([
        getWorker(workerId),
        worker.task_id ? getTask(worker.task_id) : Promise.resolve(null),
      ]);
      const workerTerminal = postExitWorker?.status && isTerminalWorker(postExitWorker.status);
      const taskTerminal = currentTask?.status && (isTerminal(currentTask.status) || isManagerControlledStatus(currentTask.status));
      if (workerTerminal || taskTerminal) {
        // Emit worker_exited so the event trail is complete even after convergence.
        if (worker.task_id) {
          await Promise.all([
            updateTaskRuntime(worker.task_id, { phase: 'done' }),
            appendEvent(worker.task_id, 'worker_exited', { worker_id: workerId, exit_code: code }),
          ]);
        }
        this.pendingOutputWrites.delete(workerId);
        return;
      }

      if (worker.task_id) {
        try {
          await this.flushWorkerOutput(workerId);
          const rawOutput = await readFile(outputPath, 'utf-8');
          const result = normalizeWorkerOutput(worker.task_id, rawOutput, {
            runner_id: 'claude-runner',
            model: this.config.model,
          });

          if (result.status === 'permission_request') {
            // Harness blocked on approval — worker is idle, task waits for manager
            await updateWorker(workerId, { status: 'idle' });
            await updateTask(worker.task_id, { status: 'permission_request' });
            await updateTaskRuntime(worker.task_id, { phase: 'done', finished_at: new Date().toISOString() });
            await appendEvent(worker.task_id, 'worker_exited', { worker_id: workerId, exit_code: code });
            await saveResultWithPermissionEvent(worker.task_id, result);
          } else {
            const finalStatus: WorkerStatus = code === 0 ? 'completed' : 'failed';
            await updateWorker(workerId, { status: finalStatus });
            const taskStatus = code === 0 ? 'completed' : 'failed';
            await updateTask(worker.task_id, { status: taskStatus });
            await updateTaskRuntime(worker.task_id, { phase: 'done', finished_at: new Date().toISOString() });
            await appendEvent(worker.task_id, 'worker_exited', { worker_id: workerId, exit_code: code });
            await saveResultAndEvent(worker.task_id, result);

            // Record validation/progress metadata from normalized result.
            // test_results → validation attempt; diffs → meaningful progress.
            await recordValidationMetadata(worker.task_id, result);
          }
        } catch {
          // Output file may not exist; result can be normalized later on read
          const finalStatus: WorkerStatus = code === 0 ? 'completed' : 'failed';
          await updateWorker(workerId, { status: finalStatus });
          const taskStatus = code === 0 ? 'completed' : 'failed';
          await updateTask(worker.task_id, { status: taskStatus });
          await updateTaskRuntime(worker.task_id, { phase: 'done', finished_at: new Date().toISOString() });
          await appendEvent(worker.task_id, 'worker_exited', { worker_id: workerId, exit_code: code });
        }
        this.pendingOutputWrites.delete(workerId);
      } else {
        const finalStatus: WorkerStatus = code === 0 ? 'completed' : 'failed';
        await updateWorker(workerId, { status: finalStatus });
        this.pendingOutputWrites.delete(workerId);
      }
    });

    proc.on('error', async (err) => {
      this.active.delete(workerId);

      const [postErrorWorker, currentTask] = await Promise.all([
        getWorker(workerId),
        worker.task_id ? getTask(worker.task_id) : Promise.resolve(null),
      ]);
      const errorWorkerTerminal = postErrorWorker?.status && isTerminalWorker(postErrorWorker.status);
      const errorTaskTerminal = currentTask?.status && (isTerminal(currentTask.status) || isManagerControlledStatus(currentTask.status));
      if (errorWorkerTerminal || errorTaskTerminal) return;

      await updateWorker(workerId, { status: 'failed' });

      if (worker.task_id) {
        await updateTask(worker.task_id, { status: 'failed' });
        await updateTaskRuntime(worker.task_id, { phase: 'done', finished_at: new Date().toISOString() });
        await appendEvent(worker.task_id, 'task_failed', { worker_id: workerId, error: err.message });

        const errorResult: TaskResult = {
          task_id: worker.task_id,
          status: 'failed',
          summary: 'Worker process launch or runtime error',
          artifacts: [],
          metadata: {
            runner_id: 'claude-runner',
            model: this.config.model,
            started_at: new Date().toISOString(),
            completed_at: new Date().toISOString(),
          },
          error: err.message,
        };
        await saveResult(worker.task_id, errorResult);
        await appendEvent(worker.task_id, 'result_saved', { status: 'failed' });
        await appendControlPlaneLogForTask(worker.task_id, {
          source: 'claude_runner',
          kind: 'task_failed',
          status: 'failed',
          summary: err.message,
          requires_manager_action: true,
          worker_id: workerId,
          details: {
            runner_id: 'claude-runner',
            model: this.config.model,
          },
        });
        ensureNotificationForTask(worker.task_id, 'task_failed').catch(() => {});
      }
      this.pendingOutputWrites.delete(workerId);
    });
  }

  async poll(workerId: string): Promise<WorkerStatus> {
    const worker = await getWorker(workerId);
    return worker?.status || 'failed';
  }

  async fetchArtifacts(workerId: string): Promise<string[]> {
    await this.flushWorkerOutput(workerId);
    const outputPath = getWorkerOutputPath(workerId);
    try {
      const content = await readFile(outputPath, 'utf-8');
      return [content];
    } catch {
      return [];
    }
  }

  async cancel(workerId: string): Promise<void> {
    const worker = await getWorker(workerId);
    if (!worker) throw new Error(`Worker ${workerId} not found`);

    if (this.cancelRequested.has(workerId)) {
      await this.getOrCreateCancelWaiter(workerId).promise;
      return;
    }

    const proc = this.active.get(workerId);
    const waiter = this.getOrCreateCancelWaiter(workerId);
    this.cancelRequested.add(workerId);

    if (!worker?.task_id) {
      if (!proc) {
        await updateWorker(workerId, { status: 'cancelled' });
        this.cancelRequested.delete(workerId);
        this.resolveCancelWaiter(workerId);
        return;
      }
      proc.kill('SIGTERM');
      const exited = await this.waitForProcessExit(proc, this.config.cancelGraceMs);
      if (!exited) {
        proc.kill('SIGKILL');
        const killed = await this.waitForProcessExit(proc, this.config.cancelKillWaitMs);
        if (!killed) {
          const err = new Error(`Worker ${workerId} did not exit after SIGTERM/SIGKILL; cancellation not confirmed.`);
          this.rejectCancelWaiter(workerId, err);
          throw err;
        }
      }
      await waiter.promise;
      return;
    }

    // Record cancellation request first, but do not claim terminal cancellation
    // until the subprocess exit is actually observed.
    await Promise.all([
      updateTaskRuntime(worker.task_id, { phase: 'shutting_down' }),
      appendEvent(worker.task_id, 'worker_cancel_requested', { worker_id: workerId }),
    ]);

    // No live subprocess to kill; converge cancellation immediately.
    if (!proc) {
      await this.finalizeCancellation(workerId, worker.task_id, null);
      this.cancelRequested.delete(workerId);
      this.resolveCancelWaiter(workerId);
      return;
    }

    proc.kill('SIGTERM');
    let exited = await this.waitForProcessExit(proc, this.config.cancelGraceMs);

    if (!exited) {
      await appendEvent(worker.task_id, 'worker_cancel_requested', {
        worker_id: workerId,
        signal: 'SIGKILL',
        escalation: true,
      });
      proc.kill('SIGKILL');
      exited = await this.waitForProcessExit(proc, this.config.cancelKillWaitMs);
    }

    if (!exited) {
      const message = `Worker ${workerId} did not exit after SIGTERM/SIGKILL; cancellation not confirmed.`;
      await this.raiseCancellationAdvisory(worker.task_id, workerId, message);
      const err = new Error(message);
      this.rejectCancelWaiter(workerId, err);
      throw err;
    }

    await waiter.promise;
  }

  private getOrCreateCancelWaiter(workerId: string): { promise: Promise<void>; resolve: () => void; reject: (err: Error) => void } {
    const existing = this.cancelWaiters.get(workerId);
    if (existing) return existing;

    let resolve!: () => void;
    let reject!: (err: Error) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const waiter = { promise, resolve, reject };
    this.cancelWaiters.set(workerId, waiter);
    return waiter;
  }

  private resolveCancelWaiter(workerId: string): void {
    const waiter = this.cancelWaiters.get(workerId);
    if (!waiter) return;
    this.cancelWaiters.delete(workerId);
    waiter.resolve();
  }

  private rejectCancelWaiter(workerId: string, err: Error): void {
    const waiter = this.cancelWaiters.get(workerId);
    if (!waiter) return;
    this.cancelWaiters.delete(workerId);
    waiter.reject(err);
  }

  private async waitForProcessExit(proc: ChildProcess, timeoutMs: number): Promise<boolean> {
    if (proc.exitCode !== null || proc.signalCode !== null) return true;

    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        proc.off('exit', onExit);
        proc.off('close', onExit);
        resolve(proc.exitCode !== null || proc.signalCode !== null);
      };
      const onExit = () => finish();
      const timer = setTimeout(() => finish(), timeoutMs);
      proc.once('exit', onExit);
      proc.once('close', onExit);
    });
  }

  private async finalizeCancellation(workerId: string, taskId: string, code: number | null): Promise<void> {
    const currentTask = await getTask(taskId);
    if (!currentTask) return;

    const partialOutput = await this.fetchArtifacts(workerId);
    const now = new Date().toISOString();
    const artifacts = partialOutput.length > 0
      ? [{ path: 'worker-output.txt' as const, content: partialOutput[0], type: 'log' as const }]
      : [];

    await updateWorker(workerId, { status: 'cancelled' });
    await updateTask(taskId, { status: 'cancelled' });
    await updateTaskRuntime(taskId, { phase: 'done', finished_at: now });
    await saveResult(taskId, {
      task_id: taskId,
      status: 'cancelled',
      summary: partialOutput.length > 0
        ? 'Worker was cancelled by manager. Partial output preserved.'
        : 'Worker was cancelled before producing output.',
      artifacts,
      metadata: {
        runner_id: 'claude-runner',
        model: this.config.model,
        started_at: currentTask.runtime?.started_at || currentTask.created_at,
        completed_at: now,
      },
    });
    await appendEvent(taskId, 'task_cancelled', {
      worker_id: workerId,
      exit_code: code,
    });
    await appendEvent(taskId, 'worker_exited', { worker_id: workerId, exit_code: code });
    await appendControlPlaneLogForTask(taskId, {
      source: 'claude_runner',
      kind: 'task_cancelled',
      status: 'cancelled',
      summary: partialOutput.length > 0
        ? 'Worker was cancelled by manager. Partial output preserved.'
        : 'Worker was cancelled before producing output.',
      requires_manager_action: false,
      worker_id: workerId,
      details: {
        partial_output_preserved: partialOutput.length > 0,
        exit_code: code,
      },
    });
    ensureNotificationForTask(taskId, 'task_cancelled').catch(() => {});
    this.pendingOutputWrites.delete(workerId);
  }

  private async raiseCancellationAdvisory(taskId: string, workerId: string, summary: string): Promise<void> {
    const task = await getTask(taskId);
    if (!task) return;
    const now = new Date().toISOString();

    await updateTask(taskId, { status: 'advisory_needed' });
    await updateTaskRuntime(taskId, { phase: 'shutting_down' });
    await saveResult(taskId, {
      task_id: taskId,
      status: 'advisory_needed',
      summary,
      artifacts: [],
      metadata: {
        runner_id: 'claude-runner',
        model: this.config.model,
        started_at: task.runtime?.started_at || task.created_at,
        completed_at: now,
      },
    });
    await appendEvent(taskId, 'advisory_raised', {
      worker_id: workerId,
      reason: summary,
      reason_code: 'cancellation_unconfirmed',
    });
    await appendControlPlaneLogForTask(taskId, {
      source: 'claude_runner',
      kind: 'task_advisory',
      status: 'advisory_needed',
      summary,
      requires_manager_action: true,
      worker_id: workerId,
      details: {
        cancel_signal_sequence: ['SIGTERM', 'SIGKILL'],
      },
    });
    ensureNotificationForTask(taskId, 'task_advisory').catch(() => {});
  }

  private async flushWorkerOutput(workerId: string): Promise<void> {
    const pending = this.pendingOutputWrites.get(workerId);
    if (!pending) return;
    await pending.catch(() => {});
  }
}

/**
 * Worker-side terminal states (runner uses these to decide whether to overwrite).
 */
function isTerminalWorker(status: string): boolean {
  return ['completed', 'failed', 'cancelled'].includes(status);
}

/**
 * Manager-authored terminal/decision states that the runner must never overwrite.
 */
function isManagerControlledStatus(status: string): boolean {
  return ['cancelled', 'suspected_stall', 'no_progress', 'blocked_by_policy', 'permission_request'].includes(status);
}

/**
 * Record validation/progress metadata from a normalized worker result.
 * test_results → validation attempt; diffs → meaningful progress.
 */
async function recordValidationMetadata(taskId: string, result: TaskResult): Promise<void> {
  const hasTestResults = result.artifacts.some((a) => a.type === 'file' && a.path === 'test-results.txt');
  const hasDiffs = result.artifacts.some((a) => a.type === 'diff');
  const outcome = result.status === 'completed' ? 'passed' as const : 'failed' as const;

  if (hasTestResults) {
    await recordValidationAttempt(taskId, 'test', outcome, hasDiffs);
  }

  if (hasDiffs) {
    await recordMeaningfulProgress(taskId);
  }
}

async function saveResultAndEvent(taskId: string, result: TaskResult): Promise<void> {
  await saveResult(taskId, result);
  await appendEvent(taskId, 'result_saved', { status: result.status });
  const terminalEvent: NotificationKind = result.status === 'completed' ? 'task_completed'
    : result.status === 'failed' ? 'task_failed'
    : result.status === 'cancelled' ? 'task_cancelled'
    : 'task_completed'; // blocked_by_policy stays queryable through result/logs
  await appendEvent(taskId, terminalEvent, { status: result.status });
  await appendControlPlaneLogForTask(taskId, {
    source: 'claude_runner',
    kind: result.status === 'completed'
      ? 'task_completed'
      : result.status === 'failed'
      ? 'task_failed'
      : result.status === 'cancelled'
      ? 'task_cancelled'
      : 'task_blocked',
    status: result.status,
    summary: result.status === 'blocked_by_policy'
      ? (result.blocked_reason || result.summary || 'Worker reported a policy block.')
      : result.summary,
    requires_manager_action: result.status !== 'completed',
    details: {
      runner_id: result.metadata.runner_id,
      model: result.metadata.model,
    },
  });
  if (result.status === 'completed' || result.status === 'failed' || result.status === 'cancelled') {
    ensureNotificationForTask(taskId, terminalEvent).catch(() => {});
  }
}

async function saveResultWithPermissionEvent(taskId: string, result: TaskResult): Promise<void> {
  await saveResult(taskId, result);
  await appendEvent(taskId, 'result_saved', { status: result.status });
  await appendEvent(taskId, 'permission_requested', {
    status: result.status,
    requested_permissions: result.permission_request?.requested_permissions,
    reason: result.permission_request?.reason,
  });
  await appendControlPlaneLogForTask(taskId, {
    source: 'claude_runner',
    kind: 'permission_requested',
    status: result.status,
    summary: result.permission_request?.reason || result.summary,
    requires_manager_action: true,
    details: {
      requested_permissions: result.permission_request?.requested_permissions,
      next_step: result.permission_request?.next_step,
      options: result.permission_request?.options,
    },
  });
  ensureNotificationForTask(taskId, 'permission_requested').catch(() => {});
}
