import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Task, MemoryPack } from '../src/types.js';
import { buildWorkerPrompt, ClaudeRunner } from '../src/runner.js';
import { DEFAULT_POLICY } from '../src/types.js';

function makeTask(overrides?: Partial<Task>): Task {
  return {
    task_id: randomUUID(),
    owner_session_id: randomUUID(),
    status: 'running',
    title: 'Test task',
    description: 'A test task for prompt building',
    instructions: 'Do the thing',
    sandbox: {
      cwd: '/workspace/test-repo',
      allowed_paths: ['/workspace/test-repo/src'],
      forbidden_paths: ['/workspace/test-repo/secrets'],
      allowed_tools: ['Read', 'Write', 'Bash'],
      test_commands: ['npm test'],
      sandbox_profile: 'bounded_write',
    },
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

describe('buildWorkerPrompt', () => {
  it('includes sandbox constraints when task is provided', () => {
    const task = makeTask();
    const prompt = buildWorkerPrompt('Do the work', undefined, task);

    expect(prompt).toContain('Sandbox Constraints');
    expect(prompt).toContain('/workspace/test-repo');
    expect(prompt).toContain('Working directory: /workspace/test-repo');
    expect(prompt).toContain('Allowed paths: /workspace/test-repo/src');
    expect(prompt).toContain('Forbidden paths: /workspace/test-repo/secrets');
    expect(prompt).toContain('Allowed tools: Read, Write, Bash');
    expect(prompt).toContain('Sandbox profile: bounded_write');
    expect(prompt).toContain('Do the work');
  });

  it('includes task title and description in prompt', () => {
    const task = makeTask({ title: 'Fix race condition', description: 'Investigate and fix the race in queue.ts' });
    const prompt = buildWorkerPrompt('Debug the queue', undefined, task);

    expect(prompt).toContain('Task: Fix race condition');
    expect(prompt).toContain('Investigate and fix the race in queue.ts');
  });

  it('works without task (no sandbox section)', () => {
    const prompt = buildWorkerPrompt('Do the work');
    expect(prompt).toContain('Instructions');
    expect(prompt).toContain('Do the work');
    expect(prompt).not.toContain('Sandbox Constraints');
    expect(prompt).not.toContain('Working directory:');
  });

  it('includes memory pack when provided', () => {
    const memoryPack: MemoryPack = {
      entries: [
        { source: 'CLAUDE.md', content: '# Project rules' },
      ],
      formatted: '# Project rules\n\nSome rules here',
    };
    const prompt = buildWorkerPrompt('Do the work', memoryPack);

    expect(prompt).toContain('Repo Context');
    expect(prompt).toContain('Some rules here');
  });

  it('includes rules section', () => {
    const prompt = buildWorkerPrompt('Do the work');
    expect(prompt).toContain('## Rules');
    expect(prompt).toContain('Work within allowed paths');
    expect(prompt).toContain('Do not auto-commit, auto-merge, auto-push');
  });

  it('includes output format section', () => {
    const prompt = buildWorkerPrompt('Do the work');
    expect(prompt).toContain('## Output Format');
    expect(prompt).toContain('"status": "completed"');
  });
});

describe('ClaudeRunner', () => {
  it('resolves config from env vars', () => {
    process.env.CODEX_WORKER_COMMAND = 'custom-claude';
    process.env.CODEX_WORKER_MODEL = 'custom-model';

    const runner = new ClaudeRunner();
    expect((runner as any).config.command).toBe('custom-claude');
    expect((runner as any).config.model).toBe('custom-model');

    delete process.env.CODEX_WORKER_COMMAND;
    delete process.env.CODEX_WORKER_MODEL;
  });

  it('accepts constructor override for config', () => {
    const runner = new ClaudeRunner({ command: 'my-claude', model: 'my-model' });
    expect((runner as any).config.command).toBe('my-claude');
    expect((runner as any).config.model).toBe('my-model');
  });

  it('start creates a worker with task_id', async () => {
    const task = makeTask();
    const runner = new ClaudeRunner({ command: 'echo', model: 'test' });
    const workerId = await runner.start(task);
    expect(workerId).toBeTruthy();
    expect(typeof workerId).toBe('string');
  });

  it('has expected capabilities', () => {
    const runner = new ClaudeRunner();
    expect(runner.capabilities.supports_artifacts).toBe(true);
    expect(runner.capabilities.supports_cancel).toBe(true);
    expect(runner.capabilities.supports_poll).toBe(true);
    expect(runner.capabilities.max_concurrency).toBe(1);
  });
});
