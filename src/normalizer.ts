import type { TaskResult, ResultStatus, Artifact, PermissionRequest } from './types.js';

/**
 * Patterns that indicate a harness permission request.
 * The harness (e.g. Claude CLI) has blocked on user approval.
 * Compact and inspectable — add patterns here as needed.
 */
const PERMISSION_REQUEST_PATTERNS = [
  /requires your explicit approval/i,
  /approve the pending \w+ permission/i,
  /needs your approval/i,
  /pending permission/i,
];

/**
 * Normalize raw worker CLI output into a structured TaskResult.
 *
 * Attempts to parse a JSON block from the output. Falls back to detecting
 * harness permission requests, then wraps as a log artifact.
 */
export function normalizeWorkerOutput(
  taskId: string,
  rawOutput: string,
  defaults?: {
    runner_id?: string;
    model?: string;
  },
): TaskResult {
  const now = new Date().toISOString();

  // Try to extract JSON block from worker output
  const parsed = extractJSON(rawOutput);

  if (parsed) {
    return buildStructuredResult(taskId, parsed, rawOutput, now, defaults);
  }

  // Check for harness permission request BEFORE falling to generic failure
  const permissionReq = detectPermissionRequest(rawOutput);
  if (permissionReq) {
    return {
      task_id: taskId,
      status: 'permission_request',
      summary: `Worker blocked awaiting permission: ${permissionReq.reason}`,
      artifacts: [
        {
          path: 'worker-output.txt',
          content: rawOutput,
          type: 'log',
        },
        {
          path: 'permission-request.txt',
          content: permissionReq.reason,
          type: 'summary',
        },
      ],
      metadata: {
        runner_id: defaults?.runner_id || 'unknown',
        model: defaults?.model || 'unknown',
        started_at: now,
        completed_at: now,
      },
      permission_request: permissionReq,
    };
  }

  // Fallback: wrap raw output as a log artifact
  return {
    task_id: taskId,
    status: 'failed',
    summary: 'Worker did not return structured output. Raw output captured as artifact.',
    artifacts: [
      {
        path: 'worker-output.txt',
        content: rawOutput,
        type: 'log',
      },
    ],
    metadata: {
      runner_id: defaults?.runner_id || 'unknown',
      model: defaults?.model || 'unknown',
      started_at: now,
      completed_at: now,
    },
    error: 'Unparseable worker output — no JSON result block found',
  };
}

/**
 * Detect a harness permission request in raw output text.
 * Returns a structured PermissionRequest if found, or null.
 */
function detectPermissionRequest(rawOutput: string): PermissionRequest | null {
  const lines = rawOutput.split('\n').filter(Boolean);
  const matchedLines: string[] = [];

  for (const line of lines) {
    if (PERMISSION_REQUEST_PATTERNS.some((p) => p.test(line))) {
      matchedLines.push(line.trim());
    }
  }

  if (matchedLines.length === 0) return null;

  // Extract permission names from the full output (names may be on
  // non-matching lines, e.g. "Edit permission" on a preceding line)
  const permissions = extractPermissions(rawOutput);

  return {
    requested_permissions: permissions,
    reason: matchedLines.join(' | '),
    next_step: 'Manager must approve or reject the requested permissions',
    options: ['approve_permissions', 'retry_read_only', 'cancel_task'],
  };
}

/**
 * Extract permission names from approval text.
 * Looks for patterns like "Edit permission", "Write permission".
 * Filters out common stopwords that aren't actual permission names.
 */
function extractPermissions(text: string): string[] {
  const permMatch = text.match(/(\w+)\s+permission/gi);
  if (!permMatch) return ['unknown'];
  const STOP_WORDS = new Set(['pending', 'the', 'a', 'an', 'any', 'this', 'that', 'all', 'your']);
  const permissions = [...new Set(
    permMatch.map((m) => m.replace(/\s+permission/i, '')),
  )].filter((p) => !STOP_WORDS.has(p.toLowerCase()));
  return permissions.length > 0 ? permissions : ['unknown'];
}

/**
 * Extract a JSON object from text that might contain markdown fences.
 */
function extractJSON(text: string): Record<string, unknown> | null {
  // Try to find a JSON block inside ```json ... ``` fences
  const fenceMatch = text.match(/```json\s*\n?([\s\S]*?)```/);
  if (fenceMatch) {
    try {
      return JSON.parse(fenceMatch[1].trim());
    } catch {
      // Fall through to full-text parse
    }
  }

  // Try to find any JSON object in the text
  const objectMatch = text.match(/\{[\s\S]*\}/);
  if (objectMatch) {
    try {
      return JSON.parse(objectMatch[0]);
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Build a structured TaskResult from parsed JSON fields.
 */
function buildStructuredResult(
  taskId: string,
  parsed: Record<string, unknown>,
  rawOutput: string,
  now: string,
  defaults?: { runner_id?: string; model?: string },
): TaskResult {
  const status = normalizeStatus(parsed.status);
  const artifacts = buildArtifacts(parsed, rawOutput);

  const result: TaskResult = {
    task_id: taskId,
    status,
    summary: (parsed.summary as string) || 'No summary provided',
    artifacts,
    metadata: {
      runner_id: defaults?.runner_id || 'claude-runner',
      model: defaults?.model || 'unknown',
      started_at: now,
      completed_at: now,
    },
    error: status === 'failed' ? (parsed.error as string) || (parsed.blocked_reason as string) : undefined,
    blocked_reason: status === 'blocked_by_policy' ? (parsed.blocked_reason as string) : undefined,
  };

  // Surface parsed permission_request payload if status matches
  if (status === 'permission_request' && parsed.permission_request) {
    result.permission_request = parsed.permission_request as PermissionRequest;
  }

  return result;
}

function normalizeStatus(raw: unknown): ResultStatus {
  if (raw === 'completed') return 'completed';
  if (raw === 'blocked_by_policy') return 'blocked_by_policy';
  if (raw === 'cancelled') return 'cancelled';
  if (raw === 'permission_request') return 'permission_request';
  return 'failed';
}

function buildArtifacts(parsed: Record<string, unknown>, rawOutput: string): Artifact[] {
  const artifacts: Artifact[] = [];

  // Always include raw output as a log
  artifacts.push({
    path: 'worker-output.txt',
    content: rawOutput,
    type: 'log',
  });

  // Extract diffs if present
  const diffs = parsed.diffs as Record<string, string> | undefined;
  if (diffs && typeof diffs === 'object') {
    for (const [filePath, diffContent] of Object.entries(diffs)) {
      if (typeof diffContent === 'string') {
        artifacts.push({
          path: filePath,
          content: diffContent,
          type: 'diff',
        });
      }
    }
  }

  // Extract logs section
  const logs = parsed.logs as string | undefined;
  if (typeof logs === 'string' && logs.trim()) {
    artifacts.push({
      path: 'execution.log',
      content: logs,
      type: 'log',
    });
  }

  // Extract test results
  const testResults = parsed.test_results as string | undefined;
  if (typeof testResults === 'string' && testResults.trim()) {
    artifacts.push({
      path: 'test-results.txt',
      content: testResults,
      type: 'file',
    });
  }

  // Extract summary as an artifact too
  const summary = parsed.summary as string | undefined;
  if (typeof summary === 'string' && summary.trim()) {
    artifacts.push({
      path: 'summary.txt',
      content: summary,
      type: 'summary',
    });
  }

  return artifacts;
}
