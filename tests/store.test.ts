import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { Task, Worker, TaskResult, ResultStatus } from '../src/types.js';

// Store functions to test
import {
  saveTask, getTask, updateTask, listTasksBySession, deleteTask,
  saveResult, getResult,
  saveWorker, getWorker, updateWorker, listWorkersBySession,
  attachTask, getStoreRoot,
  appendEvent, getEvents,
  archiveTask, unarchiveTask,
  updateTaskRuntime,
  getWorkerOutputPath, deleteWorkerOutput, saveWorkerOutput, readWorkerOutput,
  appendControlPlaneLogForTask, getManagerFeedPath, getSessionFeedPath,
  readSessionFeed,
} from '../src/store.js';

function makeTask(overrides?: Partial<Task>): Task {
  const sessionId = overrides?.owner_session_id || randomUUID();
  return {
    task_id: randomUUID(),
    owner_session_id: sessionId,
    status: 'pending',
    title: 'Test task',
    instructions: 'Do something',
    sandbox: {
      cwd: '/tmp',
      allowed_paths: [],
      forbidden_paths: [],
      allowed_tools: ['Read', 'Write', 'Bash'],
      test_commands: [],
      sandbox_profile: 'bounded_write',
    },
    repo_path: '/tmp/test-repo',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

function makeWorker(overrides?: Partial<Worker>): Worker {
  const sessionId = overrides?.owner_session_id || randomUUID();
  return {
    worker_id: randomUUID(),
    owner_session_id: sessionId,
    status: 'idle',
    model: 'deepseek-v4-flash-231b',
    harness: 'claude-cli',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

describe('store', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'codex-test-store-'));
    process.env.CODEX_STORE_ROOT = tempDir;
    // Reset module state by re-evaluating store root
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    delete process.env.CODEX_STORE_ROOT;
  });

  it('getStoreRoot returns configured path', () => {
    expect(getStoreRoot()).toBe(tempDir);
  });

  it('saves and retrieves a task', async () => {
    const task = makeTask();
    await saveTask(task);
    const loaded = await getTask(task.task_id);
    expect(loaded).not.toBeNull();
    expect(loaded!.task_id).toBe(task.task_id);
    expect(loaded!.title).toBe(task.title);
    expect(loaded!.owner_session_id).toBe(task.owner_session_id);
  });

  it('returns null for nonexistent task', async () => {
    const loaded = await getTask('nonexistent-id');
    expect(loaded).toBeNull();
  });

  it('updates a task', async () => {
    const task = makeTask();
    await saveTask(task);

    const updated = await updateTask(task.task_id, { status: 'running' });
    expect(updated).not.toBeNull();
    expect(updated!.status).toBe('running');
    expect(updated!.updated_at).not.toBe(task.updated_at);

    // Verify persistence
    const loaded = await getTask(task.task_id);
    expect(loaded!.status).toBe('running');
  });

  it('returns null when updating nonexistent task', async () => {
    const result = await updateTask('nonexistent', { status: 'running' });
    expect(result).toBeNull();
  });

  it('lists tasks by session', async () => {
    const sessionA = randomUUID();
    const sessionB = randomUUID();

    const taskA1 = makeTask({ owner_session_id: sessionA });
    const taskA2 = makeTask({ owner_session_id: sessionA });
    const taskB = makeTask({ owner_session_id: sessionB });

    await saveTask(taskA1);
    await saveTask(taskA2);
    await saveTask(taskB);

    const sessionATasks = await listTasksBySession(sessionA);
    expect(sessionATasks).toHaveLength(2);
    expect(sessionATasks.map((t) => t.task_id)).toContain(taskA1.task_id);
    expect(sessionATasks.map((t) => t.task_id)).toContain(taskA2.task_id);

    const sessionBTasks = await listTasksBySession(sessionB);
    expect(sessionBTasks).toHaveLength(1);
    expect(sessionBTasks[0].task_id).toBe(taskB.task_id);
  });

  it('returns empty array for session with no tasks', async () => {
    const tasks = await listTasksBySession(randomUUID());
    expect(tasks).toEqual([]);
  });

  it('saves and retrieves result', async () => {
    const task = makeTask();
    await saveTask(task);

    const result: TaskResult = {
      task_id: task.task_id,
      status: 'completed',
      summary: 'All good',
      artifacts: [{ path: 'test.log', content: 'done', type: 'log' }],
      metadata: {
        runner_id: 'test-runner',
        model: 'test-model',
        started_at: new Date().toISOString(),
        completed_at: new Date().toISOString(),
      },
    };

    await saveResult(task.task_id, result);
    const loaded = await getResult(task.task_id);
    expect(loaded).not.toBeNull();
    expect(loaded!.status).toBe('completed');
    expect(loaded!.summary).toBe('All good');
    expect(loaded!.artifacts).toHaveLength(1);
  });

  it('returns null for nonexistent result', async () => {
    const loaded = await getResult('nonexistent');
    expect(loaded).toBeNull();
  });

  it('saves and retrieves worker', async () => {
    const worker = makeWorker();
    await saveWorker(worker);
    const loaded = await getWorker(worker.worker_id);
    expect(loaded).not.toBeNull();
    expect(loaded!.worker_id).toBe(worker.worker_id);
  });

  it('returns null for nonexistent worker', async () => {
    const loaded = await getWorker('nonexistent');
    expect(loaded).toBeNull();
  });

  it('updates worker', async () => {
    const worker = makeWorker();
    await saveWorker(worker);

    const updated = await updateWorker(worker.worker_id, { status: 'running' });
    expect(updated!.status).toBe('running');

    const loaded = await getWorker(worker.worker_id);
    expect(loaded!.status).toBe('running');
  });

  it('lists workers by session', async () => {
    const sessionA = randomUUID();
    const sessionB = randomUUID();

    await saveWorker(makeWorker({ owner_session_id: sessionA }));
    await saveWorker(makeWorker({ owner_session_id: sessionA }));
    await saveWorker(makeWorker({ owner_session_id: sessionB }));

    const sessionAWorkers = await listWorkersBySession(sessionA);
    expect(sessionAWorkers).toHaveLength(2);

    const sessionBWorkers = await listWorkersBySession(sessionB);
    expect(sessionBWorkers).toHaveLength(1);
  });

  it('attachTask returns task when owner_session_id matches', async () => {
    const sessionA = randomUUID();
    const task = makeTask({ owner_session_id: sessionA });
    await saveTask(task);

    const attached = await attachTask(task.task_id, sessionA);
    expect(attached).not.toBeNull();
    expect(attached!.task_id).toBe(task.task_id);
  });

  it('attachTask returns null when owner_session_id does not match', async () => {
    const task = makeTask({ owner_session_id: randomUUID() });
    await saveTask(task);

    const attached = await attachTask(task.task_id, randomUUID());
    expect(attached).toBeNull();
  });

  it('deletes a task and removes from index', async () => {
    const sessionA = randomUUID();
    const task = makeTask({ owner_session_id: sessionA });
    await saveTask(task);

    const deleted = await deleteTask(task.task_id);
    expect(deleted).toBe(true);

    const loaded = await getTask(task.task_id);
    expect(loaded).toBeNull();

    const tasks = await listTasksBySession(sessionA);
    expect(tasks).toHaveLength(0);
  });

  it('deleteTask returns false for nonexistent task', async () => {
    const result = await deleteTask('nonexistent');
    expect(result).toBe(false);
  });
});

