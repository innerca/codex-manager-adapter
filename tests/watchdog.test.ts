import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Watchdog } from '../src/watchdog.js';

describe('Watchdog registration / unregistration', () => {
  let wd: Watchdog;

  beforeEach(() => {
    wd = new Watchdog(randomUUID());
  });

  it('starts empty', () => {
    expect(wd.all()).toHaveLength(0);
  });

  it('register adds entry', () => {
    const taskId = randomUUID();
    wd.register(taskId, 'worker-1');
    expect(wd.all()).toHaveLength(1);
    expect(wd.all()[0].task_id).toBe(taskId);
    expect(wd.all()[0].worker_id).toBe('worker-1');
  });

  it('unregister removes entry', () => {
    const taskId = randomUUID();
    wd.register(taskId);
    expect(wd.all()).toHaveLength(1);
    wd.unregister(taskId);
    expect(wd.all()).toHaveLength(0);
  });

  it('re-register updates existing entry (idempotent)', () => {
    const taskId = randomUUID();
    wd.register(taskId, 'worker-1');
    wd.register(taskId, 'worker-2');
    expect(wd.all()).toHaveLength(1);
    expect(wd.all()[0].worker_id).toBe('worker-2');
  });

  it('refresh updates last_checked_at', async () => {
    const taskId = randomUUID();
    wd.register(taskId);
    const before = wd.all()[0].last_checked_at;
    await new Promise((r) => setTimeout(r, 10));
    wd.refresh(taskId);
    const after = wd.all()[0].last_checked_at;
    expect(after).not.toBe(before);
  });

  it('refresh resets idle_sweep_count', () => {
    const taskId = randomUUID();
    wd.register(taskId);

    // Simulate idle sweeps
    wd.incrementIdle(taskId);
    wd.incrementIdle(taskId);
    expect(wd.all()[0].idle_sweep_count).toBe(2);

    // Refresh resets idle count
    wd.refresh(taskId);
    expect(wd.all()[0].idle_sweep_count).toBe(0);
  });

  it('refresh resets cooldown to base value', () => {
    process.env.CODEX_WATCH_COOLDOWN_MS = '100';
    const wdLocal = new Watchdog(randomUUID());
    const taskId = randomUUID();
    wdLocal.register(taskId);

    // After idle increments, cooldown grows
    wdLocal.incrementIdle(taskId);
    const afterIncrement = wdLocal.all()[0].cooldown_ms;
    expect(afterIncrement).toBeGreaterThan(100);

    // Refresh resets cooldown to base
    wdLocal.refresh(taskId);
    expect(wdLocal.all()[0].cooldown_ms).toBe(100);

    delete process.env.CODEX_WATCH_COOLDOWN_MS;
  });
});

describe('Watchdog cooldown and readyForSweep', () => {
  it('readyForSweep returns entries whose cooldown has expired', async () => {
    process.env.CODEX_WATCH_COOLDOWN_MS = '50';
    const wd = new Watchdog(randomUUID());
    const taskId = randomUUID();
    wd.register(taskId);

    // Initially cooldown just started — not ready
    expect(wd.readyForSweep()).toHaveLength(0);

    // After cooldown expires, ready
    await new Promise((r) => setTimeout(r, 60));
    expect(wd.readyForSweep()).toHaveLength(1);
    expect(wd.readyForSweep()[0].task_id).toBe(taskId);

    delete process.env.CODEX_WATCH_COOLDOWN_MS;
  });
});

describe('Watchdog idle pruning', () => {
  it('incrementIdle auto-prunes after IDLE_PRUNE_LIMIT consecutive idles', () => {
    process.env.CODEX_WATCH_IDLE_PRUNE = '3';
    const wd = new Watchdog(randomUUID());
    const taskId = randomUUID();
    wd.register(taskId);

    // 3 idle increments should prune
    for (let i = 0; i < 3; i++) {
      wd.incrementIdle(taskId);
    }
    expect(wd.all()).toHaveLength(0);

    delete process.env.CODEX_WATCH_IDLE_PRUNE;
  });

  it('incrementIdle does not prune active entry before limit', () => {
    process.env.CODEX_WATCH_IDLE_PRUNE = '5';
    const wd = new Watchdog(randomUUID());
    const taskId = randomUUID();
    wd.register(taskId);

    wd.incrementIdle(taskId);
    wd.incrementIdle(taskId);
    expect(wd.all()).toHaveLength(1);

    delete process.env.CODEX_WATCH_IDLE_PRUNE;
  });
});

describe('Watchdog sweep lifecycle', () => {
  it('startSweep registers interval, stopSweep clears it', () => {
    const wd = new Watchdog(randomUUID());
    let called = 0;
    wd.startSweep(async () => { called++; }, 50);
    expect(called).toBe(0);
    wd.stopSweep();
  });

  it('prune no-ops on empty watchdog', async () => {
    const wd = new Watchdog(randomUUID());
    const pruned = await wd.prune();
    expect(pruned).toHaveLength(0);
  });
});

describe('watchdog ownership isolation', () => {
  it('two watchdogs with different sessions do not share state', () => {
    const wdA = new Watchdog('session-a');
    const wdB = new Watchdog('session-b');
    wdA.register('task-1');
    wdB.register('task-2');
    expect(wdA.all()).toHaveLength(1);
    expect(wdA.all()[0].task_id).toBe('task-1');
    expect(wdB.all()).toHaveLength(1);
    expect(wdB.all()[0].task_id).toBe('task-2');
  });
});
