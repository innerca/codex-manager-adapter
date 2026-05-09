import { mkdir, writeFile, readFile, rename, unlink, readdir, appendFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import type {
  Task, TaskResult, TaskRuntime, TaskEvent, TaskEventType,
  TaskValidation, Notification, NotificationKind,
  Worker, SessionIndex, RepoIndex,
  ControlPlaneLogEntry, ControlPlaneLogKind, ControlPlaneLogSource,
} from './types.js';
import { isTerminal } from './task-builder.js';

// ── Store root ──────────────────────────────────────────────────────────────

/**
 * Get the configured store root path.
 */
export function getStoreRoot(): string {
  return process.env.CODEX_STORE_ROOT
    || join(homedir(), '.codex-manager-adapter');
}

function storePath(...parts: string[]): string {
  return join(getStoreRoot(), ...parts);
}

export function getManagerFeedPath(): string {
  return storePath('logs', 'manager-feed.jsonl');
}

export function getSessionFeedPath(sessionId: string): string {
  return storePath('logs', 'sessions', `${sessionId}.jsonl`);
}

// ── Atomic file helpers ─────────────────────────────────────────────────────

async function ensureDir(p: string): Promise<void> {
  if (!existsSync(p)) {
    await mkdir(p, { recursive: true });
  }
}

async function atomicWriteJSON(filePath: string, data: unknown): Promise<void> {
  const tmp = filePath + '.tmp.' + randomUUID();
  const dir = dirname(filePath);
  await ensureDir(dir);
  await writeFile(tmp, JSON.stringify(data, null, 2), 'utf-8');
  await rename(tmp, filePath);
}

async function readJSON<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await readFile(filePath, 'utf-8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function hashRepoPath(repoPath: string): string {
  return createHash('sha256').update(repoPath).digest('hex').slice(0, 16);
}

// ── Task operations ─────────────────────────────────────────────────────────

export async function saveTask(task: Task): Promise<void> {
  const taskDir = storePath('tasks', task.task_id);
  await ensureDir(taskDir);
  await atomicWriteJSON(storePath('tasks', task.task_id, 'task.json'), task);

  // Update session index
  const idxPath = storePath('indexes', 'by-session', task.owner_session_id + '.json');
  const idx = await readJSON<SessionIndex>(idxPath) || {
    session_id: task.owner_session_id,
    task_ids: [],
    worker_ids: [],
  };
  if (!idx.task_ids.includes(task.task_id)) {
    idx.task_ids.push(task.task_id);
  }
  await atomicWriteJSON(idxPath, idx);

  // Update repo index if repo_path is set
  if (task.repo_path) {
    const repoHash = hashRepoPath(task.repo_path);
    const repoIdxPath = storePath('indexes', 'by-repo', repoHash + '.json');
    const repoIdx = await readJSON<RepoIndex>(repoIdxPath) || {
      repo_path: task.repo_path,
      repo_hash: repoHash,
      task_ids: [],
    };
    if (!repoIdx.task_ids.includes(task.task_id)) {
      repoIdx.task_ids.push(task.task_id);
    }
    await atomicWriteJSON(repoIdxPath, repoIdx);
  }
}

export async function getTask(taskId: string): Promise<Task | null> {
  return readJSON<Task>(storePath('tasks', taskId, 'task.json'));
}

export async function updateTask(taskId: string, updates: Partial<Task>): Promise<Task | null> {
  const task = await getTask(taskId);
  if (!task) return null;
  const updated: Task = { ...task, ...updates, updated_at: new Date().toISOString() };
  await atomicWriteJSON(storePath('tasks', taskId, 'task.json'), updated);
  return updated;
}

export async function listTasksBySession(sessionId: string): Promise<Task[]> {
  const idxPath = storePath('indexes', 'by-session', sessionId + '.json');
  const idx = await readJSON<SessionIndex>(idxPath);
  if (!idx) return [];
  const results: Task[] = [];
  for (const tid of idx.task_ids) {
    const task = await getTask(tid);
    if (task) results.push(task);
  }
  return results;
}

/**
 * Attach to a task owned by another session.
 * Returns the task if it exists, regardless of owner.
 * The caller must pass the owner_session_id to confirm knowledge of ownership.
 */
export async function attachTask(taskId: string, ownerSessionId: string): Promise<Task | null> {
  const task = await getTask(taskId);
  if (!task) return null;
  if (task.owner_session_id !== ownerSessionId) return null;
  return task;
}

export async function deleteTask(taskId: string): Promise<boolean> {
  const task = await getTask(taskId);
  if (!task) return false;

  // Remove from session index
  const idxPath = storePath('indexes', 'by-session', task.owner_session_id + '.json');
  const idx = await readJSON<SessionIndex>(idxPath);
  if (idx) {
    idx.task_ids = idx.task_ids.filter((t) => t !== taskId);
    await atomicWriteJSON(idxPath, idx);
  }

  // Remove task directory
  const taskDir = storePath('tasks', taskId);
  try {
    await unlink(storePath('tasks', taskId, 'task.json'));
    const resultPath = storePath('tasks', taskId, 'result.json');
    if (existsSync(resultPath)) await unlink(resultPath);
    await unlink(taskDir).catch(() => {});
  } catch { /* best effort cleanup */ }

  return true;
}

// ── Result operations ───────────────────────────────────────────────────────

export async function saveResult(taskId: string, result: TaskResult): Promise<void> {
  const taskDir = storePath('tasks', taskId);
  await ensureDir(taskDir);
  await atomicWriteJSON(storePath('tasks', taskId, 'result.json'), result);

  // Update task status to match result
  await updateTask(taskId, { status: result.status === 'completed' ? 'completed' : result.status });
}

export async function getResult(taskId: string): Promise<TaskResult | null> {
  return readJSON<TaskResult>(storePath('tasks', taskId, 'result.json'));
}

export async function saveArtifact(taskId: string, artifactPath: string, content: string): Promise<void> {
  const dir = storePath('tasks', taskId, 'artifacts');
  await ensureDir(dir);
  await writeFile(storePath('tasks', taskId, 'artifacts', artifactPath), content, 'utf-8');
}

// ── Worker operations ───────────────────────────────────────────────────────

export async function saveWorker(worker: Worker): Promise<void> {
  await atomicWriteJSON(storePath('workers', worker.worker_id + '.json'), worker);

  // Update session index
  const idxPath = storePath('indexes', 'by-session', worker.owner_session_id + '.json');
  const idx = await readJSON<SessionIndex>(idxPath) || {
    session_id: worker.owner_session_id,
    task_ids: [],
    worker_ids: [],
  };
  if (!idx.worker_ids.includes(worker.worker_id)) {
    idx.worker_ids.push(worker.worker_id);
  }
  await atomicWriteJSON(idxPath, idx);
}

export async function getWorker(workerId: string): Promise<Worker | null> {
  return readJSON<Worker>(storePath('workers', workerId + '.json'));
}

export async function updateWorker(workerId: string, updates: Partial<Worker>): Promise<Worker | null> {
  const worker = await getWorker(workerId);
  if (!worker) return null;
  const updated: Worker = { ...worker, ...updates, updated_at: new Date().toISOString() };
  await atomicWriteJSON(storePath('workers', workerId + '.json'), updated);
  return updated;
}

export async function listWorkersBySession(sessionId: string): Promise<Worker[]> {
  const idxPath = storePath('indexes', 'by-session', sessionId + '.json');
  const idx = await readJSON<SessionIndex>(idxPath);
  if (!idx) return [];
  const results: Worker[] = [];
  for (const wid of idx.worker_ids) {
    const worker = await getWorker(wid);
    if (worker) results.push(worker);
  }
  return results;
}

// ── Worker output ───────────────────────────────────────────────────────────

const WORKER_OUTPUT_DIR = storePath('worker-output');

export function getWorkerOutputPath(workerId: string): string {
  return join(WORKER_OUTPUT_DIR, workerId, 'output.txt');
}

export async function saveWorkerOutput(workerId: string, content: string): Promise<void> {
  const p = getWorkerOutputPath(workerId);
  await ensureDir(dirname(p));
  await writeFile(p, content, 'utf-8');
}

export async function readWorkerOutput(workerId: string): Promise<string | null> {
  try {
    return await readFile(getWorkerOutputPath(workerId), 'utf-8');
  } catch {
    return null;
  }
}

export async function deleteWorkerOutput(workerId: string): Promise<void> {
  const p = getWorkerOutputPath(workerId);
  try {
    await unlink(p);
  } catch {
    // already gone
  }
}

// ── Event trail ─────────────────────────────────────────────────────────────

function getEventsPath(taskId: string): string {
  return storePath('tasks', taskId, 'events.jsonl');
}

/**
 * Append an event to the task's event trail.
 * Uses append-mode on a JSON-lines file so writes are atomic-ish and fast.
 */
export async function appendEvent(
  taskId: string,
  eventType: TaskEventType,
  data?: Record<string, unknown>,
): Promise<TaskEvent> {
  const event: TaskEvent = {
    event_id: randomUUID(),
    task_id: taskId,
    event_type: eventType,
    timestamp: new Date().toISOString(),
    data,
  };
  const p = getEventsPath(taskId);
  await ensureDir(dirname(p));
  await appendFile(p, JSON.stringify(event) + '\n', 'utf-8');
  return event;
}

// ── Clean manager feed ─────────────────────────────────────────────────────

/**
 * Append one concise control-plane lifecycle entry.
 * This feed is intentionally smaller than events.jsonl and worker output.
 */
export async function appendControlPlaneLog(
  entry: Omit<ControlPlaneLogEntry, 'entry_id' | 'timestamp'> & {
    entry_id?: string;
    timestamp?: string;
  },
): Promise<ControlPlaneLogEntry> {
  const fullEntry: ControlPlaneLogEntry = {
    entry_id: entry.entry_id || randomUUID(),
    timestamp: entry.timestamp || new Date().toISOString(),
    owner_session_id: entry.owner_session_id,
    task_id: entry.task_id,
    worker_id: entry.worker_id,
    source: entry.source,
    kind: entry.kind,
    status: entry.status,
    title: entry.title,
    summary: entry.summary,
    requires_manager_action: entry.requires_manager_action,
    details: entry.details,
  };

  const line = JSON.stringify(fullEntry) + '\n';
  const globalPath = getManagerFeedPath();
  const sessionPath = getSessionFeedPath(fullEntry.owner_session_id);
  await ensureDir(dirname(globalPath));
  await ensureDir(dirname(sessionPath));
  await Promise.all([
    appendFile(globalPath, line, 'utf-8'),
    appendFile(sessionPath, line, 'utf-8'),
  ]);

  return fullEntry;
}

/**
 * Helper for task-owned control-plane entries.
 */
export async function appendControlPlaneLogForTask(
  taskId: string,
  input: {
    source: ControlPlaneLogSource;
    kind: ControlPlaneLogKind;
    summary: string;
    status?: string;
    requires_manager_action: boolean;
    worker_id?: string;
    details?: Record<string, unknown>;
  },
): Promise<ControlPlaneLogEntry | null> {
  const task = await getTask(taskId);
  if (!task) return null;

  return appendControlPlaneLog({
    owner_session_id: task.owner_session_id,
    task_id: taskId,
    worker_id: input.worker_id ?? task.worker_id,
    source: input.source,
    kind: input.kind,
    status: input.status ?? task.status,
    title: task.title,
    summary: input.summary,
    requires_manager_action: input.requires_manager_action,
    details: input.details,
  });
}

/**
 * Read all events for a task, ordered by append time.
 */
export async function getEvents(taskId: string): Promise<TaskEvent[]> {
  const p = getEventsPath(taskId);
  try {
    const raw = await readFile(p, 'utf-8');
    const lines = raw.split('\n').filter(Boolean);
    return lines.map((line) => JSON.parse(line) as TaskEvent);
  } catch {
    return [];
  }
}

// ── Runtime helpers ─────────────────────────────────────────────────────────

export async function updateTaskRuntime(
  taskId: string,
  patch: Partial<TaskRuntime>,
): Promise<void> {
  const task = await getTask(taskId);
  if (!task) return;
  const current = task.runtime || { phase: 'queued' };
  const runtime: TaskRuntime = { ...current, ...patch };
  await atomicWriteJSON(
    storePath('tasks', taskId, 'task.json'),
    { ...task, runtime, updated_at: new Date().toISOString() },
  );
}

// ── Validation metadata ─────────────────────────────────────────────────

/**
 * Update validation metadata on a task.
 * Records on first call; preserves existing fields on subsequent calls.
 */
export async function updateTaskValidation(
  taskId: string,
  patch: Partial<TaskValidation>,
): Promise<void> {
  const task = await getTask(taskId);
  if (!task) return;
  const current = task.validation || { validation_attempts: 0 };
  const validation: TaskValidation = {
    ...current,
    ...patch,
    validation_attempts: patch.validation_attempts ?? current.validation_attempts,
    last_validation_at: patch.last_validation_at ?? current.last_validation_at,
    last_meaningful_progress_at: patch.last_meaningful_progress_at ?? current.last_meaningful_progress_at,
  };
  // Always update timestamp
  validation.last_validation_at = patch.last_validation_at || new Date().toISOString();
  await atomicWriteJSON(
    storePath('tasks', taskId, 'task.json'),
    { ...task, validation, updated_at: new Date().toISOString() },
  );
}

/**
 * Increment validation attempt counter and record outcome.
 */
export async function recordValidationAttempt(
  taskId: string,
  kind: string,
  outcome: 'passed' | 'failed',
  filesChanged?: boolean,
): Promise<void> {
  const task = await getTask(taskId);
  if (!task) return;
  const current = task.validation || { validation_attempts: 0 };
  const validation: TaskValidation = {
    validation_attempts: (current.validation_attempts || 0) + 1,
    last_validation_kind: kind,
    last_validation_at: new Date().toISOString(),
    last_validation_outcome: outcome,
    files_changed_since_last_validation: filesChanged ?? current.files_changed_since_last_validation,
    last_meaningful_progress_at: current.last_meaningful_progress_at,
  };
  await atomicWriteJSON(
    storePath('tasks', taskId, 'task.json'),
    { ...task, validation, updated_at: new Date().toISOString() },
  );
  // Append validation_attempted event
  await appendEvent(taskId, 'validation_attempted', {
    kind,
    outcome,
    attempt: validation.validation_attempts,
  });
}

/**
 * Record meaningful progress (real change, not just output).
 */
export async function recordMeaningfulProgress(taskId: string): Promise<void> {
  const task = await getTask(taskId);
  if (!task) return;
  const current = task.validation || { validation_attempts: 0 };
  const validation: TaskValidation = {
    ...current,
    last_meaningful_progress_at: new Date().toISOString(),
    files_changed_since_last_validation: true,
  };
  await atomicWriteJSON(
    storePath('tasks', taskId, 'task.json'),
    { ...task, validation, updated_at: new Date().toISOString() },
  );
  await appendEvent(taskId, 'meaningful_progress_recorded');
}

// ── Session feed reader ──────────────────────────────────────────────────────

export interface SessionFeedFilter {
  limit?: number;
  task_id?: string;
  kind?: ControlPlaneLogKind;
  requires_manager_action?: boolean;
}

/**
 * Read the per-session control-plane feed, newest first.
 * Returns an empty list when the feed file does not exist yet.
 */
export async function readSessionFeed(
  sessionId: string,
  filter?: SessionFeedFilter,
): Promise<ControlPlaneLogEntry[]> {
  const p = getSessionFeedPath(sessionId);
  let entries: ControlPlaneLogEntry[] = [];
  try {
    const raw = await readFile(p, 'utf-8');
    entries = raw
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as ControlPlaneLogEntry);
  } catch {
    return [];
  }

  // Sort newest first
  entries.sort((a, b) => b.timestamp.localeCompare(a.timestamp));

  if (filter) {
    if (filter.task_id) {
      entries = entries.filter((e) => e.task_id === filter.task_id);
    }
    if (filter.kind) {
      entries = entries.filter((e) => e.kind === filter.kind);
    }
    if (filter.requires_manager_action !== undefined) {
      entries = entries.filter((e) => e.requires_manager_action === filter.requires_manager_action);
    }
    if (filter.limit !== undefined && filter.limit > 0) {
      entries = entries.slice(0, filter.limit);
    }
  }

  return entries;
}

