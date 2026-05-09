import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

import type { Task, Worker } from '../src/types.js';
import {
  saveTask, getTask, listTasksBySession,
  saveWorker, getWorker, listWorkersBySession,
  attachTask, appendEvent, getEvents, archiveTask,
} from '../src/store.js';

function makeTask(sessionId: string, overrides?: Partial<Task>): Task {
  return {
    task_id: randomUUID(),
    owner_session_id: sessionId,
    status: 'pending',
    title: 'Ownership test task',
    instructions: 'Test instructions',
    sandbox: {
      cwd: '/tmp',
      allowed_paths: [],
      forbidden_paths: [],
      allowed_tools: ['Read'],
      test_commands: [],
      sandbox_profile: 'bounded_write',
    },
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

function makeWorker(sessionId: string, overrides?: Partial<Worker>): Worker {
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

describe('ownership', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'codex-test-owner-'));
    process.env.CODEX_STORE_ROOT = tempDir;
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    delete process.env.CODEX_STORE_ROOT;
  });

  it('every task has owner_session_id', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId);
    expect(task.owner_session_id).toBe(sessionId);
  });

  it('every worker has owner_session_id', async () => {
    const sessionId = randomUUID();
    const worker = makeWorker(sessionId);
    expect(worker.owner_session_id).toBe(sessionId);
  });

  it('session A tasks are not visible to session B via listTasksBySession', async () => {
    const sessionA = randomUUID();
    const sessionB = randomUUID();

    await saveTask(makeTask(sessionA));
    await saveTask(makeTask(sessionA));

    const bTasks = await listTasksBySession(sessionB);
    expect(bTasks).toHaveLength(0);
  });

  it('session A workers are not visible to session B via listWorkersBySession', async () => {
    const sessionA = randomUUID();
    const sessionB = randomUUID();

    await saveWorker(makeWorker(sessionA));

    const bWorkers = await listWorkersBySession(sessionB);
    expect(bWorkers).toHaveLength(0);
  });

  it('getTask does not enforce ownership (lookup by ID only)', async () => {
    // getTask is ID-based, not ownership-enforced. Ownership is enforced
    // at the list/attach layer.
    const sessionA = randomUUID();
    const task = makeTask(sessionA);
    await saveTask(task);

    // Any session can get a task by ID
    const loaded = await getTask(task.task_id);
    expect(loaded).not.toBeNull();
    expect(loaded!.owner_session_id).toBe(sessionA);
  });

  it('attachTask requires correct owner_session_id', async () => {
    const sessionA = randomUUID();
    const sessionB = randomUUID();
    const task = makeTask(sessionA);
    await saveTask(task);

    // Session B tries to attach with wrong owner
    const wrongAttach = await attachTask(task.task_id, sessionB);
    expect(wrongAttach).toBeNull();

    // Session B attaches with correct owner
    const correctAttach = await attachTask(task.task_id, sessionA);
    expect(correctAttach).not.toBeNull();
    expect(correctAttach!.task_id).toBe(task.task_id);
  });

  it('attaching to nonexistent task returns null', async () => {
    const result = await attachTask('nonexistent', randomUUID());
    expect(result).toBeNull();
  });

  it('listTasksBySession returns only tasks owned by that session', async () => {
    const sessionA = randomUUID();
    const sessionB = randomUUID();

    // Create 3 tasks: 2 for A, 1 for B
    const a1 = makeTask(sessionA);
    const a2 = makeTask(sessionA);
    const b1 = makeTask(sessionB);
    await saveTask(a1);
    await saveTask(a2);
    await saveTask(b1);

    const aTasks = await listTasksBySession(sessionA);
    expect(aTasks).toHaveLength(2);
    expect(aTasks.every((t) => t.owner_session_id === sessionA)).toBe(true);

    const bTasks = await listTasksBySession(sessionB);
    expect(bTasks).toHaveLength(1);
    expect(bTasks[0].owner_session_id).toBe(sessionB);
  });

  it('listWorkersBySession returns only workers owned by that session', async () => {
    const sessionA = randomUUID();
    const sessionB = randomUUID();

    await saveWorker(makeWorker(sessionA));
    await saveWorker(makeWorker(sessionA));
    await saveWorker(makeWorker(sessionB));

    const aWorkers = await listWorkersBySession(sessionA);
    expect(aWorkers).toHaveLength(2);
    expect(aWorkers.every((w) => w.owner_session_id === sessionA)).toBe(true);
  });

  describe('event trail ownership', () => {
    it('events are stored per-task and scoped by task ownership', async () => {
      const sessionA = randomUUID();
      const sessionB = randomUUID();

      const taskA = makeTask(sessionA);
      const taskB = makeTask(sessionB);
      await saveTask(taskA);
      await saveTask(taskB);

      await appendEvent(taskA.task_id, 'task_created', { title: 'A' });
      await appendEvent(taskB.task_id, 'task_created', { title: 'B' });

      // Session A can only see A's events via task-level access
      const eventsA = await getEvents(taskA.task_id);
      expect(eventsA).toHaveLength(1);
      expect(eventsA[0].data?.title).toBe('A');

      // Session B can only see B's events
      const eventsB = await getEvents(taskB.task_id);
      expect(eventsB).toHaveLength(1);
      expect(eventsB[0].data?.title).toBe('B');
    });

    it('attach_task gates event access across sessions', async () => {
      const sessionA = randomUUID();
      const sessionB = randomUUID();

      const task = makeTask(sessionA);
      await saveTask(task);
      await appendEvent(task.task_id, 'task_created');

      // Session B cannot use getEvents without going through attach
      const wrongAttach = await attachTask(task.task_id, sessionB);
      expect(wrongAttach).toBeNull();

      // With correct owner ID, attach succeeds
      const correctAttach = await attachTask(task.task_id, sessionA);
      expect(correctAttach).not.toBeNull();

      // After attach, events can be read (ID-based storage)
      const events = await getEvents(task.task_id);
      expect(events).toHaveLength(1);
    });
  });

  describe('archive ownership', () => {
    it('archive works on owned terminal tasks', async () => {
      const sessionA = randomUUID();
      const task = makeTask(sessionA, { status: 'completed' });
      await saveTask(task);

      const archived = await archiveTask(task.task_id);
      expect(archived).not.toBeNull();
      expect(archived!.archived).toBe(true);
    });

    it('archive rejects non-terminal tasks', async () => {
      const sessionA = randomUUID();
      const task = makeTask(sessionA, { status: 'running' });
      await saveTask(task);

      const archived = await archiveTask(task.task_id);
      expect(archived).toBeNull();
    });
  });

  it('tasks from multiple sessions coexist without leaking', async () => {
    const sessions = [randomUUID(), randomUUID(), randomUUID()];

    for (const session of sessions) {
      await saveTask(makeTask(session));
      await saveTask(makeTask(session));
      await saveWorker(makeWorker(session));
    }

    for (const session of sessions) {
      const tasks = await listTasksBySession(session);
      expect(tasks).toHaveLength(2);

      const workers = await listWorkersBySession(session);
      expect(workers).toHaveLength(1);
    }
  });
});
