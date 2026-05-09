import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { Task, NotificationKind } from '../src/types.js';
import {
  saveTask, getTask, updateTask,
  ensureNotificationForTask,
  listNotifications,
  acknowledgeNotification,
} from '../src/store.js';

function makeTask(sessionId: string, overrides?: Partial<Task>): Task {
  return {
    task_id: randomUUID(),
    owner_session_id: sessionId,
    status: 'completed',
    title: 'Notification test task',
    instructions: 'Test notification flow',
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

describe('notification generation', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'codex-test-notif-'));
    process.env.CODEX_STORE_ROOT = tempDir;
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    delete process.env.CODEX_STORE_ROOT;
  });

  it('completed task produces a task_completed notification', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, { status: 'completed' });
    await saveTask(task);

    const result = await ensureNotificationForTask(task.task_id, 'task_completed');
    expect(result).not.toBeNull();
    expect(result!.created).toBe(true);
    expect(result!.notification.kind).toBe('task_completed');
    expect(result!.notification.owner_session_id).toBe(sessionId);
    expect(result!.notification.task_id).toBe(task.task_id);
    expect(result!.notification.title).toBe('Notification test task');
    expect(result!.notification.read_at).toBeNull();
    expect(result!.notification.dedupe_key).toBe(`${task.task_id}:task_completed`);
  });

  it('failed task produces a task_failed notification', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, { status: 'failed' });
    await saveTask(task);

    const result = await ensureNotificationForTask(task.task_id, 'task_failed');
    expect(result).not.toBeNull();
    expect(result!.created).toBe(true);
    expect(result!.notification.kind).toBe('task_failed');
    expect(result!.notification.summary).toContain('failed');
  });

  it('cancelled task produces a task_cancelled notification', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, { status: 'cancelled' });
    await saveTask(task);

    const result = await ensureNotificationForTask(task.task_id, 'task_cancelled');
    expect(result).not.toBeNull();
    expect(result!.created).toBe(true);
    expect(result!.notification.kind).toBe('task_cancelled');
    expect(result!.notification.summary).toContain('cancelled');
  });

  it('blocked task produces a task_blocked notification', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, { status: 'blocked_by_policy' });
    await saveTask(task);

    const result = await ensureNotificationForTask(task.task_id, 'task_blocked');
    expect(result).not.toBeNull();
    expect(result!.created).toBe(true);
    expect(result!.notification.kind).toBe('task_blocked');
    expect(result!.notification.summary).toContain('blocked');
  });

  it('permission_requested task produces a permission_requested notification', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, { status: 'permission_request' });
    await saveTask(task);

    const result = await ensureNotificationForTask(task.task_id, 'permission_requested');
    expect(result).not.toBeNull();
    expect(result!.created).toBe(true);
    expect(result!.notification.kind).toBe('permission_requested');
    expect(result!.notification.summary).toContain('permission');
  });

  it('notification includes worker_id when set on task', async () => {
    const sessionId = randomUUID();
    const workerId = randomUUID();
    const task = makeTask(sessionId, { status: 'completed', worker_id: workerId });
    await saveTask(task);

    const result = await ensureNotificationForTask(task.task_id, 'task_completed');
    expect(result).not.toBeNull();
    expect(result!.notification.worker_id).toBe(workerId);
  });

  it('notification created_at is set to a valid timestamp', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, { status: 'completed' });
    await saveTask(task);

    const result = await ensureNotificationForTask(task.task_id, 'task_completed');
    expect(result).not.toBeNull();
    const createdAt = new Date(result!.notification.created_at);
    expect(createdAt.getTime()).not.toBeNaN();
    expect(createdAt.getTime()).toBeLessThanOrEqual(Date.now());
  });
});

describe('notification deduplication', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'codex-test-dedupe-'));
    process.env.CODEX_STORE_ROOT = tempDir;
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    delete process.env.CODEX_STORE_ROOT;
  });

  it('second call for same task+kind returns created=false', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, { status: 'completed' });
    await saveTask(task);

    const first = await ensureNotificationForTask(task.task_id, 'task_completed');
    expect(first!.created).toBe(true);

    const second = await ensureNotificationForTask(task.task_id, 'task_completed');
    expect(second!.created).toBe(false);

    // Both return the same notification
    expect(second!.notification.notification_id).toBe(first!.notification.notification_id);
  });

  it('same task, different kinds produce separate notifications', async () => {
    const sessionId = randomUUID();
    // Start as running, then complete
    const task = makeTask(sessionId, { status: 'completed' });
    await saveTask(task);

    const completedNotif = await ensureNotificationForTask(task.task_id, 'task_completed');
    expect(completedNotif!.created).toBe(true);

    // Now update task to failed and create a failure notification
    await updateTask(task.task_id, { status: 'failed' });
    const failedNotif = await ensureNotificationForTask(task.task_id, 'task_failed');
    expect(failedNotif!.created).toBe(true);

    // Different notification IDs
    expect(failedNotif!.notification.notification_id).not.toBe(completedNotif!.notification.notification_id);
  });
});

