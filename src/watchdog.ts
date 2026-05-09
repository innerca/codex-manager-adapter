import {
  getTask, getWorker, appendEvent,
} from './store.js';
import { isTerminal } from './task-builder.js';

// ── Watch Entry ─────────────────────────────────────────────────────────

export interface WatchEntry {
  task_id: string;
  worker_id?: string;
  registered_at: string;
  last_checked_at: string;
  last_output_at?: string;
  /** Backoff: sweep skips if last_checked_at is within cooldown_ms. */
  cooldown_ms: number;
  /** How many consecutive sweeps found nothing to do. Reset on meaningful event. */
  idle_sweep_count: number;
}

// ── Watchdog ────────────────────────────────────────────────────────────

export class Watchdog {
  private watches = new Map<string, WatchEntry>();
  private sessionId: string;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(sessionId: string) {
    this.sessionId = sessionId;
  }

  // ── Lifecycle ────────────────────────────────────────────────────────

  /**
   * Register a task for active watching.
   * Idempotent — re-registering the same task updates the entry.
   */
  register(taskId: string, workerId?: string): void {
    const now = new Date().toISOString();
    const existing = this.watches.get(taskId);
    if (existing) {
      existing.worker_id = workerId ?? existing.worker_id;
      existing.last_checked_at = now;
      existing.cooldown_ms = this.baseCooldown();
      existing.idle_sweep_count = 0;
      return;
    }
    this.watches.set(taskId, {
      task_id: taskId,
      worker_id: workerId,
      registered_at: now,
      last_checked_at: now,
      cooldown_ms: this.baseCooldown(),
      idle_sweep_count: 0,
    });
    appendEvent(taskId, 'watch_registered', { session_id: this.sessionId }).catch(() => {});
  }

  /**
   * Remove a task from active watching.
   */
  unregister(taskId: string): void {
    this.watches.delete(taskId);
  }

  /**
   * Refresh watch metadata (called on output/progress).
   */
  refresh(taskId: string, lastOutputAt?: string): void {
    const entry = this.watches.get(taskId);
    if (!entry) return;
    entry.last_checked_at = new Date().toISOString();
    entry.cooldown_ms = this.baseCooldown();
    entry.idle_sweep_count = 0;
    if (lastOutputAt) entry.last_output_at = lastOutputAt;
  }

  /**
   * Returns all currently registered watch entries.
   */
  all(): WatchEntry[] {
    return Array.from(this.watches.values());
  }

  /**
   * Returns watch entries whose cooldown has expired (ready for sweep).
   */
  readyForSweep(): WatchEntry[] {
    const now = Date.now();
    return this.all().filter((w) => {
      const lastCheck = new Date(w.last_checked_at).getTime();
      return (now - lastCheck) >= w.cooldown_ms;
    });
  }

  /**
   * Prune watches for tasks that are terminal, archived, or whose
   * worker/task records are missing. Returns pruned entries.
   */
  async prune(): Promise<WatchEntry[]> {
    const pruned: WatchEntry[] = [];
    for (const [taskId, entry] of this.watches) {
      const task = await getTask(taskId);
      if (!task) {
        // Task record missing — prune watch
        this.watches.delete(taskId);
        pruned.push(entry);
        appendEvent(taskId, 'watch_pruned', { reason: 'task_record_missing' }).catch(() => {});
        continue;
      }
      if (isTerminal(task.status) || task.archived) {
        this.watches.delete(taskId);
        pruned.push(entry);
        continue;
      }
      if (task.worker_id && entry.worker_id) {
        const worker = await getWorker(entry.worker_id);
        if (!worker) {
          this.watches.delete(taskId);
          pruned.push(entry);
          appendEvent(taskId, 'watch_pruned', { reason: 'worker_record_missing' }).catch(() => {});
        }
      }
    }
    return pruned;
  }

  /**
   * Increment idle sweep counter (called when sweep finds nothing to do).
   * After IDLE_PRUNE_LIMIT consecutive idle sweeps, auto-prune the entry.
   */
  incrementIdle(taskId: string): void {
    const entry = this.watches.get(taskId);
    if (!entry) return;
    entry.idle_sweep_count++;
    entry.last_checked_at = new Date().toISOString();
    // Exponential backoff up to MAX_COOLDOWN
    entry.cooldown_ms = Math.min(entry.cooldown_ms * 2, this.maxCooldown());
    if (entry.idle_sweep_count >= this.idlePruneLimit()) {
      this.watches.delete(taskId);
    }
  }

  // ── Sweep timer ──────────────────────────────────────────────────────

  /**
   * Start an automatic sweep interval.
   * Returns the timer (useful for testing / cleanup).
   */
  startSweep(sweepFn: () => Promise<void>, intervalMs?: number): void {
    if (this.sweepTimer) return;
    const ms = intervalMs ?? this.sweepInterval();
    this.sweepTimer = setInterval(async () => {
      try { await sweepFn(); } catch { /* sweep errors are non-fatal */ }
    }, ms);
  }

  stopSweep(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  // ── Configurable thresholds ──────────────────────────────────────────

  private baseCooldown(): number {
    return Number(process.env.CODEX_WATCH_COOLDOWN_MS) || 15_000;
  }

  private maxCooldown(): number {
    return Number(process.env.CODEX_WATCH_MAX_COOLDOWN_MS) || 300_000;
  }

  private sweepInterval(): number {
    return Number(process.env.CODEX_SWEEP_INTERVAL_MS) || 30_000;
  }

  private idlePruneLimit(): number {
    return Number(process.env.CODEX_WATCH_IDLE_PRUNE) || 10;
  }
}
