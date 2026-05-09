import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { Task } from '../src/types.js';
import {
  saveTask, getTask, updateTask, getResult,
  saveWorker, getWorker,
  getEvents, listNotifications,
  recordValidationAttempt, recordMeaningfulProgress,
  updateTaskValidation,
  getSessionFeedPath,
} from '../src/store.js';
import { reconcileTask } from '../src/reconciler.js';
import { deriveFacts, evaluateRules } from '../src/rules.js';
import { isTerminal } from '../src/task-builder.js';

function makeTask(sessionId: string, overrides?: Partial<Task>): Task {
  return {
    task_id: randomUUID(),
    owner_session_id: sessionId,
    status: 'running',
    title: 'Rules test task',
    instructions: 'Do work',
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

// ── Facts derivation tests ──────────────────────────────────────────────

describe('deriveFacts', () => {
  it('detects task_terminal for completed task', () => {
    const task = makeTask(randomUUID(), { status: 'completed' });
    const facts = deriveFacts(task, false);
    expect(facts.task_terminal).toBe(true);
  });

  it('detects task_missing', () => {
    const facts = deriveFacts(null, false);
    expect(facts.task_missing).toBe(true);
    expect(facts.task_terminal).toBe(true);
  });

  it('detects orphan worker reference', () => {
    const task = makeTask(randomUUID(), { worker_id: 'w-1' });
    const facts = deriveFacts(task, false);
    expect(facts.worker_id).toBe('w-1');
    expect(facts.worker_missing).toBe(true);
  });

  it('detects existing worker', () => {
    const task = makeTask(randomUUID(), { worker_id: 'w-1' });
    const facts = deriveFacts(task, true);
    expect(facts.worker_missing).toBe(false);
  });

  it('extracts validation_attempt_count', () => {
    const task = makeTask(randomUUID(), {
      validation: { validation_attempts: 3, last_validation_outcome: 'failed' },
    });
    const facts = deriveFacts(task, false);
    expect(facts.validation_attempt_count).toBe(3);
    expect(facts.consecutive_validation_failures).toBe(3);
  });

  it('extracts phase from runtime', () => {
    const task = makeTask(randomUUID(), { runtime: { phase: 'starting', started_at: new Date().toISOString() } });
    const facts = deriveFacts(task, false);
    expect(facts.phase).toBe('starting');
    expect(facts.time_since_started_ms).not.toBeNull();
  });
});

// ── Rule matching tests (pure facts → evaluateRules) ────────────────────

describe('rule matching', () => {
  it('orphan worker rule fires', () => {
    const task = makeTask(randomUUID(), { worker_id: 'w-missing' });
    const facts = deriveFacts(task, false);
    expect(facts.worker_missing).toBe(true);

    const decision = evaluateRules(facts);
    expect(decision.matched).toBe(true);
    expect(decision.rule_id).toBe('orphan_worker');
    expect(decision.action).toBe('converge_stall');
  });

  it('starting timeout rule fires', () => {
    process.env.CODEX_STALL_STARTING_MS = '1';
    try {
      const old = new Date(Date.now() - 5000).toISOString();
      const task = makeTask(randomUUID(), {
        runtime: { phase: 'starting', started_at: old },
      });
      const facts = deriveFacts(task, true);
      const decision = evaluateRules(facts);
      expect(decision.matched).toBe(true);
      expect(decision.rule_id).toBe('starting_timeout');
      expect(decision.action).toBe('converge_stall');
      expect(decision.terminal).toBe(true);
      expect(decision.notify).toBe(true);
      expect(decision.prune_watch).toBe(true);
    } finally {
      delete process.env.CODEX_STALL_STARTING_MS;
    }
  });

  it('running stale output rule fires', () => {
    process.env.CODEX_STALL_RUNNING_MS = '1';
    try {
      const old = new Date(Date.now() - 5000).toISOString();
      const task = makeTask(randomUUID(), {
        runtime: { phase: 'running', started_at: old, last_output_at: old },
      });
      const facts = deriveFacts(task, true);
      const decision = evaluateRules(facts);
      expect(decision.matched).toBe(true);
      expect(decision.rule_id).toBe('running_stale_output');
      expect(decision.action).toBe('converge_stall');
    } finally {
      delete process.env.CODEX_STALL_RUNNING_MS;
    }
  });

  it('no meaningful progress rule fires (retries exhausted, no file changes)', () => {
    process.env.CODEX_MAX_VALIDATION_ATTEMPTS = '2';
    try {
      const task = makeTask(randomUUID(), {
        runtime: { phase: 'running', started_at: new Date().toISOString(), last_output_at: new Date().toISOString() },
        validation: {
          validation_attempts: 2,
          last_validation_outcome: 'failed',
          files_changed_since_last_validation: false,
        },
      });
      const facts = deriveFacts(task, true);
      const decision = evaluateRules(facts);
      expect(decision.matched).toBe(true);
      expect(decision.rule_id).toBe('no_meaningful_progress');
      expect(decision.action).toBe('converge_no_progress');
    } finally {
      delete process.env.CODEX_MAX_VALIDATION_ATTEMPTS;
    }
  });

  it('bounded retry exhausted rule fires', () => {
    process.env.CODEX_MAX_VALIDATION_ATTEMPTS = '1';
    try {
      const task = makeTask(randomUUID(), {
        runtime: { phase: 'running', started_at: new Date().toISOString(), last_output_at: new Date().toISOString() },
        validation: {
          validation_attempts: 1,
          last_validation_outcome: 'failed',
          files_changed_since_last_validation: true,
        },
      });
      const facts = deriveFacts(task, true);
      const decision = evaluateRules(facts);
      expect(decision.matched).toBe(true);
      expect(decision.rule_id).toBe('bounded_retry_exhausted');
      expect(decision.action).toBe('converge_no_progress');
    } finally {
      delete process.env.CODEX_MAX_VALIDATION_ATTEMPTS;
    }
  });

  it('healthy running task with no evidence matches no rule', () => {
    const recent = new Date().toISOString();
    const task = makeTask(randomUUID(), {
      runtime: { phase: 'running', started_at: recent, last_output_at: recent },
    });
    const facts = deriveFacts(task, true);
    const decision = evaluateRules(facts);
    // No convergence evidence → no rule matches → task stays active unwatched
    expect(decision.matched).toBe(false);
  });

  it('terminal tasks produce no rules match', () => {
    const task = makeTask(randomUUID(), { status: 'completed' });
    const facts = deriveFacts(task, false);
    expect(facts.task_terminal).toBe(true);
    const decision = evaluateRules(facts);
    // escalateUpwardRule explicitly returns NO_MATCH for terminal tasks
    expect(decision.matched).toBe(false);
  });
});

// ── reconcileTask end-to-end tests ──────────────────────────────────────

describe('reconcileTask end-to-end', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'codex-test-rec-e2e-'));
    process.env.CODEX_STORE_ROOT = tempDir;
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    delete process.env.CODEX_STORE_ROOT;
  });

  it('persists suspected_stall for starting timeout', async () => {
    process.env.CODEX_STALL_STARTING_MS = '1';
    try {
      const sessionId = randomUUID();
      const old = new Date(Date.now() - 5000).toISOString();
      const task = makeTask(sessionId, {
        status: 'running',
        runtime: { phase: 'starting', started_at: old },
      });
      await saveTask(task);

      const result = await reconcileTask(task.task_id);
      expect(result.matched).toBe(true);
      expect(result.action).toBe('converge_stall');
      expect(result.rule_id).toBe('starting_timeout');

      const updated = await getTask(task.task_id);
      expect(updated!.status).toBe('suspected_stall');
      expect(isTerminal(updated!.status)).toBe(true);

      const savedResult = await getResult(task.task_id);
      expect(savedResult).not.toBeNull();
      expect(savedResult!.status).toBe('suspected_stall');
      expect(savedResult!.reason_code).toBe('starting_timeout');
    } finally {
      delete process.env.CODEX_STALL_STARTING_MS;
    }
  });

  it('persists no_progress for validation failure', async () => {
    process.env.CODEX_MAX_VALIDATION_ATTEMPTS = '1';
    try {
      const sessionId = randomUUID();
      const task = makeTask(sessionId, {
        status: 'running',
        runtime: { phase: 'running', started_at: new Date().toISOString(), last_output_at: new Date().toISOString() },
        validation: {
          validation_attempts: 1,
          last_validation_outcome: 'failed',
          files_changed_since_last_validation: false,
        },
      });
      await saveTask(task);

      const result = await reconcileTask(task.task_id);
      expect(result.matched).toBe(true);
      expect(result.action).toBe('converge_no_progress');
      expect(result.rule_id).toBe('no_meaningful_progress');

      const updated = await getTask(task.task_id);
      expect(updated!.status).toBe('no_progress');
    } finally {
      delete process.env.CODEX_MAX_VALIDATION_ATTEMPTS;
    }
  });

  it('creates notification for converged tasks', async () => {
    process.env.CODEX_STALL_STARTING_MS = '1';
    try {
      const sessionId = randomUUID();
      const old = new Date(Date.now() - 5000).toISOString();
      const task = makeTask(sessionId, {
        status: 'running',
        runtime: { phase: 'starting', started_at: old },
      });
      await saveTask(task);

      await reconcileTask(task.task_id);
      const notifs = await listNotifications(sessionId, true);
      expect(notifs.length).toBeGreaterThanOrEqual(1);
    } finally {
      delete process.env.CODEX_STALL_STARTING_MS;
    }
  });

  it('is idempotent (second reconcile no-ops)', async () => {
    process.env.CODEX_STALL_STARTING_MS = '1';
    try {
      const sessionId = randomUUID();
      const old = new Date(Date.now() - 5000).toISOString();
      const task = makeTask(sessionId, {
        status: 'running',
        runtime: { phase: 'starting', started_at: old },
      });
      await saveTask(task);

      const first = await reconcileTask(task.task_id);
      expect(first.matched).toBe(true);

      const second = await reconcileTask(task.task_id);
      expect(second.matched).toBe(false); // No rule can match terminal task
    } finally {
      delete process.env.CODEX_STALL_STARTING_MS;
    }
  });

  it('appends correct event for stall', async () => {
    process.env.CODEX_STALL_STARTING_MS = '1';
    try {
      const sessionId = randomUUID();
      const old = new Date(Date.now() - 5000).toISOString();
      const task = makeTask(sessionId, {
        status: 'running',
        runtime: { phase: 'starting', started_at: old },
      });
      await saveTask(task);

      await reconcileTask(task.task_id);
      const events = await getEvents(task.task_id);
      const stallEvents = events.filter((e) => e.event_type === 'stall_detected');
      expect(stallEvents).toHaveLength(1);
    } finally {
      delete process.env.CODEX_STALL_STARTING_MS;
    }
  });

  it('writes a clean manager-feed entry for stall convergence', async () => {
    process.env.CODEX_STALL_STARTING_MS = '1';
    try {
      const sessionId = randomUUID();
      const old = new Date(Date.now() - 5000).toISOString();
      const task = makeTask(sessionId, {
        status: 'running',
        runtime: { phase: 'starting', started_at: old },
      });
      await saveTask(task);

      await reconcileTask(task.task_id);
      const entries = readFileSync(getSessionFeedPath(sessionId), 'utf-8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const stallEntry = entries.find((entry) => entry.kind === 'task_stalled');

      expect(stallEntry).toBeDefined();
      expect(stallEntry.status).toBe('suspected_stall');
      expect(stallEntry.requires_manager_action).toBe(true);
    } finally {
      delete process.env.CODEX_STALL_STARTING_MS;
    }
  });

  it('does not fabricate worker failure when task is heuristically stalled', async () => {
    process.env.CODEX_STALL_STARTING_MS = '1';
    try {
      const sessionId = randomUUID();
      const workerId = randomUUID();
      const old = new Date(Date.now() - 5000).toISOString();
      const task = makeTask(sessionId, {
        status: 'running',
        worker_id: workerId,
        runtime: { phase: 'starting', started_at: old },
      });
      await saveTask(task);
      await saveWorker({
        worker_id: workerId,
        owner_session_id: sessionId,
        task_id: task.task_id,
        status: 'running',
        model: 'test',
        harness: 'claude-cli',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });

      await reconcileTask(task.task_id);
      const worker = await getWorker(workerId);
      expect(worker).not.toBeNull();
      expect(worker!.status).toBe('running');
    } finally {
      delete process.env.CODEX_STALL_STARTING_MS;
    }
  });

  it('orphan worker reference converged via rules engine', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, {
      status: 'running',
      worker_id: 'nonexistent-worker',
      runtime: { phase: 'starting', started_at: new Date().toISOString() },
    });
    await saveTask(task);

    const result = await reconcileTask(task.task_id);
    expect(result.matched).toBe(true);
    expect(result.rule_id).toBe('orphan_worker');
    expect(result.action).toBe('converge_stall');

    const updated = await getTask(task.task_id);
    expect(updated!.status).toBe('suspected_stall');
  });

  it('healthy task without validation evidence stays running (no match)', async () => {
    const sessionId = randomUUID();
    const recent = new Date().toISOString();
    const task = makeTask(sessionId, {
      status: 'running',
      runtime: { phase: 'running', started_at: recent, last_output_at: recent },
    });
    await saveTask(task);

    const result = await reconcileTask(task.task_id);
    expect(result.matched).toBe(false);
    expect(result.action).toBe('no_rule_matched');

    // Task must still be running (no convergence action taken)
    const updated = await getTask(task.task_id);
    expect(updated).not.toBeNull();
    expect(updated!.status).toBe('running');
  });

  it('missing task returns no-match', async () => {
    const result = await reconcileTask('nonexistent');
    expect(result.matched).toBe(false);
    expect(result.action).toBe('task_missing');
  });
});

