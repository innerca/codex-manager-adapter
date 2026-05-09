import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Task } from '../src/types.js';
import { deriveFacts, evaluateRules } from '../src/rules.js';

function makeTask(overrides?: Partial<Task>): Task {
  return {
    task_id: randomUUID(),
    owner_session_id: randomUUID(),
    status: 'running',
    title: 'Rules unit test',
    instructions: 'Test',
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

describe('rules: no-match path', () => {
  it('healthy active task with no matching rule returns no-match', () => {
    const recent = new Date().toISOString();
    const task = makeTask({
      status: 'running',
      runtime: { phase: 'running', started_at: recent, last_output_at: recent },
    });
    const facts = deriveFacts(task, true);
    const decision = evaluateRules(facts);
    // No convergence evidence → no rule matches → matched: false
    expect(decision.matched).toBe(false);
  });
});

describe('rules: feature flag disabling', () => {
  it('orphan worker rule can be disabled via env', () => {
    process.env.CODEX_ENABLE_ORPHAN_WORKER_RULE = 'false';
    try {
      const task = makeTask({ worker_id: 'w-missing' });
      const facts = deriveFacts(task, false);
      const decision = evaluateRules(facts);
      // Orphan worker rule disabled → no rule matches (orphan is the only
      // evidence trigger) → matched: false, task stays active.
      expect(decision.matched).toBe(false);
    } finally {
      delete process.env.CODEX_ENABLE_ORPHAN_WORKER_RULE;
    }
  });

  it('silence stall rules can be disabled via env', () => {
    process.env.CODEX_ENABLE_SILENCE_STALL_RULES = 'false';
    process.env.CODEX_STALL_STARTING_MS = '1';
    try {
      const old = new Date(Date.now() - 5000).toISOString();
      const task = makeTask({
        runtime: { phase: 'starting', started_at: old },
      });
      const facts = deriveFacts(task, true);
      const decision = evaluateRules(facts);
      // starting_timeout should NOT fire; no rule matches
      expect(decision.rule_id).not.toBe('starting_timeout');
    } finally {
      delete process.env.CODEX_ENABLE_SILENCE_STALL_RULES;
      delete process.env.CODEX_STALL_STARTING_MS;
    }
  });

  it('no-progress rule can be disabled via env', () => {
    process.env.CODEX_ENABLE_NO_PROGRESS_RULE = 'false';
    process.env.CODEX_MAX_VALIDATION_ATTEMPTS = '1';
    try {
      const task = makeTask({
        runtime: { phase: 'running', started_at: new Date().toISOString(), last_output_at: new Date().toISOString() },
        validation: {
          validation_attempts: 1,
          last_validation_outcome: 'failed',
          files_changed_since_last_validation: false,
        },
      });
      const facts = deriveFacts(task, true);
      const decision = evaluateRules(facts);
      // Should NOT match no_meaningful_progress
      expect(decision.rule_id).not.toBe('no_meaningful_progress');
    } finally {
      delete process.env.CODEX_ENABLE_NO_PROGRESS_RULE;
      delete process.env.CODEX_MAX_VALIDATION_ATTEMPTS;
    }
  });
});

describe('rules: duplicate notification / event prevention', () => {
  it('terminal task produces no notification on re-evaluation', () => {
    // Terminal tasks are filtered out at the facts layer
    const task = makeTask({ status: 'completed' });
    const facts = deriveFacts(task, false);
    expect(facts.task_terminal).toBe(true);
    const decision = evaluateRules(facts);
    expect(decision.matched).toBe(false);
  });

  it('archived task produces no notification on re-evaluation', () => {
    const task = makeTask({ archived: true });
    const facts = deriveFacts(task, false);
    expect(facts.task_terminal).toBe(true);
    const decision = evaluateRules(facts);
    expect(decision.matched).toBe(false);
  });
});

describe('facts derivation edge cases', () => {
  it('no runtime produces null phase and null time_since_started_ms', () => {
    const task = makeTask({ status: 'pending' });
    const facts = deriveFacts(task, false);
    expect(facts.phase).toBeNull();
    expect(facts.time_since_started_ms).toBeNull();
    expect(facts.time_since_last_output_ms).toBeNull();
    expect(facts.has_any_output).toBe(false);
  });

  it('has_any_output is true when last_output_at is set', () => {
    const task = makeTask({
      runtime: { phase: 'running', started_at: new Date().toISOString(), last_output_at: new Date().toISOString() },
    });
    const facts = deriveFacts(task, false);
    expect(facts.has_any_output).toBe(true);
  });
});
