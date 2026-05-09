import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { normalizeWorkerOutput } from '../src/normalizer.js';
import type { PermissionRequest } from '../src/types.js';

describe('permission_request detection', () => {
  const taskId = randomUUID();

  it('detects "requires your explicit approval" as permission_request', () => {
    const rawOutput = [
      'Let me edit this file.',
      '',
      'This action requires your explicit approval.',
      'You can approve or deny this request.',
    ].join('\n');

    const result = normalizeWorkerOutput(taskId, rawOutput, {
      runner_id: 'test',
      model: 'test-model',
    });

    expect(result.status).toBe('permission_request');
    expect(result.summary).toContain('requires your explicit approval');
  });

  it('detects "approve the pending Edit permission" as permission_request', () => {
    const rawOutput = [
      'The worker wants to modify src/index.ts.',
      'Please approve the pending Edit permission.',
    ].join('\n');

    const result = normalizeWorkerOutput(taskId, rawOutput);

    expect(result.status).toBe('permission_request');
    expect(result.permission_request).toBeDefined();
  });

  it('detects "needs your approval" as permission_request', () => {
    const rawOutput = 'This tool call needs your approval before proceeding.';
    const result = normalizeWorkerOutput(taskId, rawOutput);
    expect(result.status).toBe('permission_request');
  });

  it('detects "pending permission" as permission_request', () => {
    const rawOutput = 'There is a pending permission request for Write access.';
    const result = normalizeWorkerOutput(taskId, rawOutput);
    expect(result.status).toBe('permission_request');
  });

  it('does NOT conflate generic text with permission_request', () => {
    const rawOutput = 'Some random output with no approval keywords.';
    const result = normalizeWorkerOutput(taskId, rawOutput);
    expect(result.status).toBe('failed');
    expect(result.error).toContain('Unparseable');
  });

  it('does NOT conflate parseable JSON with permission_request', () => {
    const rawOutput = [
      '```json',
      JSON.stringify({ status: 'completed', summary: 'All good' }),
      '```',
    ].join('\n');
    const result = normalizeWorkerOutput(taskId, rawOutput);
    expect(result.status).toBe('completed');
  });
});

describe('permission_request structured payload', () => {
  const taskId = randomUUID();

  function detectPermissionRequest(text: string): PermissionRequest | null {
    const result = normalizeWorkerOutput(taskId, text);
    return result.permission_request ?? null;
  }

  it('has requested_permissions array', () => {
    const raw = 'Please approve the pending Edit permission.';
    const req = detectPermissionRequest(raw);
    expect(req).not.toBeNull();
    expect(Array.isArray(req!.requested_permissions)).toBe(true);
    expect(req!.requested_permissions.length).toBeGreaterThanOrEqual(1);
    expect(req!.requested_permissions).toContain('Edit');
  });

  it('extracts multiple permissions from combined text', () => {
    const raw = [
      'The worker wants Edit permission and Write permission.',
      'Please approve the pending permissions.',
    ].join('\n');
    const req = detectPermissionRequest(raw);
    expect(req).not.toBeNull();
    expect(req!.requested_permissions).toContain('Edit');
    expect(req!.requested_permissions).toContain('Write');
  });

  it('has a human-readable reason', () => {
    const raw = 'This action requires your explicit approval.';
    const req = detectPermissionRequest(raw);
    expect(req).not.toBeNull();
    expect(typeof req!.reason).toBe('string');
    expect(req!.reason.length).toBeGreaterThan(0);
  });

  it('has next_step string', () => {
    const raw = 'requires your explicit approval';
    const req = detectPermissionRequest(raw);
    expect(req).not.toBeNull();
    expect(typeof req!.next_step).toBe('string');
    expect(req!.next_step.length).toBeGreaterThan(0);
  });

  it('has options array with expected choices', () => {
    const raw = 'requires your explicit approval';
    const req = detectPermissionRequest(raw);
    expect(req).not.toBeNull();
    expect(req!.options).toContain('approve_permissions');
    expect(req!.options).toContain('retry_read_only');
    expect(req!.options).toContain('cancel_task');
  });
});

describe('no generic unparseable failure for permission_request', () => {
  const taskId = randomUUID();

  it('permission_request text yields status=permission_request not status=failed', () => {
    const rawOutput = 'This action requires your explicit approval.';
    const result = normalizeWorkerOutput(taskId, rawOutput);
    expect(result.status).toBe('permission_request');
    expect(result.status).not.toBe('failed');
  });

  it('error field is not set for permission_request', () => {
    const rawOutput = 'Please approve the pending Edit permission.';
    const result = normalizeWorkerOutput(taskId, rawOutput);
    expect(result.error).toBeUndefined();
  });

  it('raw output is preserved as a log artifact', () => {
    const rawOutput = 'needs your approval\nsome details';
    const result = normalizeWorkerOutput(taskId, rawOutput);
    const hasLogArtifact = result.artifacts.some(
      (a) => a.type === 'log' && a.path === 'worker-output.txt' && a.content === rawOutput,
    );
    expect(hasLogArtifact).toBe(true);
  });

  it('permission-request.txt summary artifact is present', () => {
    const rawOutput = 'requires your explicit approval';
    const result = normalizeWorkerOutput(taskId, rawOutput);
    const hasSummary = result.artifacts.some(
      (a) => a.path === 'permission-request.txt' && a.type === 'summary',
    );
    expect(hasSummary).toBe(true);
  });
});

describe('isTerminal for permission_request', () => {
  it('permission_request is not treated as terminal', async () => {
    const { isTerminal } = await import('../src/task-builder.js');
    expect(isTerminal('permission_request')).toBe(false);
  });
});
