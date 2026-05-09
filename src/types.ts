import { randomUUID } from 'node:crypto';

// ── Sandbox Policy ──────────────────────────────────────────────────────────

export type SandboxProfile = 'read_only' | 'bounded_write' | 'elevated_local';

export interface SandboxPolicy {
  cwd: string;
  allowed_paths: string[];
  forbidden_paths: string[];
  allowed_tools: string[];
  test_commands: string[];
  sandbox_profile: SandboxProfile;
}

export const DEFAULT_POLICY: SandboxPolicy = {
  cwd: process.cwd(),
  allowed_paths: [],
  forbidden_paths: [],
  allowed_tools: ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep'],
  test_commands: [],
  sandbox_profile: 'bounded_write',
};

// ── Task ────────────────────────────────────────────────────────────────────

export type TaskStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'blocked_by_policy'
  | 'permission_request'
  | 'suspected_stall'
  | 'no_progress'
  | 'advisory_needed';

export interface TaskRuntime {
  started_at?: string;
  last_output_at?: string;
  finished_at?: string;
  phase: 'queued' | 'starting' | 'running' | 'quiet' | 'shutting_down' | 'done';
}

export interface Task {
  task_id: string;
  owner_session_id: string;
  status: TaskStatus;
  title: string;
  description?: string;
  instructions: string;
  sandbox: SandboxPolicy;
  worker_id?: string;
  repo_path?: string;
  created_at: string;
  updated_at: string;
  runtime?: TaskRuntime;
  /** Archived tasks are hidden from default listing but preserve metadata. */
  archived?: boolean;
  /** Validation tracking for bounded retry / no-progress detection. */
  validation?: TaskValidation;
}

export function createTaskId(): string {
  return randomUUID();
}

// ── Worker ──────────────────────────────────────────────────────────────────

export type WorkerStatus =
  | 'idle'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface Worker {
  worker_id: string;
  owner_session_id: string;
  task_id?: string;
  status: WorkerStatus;
  model: string;
  harness: string;
  created_at: string;
  updated_at: string;
}

export function createWorkerId(): string {
  return randomUUID();
}

// ── Artifact ────────────────────────────────────────────────────────────────

export type ArtifactType = 'diff' | 'log' | 'file' | 'summary';

export interface Artifact {
  path: string;
  content: string;
  type: ArtifactType;
}

// ── Run Metadata ────────────────────────────────────────────────────────────

export interface RunMetadata {
  runner_id: string;
  model: string;
  estimated_cost?: number;
  started_at: string;
  completed_at: string;
}

// ── Task Result ─────────────────────────────────────────────────────────────

export type ResultStatus = 'completed' | 'failed' | 'cancelled' | 'blocked_by_policy' | 'permission_request' | 'suspected_stall' | 'no_progress' | 'advisory_needed';

export interface TaskValidation {
  validation_attempts: number;
  last_validation_kind?: string;
  last_validation_at?: string;
  last_validation_outcome?: string;
  /** Timestamp of last real progress (file change, meaningful output). */
  last_meaningful_progress_at?: string;
  /** Whether files changed between the last two validation attempts. */
  files_changed_since_last_validation?: boolean;
}

export interface PermissionRequest {
  /** The permissions the harness asked for (e.g. ["Edit", "Write"]) */
  requested_permissions: string[];
  /** Human-readable explanation from the harness */
  reason: string;
  /** Suggested next action for the manager */
  next_step: string;
  /** Decision options available to the manager */
  options: ('approve_permissions' | 'retry_read_only' | 'cancel_task')[];
}

export interface TaskResult {
  task_id: string;
  status: ResultStatus;
  summary: string;
  artifacts: Artifact[];
  metadata: RunMetadata;
  error?: string;
  blocked_reason?: string;
  /** Populated when status === 'permission_request' */
  permission_request?: PermissionRequest;
  /** Structured reason code for manager-readable convergence outcomes. */
  reason_code?: string;
}

// ── Event Trail ─────────────────────────────────────────────────────────────

export type TaskEventType =
  | 'task_created'
  | 'worker_started'
  | 'output_received'
  | 'worker_cancel_requested'
  | 'worker_exited'
  | 'result_saved'
  | 'task_completed'
  | 'task_failed'
  | 'task_cancelled'
  | 'task_blocked'
  | 'permission_requested'
  | 'stall_detected'
  | 'repeated_validation_failure'
  | 'no_meaningful_progress'
  | 'watch_pruned'
  | 'watch_registered'
  | 'validation_attempted'
  | 'meaningful_progress_recorded'
  | 'advisory_raised';

