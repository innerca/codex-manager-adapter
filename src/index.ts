#!/usr/bin/env node

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ErrorCode,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import { randomUUID } from 'node:crypto';
import type { SandboxPolicy, Task } from './types.js';
import { buildTask, isNonTerminalManagerAction, isTerminal } from './task-builder.js';
import { buildMemoryPack } from './memory-pack.js';
import { ClaudeRunner } from './runner.js';
import { normalizeWorkerOutput } from './normalizer.js';
import { reconcileSessionTasks } from './reconciler.js';
import { Watchdog } from './watchdog.js';
import {
  saveTask, getTask, updateTask,
  listTasksBySession, attachTask as storeAttach,
  saveResult, getResult,
  saveWorker, getWorker, updateWorker,
  listWorkersBySession,
  saveArtifact,
  appendEvent, getEvents,
  archiveTask as storeArchiveTask,
  updateTaskRuntime,
  deleteWorkerOutput,
  listNotifications,
  acknowledgeNotification as storeAckNotification,
  listActiveTasksBySession,
  appendControlPlaneLog,
  appendControlPlaneLogForTask,
  ensureNotificationForTask,
  readSessionFeed,
} from './store.js';

// ── Session ─────────────────────────────────────────────────────────────────

/**
 * Each MCP server instance is one Codex session.
 * This ID is the ownership anchor for all tasks and workers created here.
 */
const MANAGER_SESSION_ID = randomUUID();

// ── Runner ──────────────────────────────────────────────────────────────────

const watchdog = new Watchdog(MANAGER_SESSION_ID);
const runner = new ClaudeRunner({ watchdog });

// ── Server Setup ────────────────────────────────────────────────────────────

const server = new Server(
  {
    name: 'codex-manager-adapter',
    version: '0.1.0',
  },
  {
    capabilities: {
      tools: {},
    },
  },
);

// ── Tool Definitions ────────────────────────────────────────────────────────

interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => Promise<unknown>;
}