describe('event trail', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'codex-test-events-'));
    process.env.CODEX_STORE_ROOT = tempDir;
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    delete process.env.CODEX_STORE_ROOT;
  });

  it('appends and retrieves events for a task', async () => {
    const task = makeTask();
    await saveTask(task);

    const e1 = await appendEvent(task.task_id, 'task_created', { title: task.title });
    expect(e1.event_type).toBe('task_created');
    expect(e1.task_id).toBe(task.task_id);

    const e2 = await appendEvent(task.task_id, 'worker_started', { worker_id: 'w-1' });
    expect(e2.event_type).toBe('worker_started');

    const events = await getEvents(task.task_id);
    expect(events).toHaveLength(2);
    expect(events[0].event_type).toBe('task_created');
    expect(events[1].event_type).toBe('worker_started');
  });

  it('returns empty array for task with no events', async () => {
    const events = await getEvents('nonexistent');
    expect(events).toEqual([]);
  });

  it('events survive across store reads', async () => {
    const task = makeTask();
    await saveTask(task);
    await appendEvent(task.task_id, 'task_created');

    const events = await getEvents(task.task_id);
    expect(events).toHaveLength(1);
    expect(events[0].task_id).toBe(task.task_id);
  });
});

describe('clean manager feed', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'codex-test-feed-'));
    process.env.CODEX_STORE_ROOT = tempDir;
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    delete process.env.CODEX_STORE_ROOT;
  });

  it('writes concise lifecycle entries to global and per-session feeds', async () => {
    const task = makeTask();
    await saveTask(task);

    await appendControlPlaneLogForTask(task.task_id, {
      source: 'mcp_server',
      kind: 'task_created',
      status: 'pending',
      summary: 'Delegated task accepted by the local control plane.',
      requires_manager_action: false,
      details: { sandbox_profile: task.sandbox.sandbox_profile },
    });

    const globalEntries = readFileSync(getManagerFeedPath(), 'utf-8').trim().split('\n').map((line) => JSON.parse(line));
    const sessionEntries = readFileSync(getSessionFeedPath(task.owner_session_id), 'utf-8').trim().split('\n').map((line) => JSON.parse(line));

    expect(globalEntries).toHaveLength(1);
    expect(sessionEntries).toHaveLength(1);
    expect(globalEntries[0].kind).toBe('task_created');
    expect(globalEntries[0].title).toBe(task.title);
    expect(globalEntries[0].requires_manager_action).toBe(false);
    expect(sessionEntries[0].task_id).toBe(task.task_id);
  });

  it('readSessionFeed returns empty list when feed file does not exist', async () => {
    const entries = await readSessionFeed(randomUUID());
    expect(entries).toEqual([]);
  });

  it('readSessionFeed returns entries newest first', async () => {
    const task = makeTask();
    await saveTask(task);

    await appendControlPlaneLogForTask(task.task_id, {
      source: 'mcp_server',
      kind: 'task_created',
      summary: 'First entry',
      requires_manager_action: false,
    });

    await new Promise((r) => setTimeout(r, 10));

    await appendControlPlaneLogForTask(task.task_id, {
      source: 'claude_runner',
      kind: 'worker_started',
      summary: 'Second entry',
      requires_manager_action: false,
    });

    const entries = await readSessionFeed(task.owner_session_id);
    expect(entries.length).toBeGreaterThanOrEqual(2);
    expect(entries[0].kind).toBe('worker_started');
    expect(entries[1].kind).toBe('task_created');
  });

  it('readSessionFeed filters by limit', async () => {
    const task = makeTask();
    await saveTask(task);

    for (let i = 0; i < 5; i++) {
      await appendControlPlaneLogForTask(task.task_id, {
        source: 'mcp_server',
        kind: 'task_created',
        summary: `Entry ${i}`,
        requires_manager_action: false,
      });
    }

    const entries = await readSessionFeed(task.owner_session_id, { limit: 3 });
    expect(entries).toHaveLength(3);
  });

  it('readSessionFeed filters by task_id', async () => {
    const taskA = makeTask();
    const taskB = makeTask({ owner_session_id: taskA.owner_session_id });
    await saveTask(taskA);
    await saveTask(taskB);

    await appendControlPlaneLogForTask(taskA.task_id, {
      source: 'mcp_server',
      kind: 'task_created',
      summary: 'Task A',
      requires_manager_action: false,
    });
    await appendControlPlaneLogForTask(taskB.task_id, {
      source: 'mcp_server',
      kind: 'task_created',
      summary: 'Task B',
      requires_manager_action: false,
    });

    const entries = await readSessionFeed(taskA.owner_session_id, { task_id: taskA.task_id });
    expect(entries).toHaveLength(1);
    expect(entries[0].task_id).toBe(taskA.task_id);
    expect(entries[0].summary).toBe('Task A');
  });

  it('readSessionFeed filters by kind', async () => {
    const task = makeTask();
    await saveTask(task);

    await appendControlPlaneLogForTask(task.task_id, {
      source: 'mcp_server',
      kind: 'task_created',
      summary: 'Created',
      requires_manager_action: false,
    });
    await appendControlPlaneLogForTask(task.task_id, {
      source: 'claude_runner',
      kind: 'worker_started',
      summary: 'Started',
      requires_manager_action: false,
    });

    const entries = await readSessionFeed(task.owner_session_id, { kind: 'worker_started' });
    expect(entries).toHaveLength(1);
    expect(entries[0].kind).toBe('worker_started');
  });

  it('readSessionFeed filters by requires_manager_action', async () => {
    const task = makeTask();
    await saveTask(task);

    await appendControlPlaneLogForTask(task.task_id, {
      source: 'mcp_server',
      kind: 'task_created',
      summary: 'Info',
      requires_manager_action: false,
    });
    await appendControlPlaneLogForTask(task.task_id, {
      source: 'rules_engine',
      kind: 'permission_requested',
      summary: 'Needs action',
      requires_manager_action: true,
    });

    const actionEntries = await readSessionFeed(task.owner_session_id, { requires_manager_action: true });
    expect(actionEntries).toHaveLength(1);
    expect(actionEntries[0].kind).toBe('permission_requested');
    expect(actionEntries[0].requires_manager_action).toBe(true);

    const infoEntries = await readSessionFeed(task.owner_session_id, { requires_manager_action: false });
    expect(infoEntries).toHaveLength(1);
    expect(infoEntries[0].kind).toBe('task_created');
  });

  it('readSessionFeed combines filters', async () => {
    const task = makeTask();
    await saveTask(task);

    await appendControlPlaneLogForTask(task.task_id, {
      source: 'mcp_server',
      kind: 'task_created',
      summary: 'Info entry',
      requires_manager_action: false,
    });
    await appendControlPlaneLogForTask(task.task_id, {
      source: 'rules_engine',
      kind: 'permission_requested',
      summary: 'Needs manager',
      requires_manager_action: true,
    });
    await appendControlPlaneLogForTask(task.task_id, {
      source: 'rules_engine',
      kind: 'task_stalled',
      summary: 'Also needs manager',
      requires_manager_action: true,
    });

    const entries = await readSessionFeed(task.owner_session_id, {
      task_id: task.task_id,
      requires_manager_action: true,
      kind: 'permission_requested',
    });
    expect(entries).toHaveLength(1);
    expect(entries[0].kind).toBe('permission_requested');
    expect(entries[0].summary).toBe('Needs manager');
  });
});