// ── Archive ─────────────────────────────────────────────────────────────────

/**
 * Archive a terminal task: marks it archived and optionally removes bulky
 * worker output to save space while preserving task/result/events metadata.
 */
export async function archiveTask(
  taskId: string,
  options?: { keepOutput?: boolean },
): Promise<Task | null> {
  const task = await getTask(taskId);
  if (!task) return null;
  if (!isTerminal(task.status)) return null;

  task.archived = true;
  task.updated_at = new Date().toISOString();
  await atomicWriteJSON(storePath('tasks', taskId, 'task.json'), task);

  // Optionally remove bulky live output
  if (!options?.keepOutput && task.worker_id) {
    await deleteWorkerOutput(task.worker_id);
  }

  await appendControlPlaneLogForTask(taskId, {
    source: 'store',
    kind: 'task_archived',
    status: task.status,
    summary: options?.keepOutput
      ? 'Task archived with full worker output preserved.'
      : 'Task archived. Bulky worker output removed; metadata and events preserved.',
    requires_manager_action: false,
    details: { keep_output: !!options?.keepOutput },
  });

  return task;
}

/**
 * Un-archive a task so it appears in listings again.
 */
export async function unarchiveTask(taskId: string): Promise<Task | null> {
  const task = await getTask(taskId);
  if (!task || !task.archived) return null;
  task.archived = false;
  task.updated_at = new Date().toISOString();
  await atomicWriteJSON(storePath('tasks', taskId, 'task.json'), task);
  return task;
}

