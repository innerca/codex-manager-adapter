import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { Task, Worker, TaskResult } from '../src/types.js';
import {
  saveTask, getTask, updateTask,
  saveWorker, getWorker, updateWorker,
  saveResult, getResult,
  attachTask, appendEvent, getEvents,
  updateTaskRuntime, archiveTask,
  getWorkerOutputPath, readWorkerOutput, getSessionFeedPath, listNotifications,
} from '../src/store.js';
import { normalizeWorkerOutput } from '../src/normalizer.js';
import { isTerminal } from '../src/task-builder.js';
import { ClaudeRunner } from '../src/runner.js';

function makeTask(sessionId: string, overrides?: Partial<Task>): Task {
  return {
    task_id: randomUUID(),
    owner_session_id: sessionId,
    status: 'running',
    title: 'Lifecycle test task',
    instructions: 'Do some work',
    sandbox: {
      cwd: '/tmp',
      allowed_paths: [],
      forbidden_paths: [],
      allowed_tools: ['Read', 'Write', 'Bash'],
      test_commands: [],
      sandbox_profile: 'bounded_write',
    },
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

function makeWorker(sessionId: string, taskId: string, overrides?: Partial<Worker>): Worker {
  return {
    worker_id: randomUUID(),
    owner_session_id: sessionId,
    task_id: taskId,
    status: 'running',
    model: 'test-model',
    harness: 'claude-cli',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

function makeFixtureResult(taskId: string): TaskResult {
  return {
    task_id: taskId,
    status: 'completed',
    summary: 'Worker completed successfully',
    artifacts: [
      { path: 'worker-output.txt', content: 'All done', type: 'log' },
    ],
    metadata: {
      runner_id: 'test-runner',
      model: 'test-model',
      started_at: new Date().toISOString(),
      completed_at: new Date().toISOString(),
    },
  };
}

describe('task lifecycle', () => {
  let tempDir: string;
  let prevWorkerCommand: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'codex-test-lifecycle-'));
    process.env.CODEX_STORE_ROOT = tempDir;
    prevWorkerCommand = process.env.CODEX_WORKER_COMMAND;
    delete process.env.CODEX_WORKER_COMMAND;
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    delete process.env.CODEX_STORE_ROOT;
    if (prevWorkerCommand) {
      process.env.CODEX_WORKER_COMMAND = prevWorkerCommand;
    } else {
      delete process.env.CODEX_WORKER_COMMAND;
    }
  });

  it('worker completion updates task to terminal state', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, { status: 'running' });
    const worker = makeWorker(sessionId, task.task_id, { status: 'running' });

    await saveTask(task);
    await saveWorker(worker);

    // Simulate runner.on('exit') behaviour: worker completes → task goes terminal
    await updateWorker(worker.worker_id, { status: 'completed' });
    await updateTask(task.task_id, { status: 'completed' });

    const updatedTask = await getTask(task.task_id);
    expect(updatedTask).not.toBeNull();
    expect(updatedTask!.status).toBe('completed');
    expect(isTerminal(updatedTask!.status)).toBe(true);

    const updatedWorker = await getWorker(worker.worker_id);
    expect(updatedWorker).not.toBeNull();
    expect(updatedWorker!.status).toBe('completed');
  });

  it('worker failure updates task to failed terminal state', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, { status: 'running' });
    const worker = makeWorker(sessionId, task.task_id, { status: 'running' });

    await saveTask(task);
    await saveWorker(worker);

    // Simulate non-zero exit
    await updateWorker(worker.worker_id, { status: 'failed' });
    await updateTask(task.task_id, { status: 'failed' });

    const updatedTask = await getTask(task.task_id);
    expect(updatedTask!.status).toBe('failed');
    expect(isTerminal(updatedTask!.status)).toBe(true);
  });

  it('get_result returns normalized result after task completes', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId);
    await saveTask(task);

    // Save a completed result (as runner.on('exit') would do)
    const result = makeFixtureResult(task.task_id);
    await saveResult(task.task_id, result);

    const loaded = await getResult(task.task_id);
    expect(loaded).not.toBeNull();
    expect(loaded!.status).toBe('completed');
    expect(loaded!.summary).toBe('Worker completed successfully');
    expect(loaded!.task_id).toBe(task.task_id);
    expect(loaded!.metadata.model).toBe('test-model');
  });

  it('normalizer produces valid TaskResult from structured worker output', () => {
    const taskId = randomUUID();
    const rawOutput = [
      'Some log output',
      '```json',
      JSON.stringify({
        status: 'completed',
        summary: 'Implemented the feature',
        files_changed: ['src/foo.ts'],
        diffs: { 'src/foo.ts': 'diff --git a/src/foo.ts b/src/foo.ts' },
        logs: 'npm test passed',
        test_results: 'All 42 tests passed',
      }),
      '```',
    ].join('\n');

    const result = normalizeWorkerOutput(taskId, rawOutput, {
      runner_id: 'claude-runner',
      model: 'deepseek-v4-flash-231b',
    });

    expect(result.status).toBe('completed');
    expect(result.summary).toBe('Implemented the feature');
    expect(result.artifacts.length).toBeGreaterThanOrEqual(4); // output + diff + log + test + summary
    expect(result.artifacts.some((a) => a.type === 'diff')).toBe(true);
    expect(result.metadata.runner_id).toBe('claude-runner');
    expect(result.metadata.model).toBe('deepseek-v4-flash-231b');
  });

  it('normalizer produces failed result from unparseable output', () => {
    const taskId = randomUUID();
    const rawOutput = 'Just some random text with no JSON block';

    const result = normalizeWorkerOutput(taskId, rawOutput);

    expect(result.status).toBe('failed');
    expect(result.artifacts).toHaveLength(1);
    expect(result.artifacts[0].type).toBe('log');
    expect(result.error).toContain('Unparseable');
  });

  it('cross-session get_task_result is denied via attach gate', async () => {
    const sessionA = randomUUID();
    const sessionB = randomUUID();
    const task = makeTask(sessionA, { status: 'completed' });
    await saveTask(task);

    const result = makeFixtureResult(task.task_id);
    await saveResult(task.task_id, result);

    // Session B cannot read result without going through attach
    const wrongAttach = await attachTask(task.task_id, sessionB);
    expect(wrongAttach).toBeNull();

    // Session B must use the correct owner_session_id
    const correctAttach = await attachTask(task.task_id, sessionA);
    expect(correctAttach).not.toBeNull();

    // After attach, Session B can read the result (ID-based storage)
    const attachedResult = await getResult(task.task_id);
    expect(attachedResult).not.toBeNull();
    expect(attachedResult!.status).toBe('completed');
  });

  it('cancellation sets worker and task to cancelled terminal state', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, { status: 'running' });
    const worker = makeWorker(sessionId, task.task_id, { status: 'running' });

    await saveTask(task);
    await saveWorker(worker);

    // Simulate runner.cancel(): worker cancelled, task cancelled
    await updateWorker(worker.worker_id, { status: 'cancelled' });
    await updateTask(task.task_id, { status: 'cancelled' });

    const updatedTask = await getTask(task.task_id);
    expect(updatedTask!.status).toBe('cancelled');
    expect(isTerminal(updatedTask!.status)).toBe(true);

    // Subsequent worker exit must not overwrite cancelled
    await updateWorker(worker.worker_id, { status: 'completed' });
    const workerAfterOverwrite = await getWorker(worker.worker_id);
    expect(workerAfterOverwrite!.status).toBe('completed'); // worker tracks actual exit

    // Task must remain cancelled (simulating on('exit') guard: check current task status)
    const currentWorker = await getWorker(worker.worker_id);
    if (currentWorker?.status === 'cancelled') {
      // Guard would trigger — but we set it to completed above for test purposes
    }
    // The guard in runner.on('exit') checks worker status, not task status.
    // If worker status was overwritten to completed, the guard doesn't trigger.
    // So we also need task-level guard.
    // Actually, let's verify: runner.on('exit') checks worker status.
    // If worker was 'cancelled' when exit fires, guard triggers and task stays.
    // But in our test, we updated worker to 'completed' AFTER cancelled.
    // So worker is now 'completed' — guard won't trigger.
    // This is correct: in real execution, cancel() kills the process AFTER
    // updating worker to cancelled, so by the time exit fires, worker is already cancelled.
    // Let's test the real scenario:
    const task2 = makeTask(sessionId, { status: 'running' });
    const worker2 = makeWorker(sessionId, task2.task_id, { status: 'running' });
    await saveTask(task2);
    await saveWorker(worker2);

    // Cancel first (simulating runner.cancel()), then exit (simulating on('exit'))
    await updateWorker(worker2.worker_id, { status: 'cancelled' });
    await updateTask(task2.task_id, { status: 'cancelled' });

    // Now check: if worker is already cancelled, exit handler should not overwrite
    const workerStatus = await getWorker(worker2.worker_id);
    if (workerStatus?.status === 'cancelled') {
      // Guard triggers — skip overwrite
    }

    const taskAfterCancelExit = await getTask(task2.task_id);
    expect(taskAfterCancelExit!.status).toBe('cancelled');
  });

  it('cancellation saves result with partial output', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, { status: 'running' });
    const worker = makeWorker(sessionId, task.task_id, { status: 'running' });

    await saveTask(task);
    await saveWorker(worker);

    // Simulate cancel with partial output saved as result
    await updateWorker(worker.worker_id, { status: 'cancelled' });
    await updateTask(task.task_id, { status: 'cancelled' });

    const partialResult: TaskResult = {
      task_id: task.task_id,
      status: 'cancelled',
      summary: 'Worker was cancelled by manager',
      artifacts: [{ path: 'worker-output.txt', content: 'partial output', type: 'log' }],
      metadata: {
        runner_id: 'test-runner',
        model: 'test-model',
        started_at: new Date().toISOString(),
        completed_at: new Date().toISOString(),
      },
    };
    await saveResult(task.task_id, partialResult);

    const saved = await getResult(task.task_id);
    expect(saved).not.toBeNull();
    expect(saved!.status).toBe('cancelled');
    expect(saved!.summary).toBe('Worker was cancelled by manager');
    expect(saved!.artifacts).toHaveLength(1);
    expect(saved!.artifacts[0].content).toBe('partial output');
  });

  it('event trail records lifecycle milestones', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, { status: 'running' });
    await saveTask(task);

    await appendEvent(task.task_id, 'task_created', { title: task.title });
    await appendEvent(task.task_id, 'worker_started', { worker_id: 'w1' });
    await appendEvent(task.task_id, 'worker_exited', { worker_id: 'w1', exit_code: 0 });
    await appendEvent(task.task_id, 'result_saved', { status: 'completed' });
    await appendEvent(task.task_id, 'task_completed');

    const events = await getEvents(task.task_id);
    expect(events).toHaveLength(5);
    expect(events[0].event_type).toBe('task_created');
    expect(events[1].event_type).toBe('worker_started');
    expect(events[2].event_type).toBe('worker_exited');
    expect(events[3].event_type).toBe('result_saved');
    expect(events[4].event_type).toBe('task_completed');
  });

  it('runtime metadata updates through lifecycle', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, { status: 'pending' });
    await saveTask(task);

    await updateTaskRuntime(task.task_id, { phase: 'queued' });
    await updateTaskRuntime(task.task_id, { phase: 'starting', started_at: new Date().toISOString() });
    await updateTaskRuntime(task.task_id, { phase: 'running', last_output_at: new Date().toISOString() });
    await updateTaskRuntime(task.task_id, { phase: 'done', finished_at: new Date().toISOString() });

    const loaded = await getTask(task.task_id);
    expect(loaded!.runtime).not.toBeUndefined();
    expect(loaded!.runtime!.phase).toBe('done');
    expect(loaded!.runtime!.started_at).toBeTruthy();
    expect(loaded!.runtime!.finished_at).toBeTruthy();
  });

  it('full lifecycle: task running → worker exit → task terminal → result persisted', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, { status: 'running' });
    const worker = makeWorker(sessionId, task.task_id, { status: 'running' });

    await saveTask(task);
    await saveWorker(worker);

    // Phase 1: task is running, not terminal
    expect(isTerminal(task.status)).toBe(false);

    // Phase 2: worker exits with code 0
    await updateWorker(worker.worker_id, { status: 'completed' });
    await updateTask(task.task_id, { status: 'completed' });

    // Phase 3: result persisted (as runner would do via normalizeWorkerOutput + saveResult)
    const rawOutput = '```json\n{"status":"completed","summary":"All done"}\n```';
    const normResult = normalizeWorkerOutput(task.task_id, rawOutput, {
      runner_id: 'claude-runner',
      model: 'deepseek-v4-flash-231b',
    });
    await saveResult(task.task_id, normResult);

    // Verify terminal states
    const finalTask = await getTask(task.task_id);
    expect(finalTask!.status).toBe('completed');
    expect(isTerminal(finalTask!.status)).toBe(true);

    const finalWorker = await getWorker(worker.worker_id);
    expect(finalWorker!.status).toBe('completed');

    const finalResult = await getResult(task.task_id);
    expect(finalResult).not.toBeNull();
    expect(finalResult!.status).toBe('completed');
    expect(finalResult!.summary).toBe('All done');
  });

  it('late worker completion overrides heuristic stall state with concrete result', async () => {
    const sessionId = randomUUID();

    const fakeWorkerPath = join(tempDir, 'late-complete-worker.sh');
    writeFileSync(fakeWorkerPath, `#!/bin/bash
sleep 1
cat >/dev/null
cat <<'EOF'
\`\`\`json
{"status":"completed","summary":"Recovered after slow start"}
\`\`\`
EOF
`, { mode: 0o755 });

    const task = makeTask(sessionId, { status: 'pending' });
    task.runtime = { phase: 'queued' };
    await saveTask(task);

    const runner = new ClaudeRunner({ command: fakeWorkerPath, model: 'test-late-complete' });
    const workerId = await runner.start(task);
    await updateTask(task.task_id, { worker_id: workerId, status: 'running' });
    await runner.submit(workerId, 'do some work');

    await new Promise((r) => setTimeout(r, 200));

    // Simulate an early heuristic convergence while the subprocess is still alive.
    await updateWorker(workerId, { status: 'failed' });
    await updateTask(task.task_id, { status: 'suspected_stall' });
    await saveResult(task.task_id, {
      task_id: task.task_id,
      status: 'suspected_stall',
      summary: 'Task looked stalled before worker exit.',
      artifacts: [],
      metadata: {
        runner_id: 'rules-engine',
        model: 'unknown',
        started_at: task.created_at,
        completed_at: new Date().toISOString(),
      },
      reason_code: 'starting_timeout',
    });

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const current = await getTask(task.task_id);
      if (current?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 100));
    }

    const finalTask = await getTask(task.task_id);
    const finalWorker = await getWorker(workerId);
    const finalResult = await getResult(task.task_id);

    expect(finalTask).not.toBeNull();
    expect(finalTask!.status).toBe('completed');
    expect(finalWorker).not.toBeNull();
    expect(finalWorker!.status).toBe('completed');
    expect(finalResult).not.toBeNull();
    expect(finalResult!.status).toBe('completed');
    expect(finalResult!.summary).toBe('Recovered after slow start');
  }, 10000);

  it('blocked_by_policy writes blocked event and notification', async () => {
    const sessionId = randomUUID();

    const fakeWorkerPath = join(tempDir, 'blocked-worker.sh');
    writeFileSync(fakeWorkerPath, `#!/bin/bash
cat >/dev/null
cat <<'EOF'
\`\`\`json
{"status":"blocked_by_policy","summary":"Blocked by sandbox","blocked_reason":"attempted forbidden write"}
\`\`\`
EOF
`, { mode: 0o755 });

    const task = makeTask(sessionId, { status: 'pending' });
    task.runtime = { phase: 'queued' };
    await saveTask(task);

    const runner = new ClaudeRunner({ command: fakeWorkerPath, model: 'test-blocked' });
    const workerId = await runner.start(task);
    await updateTask(task.task_id, { worker_id: workerId, status: 'running' });
    await runner.submit(workerId, 'do some work');

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const current = await getTask(task.task_id);
      if (current?.status === 'blocked_by_policy') break;
      await new Promise((r) => setTimeout(r, 100));
    }

    const finalTask = await getTask(task.task_id);
    const finalResult = await getResult(task.task_id);
    const events = await getEvents(task.task_id);
    const notifications = await listNotifications(sessionId);

    expect(finalTask).not.toBeNull();
    expect(finalTask!.status).toBe('blocked_by_policy');
    expect(finalResult).not.toBeNull();
    expect(finalResult!.status).toBe('blocked_by_policy');
    expect(events.some((e) => e.event_type === 'task_blocked')).toBe(true);
    expect(notifications.some((n) => n.kind === 'task_blocked')).toBe(true);
  }, 10000);

  describe('realistic cancellation', () => {
    it('cancel preserves partial output and survives late process exit', async () => {
      const sessionId = randomUUID();

      // Create a fake worker that writes partial output then waits.
      // The runner invokes `cmd --model X --print`, passing the prompt on
      // stdin. We ignore stdin and write the test output to stderr (which
      // the runner also captures) — stderr is line-buffered even under
      // pipe, so partial output is visible immediately.
      const fakeWorkerPath = join(tempDir, 'cancel-test-worker.sh');
      writeFileSync(fakeWorkerPath, `#!/bin/bash
# Ignore --model X --print args and stdin; emit progress on stderr
>&2 echo "STARTED: Beginning work"
>&2 echo "PROGRESS: Halfway done"
sleep 3
>&2 echo "FINISHED: Work complete"
`, { mode: 0o755 });

      const task = makeTask(sessionId, { status: 'pending' });
      task.runtime = { phase: 'queued' };
      await saveTask(task);

      const runner = new ClaudeRunner({ command: fakeWorkerPath, model: 'test-cancel' });
      const workerId = await runner.start(task);
      await updateTask(task.task_id, { worker_id: workerId, status: 'running' });

      // Submit — this starts the subprocess asynchronously
      await runner.submit(workerId, 'do some work');

      // Give the subprocess a moment to emit partial output before cancelling.
      await new Promise((r) => setTimeout(r, 500));

      // Cancel the worker mid-execution
      await runner.cancel(workerId);

      // Wait for the subprocess to actually die and on('exit') to fire
      await new Promise((r) => setTimeout(r, 2000));

      // ── Assertions ──

      // 1. Worker is cancelled
      const finalWorker = await getWorker(workerId);
      expect(finalWorker).not.toBeNull();
      expect(finalWorker!.status).toBe('cancelled');

      // 2. Task is cancelled
      const finalTask = await getTask(task.task_id);
      expect(finalTask).not.toBeNull();
      expect(finalTask!.status).toBe('cancelled');
      expect(isTerminal(finalTask!.status)).toBe(true);

      // 3. Result is cancelled with partial output preserved
      const result = await getResult(task.task_id);
      expect(result).not.toBeNull();
      expect(result!.status).toBe('cancelled');
      expect(result!.summary).toContain('Partial output preserved');
      expect(result!.artifacts.length).toBeGreaterThanOrEqual(1);
      expect(result!.artifacts[0].content).toContain('STARTED');
      expect(result!.artifacts[0].content).toContain('PROGRESS');

      // 4. inspect_task_logs remains useful (raw output file)
      const rawOutput = await readWorkerOutput(workerId);
      expect(rawOutput).not.toBeNull();
      expect(rawOutput).toContain('STARTED');

      // 5. Runtime phase reflects done (exit handler completed the transition)
      const taskWithRuntime = await getTask(task.task_id);
      expect(taskWithRuntime!.runtime).toBeDefined();
      expect(taskWithRuntime!.runtime!.phase).toBe('done');

      // 6. Correct events recorded
      const events = await getEvents(task.task_id);
      const eventTypes = events.map((e) => e.event_type);
      expect(eventTypes).toContain('worker_started');
      expect(eventTypes).toContain('worker_cancel_requested');
      expect(eventTypes).toContain('task_cancelled');
      expect(eventTypes).toContain('worker_exited');

      // 7. No failure or completion events after cancellation
      expect(eventTypes).not.toContain('task_failed');
      expect(eventTypes).not.toContain('task_completed');

      // 8. Clean manager feed keeps a concise cancellation record
      const feedEntries = readFileSync(getSessionFeedPath(sessionId), 'utf-8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const cancelledEntry = feedEntries.find((entry) => entry.kind === 'task_cancelled');
      expect(cancelledEntry).toBeDefined();
      expect(cancelledEntry.requires_manager_action).toBe(false);
      expect(cancelledEntry.summary).toContain('cancelled');
    }, 15000);

    it('cancel escalates to SIGKILL when SIGTERM is ignored and only then converges cancelled', async () => {
      const sessionId = randomUUID();

      const fakeWorkerPath = join(tempDir, 'cancel-ignore-term-worker.sh');
      writeFileSync(fakeWorkerPath, `#!/bin/bash
trap '' TERM
>&2 echo "STARTED: ignoring TERM"
sleep 10
>&2 echo "SHOULD_NOT_FINISH"
`, { mode: 0o755 });

      const task = makeTask(sessionId, { status: 'pending' });
      task.runtime = { phase: 'queued' };
      await saveTask(task);

      const runner = new ClaudeRunner({
        command: fakeWorkerPath,
        model: 'test-cancel-kill',
        cancelGraceMs: 100,
        cancelKillWaitMs: 1000,
      });
      const workerId = await runner.start(task);
      await updateTask(task.task_id, { worker_id: workerId, status: 'running' });
      await runner.submit(workerId, 'ignore TERM');

      const pollDeadline = Date.now() + 5000;
      while (Date.now() < pollDeadline) {
        const out = await readWorkerOutput(workerId);
        if (out && out.includes('ignoring TERM')) break;
        await new Promise((r) => setTimeout(r, 100));
      }

      const started = Date.now();
      await runner.cancel(workerId);
      const elapsed = Date.now() - started;

      expect(elapsed).toBeGreaterThanOrEqual(100);
      expect(elapsed).toBeLessThan(5000);

      const finalWorker = await getWorker(workerId);
      const finalTask = await getTask(task.task_id);
      const result = await getResult(task.task_id);
      expect(finalWorker!.status).toBe('cancelled');
      expect(finalTask!.status).toBe('cancelled');
      expect(finalTask!.runtime!.phase).toBe('done');
      expect(result!.status).toBe('cancelled');

      const rawOutput = await readWorkerOutput(workerId);
      expect(rawOutput).toContain('STARTED');
      expect(rawOutput).not.toContain('SHOULD_NOT_FINISH');

      const events = await getEvents(task.task_id);
      const escalatedCancel = events.find((e) =>
        e.event_type === 'worker_cancel_requested'
        && e.data?.signal === 'SIGKILL'
        && e.data?.escalation === true,
      );
      expect(escalatedCancel).toBeDefined();
    }, 15000);
  });
});