const TOOLS: ToolDef[] = [
  // ──────────── spawn_worker ────────────
  {
    name: 'spawn_worker',
    description:
      'Create a new worker without assigning a task. ' +
      'Returns worker_id for later use with delegate_task or terminate_worker.',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string', description: 'Worker model override (default uses server config)' },
      },
    },
    handler: async (args) => {
      const model = (args.model as string) || undefined;
      const config = model ? { model } : undefined;
      const localRunner = config ? new ClaudeRunner(config) : runner;
      const dummyTask: Task = {
        task_id: '__spawn__',
        owner_session_id: MANAGER_SESSION_ID,
        status: 'pending',
        title: 'Worker spawn placeholder',
        instructions: '',
        sandbox: { cwd: '', allowed_paths: [], forbidden_paths: [], allowed_tools: [], test_commands: [], sandbox_profile: 'bounded_write' },
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      const workerId = await localRunner.start(dummyTask);
      return { worker_id: workerId, session_id: MANAGER_SESSION_ID };
    },
  },

  // ──────────── delegate_task ────────────
  {
    name: 'delegate_task',
    description:
      'Create a task, spawn a worker, and submit work asynchronously. ' +
      'Returns immediately with task_id and worker_id. ' +
      'Use get_task_result or list_my_tasks to check completion.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short task title' },
        description: { type: 'string', description: 'Optional longer description' },
        instructions: { type: 'string', description: 'Detailed instructions for the worker' },
        repo_path: { type: 'string', description: 'Absolute repo path (for memory pack and sandbox cwd)' },
        sandbox: {
          type: 'object',
          properties: {
            cwd: { type: 'string' },
            sandbox_profile: { type: 'string', enum: ['read_only', 'bounded_write', 'elevated_local'] },
            allowed_paths: { type: 'array', items: { type: 'string' } },
            forbidden_paths: { type: 'array', items: { type: 'string' } },
            allowed_tools: { type: 'array', items: { type: 'string' } },
            test_commands: { type: 'array', items: { type: 'string' } },
          },
        },
      },
      required: ['title', 'instructions'],
    },
    handler: async (args) => {
      const title = args.title as string;
      const instructions = args.instructions as string;
      const repoPath = args.repo_path as string | undefined;
      const sandboxInput = args.sandbox as Partial<SandboxPolicy> | undefined;

      const task = buildTask({
        owner_session_id: MANAGER_SESSION_ID,
        title,
        description: args.description as string | undefined,
        instructions,
        repo_path: repoPath,
        sandbox: sandboxInput,
      });

      // Use repo_path as sandbox cwd if set and no explicit cwd given
      if (repoPath && !sandboxInput?.cwd) {
        task.sandbox.cwd = repoPath;
      }

      // Save task and record creation event
      task.runtime = { phase: 'queued' };
      await saveTask(task);
      await appendEvent(task.task_id, 'task_created', {
        title: task.title,
        repo_path: task.repo_path,
        sandbox_profile: task.sandbox.sandbox_profile,
      });
      await appendControlPlaneLogForTask(task.task_id, {
        source: 'mcp_server',
        kind: 'task_created',
        status: 'pending',
        summary: 'Delegated task accepted by the local control plane.',
        requires_manager_action: false,
        details: {
          repo_path: task.repo_path,
          sandbox_profile: task.sandbox.sandbox_profile,
        },
      });

      // Build memory pack if repo_path available
      const memoryPack = repoPath ? await buildMemoryPack(repoPath) : undefined;

      // Spawn worker
      const workerId = await runner.start(task);
      await updateTask(task.task_id, { worker_id: workerId, status: 'running' });

      // Register with watchdog for active monitoring
      watchdog.register(task.task_id, workerId);

      // Submit asynchronously (fire-and-forget)
      runner.submit(workerId, instructions, memoryPack).catch((err) => {
        console.error(`[delegate_task] worker ${workerId} failed:`, err.message);
        const now = new Date().toISOString();
        Promise.all([
          updateTask(task.task_id, { status: 'failed' }),
          updateTaskRuntime(task.task_id, { phase: 'done', finished_at: now }),
          appendEvent(task.task_id, 'task_failed', { worker_id: workerId, error: err.message }),
          saveResult(task.task_id, {
            task_id: task.task_id,
            status: 'failed',
            summary: 'Worker submission failed before normal completion handling.',
            artifacts: [],
            metadata: {
              runner_id: 'mcp_server',
              model: 'unknown',
              started_at: task.runtime?.started_at || task.created_at,
              completed_at: now,
            },
            error: err.message,
          }),
        ]).then(() => appendControlPlaneLogForTask(task.task_id, {
          source: 'mcp_server',
          kind: 'task_failed',
          status: 'failed',
          summary: err.message,
          requires_manager_action: true,
          worker_id: workerId,
        })).then(() => {
          ensureNotificationForTask(task.task_id, 'task_failed').catch(() => {});
        }).catch(() => {});
      });

      return {
        task_id: task.task_id,
        worker_id: workerId,
        session_id: MANAGER_SESSION_ID,
      };
    },
  },

  // ──────────── list_my_tasks ────────────
  {
    name: 'list_my_tasks',
    description:
      'List all tasks owned by this session. ' +
      'By default excludes archived tasks. Optionally filter by status or include archived.',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['pending', 'running', 'completed', 'failed', 'cancelled', 'blocked_by_policy', 'permission_request', 'suspected_stall', 'no_progress', 'advisory_needed'],
          description: 'Filter by task status',
        },
        include_archived: {
          type: 'boolean',
          description: 'Include archived tasks in results (default: false)',
        },
      },
    },
    handler: async (args) => {
      const tasks = await listTasksBySession(MANAGER_SESSION_ID);
      const filterStatus = args.status as string | undefined;
      const includeArchived = (args.include_archived as boolean) || false;

      let filtered = tasks;
      if (filterStatus) {
        filtered = filtered.filter((t) => t.status === filterStatus);
      }
      if (!includeArchived) {
        filtered = filtered.filter((t) => !t.archived);
      }

      return {
        session_id: MANAGER_SESSION_ID,
        count: filtered.length,
        tasks: filtered.map((t) => ({
          task_id: t.task_id,
          title: t.title,
          status: t.status,
          worker_id: t.worker_id,
          repo_path: t.repo_path,
          created_at: t.created_at,
          updated_at: t.updated_at,
          archived: t.archived || false,
          runtime: t.runtime || null,
        })),
      };
    },
  },

  // ──────────── list_my_workers ────────────
  {
    name: 'list_my_workers',
    description: 'List all workers owned by this session. Optionally filter by status.',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['idle', 'running', 'completed', 'failed', 'cancelled'],
          description: 'Filter by worker status',
        },
      },
    },
    handler: async (args) => {
      const workers = await listWorkersBySession(MANAGER_SESSION_ID);
      const filterStatus = args.status as string | undefined;
      const filtered = filterStatus
        ? workers.filter((w) => w.status === filterStatus)
        : workers;
      return {
        session_id: MANAGER_SESSION_ID,
        count: filtered.length,
        workers: filtered.map((w) => ({
          worker_id: w.worker_id,
          task_id: w.task_id,
          status: w.status,
          model: w.model,
          harness: w.harness,
          created_at: w.created_at,
          updated_at: w.updated_at,
        })),
      };
    },
  },

  // ──────────── get_task_result ────────────
  {
    name: 'get_task_result',
    description: 'Get the result of a task. Returns live status if still running/pending/permission_request, or the full result if completed.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID to query' },
      },
      required: ['task_id'],
    },
    handler: async (args) => {
      const taskId = args.task_id as string;
      const task = await getTask(taskId);
      if (!task) {
        throw new McpError(ErrorCode.InvalidParams, `Task ${taskId} not found`);
      }

      // Enforce session-owned visibility
      if (task.owner_session_id !== MANAGER_SESSION_ID) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Task ${taskId} is owned by a different session. Use attach_task for cross-session access.`,
        );
      }

      // If not terminal, return live status with runtime metadata
      if (!isTerminal(task.status)) {
        const result = await getResult(taskId);
        const isPermissionRequest = task.status === 'permission_request';
        const isManagerAction = isNonTerminalManagerAction(task.status);
        return {
          task_id: taskId,
          status: task.status,
          runtime: task.runtime || null,
          result: result || null,
          message: isPermissionRequest
            ? 'Task is waiting for manager permission decision. See result.permission_request for details.'
            : isManagerAction
            ? 'Task needs manager attention. Review the structured result and control-plane evidence.'
            : 'Task is still running or pending. Poll again later.',
          session_id: MANAGER_SESSION_ID,
          owner_session_id: task.owner_session_id,
        };
      }

      // If terminal, return result
      // Normalize worker output if no result yet but task is terminal
      let result = await getResult(taskId);
      if (!result && task.worker_id) {
        const worker = await getWorker(task.worker_id);
        const rawOutput = worker ? await runner.fetchArtifacts(worker.worker_id).catch(() => []) : [];
        if (rawOutput.length > 0) {
          result = normalizeWorkerOutput(taskId, rawOutput[0], {
            runner_id: 'claude-runner',
            model: worker?.model,
          });
          await saveResult(taskId, result);
        }
      }

      return {
        task_id: taskId,
        status: task.status,
        owner_session_id: task.owner_session_id,
        result: result || null,
        session_id: MANAGER_SESSION_ID,
      };
    },
  },

  // ──────────── inspect_task_logs ────────────
  {
    name: 'inspect_task_logs',
    description:
      'Read raw worker output logs for a task. ' +
      'Works during running (returns partial output) and after completion. ' +
      'Returns the full text of the worker output file.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID to inspect' },
      },
      required: ['task_id'],
    },
    handler: async (args) => {
      const taskId = args.task_id as string;
      const task = await getTask(taskId);
      if (!task) {
        throw new McpError(ErrorCode.InvalidParams, `Task ${taskId} not found`);
      }

      // Enforce session-owned visibility
      if (task.owner_session_id !== MANAGER_SESSION_ID) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Task ${taskId} is owned by a different session. Use attach_task for cross-session access.`,
        );
      }

      if (!task.worker_id) {
        return { task_id: taskId, logs: '(no worker assigned)' };
      }

      const rawOutput = await runner.fetchArtifacts(task.worker_id);
      return {
        task_id: taskId,
        worker_id: task.worker_id,
        status: task.status,
        runtime: task.runtime || null,
        logs: rawOutput.length > 0 ? rawOutput[0] : '(no output captured)',
        session_id: MANAGER_SESSION_ID,
      };
    },
  },

  // ──────────── get_task_events ────────────
  {
    name: 'get_task_events',
    description:
      'Return the stored event trail for a task. ' +
      'Events record task lifecycle milestones (created, worker_started, output_received, etc.). ' +
      'Enforces the same session ownership rules as other task-read APIs.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID to fetch events for' },
      },
      required: ['task_id'],
    },
    handler: async (args) => {
      const taskId = args.task_id as string;
      const task = await getTask(taskId);
      if (!task) {
        throw new McpError(ErrorCode.InvalidParams, `Task ${taskId} not found`);
      }
      if (task.owner_session_id !== MANAGER_SESSION_ID) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Task ${taskId} is owned by a different session. Use attach_task for cross-session access.`,
        );
      }

      const events = await getEvents(taskId);
      return {
        task_id: taskId,
        event_count: events.length,
        events,
        session_id: MANAGER_SESSION_ID,
      };
    },
  },

  // ──────────── attach_task ────────────
  {
    name: 'attach_task',
    description:
      'Attach to a task owned by another session. ' +
      'Requires the task_id and the original owner_session_id. ' +
      'Returns a read-only view of the task and its result.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID to attach to' },
        owner_session_id: { type: 'string', description: 'Original owner session ID' },
      },
      required: ['task_id', 'owner_session_id'],
    },
    handler: async (args) => {
      const taskId = args.task_id as string;
      const ownerSessionId = args.owner_session_id as string;

      const task = await storeAttach(taskId, ownerSessionId);
      if (!task) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Task ${taskId} not found or owner_session_id does not match.`,
        );
      }

      const result = await getResult(taskId);
      await appendControlPlaneLog({
        owner_session_id: task.owner_session_id,
        task_id: task.task_id,
        worker_id: task.worker_id,
        source: 'mcp_server',
        kind: 'task_attached',
        status: task.status,
        title: task.title,
        summary: 'Task attached read-only from a different session.',
        requires_manager_action: false,
        details: {
          original_owner_session_id: ownerSessionId,
          attached_by_session_id: MANAGER_SESSION_ID,
        },
      });

      return {
        task: {
          task_id: task.task_id,
          title: task.title,
          description: task.description,
          status: task.status,
          worker_id: task.worker_id,
          repo_path: task.repo_path,
          owner_session_id: task.owner_session_id,
          created_at: task.created_at,
          updated_at: task.updated_at,
        },
        result: result || null,
        note: 'Attached task is read-only. Use the original session to modify or terminate.',
      };
    },
  },

  // ──────────── terminate_worker ────────────
  {
    name: 'terminate_worker',
    description: 'Cancel a running worker by its worker_id.',
    inputSchema: {
      type: 'object',
      properties: {
        worker_id: { type: 'string', description: 'Worker ID to terminate' },
        reason: { type: 'string', description: 'Optional reason for termination' },
      },
      required: ['worker_id'],
    },
    handler: async (args) => {
      const workerId = args.worker_id as string;
      const worker = await getWorker(workerId);
      if (!worker) {
        throw new McpError(ErrorCode.InvalidParams, `Worker ${workerId} not found`);
      }

      // runner.cancel() handles all state: worker→cancelled, task→cancelled,
      // result→cancelled, runtime→shutting_down, worker_cancel_requested + task_cancelled events.
      const reason = (args.reason as string) || 'terminated by manager';
      await runner.cancel(workerId);

      return {
        worker_id: workerId,
        task_id: worker.task_id,
        status: 'cancelled',
        reason,
        session_id: MANAGER_SESSION_ID,
      };
    },
  },

  // ──────────── apply_task_patch ────────────
  {
    name: 'apply_task_patch',
    description:
      'Apply a completed task\'s patch artifacts to the repository. ' +
      'Saves each diff artifact to an artifacts/diffs/ directory under the task. ' +
      'The manager retains final review authority.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID to apply' },
        target_dir: { type: 'string', description: 'Target directory for applying patches (default: task sandbox cwd)' },
      },
      required: ['task_id'],
    },
    handler: async (args) => {
      const taskId = args.task_id as string;
      const task = await getTask(taskId);
      if (!task) {
        throw new McpError(ErrorCode.InvalidParams, `Task ${taskId} not found`);
      }

      const result = await getResult(taskId);
      if (!result) {
        throw new McpError(ErrorCode.InvalidParams, `Task ${taskId} has no result to apply`);
      }

      if (result.status !== 'completed') {
        throw new McpError(ErrorCode.InvalidParams, `Task ${taskId} status is ${result.status}, not completed`);
      }

      const targetDir = (args.target_dir as string) || task.sandbox.cwd || process.cwd();
      const diffArtifacts = result.artifacts.filter((a) => a.type === 'diff');
      const applied: string[] = [];

      for (const artifact of diffArtifacts) {
        // Save the diff to a patch file
        const patchPath = `diffs/${artifact.path.replace(/[/\\]/g, '_')}.patch`;
        await saveArtifact(taskId, patchPath, artifact.content);
        applied.push(patchPath);
      }

      return {
        task_id: taskId,
        applied_patches: applied,
        count: applied.length,
        note: 'Patches saved to task artifacts. Review before applying to working tree.',
        session_id: MANAGER_SESSION_ID,
      };
    },
  },

  // ──────────── reject_task ────────────
  {
    name: 'reject_task',
    description: 'Reject a task result. Records the rejection reason and keeps artifacts for inspection.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID to reject' },
        reason: { type: 'string', description: 'Why the result was rejected' },
      },
      required: ['task_id'],
    },
    handler: async (args) => {
      const taskId = args.task_id as string;
      const reason = (args.reason as string) || 'Rejected by manager';

      const task = await getTask(taskId);
      if (!task) {
        throw new McpError(ErrorCode.InvalidParams, `Task ${taskId} not found`);
      }

      await saveArtifact(taskId, 'review/rejection-reason.txt', reason);

      return {
        task_id: taskId,
        status: 'rejected',
        reason,
        note: 'Task result rejected. Artifacts preserved for inspection.',
        session_id: MANAGER_SESSION_ID,
      };
    },
  },

  // ──────────── archive_task ────────────
  {
    name: 'archive_task',
    description:
      'Archive a terminal task: marks it as archived and optionally removes ' +
      'bulky worker output files to save space. ' +
      'Task, result, and event metadata are preserved for later inspection. ' +
      'Only terminal tasks (completed/failed/cancelled/blocked_by_policy) can be archived.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID to archive' },
        keep_output: { type: 'boolean', description: 'Keep worker output file (default: false, remove to save space)' },
      },
      required: ['task_id'],
    },
    handler: async (args) => {
      const taskId = args.task_id as string;
      const keepOutput = (args.keep_output as boolean) || false;

      const task = await getTask(taskId);
      if (!task) {
        throw new McpError(ErrorCode.InvalidParams, `Task ${taskId} not found`);
      }
      if (task.owner_session_id !== MANAGER_SESSION_ID) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Task ${taskId} is owned by a different session. Use attach_task for cross-session access.`,
        );
      }

      const archived = await storeArchiveTask(taskId, { keepOutput });
      if (!archived) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Task ${taskId} cannot be archived (not found or not in terminal state).`,
        );
      }

      await appendEvent(taskId, 'task_completed', {
        action: 'archived',
        keep_output: keepOutput,
      });

      return {
        task_id: taskId,
        archived: true,
        status: archived.status,
        note: keepOutput
          ? 'Task archived with full output preserved.'
          : 'Task archived. Worker output removed to save space. Task metadata and events preserved.',
        session_id: MANAGER_SESSION_ID,
      };
    },
  },
];

