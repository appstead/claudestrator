// Ending what a task's run is doing: Stop, a close of the window, a task taken away. What Stop ends besides the agents
// (a step's checks, a hook, a pause before a retry) is kept here, each of its own.
import type { ClaudeSession } from './runner';
import type { Services } from './services';
import type { Stoppable } from './publisher';
import type { TaskService } from './store';
import type { PendingService, BlockedRepo, CheckpointContext } from './wire';
import type { EventBody } from './types';
import type { DispatchResult } from './store';
import { EngineError } from './errors';
import type { Emits } from './engine-shared';

/** What stopping reads of the engine. */
export interface StopsContext extends Emits {
  readonly svc: TaskService;
  readonly services: Services;
  readonly sessions: Map<string, ClaudeSession[]>;
  readonly running: Set<string>;
  /** Each running task's run, which settles once it has recorded its last event. */
  readonly runEnds: Map<string, Promise<void>>;
  readonly serviceWaits: Map<string, PendingService[]>;
  readonly questionContext: Map<string, { id: string; at: string; value: CheckpointContext }>;
  readonly errors: Map<string, { code: string; message: string; blocked?: BlockedRepo[]; at: string }>;
  dispatch(taskId: string, body: EventBody): Promise<Extract<DispatchResult, { ok: true }>>;
  denyPermissions(taskId: string, message: string): void;
}

export class Stops {
  /**
   * What Stop ends besides the agent: the checks of a step, a commit hook, a pre-push hook, a pause before a retry. Each
   * of its own: the members of a parallel group each pause and check, and one ending does not take another's away.
   */
  readonly #stoppables = new Map<string, Set<AbortController>>();

  constructor(private readonly ctx: StopsContext) {}

  /**
   * Registers something Stop ends for the task (a step's checks, a hook, a pause): its signal, and its end, after which
   * Stop no longer reaches it. Each has its own: one ending leaves the others of the task where Stop finds them.
   */
  stoppable(taskId: string): Stoppable {
    const abort = new AbortController();
    const all = this.#stoppables.get(taskId) ?? new Set<AbortController>();
    all.add(abort);
    this.#stoppables.set(taskId, all);
    return {
      signal: abort.signal,
      release: () => {
        all.delete(abort);
        if (!all.size && this.#stoppables.get(taskId) === all) this.#stoppables.delete(taskId);
      },
    };
  }

  /** Whether Stop would end something of the task besides its agents now (its checks, a hook, a pause). */
  stoppableRunning(taskId: string): boolean {
    return this.#stoppables.has(taskId);
  }

  /** Ends what Stop ends of the task besides its agents. */
  #abortStoppables(taskId: string): void {
    for (const abort of this.#stoppables.get(taskId) ?? []) abort.abort();
  }

  /** Whether the task's run here is to end: the task was stopped (in its log: here, in another window, or by the CLI), or another process runs it now. */
  async stopped(taskId: string): Promise<boolean> {
    return this.ctx.svc.runLost(taskId) || (await this.ctx.svc.state(taskId)).status === 'stopped';
  }

  /** Stops the running agent (if any) and the task; resuming later re-runs the same step. */
  async stop(taskId: string, reason = 'stopped by you'): Promise<void> {
    const s = await this.ctx.svc.state(taskId);
    if (s.status !== 'stopped' && s.status !== 'done') await this.ctx.dispatch(taskId, { type: 'stopped', reason });
    this.ctx.denyPermissions(taskId, 'the task was stopped');
    this.#abortStoppables(taskId);
    await Promise.all((this.ctx.sessions.get(taskId) ?? []).map((x) => x.interrupt()));
    if (!this.ctx.running.has(taskId)) await this.ctx.services.release(taskId);
  }

  /**
   * Another process wrote this task's log: a Stop in another window (or the CLI) of a task this one runs stops its
   * agent here too, instead of at its next tool call.
   */
  async changedElsewhere(taskId: string): Promise<void> {
    if (!this.ctx.running.has(taskId) || (await this.ctx.svc.state(taskId)).status !== 'stopped') return;
    await this.abortRun(taskId, 'the task was stopped');
  }

  /** Ends what the task's run is doing now: its permission questions, its checks and pauses, its agents. */
  async abortRun(taskId: string, why: string): Promise<void> {
    this.ctx.denyPermissions(taskId, why);
    this.#abortStoppables(taskId);
    await Promise.all((this.ctx.sessions.get(taskId) ?? []).map((x) => x.interrupt()));
  }

  /**
   * Stops every task this process runs, for a window or an engine that closes. Its host ends it soon after, so an agent
   * that has not ended within a few seconds is killed with its process group then, not by a timer that never fires.
   */
  async stopAll(graceMs = 2500, reason = 'the window closed its workspace'): Promise<void> {
    const ids = [...this.ctx.running];
    const sessions = ids.flatMap((id) => this.ctx.sessions.get(id) ?? []);
    await Promise.all(ids.map((id) => this.stop(id, reason).catch(() => {})));
    await Promise.all(sessions.map((x) => x.terminate(graceMs)));
    // Then a moment for each run to record how its session ended (its cost, where to resume it).
    await Promise.all(ids.map((id) => this.settled(id, graceMs)));
    await this.ctx.services.stopAll();
  }

  /** Waits `ms`, unless the task is stopped meanwhile: true when it was. */
  async pause(taskId: string, ms: number): Promise<boolean> {
    const run = this.stoppable(taskId);
    try {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        run.signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
      });
      return run.signal.aborted || (await this.ctx.svc.state(taskId)).status === 'stopped';
    } finally {
      run.release();
    }
  }

  /** Once the task's run here has ended (after a Stop: its agent and checks are gone), or after `timeoutMs`. */
  async settled(taskId: string, timeoutMs = 15000): Promise<void> {
    const end = this.ctx.runEnds.get(taskId);
    if (!end) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([end, new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs)))]);
    clearTimeout(timer);
  }

  async remove(taskId: string): Promise<void> {
    this.ctx.questionContext.delete(taskId);
    const elsewhere = await this.ctx.svc.runsElsewhere(taskId);
    if (elsewhere !== null) throw new EngineError('running_elsewhere', `${taskId} runs in another window (process ${elsewhere}); stop it there first`);
    if (this.ctx.running.has(taskId)) {
      await this.stop(taskId);
      await this.settled(taskId);
    }
    await this.ctx.svc.remove(taskId);
    await this.ctx.services.release(taskId);
    this.ctx.serviceWaits.delete(taskId);
    this.ctx.errors.delete(taskId);
    this.ctx.emit('changed', taskId);
  }
}