export interface TaskEvent {
  event_id: string;
  task_id: string;
  event_type: TaskEventType;
  timestamp: string;
  data?: Record<string, unknown>;
}

export function createEventId(): string {
  return randomUUID();
}

// ── Notification / Inbox ───────────────────────────────────────────────

/**
 * Kinds of task outcome that produce a manager-visible notification.
 * One notification per (task_id, kind) pair — deduplication uses this.
 */
export type NotificationKind =
  | 'task_completed'
  | 'task_failed'
  | 'task_cancelled'
  | 'task_blocked'
  | 'permission_requested'
  | 'task_stalled'
  | 'task_no_progress'
  | 'task_advisory';

export interface Notification {
  notification_id: string;
  owner_session_id: string;
  task_id: string;
  worker_id?: string;
  kind: NotificationKind;
  status: string;
  title: string;
  summary: string;
  created_at: string;
  read_at: string | null;
  /** Deduplication key: "${task_id}:${kind}" — ensures at most one notification
   *  per terminal/decision-required transition per task. */
  dedupe_key: string;
}

export function createNotificationId(): string {
  return randomUUID();
}

// ── Control-plane log ───────────────────────────────────────────────────

/**
 * Clean server-side lifecycle feed for humans deciding whether to intervene.
 * This is intentionally narrower than full task events or raw worker output.
 */
export type ControlPlaneLogKind =
  | 'task_created'
  | 'task_attached'
  | 'worker_started'
  | 'task_completed'
  | 'task_failed'
  | 'task_cancelled'
  | 'task_blocked'
  | 'permission_requested'
  | 'task_stalled'
  | 'task_no_progress'
  | 'task_advisory'
  | 'task_archived'
  | 'notification_acknowledged';

export type ControlPlaneLogSource =
  | 'mcp_server'
  | 'claude_runner'
  | 'rules_engine'
  | 'store';

export interface ControlPlaneLogEntry {
  entry_id: string;
  timestamp: string;
  owner_session_id: string;
  task_id?: string;
  worker_id?: string;
  source: ControlPlaneLogSource;
  kind: ControlPlaneLogKind;
  status?: string;
  title?: string;
  summary: string;
  requires_manager_action: boolean;
  details?: Record<string, unknown>;
}

// ── Reason codes (structured, rule-driven convergence outcomes) ─────────

export type ReasonCode =
  | 'starting_timeout'
  | 'running_stale_output'
  | 'orphan_worker'
  | 'no_runtime_metadata'
  | 'repeated_validation_failure'
  | 'no_meaningful_progress'
  | 'bounded_retry_exhausted'
  | 'worker_not_found'
  | 'no_structured_result'
  | 'ambiguous_worker_behavior'
  | 'unresolved_active_case';

// ── Memory Pack ─────────────────────────────────────────────────────────────

export interface MemoryPackEntry {
  source: string;
  content: string;
}

export interface MemoryPack {
  entries: MemoryPackEntry[];
  formatted: string;
}

// ── Runner Capabilities ─────────────────────────────────────────────────────

export interface RunnerCapabilities {
  supports_artifacts: boolean;
  supports_cancel: boolean;
  supports_poll: boolean;
  max_concurrency: number;
}

// ── Runner Interface ────────────────────────────────────────────────────────

export interface Runner {
  readonly capabilities: RunnerCapabilities;

  /**
   * Register a new worker without submitting work.
   * Returns the worker_id.
   */
  start(task: Task): Promise<string>;

  /**
   * Submit instructions to an existing worker.
   * The worker begins execution asynchronously.
   */
  submit(workerId: string, instructions: string, memoryPack?: MemoryPack): Promise<void>;

  /**
   * Check worker status. Returns the current WorkerStatus.
   */
  poll(workerId: string): Promise<WorkerStatus>;

  /**
   * Fetch raw output artifacts for a completed worker.
   */
  fetchArtifacts(workerId: string): Promise<string[]>;

  /**
   * Cancel a running worker.
   */
  cancel(workerId: string): Promise<void>;
}

// ── Store interfaces ────────────────────────────────────────────────────────

export interface SessionIndex {
  session_id: string;
  task_ids: string[];
  worker_ids: string[];
}

export interface RepoIndex {
  repo_path: string;
  repo_hash: string;
  task_ids: string[];
}
