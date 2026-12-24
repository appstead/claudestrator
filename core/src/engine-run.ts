// A task's run: the lease that says which process runs it, the loop that takes the next action until the task is done,
// stopped or waits for the user, the members of a parallel group, what holds a run back (another task, the cap, the
// budget), and the queue of runs held back by another task until it ends.
import { branchName, nextAction, groupPending, runOf, sameStep, sharedBranch, spentOf } from './machine';
import { GitRepo, repoCheckout } from './git';
import { onRepos } from './pipeline';
import type { Holds } from './explain';
import type { LiveTracker } from './live';
import type { Services } from './services';
import type { Repos } from './engine-repos';
import type { TaskService } from './store';
import type { DispatchResult } from './store';
import { EngineError } from './errors';
import type { BlockedRepo } from './wire';
import type { Config, EventBody, TaskState } from './types';
import { stepLabel, usedUpWindow, type Emits, type EngineLimits, type Logs } from './engine-shared';
import type { Stops } from './engine-stop';
import type { RunStepOptions, StepNext } from './engine-step-types';

/** What a run that threw says about itself. */
export interface RunFailure {
  code?: string;
  message?: string;
  blocked?: BlockedRepo[];
}

/** What a run reads of the engine. */
export interface RunsContext extends Logs, Emits {
  readonly workspace: string;
  readonly svc: TaskService;
  readonly tracker: LiveTracker;
  readonly services: Services;
  readonly stallMs: number;
  readonly limits: EngineLimits | null;
  /** The tasks that run in this process now. */
  readonly running: Set<string>;
  /** The tasks asked to run while their run was still there: each goes on once it ended, if there is something to do. */
  readonly runAgain: Set<string>;
  /** Each running task's run, which settles once it has recorded its last event. */
  readonly runEnds: Map<string, Promise<void>>;
  readonly errors: Map<string, { code: string; message: string; blocked?: BlockedRepo[]; at: string }>;
  readonly prepared: Set<string>;
  config(): Promise<Config>;
  checkedBases: Repos['checkedBases'];
  withStartBase: Repos['withStartBase'];
  dispatch(taskId: string, body: EventBody): Promise<Extract<DispatchResult, { ok: true }>>;
  /** Starts the task's run where the host has its tasks run: here, or in the background engine. */
  launch(taskId: string): void;
  intake(s: TaskState): Promise<void>;
  runStep(s: TaskState, next: StepNext, opts?: RunStepOptions): Promise<void>;
  commit(s: TaskState): Promise<void>;
  publish(s: TaskState): Promise<void>;
  postPr(s: TaskState): Promise<void>;
  /** Removes the worktree of a pull request's review that ended, unless there is work in it. */
  dropPrWorktree(s: TaskState): Promise<void>;
}

/** How often the queue looks whether what holds its tasks back ended in another window. */
const QUEUE_LOOK_MS = 10_000;

/** How long a Resume waits for the stopped run to end, how much of that its caller waits, and how often another process's run is looked at. */
const RUN_END_MS = 30_000;
const RESUME_REPLY_MS = 5_000;
const RUN_END_LOOK_MS = 200;

const takenOver = (taskId: string): EngineError => new EngineError('running_elsewhere', `${taskId} is run by another process now (it took the lease over); this run ends`);

export class Runs {
  /**
   * Tasks being let in: running, but not yet weighed against the others (their checkouts, the cap). They are not what
   * another is weighed against, or two started together would each see the other and both be refused.
   */
  readonly #admitting = new Set<string>();
  /** Tasks are let in one at a time: each is weighed against those let in before it. */
  #admission: Promise<void> = Promise.resolve();
  /** What admission refused because another task holds the checkouts or the cap: those runs wait in the queue. */
  readonly #heldBack = new WeakSet<object>();
  /** Tasks whose run waits for a task that holds it back, in the order they came, each with what holds it. */
  readonly #queued = new Map<string, string>();
  /** Looks at the queue now and then while it is not empty: a task another window runs ends with no event here. */
  #queueTimer: ReturnType<typeof setInterval> | null = null;
  /** The resumes that wait for the task's stopped run to end; a Stop or a delete meanwhile takes one out. */
  readonly #resuming = new Map<string, Promise<void>>();
  /** One look at the queue at a time. */
  #draining: Promise<void> | null = null;