// ── Notifications / Inbox ───────────────────────────────────────────────

/**
 * Persist a notification, deduplicated by dedupe_key.
 * Returns the notification (new or existing) and whether it was newly created.
 */
export async function ensureNotification(notif: Notification): Promise<{ notification: Notification; created: boolean }> {
  const idxPath = storePath('indexes', 'by-session', notif.owner_session_id + '-notifications.json');
  const idx = await readJSON<string[]>(idxPath) || [];

  // Dedupe: check if a notification with this dedupe_key already exists
  const existing = await findNotificationByDedupeKey(notif.dedupe_key);
  if (existing) {
    return { notification: existing, created: false };
  }

  await atomicWriteJSON(storePath('notifications', notif.notification_id + '.json'), notif);
  if (!idx.includes(notif.notification_id)) {
    idx.push(notif.notification_id);
    idx.sort();
  }
  await atomicWriteJSON(idxPath, idx);
  return { notification: notif, created: true };
}

async function findNotificationByDedupeKey(dedupeKey: string): Promise<Notification | null> {
  const notifDir = storePath('notifications');
  try {
    const files = await readdir(notifDir);
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const notif = await readJSON<Notification>(storePath('notifications', file));
      if (notif && notif.dedupe_key === dedupeKey) return notif;
    }
  } catch {
    // Directory doesn't exist yet
  }
  return null;
}

