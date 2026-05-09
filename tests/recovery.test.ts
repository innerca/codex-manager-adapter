import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

import type { Task, TaskResult } from '../src/types.js';
import {
  saveTask, getTask, getResult, saveResult,
  attachTask,
} from '../src/store.js';

function makeTask(sessionId: string, overrides?: Partial<Task>): Task {
  return {
    task_id: randomUUID(),
    owner_session_id: sessionId,
    status: 'completed',
    title: 'Recovery test task',
    instructions: 'Test recovery flow',
    sandbox: {
      cwd: '/tmp',
      allowed_paths: [],
      forbidden_paths: [],
      allowed_tools: ['Read'],
      test_commands: [],
      sandbox_profile: 'bounded_write',
    },
    repo_path: '/some/repo',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

function makeResult(taskId: string, overrides?: Partial<TaskResult>): TaskResult {
  return {
    task_id: taskId,
    status: 'completed',
    summary: 'Recovery test result',
    artifacts: [{ path: 'execution.log', content: 'done', type: 'log' }],
    metadata: {
      runner_id: 'test-runner',
      model: 'deepseek-v4-flash-231b',
      started_at: new Date().toISOString(),
      completed_at: new Date().toISOString(),
    },
    ...overrides,
  };
}

describe('recovery (cross-session attach)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'codex-test-recovery-'));
    process.env.CODEX_STORE_ROOT = tempDir;
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    delete process.env.CODEX_STORE_ROOT;
  });

  it('session A creates task, session B attaches with correct owner ID', async () => {
    const sessionA = randomUUID();
    const sessionB = randomUUID();

    const task = makeTask(sessionA);
    await saveTask(task);

    // Session B attaches by knowing task_id and owner_session_id
    const attached = await attachTask(task.task_id, sessionA);
    expect(attached).not.toBeNull();
    expect(attached!.task_id).toBe(task.task_id);
    expect(attached!.owner_session_id).toBe(sessionA);

    // Session B can read the task fields (read-only)
    expect(attached!.title).toBe('Recovery test task');
    expect(attached!.instructions).toBe('Test recovery flow');
    expect(attached!.sandbox.sandbox_profile).toBe('bounded_write');
    expect(attached!.repo_path).toBe('/some/repo');
  });

  it('session B cannot attach with wrong owner_session_id', async () => {
    const sessionA = randomUUID();
    const sessionB = randomUUID();

    const task = makeTask(sessionA);
    await saveTask(task);

    // Session B guesses wrong owner_session_id
    const attached = await attachTask(task.task_id, sessionB);
    expect(attached).toBeNull();
  });

  it('attached task is read-only: returned object is a snapshot', async () => {
    const sessionA = randomUUID();
    const task = makeTask(sessionA);
    await saveTask(task);

    const attached = await attachTask(task.task_id, sessionA);
    expect(attached).not.toBeNull();

    // Mutating the returned object should not affect the store
    if (attached) {
      (attached as any).title = 'Hacked!';
    }

    const reloaded = await getTask(task.task_id);
    expect(reloaded!.title).toBe('Recovery test task');
  });

  it('session B can read task result after attach', async () => {
    const sessionA = randomUUID();
    const task = makeTask(sessionA);
    await saveTask(task);

    const result = makeResult(task.task_id);
    await saveResult(task.task_id, result);

    // Session B attaches and reads result
    const attached = await attachTask(task.task_id, sessionA);
    expect(attached).not.toBeNull();

    const attachedResult = await getResult(task.task_id);
    expect(attachedResult).not.toBeNull();
    expect(attachedResult!.status).toBe('completed');
    expect(attachedResult!.summary).toBe('Recovery test result');
    expect(attachedResult!.artifacts).toHaveLength(1);
    expect(attachedResult!.metadata.model).toBe('deepseek-v4-flash-231b');
    expect(attachedResult!.metadata.runner_id).toBe('test-runner');
  });

  it('session B cannot list Session A tasks via normal session-scoped listing', async () => {
    const sessionA = randomUUID();
    const sessionB = randomUUID();

    const task = makeTask(sessionA);
    await saveTask(task);

    // Session B's normal list won't include A's task
    const { listTasksBySession } = await import('../src/store.js');
    const bTasks = await listTasksBySession(sessionB);
    expect(bTasks).toHaveLength(0);

    // But explicit attach still works
    const attached = await attachTask(task.task_id, sessionA);
    expect(attached).not.toBeNull();
  });

  it('recovery preserves task metadata', async () => {
    const sessionA = randomUUID();

    const task = makeTask(sessionA, {
      status: 'blocked_by_policy',
      worker_id: randomUUID(),
    });
    await saveTask(task);

    const result = makeResult(task.task_id, {
      status: 'blocked_by_policy',
      summary: 'Blocked by sandbox',
      blocked_reason: 'attempted to write to forbidden path /etc/passwd',
    });
    await saveResult(task.task_id, result);

    // Another session recovers
    const attached = await attachTask(task.task_id, sessionA);
    expect(attached).not.toBeNull();
    expect(attached!.status).toBe('blocked_by_policy');
    expect(attached!.worker_id).toBe(task.worker_id);

    const attachedResult = await getResult(task.task_id);
    expect(attachedResult).not.toBeNull();
    expect(attachedResult!.blocked_reason).toBe(
      'attempted to write to forbidden path /etc/passwd',
    );
  });
});