// ── Notification / Inbox tools ─────────────────────────────────────────

/**
 * List manager-visible notifications for this session.
 * Notifications are generated when a task reaches a terminal or
 * decision-required state (completed, failed, cancelled, permission_request).
 */
TOOLS.push({
  name: 'list_notifications',
  description:
    'List manager-visible notifications for this session. ' +
    'Optionally filter to unread only.',
  inputSchema: {
    type: 'object',
    properties: {
      unread_only: {
        type: 'boolean',
        description: 'When true, only return unread notifications (default: false)',
      },
    },
  },
  handler: async (args) => {
    const unreadOnly = (args.unread_only as boolean) || false;
    const notifications = await listNotifications(MANAGER_SESSION_ID, unreadOnly);
    return {
      session_id: MANAGER_SESSION_ID,
      count: notifications.length,
      unread_count: notifications.filter((n) => n.read_at === null).length,
      notifications: notifications.map((n) => ({
        notification_id: n.notification_id,
        task_id: n.task_id,
        worker_id: n.worker_id,
        kind: n.kind,
        status: n.status,
        title: n.title,
        summary: n.summary,
        created_at: n.created_at,
        read_at: n.read_at,
      })),
    };
  },
});

/**
 * Mark a notification as read.
 * Enforces session ownership — only the owning session may acknowledge.
 */
