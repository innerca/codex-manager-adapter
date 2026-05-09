import type { Task, SandboxPolicy } from './types.js';
import { createTaskId, DEFAULT_POLICY } from './types.js';

export const HARD_TERMINAL_TASK_STATUSES = [
  'completed',
  'failed',
  'cancelled',
  'blocked_by_policy',
] as const;

export const HEURISTIC_TERMINAL_TASK_STATUSES = [
  'suspected_stall',
  'no_progress',
] as const;

export const NON_TERMINAL_MANAGER_ACTION_TASK_STATUSES = [
  'permission_request',
  'advisory_needed',
] as const;

export interface TaskSpecInput {
  owner_session_id: string;
  title: string;
  description?: string;
  instructions: string;
  sandbox?: Partial<SandboxPolicy>;
  repo_path?: string;
}

/**
 * Build a structured Task from user input.
 * Validates required fields and applies defaults.
 */
export function buildTask(input: TaskSpecInput): Task {
  if (!input.owner_session_id) {
    throw new Error('owner_session_id is required');
  }
  if (!input.title?.trim()) {
    throw new Error('title is required');
  }
  if (!input.instructions?.trim()) {
    throw new Error('instructions is required');
  }

  const now = new Date().toISOString();

  const sandbox: SandboxPolicy = {
    ...DEFAULT_POLICY,
    ...input.sandbox,
  };

  // Ensure cwd is always set
  if (!sandbox.cwd) {
    sandbox.cwd = process.cwd();
  }

  const task: Task = {
    task_id: createTaskId(),
    owner_session_id: input.owner_session_id,
    status: 'pending',
    title: input.title.trim(),
    description: input.description?.trim(),
    instructions: input.instructions.trim(),
    sandbox,
    repo_path: input.repo_path,
    created_at: now,
    updated_at: now,
  };

  return validateTask(task);
}

/**
 * Validate that a Task meets all structural requirements.
 * Throws on invalid state.
 */
export function validateTask(task: Task): Task {
  if (!task.task_id) throw new Error('task_id must not be empty');
  if (!task.owner_session_id) throw new Error('owner_session_id must not be empty');
  if (!task.title) throw new Error('title must not be empty');
  if (!task.instructions) throw new Error('instructions must not be empty');
  if (!task.sandbox) throw new Error('sandbox policy is required');

  const validStatuses = ['pending', 'running', 'completed', 'failed', 'cancelled', 'blocked_by_policy', 'permission_request', 'suspected_stall', 'no_progress', 'advisory_needed'];
  if (!validStatuses.includes(task.status)) {
    throw new Error(`invalid status: ${task.status}`);
  }

  const validProfiles = ['read_only', 'bounded_write', 'elevated_local'];
  if (!validProfiles.includes(task.sandbox.sandbox_profile)) {
    throw new Error(`invalid sandbox_profile: ${task.sandbox.sandbox_profile}`);
  }

  return task;
}

/**
 * Check whether a Task status represents a terminal state.
 */
export function isTerminal(status: string): boolean {
  return isHardTerminal(status) || isHeuristicTerminal(status);
}

export function isHardTerminal(status: string): boolean {
  return (HARD_TERMINAL_TASK_STATUSES as readonly string[]).includes(status);
}

export function isHeuristicTerminal(status: string): boolean {
  return (HEURISTIC_TERMINAL_TASK_STATUSES as readonly string[]).includes(status);
}

export function isNonTerminalManagerAction(status: string): boolean {
  return (NON_TERMINAL_MANAGER_ACTION_TASK_STATUSES as readonly string[]).includes(status);
}