describe('notification session scoping and listing', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'codex-test-list-'));
    process.env.CODEX_STORE_ROOT = tempDir;
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    delete process.env.CODEX_STORE_ROOT;
  });

  it('listNotifications returns notifications for the owning session', async () => {
    const sessionA = randomUUID();
    const sessionB = randomUUID();

    const taskA = makeTask(sessionA, { status: 'completed' });
    const taskB = makeTask(sessionB, { status: 'failed' });
    await saveTask(taskA);
    await saveTask(taskB);

    await ensureNotificationForTask(taskA.task_id, 'task_completed');
    await ensureNotificationForTask(taskB.task_id, 'task_failed');

    const aNotifs = await listNotifications(sessionA);
    expect(aNotifs).toHaveLength(1);
    expect(aNotifs[0].task_id).toBe(taskA.task_id);
    expect(aNotifs[0].kind).toBe('task_completed');

    const bNotifs = await listNotifications(sessionB);
    expect(bNotifs).toHaveLength(1);
    expect(bNotifs[0].task_id).toBe(taskB.task_id);
    expect(bNotifs[0].kind).toBe('task_failed');
  });

  it('listNotifications unread_only filter works', async () => {
    const sessionId = randomUUID();
    const task1 = makeTask(sessionId, { status: 'completed' });
    const task2 = makeTask(sessionId, { status: 'failed' });
    await saveTask(task1);
    await saveTask(task2);

    await ensureNotificationForTask(task1.task_id, 'task_completed');
    await ensureNotificationForTask(task2.task_id, 'task_failed');

    // Both are unread
    const allNotifs = await listNotifications(sessionId, false);
    expect(allNotifs).toHaveLength(2);

    const unreadNotifs = await listNotifications(sessionId, true);
    expect(unreadNotifs).toHaveLength(2);

    // Acknowledge one
    const notifs = await listNotifications(sessionId);
    await acknowledgeNotification(notifs[0].notification_id, sessionId);

    const unreadAfter = await listNotifications(sessionId, true);
    expect(unreadAfter).toHaveLength(1);
  });
});

describe('notification acknowledge', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'codex-test-ack-'));
    process.env.CODEX_STORE_ROOT = tempDir;
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    delete process.env.CODEX_STORE_ROOT;
  });

  it('acknowledge sets read_at timestamp', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, { status: 'completed' });
    await saveTask(task);

    const { notification } = (await ensureNotificationForTask(task.task_id, 'task_completed'))!;
    expect(notification.read_at).toBeNull();

    const acked = await acknowledgeNotification(notification.notification_id, sessionId);
    expect(acked).not.toBeNull();
    expect(acked!.read_at).not.toBeNull();

    const readAt = new Date(acked!.read_at!);
    expect(readAt.getTime()).not.toBeNaN();
  });

  it('acknowledge returns null for nonexistent notification', async () => {
    const result = await acknowledgeNotification('nonexistent', randomUUID());
    expect(result).toBeNull();
  });

  it('acknowledge enforces session ownership', async () => {
    const sessionA = randomUUID();
    const sessionB = randomUUID();
    const task = makeTask(sessionA, { status: 'completed' });
    await saveTask(task);

    const { notification } = (await ensureNotificationForTask(task.task_id, 'task_completed'))!;

    // Session B cannot acknowledge A's notification
    const wrongOwner = await acknowledgeNotification(notification.notification_id, sessionB);
    expect(wrongOwner).toBeNull();

    // Session A can acknowledge its own
    const correctOwner = await acknowledgeNotification(notification.notification_id, sessionA);
    expect(correctOwner).not.toBeNull();
  });
});

describe('task without owner produces no notification', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'codex-test-noowner-'));
    process.env.CODEX_STORE_ROOT = tempDir;
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    delete process.env.CODEX_STORE_ROOT;
  });

  it('ensureNotificationForTask returns null for nonexistent task', async () => {
    const result = await ensureNotificationForTask('nonexistent', 'task_completed');
    expect(result).toBeNull();
  });
});