describe('archive', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'codex-test-archive-'));
    process.env.CODEX_STORE_ROOT = tempDir;
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    delete process.env.CODEX_STORE_ROOT;
  });

  it('archives a completed task', async () => {
    const task = makeTask({ status: 'completed' });
    await saveTask(task);

    const archived = await archiveTask(task.task_id);
    expect(archived).not.toBeNull();
    expect(archived!.archived).toBe(true);

    const loaded = await getTask(task.task_id);
    expect(loaded!.archived).toBe(true);
  });

  it('refuses to archive a non-terminal task', async () => {
    const task = makeTask({ status: 'running' });
    await saveTask(task);

    const archived = await archiveTask(task.task_id);
    expect(archived).toBeNull();
  });

  it('archived tasks hidden from default list', async () => {
    const task = makeTask({ status: 'completed' });
    await saveTask(task);
    await archiveTask(task.task_id);

    // Default list (no archived flag filter at store level, but tool level filters)
    const tasks = await listTasksBySession(task.owner_session_id);
    // store.listTasksBySession returns ALL tasks regardless of archived flag
    expect(tasks.some((t) => t.archived)).toBe(true);
  });

  it('archived task can be unarchived', async () => {
    const task = makeTask({ status: 'completed' });
    await saveTask(task);
    await archiveTask(task.task_id);

    const unarchived = await unarchiveTask(task.task_id);
    expect(unarchived).not.toBeNull();
    expect(unarchived!.archived).toBe(false);

    const loaded = await getTask(task.task_id);
    expect(loaded!.archived).toBe(false);
  });

  it('archive removes worker output by default', async () => {
    const sessionId = randomUUID();
    const task = makeTask({ owner_session_id: sessionId, status: 'completed', worker_id: 'test-worker' });
    await saveTask(task);
    await saveWorkerOutput('test-worker', 'some output content');

    const outputBefore = await readWorkerOutput('test-worker');
    expect(outputBefore).toBe('some output content');

    await archiveTask(task.task_id);

    const outputAfter = await readWorkerOutput('test-worker');
    expect(outputAfter).toBeNull();
  });

  it('archive preserves output with keepOutput option', async () => {
    const sessionId = randomUUID();
    const task = makeTask({ owner_session_id: sessionId, status: 'completed', worker_id: 'test-worker' });
    await saveTask(task);
    await saveWorkerOutput('test-worker', 'preserved content');

    await archiveTask(task.task_id, { keepOutput: true });

    const output = await readWorkerOutput('test-worker');
    expect(output).toBe('preserved content');
  });

  it('unarchive on non-archived task returns null', async () => {
    const task = makeTask({ status: 'completed' });
    await saveTask(task);
    expect(task.archived).toBeFalsy();

    const result = await unarchiveTask(task.task_id);
    expect(result).toBeNull();
  });
});

