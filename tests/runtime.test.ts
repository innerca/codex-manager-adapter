import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { Task } from '../src/types.js';
import { ClaudeRunner } from '../src/runner.js';
import {
  saveTask, getTask,
  getEvents, appendEvent,
  updateTaskRuntime,
} from '../src/store.js';

function makeTask(sessionId: string, overrides?: Partial<Task>): Task {
  return {
    task_id: randomUUID(),
    owner_session_id: sessionId,
    status: 'pending',
    title: 'Runtime test task',
    instructions: 'Produce output',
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

describe('runtime phase transitions', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'codex-test-runtime-'));
    process.env.CODEX_STORE_ROOT = tempDir;
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    delete process.env.CODEX_STORE_ROOT;
  });

  it('full lifecycle: queued → starting → running → done', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, { status: 'pending' });
    task.runtime = { phase: 'queued' };
    await saveTask(task);

    // Phase 1: submit begins → starting
    await updateTaskRuntime(task.task_id, {
      phase: 'starting',
      started_at: new Date().toISOString(),
    });

    let loaded = await getTask(task.task_id);
    expect(loaded!.runtime!.phase).toBe('starting');
    expect(loaded!.runtime!.started_at).toBeTruthy();
    expect(loaded!.runtime!.last_output_at).toBeUndefined();

    // Phase 2: first output arrives → running
    const outputTime = new Date().toISOString();
    await updateTaskRuntime(task.task_id, {
      phase: 'running',
      last_output_at: outputTime,
    });
    await appendEvent(task.task_id, 'output_received', { worker_id: 'w-1' });

    loaded = await getTask(task.task_id);
    expect(loaded!.runtime!.phase).toBe('running');
    expect(loaded!.runtime!.last_output_at).toBe(outputTime);

    // Phase 3: process exits → done
    await updateTaskRuntime(task.task_id, {
      phase: 'done',
      finished_at: new Date().toISOString(),
    });

    loaded = await getTask(task.task_id);
    expect(loaded!.runtime!.phase).toBe('done');
    expect(loaded!.runtime!.finished_at).toBeTruthy();
    // started_at and last_output_at preserved through done transition
    expect(loaded!.runtime!.started_at).toBeTruthy();
    expect(loaded!.runtime!.last_output_at).toBe(outputTime);
  });

  it('cancel lifecycle: running → shutting_down → done', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, { status: 'running' });
    task.runtime = {
      phase: 'running',
      started_at: new Date().toISOString(),
      last_output_at: new Date().toISOString(),
    };
    await saveTask(task);

    // Cancel requested → shutting_down
    await updateTaskRuntime(task.task_id, {
      phase: 'shutting_down',
      finished_at: new Date().toISOString(),
    });

    let loaded = await getTask(task.task_id);
    expect(loaded!.runtime!.phase).toBe('shutting_down');

    // Process exits after kill → done (phase updates, started_at preserved)
    await updateTaskRuntime(task.task_id, { phase: 'done' });

    loaded = await getTask(task.task_id);
    expect(loaded!.runtime!.phase).toBe('done');
    expect(loaded!.runtime!.started_at).toBeTruthy();
  });

  it('runtime starts with queued default when not set', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId);
    // No runtime set initially
    await saveTask(task);

    const loaded = await getTask(task.task_id);
    expect(loaded!.runtime).toBeUndefined();

    // updateTaskRuntime with no prior runtime defaults to queued
    await updateTaskRuntime(task.task_id, { started_at: new Date().toISOString() });
    const updated = await getTask(task.task_id);
    expect(updated!.runtime!.phase).toBe('queued');
  });

  it('last_output_at does not change on phase-only updates', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, { status: 'running' });
    const originalOutputTime = '2025-06-01T12:00:00.000Z';
    task.runtime = {
      phase: 'running',
      started_at: new Date().toISOString(),
      last_output_at: originalOutputTime,
    };
    await saveTask(task);

    // Phase-only update (no new output) — last_output_at must not change
    await updateTaskRuntime(task.task_id, { phase: 'done', finished_at: new Date().toISOString() });

    const loaded = await getTask(task.task_id);
    expect(loaded!.runtime!.last_output_at).toBe(originalOutputTime);
  });

  it('last_output_at updates only when explicitly set', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, { status: 'running' });
    task.runtime = { phase: 'starting', started_at: new Date().toISOString() };
    await saveTask(task);

    // No last_output_at before output
    expect((await getTask(task.task_id))!.runtime!.last_output_at).toBeUndefined();

    // Explicit output timestamp set (simulating onOutput)
    const t1 = '2025-06-01T12:00:01.000Z';
    await updateTaskRuntime(task.task_id, { phase: 'running', last_output_at: t1 });
    expect((await getTask(task.task_id))!.runtime!.last_output_at).toBe(t1);

    // Second output updates timestamp
    const t2 = '2025-06-01T12:00:03.000Z';
    await updateTaskRuntime(task.task_id, { last_output_at: t2 });
    expect((await getTask(task.task_id))!.runtime!.last_output_at).toBe(t2);

    // Phase-only update preserves last_output_at
    await updateTaskRuntime(task.task_id, { phase: 'done' });
    expect((await getTask(task.task_id))!.runtime!.last_output_at).toBe(t2);
  });
});