/**
 * List notifications for a session, newest first.
 * @param unreadOnly When true, only returns notifications where read_at is null.
 */
export async function listNotifications(sessionId: string, unreadOnly?: boolean): Promise<Notification[]> {
  const idxPath = storePath('indexes', 'by-session', sessionId + '-notifications.json');
  const idx = await readJSON<string[]>(idxPath);
  if (!idx) return [];

  const results: Notification[] = [];
  for (const nid of idx) {
    const notif = await readJSON<Notification>(storePath('notifications', nid + '.json'));
    if (notif) results.push(notif);
  }

  // Sort newest first
  results.sort((a, b) => b.created_at.localeCompare(a.created_at));

  if (unreadOnly) {
    return results.filter((n) => n.read_at === null);
  }
  return results;
}

/**
 * Mark a notification as read.
 * Enforces ownership: caller must pass the session_id for verification.
 * Returns the updated notification, or null if not found / wrong owner.
 */
export async function acknowledgeNotification(
  notificationId: string,
  sessionId: string,
): Promise<Notification | null> {
  const notif = await readJSON<Notification>(storePath('notifications', notificationId + '.json'));
  if (!notif) return null;
  if (notif.owner_session_id !== sessionId) return null;

  notif.read_at = new Date().toISOString();
  await atomicWriteJSON(storePath('notifications', notificationId + '.json'), notif);
  await appendControlPlaneLog({
    owner_session_id: notif.owner_session_id,
    task_id: notif.task_id,
    worker_id: notif.worker_id,
    source: 'store',
    kind: 'notification_acknowledged',
    status: notif.status,
    title: notif.title,
    summary: `Notification ${notif.kind} acknowledged by manager.`,
    requires_manager_action: false,
    details: {
      notification_id: notif.notification_id,
      notification_kind: notif.kind,
      read_at: notif.read_at,
    },
  });
  return notif;
}