  constructor(
    private readonly ctx: RunsContext,
    private readonly stops: Pick<Stops, 'abortRun' | 'settled'>
  ) {}

  /**
   * Has the task go on from where it is. A run that was stopped may still be ending, here or in another process (an agent
   * gets seconds to end): told to go on now, it would take its interrupted step for one that failed. The task goes on
   * once that run has ended; the caller waits for it only a moment, and what goes wrong after that is in the task's log.
   */
  async resume(taskId: string): Promise<void> {
    // Kept from the first moment: a Stop right after it finds it.
    let resuming = this.#resuming.get(taskId);
    if (!resuming) {
      const mine: Promise<void> = this.#resumeOnceEnded(taskId, () => this.#resuming.get(taskId) === mine).finally(() => {
        if (this.#resuming.get(taskId) === mine) this.#resuming.delete(taskId);
      });
      this.#resuming.set(taskId, (resuming = mine));
    }
    let timer: NodeJS.Timeout | undefined;
    const later = new Promise<'later'>((resolve) => (timer = setTimeout(() => resolve('later'), RESUME_REPLY_MS)));
    const first = await Promise.race([resuming, later]).finally(() => clearTimeout(timer));
    if (first === 'later') resuming.catch((e: Error) => this.runFailed(taskId, e));
  }

  /** The resume that waits for the task's run to end is not wanted any more. */
  dropResume(taskId: string): void {
    this.#resuming.delete(taskId);
  }

  async #resumeOnceEnded(taskId: string, wanted: () => boolean): Promise<void> {
    if ((await this.ctx.svc.state(taskId)).status !== 'stopped') return this.ctx.launch(taskId);
    const until = Date.now() + RUN_END_MS;
    await this.stops.settled(taskId, RUN_END_MS);
    while (this.ctx.running.has(taskId) || (await this.ctx.svc.runsElsewhere(taskId)) !== null) {
      if (Date.now() >= until) throw new EngineError('busy', `${taskId} was stopped, and its step has not ended yet: resume it in a moment`);
      await new Promise((r) => setTimeout(r, RUN_END_LOOK_MS));
    }
    if (!wanted()) return;
    if ((await this.ctx.svc.state(taskId)).status === 'stopped') await this.ctx.dispatch(taskId, { type: 'resumed' });
    this.ctx.launch(taskId);
  }

  /** Runs in this process, in the background, and reports failures as events instead of throwing. */
  runHere(taskId: string): void {
    if (this.ctx.running.has(taskId)) {
      // The run may be at its end, letting go of its lease and services, past the last look at the task's state: what
      // was asked now (a resume, an answer) is run once it has ended, if the task still has something to do.
      this.ctx.runAgain.add(taskId);
      return;
    }
    this.ctx.errors.delete(taskId);
    this.#queued.delete(taskId);
    this.run(taskId).then(
      async () => {
        if (!this.ctx.runAgain.delete(taskId)) return;
        const s = await this.ctx.svc.state(taskId).catch(() => null);
        if (s && !['done', 'stopped', 'checkpoint'].includes(nextAction(s).kind)) this.runHere(taskId);
      },
      (e) => (this.#heldBack.has(e) ? this.#enqueue(taskId, e.message) : this.runFailed(taskId, e))
    );
  }

  /** What the task's queued run waits for, or null when it is not queued. */
  queued(taskId: string): string | null {
    return this.#queued.get(taskId) ?? null;
  }

  /** The task leaves the queue: it was stopped or deleted. */
  unqueue(taskId: string): void {
    if (this.#queued.delete(taskId)) this.ctx.emit('changed', taskId);
  }

  /** Whether a queued task could start in worktrees of its own: the checkouts hold it, and it has no work in them yet. */
  async canUseWorktree(taskId: string): Promise<boolean> {
    return this.#queued.has(taskId) && (await this.#exclusiveHold(taskId)) !== null && (await this.#worktreeProblem(taskId)) === null;
  }

  /** Moves a queued task to worktrees of its own, so that it does not wait for the checkouts, and starts it; `bases`: the repos you picked another start branch for. */
  async useWorktree(taskId: string, bases: Record<string, string> = {}): Promise<void> {
    const why = this.#queued.get(taskId);
    if (why === undefined) throw new EngineError('not_queued', `${taskId} does not wait in the queue any more`);
    const problem = await this.#worktreeProblem(taskId);
    if (problem) throw new EngineError('worktree_refused', problem);
    const config = await this.ctx.config();
    const s = await this.ctx.svc.state(taskId);
    const baseBranches = await this.ctx.checkedBases(s, config, bases);
    const repos = baseBranches && s.repos.length ? await this.ctx.withStartBase({ ...s, baseBranches }, config, s.repos) : null;
    // Out of the queue first: it must not start in the checkouts while its mode changes.
    if (!this.#queued.delete(taskId)) throw new EngineError('not_queued', `${taskId} does not wait in the queue any more`);
    try {
      await this.ctx.dispatch(taskId, { type: 'worktree_chosen', ...(baseBranches && { baseBranches }), ...(repos && { repos }) });
    } catch (e) {
      this.#enqueue(taskId, why);
      throw e;
    }
    this.runHere(taskId);
  }

  /** Why the task cannot move to worktrees, or null: its branch, once made, may be in a checkout with uncommitted work. */
  async #worktreeProblem(taskId: string): Promise<string | null> {
    const s = await this.ctx.svc.state(taskId);
    if (s.gitMode === 'worktree') return `${taskId} works in worktrees already`;
    if (sharedBranch(s)) return `the tasks of "${s.group!.label}" share one branch, one after another`;
    const branch = branchName(s);
    if (!branch) return null;
    const config = await this.ctx.config();
    for (const { name } of s.repos) {
      if (await new GitRepo(repoCheckout({ workspace: this.ctx.workspace, config, name })).hasBranch(branch)) return `${name} has the branch ${branch} already, and the task's work may be in your checkout`;
    }
    return null;
  }

  /** Another task holds this one back: it waits in the queue and starts once nothing does, instead of failing. */
  #enqueue(taskId: string, why: string): void {
    this.ctx.runAgain.delete(taskId);
    this.#queued.set(taskId, why);
    this.ctx.log('info', `queued: ${why}`, taskId);
    if (!this.#queueTimer) {
      this.#queueTimer = setInterval(() => void this.#drainQueue(), QUEUE_LOOK_MS);
      this.#queueTimer.unref?.();
    }
    this.ctx.emit('changed', taskId);
  }

  /**
   * Starts the queued tasks that nothing holds back any more, in the order they came. One that was stopped, finished
   * or deleted meanwhile leaves the queue. Run when a run here ends, and now and then for the runs of other windows.
   */
  #drainQueue(): Promise<void> {
    this.#draining ??= this.#drain().finally(() => (this.#draining = null));
    return this.#draining;
  }

  async #drain(): Promise<void> {
    for (const [taskId, was] of [...this.#queued]) {
      if (!this.#queued.has(taskId)) continue;
      const s = await this.ctx.svc.state(taskId).catch(() => null);
      if (!s || ['done', 'stopped', 'checkpoint'].includes(nextAction(s).kind) || this.ctx.running.has(taskId)) {
        this.#queued.delete(taskId);
        this.ctx.emit('changed', taskId);
        continue;
      }
      const hold = await this.#hold(taskId).catch(() => null);
      // It left the queue while it was weighed: stopped, or moved to worktrees.
      if (!this.#queued.has(taskId)) continue;
      if (hold === null) this.runHere(taskId);
      else if (hold !== was) {
        this.#queued.set(taskId, hold);
        this.ctx.emit('changed', taskId);
      }
    }
    if (!this.#queued.size && this.#queueTimer) {
      clearInterval(this.#queueTimer);
      this.#queueTimer = null;
    }
  }

  /** What holds the task back from running now: another task on the same branch or checkouts, or the cap. */
  async #hold(taskId: string, config?: Config): Promise<string | null> {
    return (await this.#taskHold(taskId)) ?? (await this.#capacityHold(taskId, config));
  }

  /** The task that holds this one back, whatever the cap: one on the branch its group shares, or on the same checkouts. */
  async #taskHold(taskId: string): Promise<string | null> {
    return (await this.#branchHold(taskId)) ?? (await this.#exclusiveHold(taskId));
  }

  /**
   * The tasks of a group with one branch run one after another: the next plans and works on what the ones before it
   * left there. What holds it: one that runs, or one that has work on the branch and is not finished (it waits for you,
   * or is stopped).
   */
  async #branchHold(taskId: string): Promise<string | null> {
    const own = await this.ctx.svc.state(taskId);
    const branch = sharedBranch(own);
    if (!branch || !own.pipeline.stages.some(onRepos)) return null;
    const running = new Set([...this.#letIn(), ...(await this.ctx.svc.runningElsewhere())]);
    for (const { taskId: other, state: s } of await this.ctx.svc.list()) {
      if (other === taskId || !s || s.status === 'done' || sharedBranch(s) !== branch || !s.pipeline.stages.some(onRepos)) continue;
      const runs = running.has(other);
      // Two that both have work there (one came from another machine) do not wait for each other: git's own check stands.
      if (runs || (s.starts && !own.starts)) return `${other} ${runs ? 'is running' : 'is not finished'}, and the tasks of "${own.group!.label}" share one branch (${branch}), one after another${runs ? '' : `: finish ${other}, or delete it`}`;
    }
    return null;
  }

  /** What a run that threw leaves: nothing for a Stop or another window's run, else the error on the task screen and in its log. */
  async runFailed(taskId: string, e: { code?: string; message?: string; blocked?: BlockedRepo[] }): Promise<void> {
    this.ctx.runAgain.delete(taskId);
    // Stopped mid-step (or handed to another machine after): what the step did next was refused, which is the point of stopping.
    if (e.code === 'stopped' || e.code === 'task_stopped' || e.code === 'handed_off') return;
    // Another window runs it: the task screen says so, and nothing failed.
    if (e.code === 'running_elsewhere') {
      this.ctx.log('info', e.message ?? '', taskId);
      this.ctx.emit('changed', taskId);
      return;
    }
    const err = { code: e.code || 'internal', message: e.message || String(e), ...(e.blocked && { blocked: e.blocked }), at: new Date().toISOString() };
    this.ctx.errors.set(taskId, err);
    try {
      await this.ctx.svc.record(taskId, { type: 'note', message: `Run failed: ${err.message}` });
    } catch {
      // the task folder may be gone
    }
    this.ctx.log('error', err.message, taskId);
    this.ctx.emit('changed', taskId);
  }

  /** Branch mode switches your checkouts, so two tasks with repo stages cannot run at once: what runs that this one would share them with. */
  async #exclusiveHold(taskId: string): Promise<string | null> {
    const touchesRepos = (st: TaskState): boolean => st.gitMode === 'branch' && st.pipeline.stages.some(onRepos);
    if (!touchesRepos(await this.ctx.svc.state(taskId))) return null;
    // Here, and in another window (or the background engine) on this workspace: its tasks switch the same checkouts.
    for (const other of new Set([...this.#letIn(), ...(await this.ctx.svc.runningElsewhere())])) {
      if (other === taskId) continue;
      const s = await this.ctx.svc.state(other).catch(() => null);
      if (s && touchesRepos(s)) return `${other} is running${this.ctx.running.has(other) ? '' : ' in another window'} and branch mode shares your checkouts`;
    }
    return null;
  }

  /** The tasks running here that were let in. */
  #letIn(): string[] {
    return [...this.ctx.running].filter((id) => !this.#admitting.has(id));
  }

  /** `limits.parallelTasks` caps how many tasks run agents at once; one more waits in the queue. What holds it, if that cap does. */
  async #capacityHold(taskId: string, config?: Config): Promise<string | null> {
    const cap = (config ?? (await this.ctx.config())).limits.parallelTasks;
    if (cap === undefined) return null;
    const others = [...new Set([...this.#letIn(), ...(await this.ctx.svc.runningElsewhere())])].filter((id) => id !== taskId);
    return others.length >= cap ? `${others.join(', ')} ${others.length === 1 ? 'is' : 'are'} running, as many tasks as limits.parallelTasks (${cap}) allows` : null;
  }

  /**
   * What holds the task back beside its state, for `explain`: a quiet agent, the account's used-up window, a task that
   * keeps a Resume from running, its budget. A config that does not load says nothing of the budget or the cap: the
   * task's run says so itself.
   */
  async holds(taskId: string): Promise<Holds> {
    // A running task's screen refreshes with every step of its agents: what only a Resume would run into is not read.
    if (this.ctx.running.has(taskId)) return { quietMs: this.ctx.tracker.quietFor(taskId), stallMs: this.ctx.stallMs, usedUp: null, busy: null, budget: null };
    const config = await this.ctx.config().catch(() => null);
    const budgetUsd = config ? config.limits.budgetUsd : undefined;
    return {
      quietMs: null,
      stallMs: this.ctx.stallMs,
      usedUp: usedUpWindow(this.ctx.limits, Date.now()),
      busy: config ? await this.#hold(taskId, config) : await this.#taskHold(taskId),
      budget: budgetUsd ? { limit: budgetUsd, spent: await this.spentUsd(taskId) } : null,
    };
  }

  /** Drives the task until it is done, stopped or waiting for you. */
  async run(taskId: string): Promise<TaskState | undefined> {
    if (this.ctx.running.has(taskId)) throw new EngineError('already_running', `task ${taskId} is already running`);
    // Taken before the first await: two launches of one task never both pass the check.
    this.ctx.running.add(taskId);
    this.#admitting.add(taskId);
    let lease: Awaited<ReturnType<TaskService['takeLease']>>;
    try {
      lease = await this.ctx.svc.takeLease(taskId, () => {
        this.ctx.log('error', `${taskId}: another process took the run lease over, so this run ends instead of working beside it`, taskId);
        void this.stops.abortRun(taskId, 'another process took over the task');
      });
      if (!lease.ok) throw new EngineError('running_elsewhere', lease.pid === process.pid ? `${taskId} still runs in this window, from before its workspace folder changed; wait for it, or stop it` : `${taskId} runs in another window (process ${lease.pid}); it goes on there`);
    } catch (e) {
      this.ctx.running.delete(taskId);
      this.#admitting.delete(taskId);
      throw e;
    }
    const admit = this.#admission.then(async () => {
      try {
        const hold = await this.#hold(taskId);
        if (hold) {
          const held = new EngineError('busy', hold);
          this.#heldBack.add(held);
          throw held;
        }
      } catch (e) {
        // Out before the next is weighed: it is not running.
        this.ctx.running.delete(taskId);
        throw e;
      } finally {
        this.#admitting.delete(taskId);
      }
    });
    this.#admission = admit.catch(() => undefined);
    try {
      await admit;
    } catch (e) {
      this.ctx.running.delete(taskId);
      await lease.release();
      throw e;
    }
    let ended!: () => void;
    this.ctx.runEnds.set(taskId, new Promise<void>((resolve) => (ended = resolve)));
    this.ctx.emit('changed', taskId);
    try {
      for (;;) {
        if (this.ctx.svc.runLost(taskId)) throw takenOver(taskId);
        const s = await this.ctx.svc.state(taskId);
        const next = nextAction(s);
        switch (next.kind) {
          case 'done':
            // A reviewed pull request's worktree has done its job: its code is the forge's. One with work in it stays.
            if (s.source.kind === 'pr') await this.ctx.dropPrWorktree(s).catch((e: Error) => this.ctx.log('warn', `the review's worktree stays: ${e.message}`, taskId));
            this.ctx.emit('finished', { taskId, state: s });
            return s;
          case 'stopped':
            return s;
          case 'checkpoint':
            this.ctx.emit('checkpoint', { taskId, checkpoint: next.checkpoint, title: s.spec ? s.spec.title : taskId });
            return s;
          case 'intake':
            await this.ctx.intake(s);
            break;
          case 'run':
          case 'running': {
            const group = this.groupRuns(s, next);
            if (group.length > 1) await this.runGroup(s, group);
            else await this.ctx.runStep(s, next);
            break;
          }
          case 'commit':
            await this.ctx.commit(s);
            break;
          case 'publish':
            await this.ctx.publish(s);
            break;
          case 'post-review':
            await this.ctx.postPr(s);
            break;
          default: {
            const unhandled: never = next;
            throw new Error(`unhandled next action ${(unhandled as { kind: string }).kind}`);
          }
        }
      }
    } catch (e) {
      // Whatever broke as the run was cut short is no failure of the task: it goes on with its new holder.
      throw this.ctx.svc.runLost(taskId) ? takenOver(taskId) : e;
    } finally {
      try {
        await lease.release();
        // Its services stay while it waits for you (a retry of its checks needs them), and go once it ended or stopped.
        const end = await this.ctx.svc.state(taskId).catch(() => null);
        if (!end || end.status !== 'waiting') await this.ctx.services.release(taskId);
      } catch (e) {
        this.ctx.log('warn', `the end of the run could not let go of everything: ${(e as Error).message}`, taskId);
      } finally {
        // Once nothing is awaited any more: a lease or a service that fails to let go does not leave the task "already
        // running" here, and a run that failed is not told as ended before its failure is known (`runHere` records it
        // as the run's promise settles, right after this).
        this.ctx.running.delete(taskId);
        this.ctx.runEnds.delete(taskId);
        this.ctx.prepared.delete(taskId);
        this.ctx.tracker.set(taskId, null);
        ended();
        this.ctx.emit('changed', taskId);
        // What waited for this run may start now.
        if (this.#queued.size) void this.#drainQueue();
      }
    }
  }

  /**
   * The runs of a parallel group that are due with `next`: the members that run (again, after a stop or a reload) and
   * the ones still to start. Just `next` outside a group.
   */
  groupRuns(s: TaskState, next: StepNext): (StepNext)[] {
    if (s.pipeline.stages[next.step.stage]!.group === undefined) return [next];
    const again = next.kind === 'running' ? s.running.map((step) => ({ kind: 'running' as const, step })) : [next];
    const start = groupPending(s).filter((m) => !again.some((r) => sameStep(r.step, m))).map((m) => runOf(s, m));
    return [...again, ...start];
  }

  /**
   * The members of a parallel group, each in its own session at the same time. Each records its own start and end;
   * an error of one (it did not start) is thrown once the others ended.
   */
  async runGroup(s: TaskState, runs: (StepNext)[]): Promise<void> {
    const budget = (await this.ctx.config()).limits.budgetUsd;
    const spent = budget !== undefined ? await this.spentUsd(s.taskId) : 0;
    if (budget !== undefined && spent >= budget) return this.stopOnBudget(s.taskId, { budget, spent });
    // What is left of the budget is shared: each member spending all of it would spend it as many times over.
    const share = budget !== undefined ? (budget - spent) / runs.length : undefined;
    this.ctx.log('info', `${runs.map((r) => stepLabel(r.step)).join(', ')} work at once`, s.taskId);
    const ended = await Promise.allSettled(runs.map((r) => this.ctx.runStep(s, r, { member: true, ...(share !== undefined && { budgetUsd: share }) }).finally(() => this.ctx.tracker.setMember({ taskId: s.taskId, member: stepLabel(r.step), live: null }))));
    const failed = ended.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed) throw failed.reason;
  }

  async spentUsd(taskId: string): Promise<number> {
    return spentOf(await this.ctx.svc.events(taskId));
  }

  /** The task's budget is spent: it stops, and no agent starts. */
  async stopOnBudget(taskId: string, { budget, spent }: { budget: number; spent: number }): Promise<void> {
    this.ctx.log('warn', `Budget of $${budget} spent ($${spent.toFixed(2)}); the task stopped`, taskId);
    await this.ctx.dispatch(taskId, { type: 'stopped', reason: `budget of $${budget} spent` });
  }
}