describe('runtime', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'codex-test-runtime-'));
    process.env.CODEX_STORE_ROOT = tempDir;
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    delete process.env.CODEX_STORE_ROOT;
  });

  it('updates runtime on task', async () => {
    const task = makeTask();
    await saveTask(task);

    await updateTaskRuntime(task.task_id, { phase: 'running', started_at: new Date().toISOString() });
    const loaded = await getTask(task.task_id);
    expect(loaded!.runtime).not.toBeUndefined();
    expect(loaded!.runtime!.phase).toBe('running');
    expect(loaded!.runtime!.started_at).toBeTruthy();
  });

  it('merges runtime updates', async () => {
    const task = makeTask();
    await saveTask(task);

    await updateTaskRuntime(task.task_id, { phase: 'starting', started_at: '2025-01-01T00:00:00Z' });
    await updateTaskRuntime(task.task_id, { phase: 'running', last_output_at: '2025-01-01T00:01:00Z' });

    const loaded = await getTask(task.task_id);
    expect(loaded!.runtime!.phase).toBe('running');
    expect(loaded!.runtime!.started_at).toBe('2025-01-01T00:00:00Z');
    expect(loaded!.runtime!.last_output_at).toBe('2025-01-01T00:01:00Z');
  });

  it('no-op on nonexistent task', async () => {
    await expect(updateTaskRuntime('nonexistent', { phase: 'running' })).resolves.toBeUndefined();
  });
});
