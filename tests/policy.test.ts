import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { buildTask, validateTask, isTerminal } from '../src/task-builder.js';
import { DEFAULT_POLICY } from '../src/types.js';

describe('policy / task-builder', () => {
  const sessionId = randomUUID();

  it('buildTask creates a valid task with defaults', () => {
    const task = buildTask({
      owner_session_id: sessionId,
      title: 'Fix bug',
      instructions: 'Find and fix the race condition in queue.ts',
    });

    expect(task.task_id).toBeTruthy();
    expect(task.owner_session_id).toBe(sessionId);
    expect(task.status).toBe('pending');
    expect(task.sandbox.sandbox_profile).toBe('bounded_write');
    expect(task.sandbox.allowed_tools).toEqual(DEFAULT_POLICY.allowed_tools);
    expect(task.sandbox.cwd).toBeTruthy();
    expect(task.created_at).toBeTruthy();
    expect(task.updated_at).toBeTruthy();
  });

  it('buildTask accepts custom sandbox policy', () => {
    const task = buildTask({
      owner_session_id: sessionId,
      title: 'Read-only review',
      instructions: 'Review the code',
      sandbox: {
        sandbox_profile: 'read_only',
        allowed_tools: ['Read', 'Grep'],
        cwd: '/custom/path',
        allowed_paths: ['/custom/path'],
        forbidden_paths: ['/custom/path/secrets'],
        test_commands: ['npm test'],
      },
    });

    expect(task.sandbox.sandbox_profile).toBe('read_only');
    expect(task.sandbox.allowed_tools).toEqual(['Read', 'Grep']);
    expect(task.sandbox.cwd).toBe('/custom/path');
    expect(task.sandbox.allowed_paths).toEqual(['/custom/path']);
    expect(task.sandbox.forbidden_paths).toEqual(['/custom/path/secrets']);
    expect(task.sandbox.test_commands).toEqual(['npm test']);
  });

  it('buildTask rejects empty owner_session_id', () => {
    expect(() =>
      buildTask({
        owner_session_id: '',
        title: 'Test',
        instructions: 'Do it',
      }),
    ).toThrow('owner_session_id is required');
  });

  it('buildTask rejects empty title', () => {
    expect(() =>
      buildTask({
        owner_session_id: sessionId,
        title: '',
        instructions: 'Do it',
      }),
    ).toThrow('title is required');
  });

  it('buildTask rejects empty instructions', () => {
    expect(() =>
      buildTask({
        owner_session_id: sessionId,
        title: 'Test',
        instructions: '',
      }),
    ).toThrow('instructions is required');
  });

  it('buildTask supports optional description and repo_path', () => {
    const task = buildTask({
      owner_session_id: sessionId,
      title: 'Test',
      description: 'A longer description',
      instructions: 'Execute',
      repo_path: '/some/repo',
    });

    expect(task.description).toBe('A longer description');
    expect(task.repo_path).toBe('/some/repo');
  });

  it('validateTask rejects missing task_id', () => {
    const task = buildTask({
      owner_session_id: sessionId,
      title: 'Test',
      instructions: 'Do it',
    });
    (task as any).task_id = '';

    expect(() => validateTask(task)).toThrow('task_id must not be empty');
  });

  it('validateTask rejects invalid status', () => {
    const task = buildTask({
      owner_session_id: sessionId,
      title: 'Test',
      instructions: 'Do it',
    });
    (task as any).status = 'invalid_status';

    expect(() => validateTask(task)).toThrow('invalid status');
  });

  it('validateTask rejects invalid sandbox_profile', () => {
    const task = buildTask({
      owner_session_id: sessionId,
      title: 'Test',
      instructions: 'Do it',
    });
    (task as any).sandbox.sandbox_profile = 'super_admin';

    expect(() => validateTask(task)).toThrow('invalid sandbox_profile');
  });

  it('validateTask accepts all valid sandbox profiles', () => {
    for (const profile of ['read_only', 'bounded_write', 'elevated_local'] as const) {
      const task = buildTask({
        owner_session_id: sessionId,
        title: 'Test',
        instructions: 'Do it',
        sandbox: { sandbox_profile: profile },
      });
      expect(() => validateTask(task)).not.toThrow();
    }
  });

  it('validateTask accepts valid task', () => {
    const task = buildTask({
      owner_session_id: sessionId,
      title: 'Test',
      instructions: 'Do it',
    });
    expect(() => validateTask(task)).not.toThrow();
  });

  describe('isTerminal', () => {
    it('returns true for terminal statuses', () => {
      expect(isTerminal('completed')).toBe(true);
      expect(isTerminal('failed')).toBe(true);
      expect(isTerminal('cancelled')).toBe(true);
      expect(isTerminal('blocked_by_policy')).toBe(true);
    });

    it('returns false for non-terminal statuses', () => {
      expect(isTerminal('pending')).toBe(false);
      expect(isTerminal('running')).toBe(false);
      expect(isTerminal('permission_request')).toBe(false);
    });
  });
});