/**
 * High-level helper: create a manager-visible notification for a task outcome.
 * Called by the runner after persisting result + events.
 * Deduplication is built in — calling this multiple times for the same
 * (task_id, kind) pair produces at most one notification.
 */
export async function ensureNotificationForTask(
  taskId: string,
  kind: NotificationKind,
): Promise<{ notification: Notification; created: boolean } | null> {
  const task = await getTask(taskId);
  if (!task) return null;

  const notif: Notification = {
    notification_id: randomUUID(),
    owner_session_id: task.owner_session_id,
    task_id: task.task_id,
    worker_id: task.worker_id,
    kind,
    status: task.status,
    title: task.title,
    summary: buildNotificationSummary(kind, task),
    created_at: new Date().toISOString(),
    read_at: null,
    dedupe_key: `${task.task_id}:${kind}`,
  };

  return ensureNotification(notif);
}

function buildNotificationSummary(kind: NotificationKind, task: Task): string {
  switch (kind) {
    case 'task_completed':
      return `Task "${task.title}" completed successfully.`;
    case 'task_failed':
      return `Task "${task.title}" failed.`;
    case 'task_cancelled':
      return `Task "${task.title}" was cancelled.`;
    case 'task_blocked':
      return `Task "${task.title}" was blocked by policy.`;
    case 'permission_requested':
      return `Task "${task.title}" is waiting for permission approval.`;
    case 'task_stalled':
      return `Task "${task.title}" appears to be stalled (no progress detected).`;
    case 'task_no_progress':
      return `Task "${task.title}" has no meaningful progress after repeated validation attempts.`;
    case 'task_advisory':
      return `Task "${task.title}" needs manager attention.`;
  }
}

/**
 * List tasks owned by a session that are in an active (non-terminal, non-archived) state.
 * Useful for reconciliation — only tasks that might need attention.
 */
export async function listActiveTasksBySession(sessionId: string): Promise<Task[]> {
  const all = await listTasksBySession(sessionId);
  return all.filter((t) => !isTerminal(t.status) && !t.archived);
}