describe('validation metadata recording', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'codex-test-val-'));
    process.env.CODEX_STORE_ROOT = tempDir;
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    delete process.env.CODEX_STORE_ROOT;
  });

  it('recordValidationAttempt increments counter and stores outcome', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, { status: 'running' });
    await saveTask(task);

    await recordValidationAttempt(task.task_id, 'test', 'failed', false);
    let updated = await getTask(task.task_id);
    expect(updated!.validation).toBeDefined();
    expect(updated!.validation!.validation_attempts).toBe(1);
    expect(updated!.validation!.last_validation_kind).toBe('test');
    expect(updated!.validation!.last_validation_outcome).toBe('failed');

    // Second attempt increments
    await recordValidationAttempt(task.task_id, 'test', 'failed', false);
    updated = await getTask(task.task_id);
    expect(updated!.validation!.validation_attempts).toBe(2);
  });

  it('recordMeaningfulProgress sets progress timestamp and files_changed flag', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, { status: 'running' });
    await saveTask(task);

    await recordMeaningfulProgress(task.task_id);
    const updated = await getTask(task.task_id);
    expect(updated!.validation).toBeDefined();
    expect(updated!.validation!.last_meaningful_progress_at).toBeTruthy();
    expect(updated!.validation!.files_changed_since_last_validation).toBe(true);
  });

  it('validation metadata persists after task status change', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, { status: 'running' });
    await saveTask(task);

    await recordValidationAttempt(task.task_id, 'build', 'passed', true);
    await updateTask(task.task_id, { status: 'completed' });

    const updated = await getTask(task.task_id);
    expect(updated!.status).toBe('completed');
    expect(updated!.validation).toBeDefined();
    expect(updated!.validation!.validation_attempts).toBe(1);
    expect(updated!.validation!.last_validation_outcome).toBe('passed');
  });

  it('validation_attempted event is recorded', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, { status: 'running' });
    await saveTask(task);

    await recordValidationAttempt(task.task_id, 'test', 'failed', false);
    const events = await getEvents(task.task_id);
    const valEvents = events.filter((e) => e.event_type === 'validation_attempted');
    expect(valEvents).toHaveLength(1);
    expect(valEvents[0].data?.kind).toBe('test');
    expect(valEvents[0].data?.outcome).toBe('failed');
  });

  it('meaningful_progress_recorded event is recorded', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, { status: 'running' });
    await saveTask(task);

    await recordMeaningfulProgress(task.task_id);
    const events = await getEvents(task.task_id);
    const progEvents = events.filter((e) => e.event_type === 'meaningful_progress_recorded');
    expect(progEvents).toHaveLength(1);
  });

  it('unresolvedChurnRule matches when validation attempts exist with no convergence', () => {
    // This tests that the unresolvedChurnRule fires for a task with validation attempts
    const task = makeTask(randomUUID(), {
      status: 'running',
      runtime: { phase: 'running', started_at: new Date().toISOString(), last_output_at: new Date().toISOString() },
      validation: {
        validation_attempts: 2,
        last_validation_kind: 'test',
        last_validation_at: new Date().toISOString(),
        last_validation_outcome: 'failed',
      },
    });
    const facts = deriveFacts(task, true);
    const decision = evaluateRules(facts);
    // noMeaningfulProgressRule didn't match (under retry limit),
    // but unresolvedChurnRule matches due to validation attempts
    expect(decision.matched).toBe(true);
    expect(decision.action).toBe('raise_advisory');
    expect(decision.rule_id).toBe('unresolved_churn');
  });
});