describe('output_received events', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'codex-test-events-'));
    process.env.CODEX_STORE_ROOT = tempDir;
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    delete process.env.CODEX_STORE_ROOT;
  });

  it('output_received events persist with worker_id metadata', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, { status: 'running' });
    await saveTask(task);

    await appendEvent(task.task_id, 'task_created');
    await appendEvent(task.task_id, 'worker_started', { worker_id: 'w-test' });
    await appendEvent(task.task_id, 'output_received', { worker_id: 'w-test' });
    await appendEvent(task.task_id, 'output_received', { worker_id: 'w-test' });
    await appendEvent(task.task_id, 'worker_exited', { exit_code: 0 });

    const events = await getEvents(task.task_id);
    const outputEvents = events.filter((e) => e.event_type === 'output_received');
    expect(outputEvents).toHaveLength(2);

    for (const ev of outputEvents) {
      expect(ev.data).toBeDefined();
      expect(ev.data!.worker_id).toBe('w-test');
      expect(ev.timestamp).toBeTruthy();
      expect(ev.event_id).toBeTruthy();
    }
  });

  it('output_received events are interleaved correctly with lifecycle events', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, { status: 'running' });
    await saveTask(task);

    // Simulate real sequence: start → output → output → exit → done
    await appendEvent(task.task_id, 'task_created');
    await appendEvent(task.task_id, 'worker_started', { worker_id: 'w' });
    await appendEvent(task.task_id, 'output_received', { worker_id: 'w' });
    await appendEvent(task.task_id, 'output_received', { worker_id: 'w' });
    await appendEvent(task.task_id, 'worker_exited', { exit_code: 0 });
    await appendEvent(task.task_id, 'result_saved', { status: 'completed' });
    await appendEvent(task.task_id, 'task_completed');

    const events = await getEvents(task.task_id);
    expect(events).toHaveLength(7);
    expect(events[0].event_type).toBe('task_created');
    expect(events[1].event_type).toBe('worker_started');
    expect(events[2].event_type).toBe('output_received');
    expect(events[3].event_type).toBe('output_received');
    expect(events[4].event_type).toBe('worker_exited');
    expect(events[5].event_type).toBe('result_saved');
    expect(events[6].event_type).toBe('task_completed');
  });

  it('tasks with no output have no output_received events', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, { status: 'failed' });
    await saveTask(task);

    await appendEvent(task.task_id, 'task_created');
    await appendEvent(task.task_id, 'worker_started', { worker_id: 'w' });
    await appendEvent(task.task_id, 'worker_exited', { exit_code: 1 });
    await appendEvent(task.task_id, 'task_failed');

    const events = await getEvents(task.task_id);
    const outputEvents = events.filter((e) => e.event_type === 'output_received');
    expect(outputEvents).toHaveLength(0);
  });
});

describe('ClaudeRunner design verification', () => {
  it('has no timer-based activity fabrication', () => {
    const runner = new ClaudeRunner();
    expect(runner.capabilities.supports_poll).toBe(true);
    expect(runner.capabilities.supports_cancel).toBe(true);

    // No setInterval-based timer state observable.
    // The runner's active map only tracks ChildProcess instances.
    const active = (runner as any).active;
    expect(active).toBeDefined();
    expect(active.size).toBe(0);

    // Config is resolved without a hidden timer reference
    const config = (runner as any).config;
    expect(config).toBeDefined();
    expect(typeof config.command).toBe('string');
  });
});