TOOLS.push({
  name: 'acknowledge_notification',
  description:
    'Mark a notification as read. ' +
    'Enforces session ownership — only the owning session may acknowledge.',
  inputSchema: {
    type: 'object',
    properties: {
      notification_id: { type: 'string', description: 'Notification ID to acknowledge' },
    },
    required: ['notification_id'],
  },
  handler: async (args) => {
    const notificationId = args.notification_id as string;
    const updated = await storeAckNotification(notificationId, MANAGER_SESSION_ID);
    if (!updated) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Notification ${notificationId} not found or not owned by this session.`,
      );
    }
    return {
      notification_id: notificationId,
      acknowledged: true,
      read_at: updated.read_at,
      session_id: MANAGER_SESSION_ID,
    };
  },
});

// ──────────── reconcile_tasks ────────────
TOOLS.push({
  name: 'reconcile_tasks',
  description:
    'Check active tasks for this session and reconcile any that are stalled or making no progress. ' +
    'Stalled tasks → suspected_stall; no-progress tasks → no_progress. ' +
    'Both produce structured results, events, and manager-visible notifications. ' +
    'Worker state is converged to match. ' +
    'Idempotent — repeated calls do not duplicate notifications.',
  inputSchema: {
    type: 'object',
    properties: {},
  },
  handler: async () => {
    await watchdog.prune();

    const ready = watchdog.readyForSweep();
    const tasks: Task[] = [];
    for (const entry of ready) {
      const task = await getTask(entry.task_id);
      if (task) tasks.push(task);
    }

    const results = await reconcileSessionTasks(tasks, watchdog);

    const converged = results.filter((r) => r.matched);
    const notMatched = results.filter((r) => !r.matched && r.action !== 'task_missing');

    return {
      session_id: MANAGER_SESSION_ID,
      total_assessed: results.length,
      converged_count: converged.length,
      no_match_count: notMatched.length,
      task_missing_count: results.filter((r) => r.action === 'task_missing').length,
      converged: converged.map((r) => ({
        task_id: r.task_id,
        action: r.action,
        rule_id: r.rule_id,
        reason_code: r.reason_code,
        summary: r.summary,
      })),
      no_match: notMatched.map((r) => ({
        task_id: r.task_id,
        summary: r.summary,
      })),
    };
  },
});

// ──────────── inspect_manager_feed ────────────
TOOLS.push({
  name: 'inspect_manager_feed',
  description:
    'Read the session-scoped control-plane feed for this manager session. ' +
    'Returns parsed lifecycle entries (newest first) with major milestones such as ' +
    'task_created, worker_started, task_completed, permission_requested, ' +
    'suspected_stall, no_progress, and advisory_needed. ' +
    'Use this tool first when deciding whether to intervene. ' +
    'For full evidence, fall through to get_task_events or inspect_task_logs. ' +
    'Optional filters: limit, task_id, kind, requires_manager_action. ' +
    'Returns an empty list when the feed file does not exist yet.',
  inputSchema: {
    type: 'object',
    properties: {
      limit: {
        type: 'number',
        description: 'Maximum entries to return (newest first)',
      },
      task_id: {
        type: 'string',
        description: 'Filter to entries for a specific task',
      },
      kind: {
        type: 'string',
        enum: [
          'task_created',
          'task_attached',
          'worker_started',
          'task_completed',
          'task_failed',
          'task_cancelled',
          'task_blocked',
          'permission_requested',
          'task_stalled',
          'task_no_progress',
          'task_advisory',
          'task_archived',
          'notification_acknowledged',
        ],
        description: 'Filter to entries of a specific lifecycle kind',
      },
      requires_manager_action: {
        type: 'boolean',
        description: 'When true, only return entries that require manager action. When false, only return informational entries.',
      },
    },
  },
  handler: async (args) => {
    const limit = args.limit as number | undefined;
    const taskId = args.task_id as string | undefined;
    const kind = args.kind as string | undefined;
    const requiresAction = args.requires_manager_action as boolean | undefined;

    const entries = await readSessionFeed(MANAGER_SESSION_ID, {
      limit: limit && limit > 0 ? limit : undefined,
      task_id: taskId,
      kind: kind as import('./types.js').ControlPlaneLogKind | undefined,
      requires_manager_action: requiresAction,
    });

    return {
      session_id: MANAGER_SESSION_ID,
      count: entries.length,
      entries: entries.map((e) => ({
        entry_id: e.entry_id,
        timestamp: e.timestamp,
        task_id: e.task_id,
        worker_id: e.worker_id,
        source: e.source,
        kind: e.kind,
        status: e.status,
        title: e.title,
        summary: e.summary,
        requires_manager_action: e.requires_manager_action,
        details: e.details,
      })),
    };
  },
});

// ── Register Tools ──────────────────────────────────────────────────────────

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema as {
      type: 'object';
      properties?: Record<string, unknown>;
      required?: string[];
    },
  })),
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) {
    throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
  }
  try {
    const result = await tool.handler(args || {});
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(result, null, 2),
        },
      ],
    };
  } catch (err) {
    if (err instanceof McpError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    throw new McpError(ErrorCode.InternalError, message);
  }
});

// ── Start ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);

  // Register any active tasks created by this session before the sweep starts.
  // In the current architecture each MCP server instance has a fresh random
  // session ID, so there are no prior-session tasks to recover. This call
  // catches the edge case where delegate_task was called before the sweep
  // interval was established (between server start and first sweep tick).
  const activeTasks = await listActiveTasksBySession(MANAGER_SESSION_ID);
  for (const t of activeTasks) {
    watchdog.register(t.task_id, t.worker_id);
  }

  // Start automatic sweep over active watch entries.
  // Only checks watches whose cooldown has expired; prunes invalid entries.
  watchdog.startSweep(async () => {
    await watchdog.prune();
    const ready = watchdog.readyForSweep();
    if (ready.length === 0) return;
    const tasks: Task[] = [];
    for (const entry of ready) {
      const task = await getTask(entry.task_id);
      if (task && !task.archived && !isTerminal(task.status)) {
        tasks.push(task);
      } else {
        watchdog.unregister(entry.task_id);
      }
    }
    const results = await reconcileSessionTasks(tasks, watchdog);
    for (const r of results) {
      if (!r.matched) {
        watchdog.incrementIdle(r.task_id);
      }
    }
  });

  console.error(`[codex-manager-adapter] started session=${MANAGER_SESSION_ID}`);
}

main().catch((err) => {
  console.error('[codex-manager-adapter] fatal:', err);
  process.exit(1);
});