describe('advisory path', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'codex-test-adv-'));
    process.env.CODEX_STORE_ROOT = tempDir;
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    delete process.env.CODEX_STORE_ROOT;
  });

  it('advisory_needed is NOT terminal', () => {
    expect(isTerminal('advisory_needed')).toBe(false);
  });

  it('advisory triggered by validation churn produces notification and result', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, {
      status: 'running',
      runtime: { phase: 'running', started_at: new Date().toISOString(), last_output_at: new Date().toISOString() },
      validation: {
        validation_attempts: 2,
        last_validation_kind: 'test',
        last_validation_at: new Date().toISOString(),
        last_validation_outcome: 'failed',
      },
    });
    await saveTask(task);

    await reconcileTask(task.task_id);
    const notifs = await listNotifications(sessionId, true);
    const advisoryNotifs = notifs.filter((n) => n.kind === 'task_advisory');
    expect(advisoryNotifs.length).toBeGreaterThanOrEqual(1);

    const savedResult = await getResult(task.task_id);
    expect(savedResult).not.toBeNull();
    expect(savedResult!.status).toBe('advisory_needed');
    expect(savedResult!.reason_code).toBe('unresolved_active_case');
  });

  it('advisory is deduplicated on second reconcile', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, {
      status: 'running',
      runtime: { phase: 'running', started_at: new Date().toISOString(), last_output_at: new Date().toISOString() },
      validation: {
        validation_attempts: 2,
        last_validation_kind: 'test',
        last_validation_at: new Date().toISOString(),
        last_validation_outcome: 'failed',
      },
    });
    await saveTask(task);

    await reconcileTask(task.task_id);
    await reconcileTask(task.task_id);
    const notifs = await listNotifications(sessionId);
    const advisoryNotifs = notifs.filter((n) => n.kind === 'task_advisory');
    expect(advisoryNotifs).toHaveLength(1);
  });

  it('advisory raises advisory_raised event', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, {
      status: 'running',
      runtime: { phase: 'running', started_at: new Date().toISOString(), last_output_at: new Date().toISOString() },
      validation: {
        validation_attempts: 2,
        last_validation_kind: 'test',
        last_validation_at: new Date().toISOString(),
        last_validation_outcome: 'failed',
      },
    });
    await saveTask(task);

    await reconcileTask(task.task_id);
    const events = await getEvents(task.task_id);
    const advEvents = events.filter((e) => e.event_type === 'advisory_raised');
    expect(advEvents).toHaveLength(1);
  });

  it('advisory writes a clean manager-feed entry', async () => {
    const sessionId = randomUUID();
    const task = makeTask(sessionId, {
      status: 'running',
      runtime: { phase: 'running', started_at: new Date().toISOString(), last_output_at: new Date().toISOString() },
      validation: {
        validation_attempts: 2,
        last_validation_kind: 'test',
        last_validation_at: new Date().toISOString(),
        last_validation_outcome: 'failed',
      },
    });
    await saveTask(task);

    await reconcileTask(task.task_id);
    const entries = readFileSync(getSessionFeedPath(sessionId), 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const advisoryEntry = entries.find((entry) => entry.kind === 'task_advisory');

    expect(advisoryEntry).toBeDefined();
    expect(advisoryEntry.status).toBe('advisory_needed');
    expect(advisoryEntry.requires_manager_action).toBe(true);
  });
});

// ── Runner guard tests ─────────────────────────────────────────────────

describe('runner guard for terminal statuses', () => {
  it('suspected_stall is terminal', () => {
    expect(isTerminal('suspected_stall')).toBe(true);
  });

  it('no_progress is terminal', () => {
    expect(isTerminal('no_progress')).toBe(true);
  });

  it('advisory_needed is NOT terminal', () => {
    expect(isTerminal('advisory_needed')).toBe(false);
  });
});
