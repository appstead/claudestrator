// One step of a task, from its start to its end: where it works, what it reads, its session, its checks and its report.
// The phases are the modules beside this one (engine-step-session.ts, engine-step-end.ts); this is the order they run in.
import { prepareRepos, taskRepos } from './git';
import * as os from 'os';
import { branchName, bugFixSteps, sameStep, stepRepos } from './machine';
import { widened, wideningFor } from './widen';
import { onRepos } from './pipeline';
import { settlePrompt } from './prompt';
import { EngineError } from './errors';
import type { LiveTracker } from './live';
import type { TaskService, DispatchResult } from './store';
import type { TurnResult, ClaudeSession } from './runner';
import type { Live, TranscriptItem } from './wire';
import type { Config, EventBody, EventOf, ProtectedChange, Stage, Step, TaskState } from './types';
import { stepLabel, transcriptKey, usedUpWindow, type EngineLimits } from './engine-shared';
import type { KeepProposalsArgs, Proposal } from './engine-protected';
import type { StartSessionArgs } from './engine-step-session';
import type { CompleteStepArgs } from './engine-step-end';
import { blockedBy, workOf, type ReadReport, type RunStepOptions, type StepAgent, type StepNext, type StepRun, type StepSession } from './engine-step-types';
import type { RecordStoppedArgs } from './engine-turns';
import type { StateLayout } from './state';
import type { TaskWorktree } from './worktree-setup';

export interface StepReposArgs {
  step: Step;
  stage: Stage;
  config: Config;
  live(l: Live | null): void;
}

/** Where a step works: its repo's folder, or the repos of a `repos` stage's pass. */
export interface StepWorkRepos {
  repoDir: string | undefined;
  workRepos: { name: string; dir: string }[];
}

/** What running a step reads of the engine. */
export interface StepsContext {
  readonly workspace: string;
  readonly home: string | undefined;
  readonly layout: StateLayout;
  readonly svc: TaskService;
  readonly tracker: LiveTracker;
  readonly limits: EngineLimits | null;
  /** The tasks whose repos are prepared on the task branch. */
  readonly prepared: Set<string>;
  config(): Promise<Config>;
  dispatch(taskId: string, body: EventBody): Promise<Extract<DispatchResult, { ok: true }>>;
  spentUsd(taskId: string): Promise<number>;
  stopOnBudget(taskId: string, args: { budget: number; spent: number }): Promise<void>;
  stopped(taskId: string): Promise<boolean>;
  reviewDiff(s: TaskState, config: Config): Promise<{ path: string; empty: boolean }>;
  /** Puts a pull request's worktree on the task's branch, for the steps that fix it. */
  prWorktree(s: TaskState, config: Config): Promise<void>;
  /** Gives a task's worktree of a repo what git does not hold (`repos.<name>.worktree`), until its setup went through. */
  setUpWorktree(worktree: TaskWorktree): Promise<void>;
  redChecks(s: TaskState): Promise<string | null>;
  stepAgent(s: TaskState, step: Step, config: Config): StepAgent | undefined;
  startStepSession(run: StepRun, args: StartSessionArgs): Promise<(StepSession & { cwd: string; end(): void }) | null>;
  stepGates(run: StepRun, ss: StepSession): Promise<'none' | 'pass' | 'fail' | null>;
  stepReport(run: StepRun, ss: StepSession): Promise<ReadReport | null>;
  completeStep(run: StepRun, t: TurnResult, args: CompleteStepArgs): Promise<void>;
  keepProposals(args: KeepProposalsArgs): Promise<ProtectedChange[]>;
  emitter(taskId: string, key: string): (item: TranscriptItem) => void;
  dropSession(taskId: string, session: ClaudeSession): void;
  denyPermissions(taskId: string, message: string, step?: Step): void;
  recordStopped(args: RecordStoppedArgs): Promise<void>;
}

export class Steps {
  /** The tasks whose repos are being prepared: the members of a parallel group start at once, and the first prepares for all. */
  readonly #preparing = new Map<string, Promise<void>>();

  constructor(private readonly ctx: StepsContext) {}

  /**
   * Runs one step of the task: its agent's session, then its checks (gates) and its report, as the phases below.
   * `member`: one of a parallel group, which shows its state next to the others' and is watched on its own;
   * `budgetUsd`: its share of what is left of the budget (the group's members share it).
   */
  async runStep(s: TaskState, next: StepNext, { member = false, budgetUsd }: RunStepOptions = {}): Promise<void> {
    const taskId = s.taskId;
    const step = next.step;
    const config = widened(await this.ctx.config(), s);
    const stage = s.pipeline.stages[step.stage]!;
    const label = stepLabel(step);
    const live = (l: Live | null): void => (member ? this.ctx.tracker.setMember({ taskId, member: label, live: l }) : this.ctx.tracker.set(taskId, l));

    const budget = config.limits.budgetUsd;
    const spent = budget !== undefined ? await this.ctx.spentUsd(taskId) : 0;
    // A parallel group checks it once, before its members start: each of them would stop the task.
    if (!member && budget !== undefined && spent >= budget) return this.ctx.stopOnBudget(taskId, { budget, spent });
    const usedUp = usedUpWindow(this.ctx.limits, Date.now());
    if (usedUp) throw new EngineError('limit_reached', `${label} did not start: ${usedUp}`);

    const { repoDir, workRepos } = await this.stepRepos(s, { step, stage, config, live });
    let review: { diffPath: string; emptyDiff: boolean; redChecks: string | undefined } | undefined;
    if (stage.output === 'verdict' && s.repos.length) {
      live({ phase: 'preparing', step, text: 'Collecting the diff for review' });
      const diff = await this.ctx.reviewDiff(s, config);
      review = { diffPath: diff.path, emptyDiff: diff.empty, redChecks: (await this.ctx.redChecks(s)) ?? undefined };
    }

    let seq: number;
    if (next.kind === 'run') seq = (await this.ctx.dispatch(taskId, { type: 'stage_started', agent: step.agent, ...(step.repo && { repo: step.repo }) })).event.seq!;
    else {
      const started = (await this.ctx.svc.events(taskId)).filter((e): e is EventOf<'stage_started'> => e.type === 'stage_started' && sameStep(e, step));
      seq = started.length ? started[started.length - 1]!.seq! : 0;
    }
    // What the agent changed of the repos' settings, by repo and file: with its file tools (refused there, the content
    // kept), or with a command the sandbox refused (the content not known). Kept for you when the step ends, well or not.
    const proposals = new Map<string, Proposal>();
    const tried = new Map<string, ProtectedChange>();
    const kept = async (): Promise<ProtectedChange[]> => {
      if (!proposals.size && !tried.size) return [];
      const written = await this.ctx.keepProposals({ taskId, agent: step.agent, round: s.review.round, mode: config.policy.protectedChanges, proposals: [...proposals.values()] });
      return [...written, ...[...tried].filter(([k]) => !proposals.has(k)).map(([, c]) => c)];
    };
    const key = transcriptKey(seq, step);
    const run: StepRun = {
      s,
      state: s,
      taskId,
      step,
      stage,
      config,
      label,
      key,
      member,
      repoDir,
      workRepos,
      live,
      emitItem: this.ctx.emitter(taskId, key),
      kept,
      /** Ends the step for you to decide; `blocked`: the agent said it cannot go on, rather than ended without a report. */
      fail: async (error, { blocked = false, again = false, bugs } = {}) => {
        const usedUpNow = usedUpWindow(this.ctx.limits, Date.now());
        const protectedChanges = await kept();
        return this.ctx.dispatch(taskId, { type: 'stage_failed', agent: step.agent, ...(step.repo && { repo: step.repo }), error: usedUpNow ? `${error} (${usedUpNow})` : error, ...(blocked && { blocked: true }), ...(again && { again: true as const }), ...(bugs && { bugs }), ...(protectedChanges.length && { protectedChanges }) });
      },
    };
    const agent = this.ctx.stepAgent(s, step, config);
    if (!agent || !agent.enabled) {
      await run.fail(`agent "${step.agent}" is no longer enabled in the config`);
      return;
    }
    run.state = await this.ctx.svc.state(taskId);
    const ss = await this.ctx.startStepSession(run, { agent, next, review, budgetUsd: budgetUsd ?? (budget !== undefined ? budget - spent : undefined), proposals, tried });
    if (!ss) return;
    const { session, cwd } = ss;
    try {
      // Stopped while it started: Stop found no session to interrupt then.
      if (await this.ctx.stopped(taskId)) return void (await session.interrupt());
      const first = await ss.turn();
      if (!first) return;
      if (!first.ok) return void (await run.fail(first.error || 'the agent failed'));

      // A code or tests stage that says it cannot go on is asked once to settle that itself; still blocked, it stops
      // here for you to decide, rather than run the checks, the tester and a review on work it did not do.
      let asked = false;
      const goesOn = async (): Promise<boolean> => {
        const blocked = blockedBy(run, ss.t);
        if (!blocked) return true;
        if (!asked) {
          asked = true;
          return (await this.#settle(run, ss, blocked)) && goesOn();
        }
        const opened = await this.#widen(run, ss);
        await run.fail(blocked, { blocked: true, again: opened });
        return false;
      };
      if (stage.output === 'code' && !(await goesOn())) return;
      let gates: 'none' | 'pass' | 'fail' | null;
      for (;;) {
        gates = await this.ctx.stepGates(run, ss);
        if (gates === null) return;
        const blocked = blockedBy(run, ss.t);
        if (!blocked) break;
        // Bugs its tests show go to the developers, whatever the checks say, and the tester goes on after them.
        const bugs = workOf(stage, ss.t)?.bugs ?? [];
        if (bugFixSteps(run.state, step, bugs).length) return void (await run.fail(blocked, { blocked: true, bugs }));
        if (gates === 'fail') break;
        // Blocked with its checks green (or none): a tester that found what it cannot settle, or a developer that said so
        // while fixing its checks. What it changed to settle it goes through the checks again.
        if (!(await goesOn())) return;
      }
      const parsed = await this.ctx.stepReport(run, ss);
      if (!parsed) return;
      await this.ctx.completeStep(run, ss.t, { parsed, gates, emptyDiff: Boolean(review && review.emptyDiff) });
    } finally {
      session.close();
      this.ctx.dropSession(taskId, session);
      ss.end();
      this.ctx.denyPermissions(taskId, 'the agent session ended', step);
      const files = this.ctx.tracker.files(taskId)[key];
      this.ctx.tracker.sessionEnded(taskId, key);
      await this.ctx.recordStopped({ taskId, agent: step.agent, session, t: ss.t, cwd, transcript: key, ...(files && { files }) });
    }
  }

  /** Asks a blocked agent, in its session, to settle what it can itself. False when the step ended (stopped, or it failed). */
  async #settle(run: StepRun, ss: StepSession, blocked: string): Promise<boolean> {
    await this.ctx.svc.record(run.taskId, { type: 'note', message: `${blocked}. Asked to settle it itself before you are` });
    ss.say(settlePrompt());
    run.live({ phase: 'agent', step: run.step, key: run.key, text: `${run.label} is settling what blocks it` });
    const t = await ss.turn();
    if (!t) return false;
    if (t.ok) return true;
    await run.fail(t.error || 'the agent failed while settling what blocks it');
    return false;
  }

  /** Opens for the task what a blocked agent says its change needs, where `policy.autoWiden` lets it; whether it did. */
  async #widen({ taskId, step, stage, config }: StepRun, ss: StepSession): Promise<boolean> {
    const needs = workOf(stage, ss.t)?.needs;
    const open = needs && wideningFor({ needs, policy: config.policy, home: this.ctx.home ?? os.homedir(), events: await this.ctx.svc.events(taskId) });
    if (!open) return false;
    await this.ctx.dispatch(taskId, { type: 'sandbox_widened', agent: step.agent, ...(step.repo && { repo: step.repo }), ...open });
    return true;
  }

  /** Where a step works: its repo (prepared on the task branch first), or every repo of a `repos` stage's pass. */
  async stepRepos(s: TaskState, { step, stage, config, live }: StepReposArgs): Promise<StepWorkRepos> {
    if (!onRepos(stage)) return { repoDir: undefined, workRepos: [] };
    if (!this.ctx.prepared.has(s.taskId) && s.spec && s.spec.pr) {
      // A pull request is fixed where its review read it, on a branch of the task's own from its commit.
      live({ phase: 'preparing', step, text: `Preparing branch ${branchName(s)} at the pull request's commit` });
      await this.ctx.prWorktree(s, config);
      this.ctx.prepared.add(s.taskId);
    }
    if (!this.ctx.prepared.has(s.taskId)) {
      live({ phase: 'preparing', step, text: `Preparing branch ${branchName(s)}` });
      let making = this.#preparing.get(s.taskId);
      if (!making) {
        making = this.#prepare(s, config).finally(() => this.#preparing.delete(s.taskId));
        this.#preparing.set(s.taskId, making);
      }
      await making;
    }
    if (step.repo) return { repoDir: taskRepos({ workspace: this.ctx.workspace, layout: this.ctx.layout, state: s, config, names: [step.repo] })[0]!.dir, workRepos: [] };
    return { repoDir: undefined, workRepos: taskRepos({ workspace: this.ctx.workspace, layout: this.ctx.layout, state: s, config, names: stepRepos(s, step) }).map((r) => ({ name: r.name, dir: r.dir })) };
  }

  /** Puts the task's repos on its branch, or on the one its group's tasks share. */
  async #prepare(s: TaskState, config: Config): Promise<void> {
    const taskUnfinished = async (taskId: string): Promise<boolean> => {
      const other = await this.ctx.svc.current(taskId).catch(() => null);
      return other !== null && other.status !== 'done';
    };
    const p = await prepareRepos({ workspace: this.ctx.workspace, layout: this.ctx.layout, state: s, config, taskUnfinished });
    if (!p.ok) throw new EngineError(p.code, `${p.error}${p.blocked ? `: ${p.blocked.map((b) => `${b.repo} (${b.problem})`).join(', ')}` : ''}`, { blocked: p.blocked });
    if (p.starts) await this.ctx.dispatch(s.taskId, { type: 'branch_joined', branch: p.branch, starts: p.starts });
    // A worktree made now (worktree mode) has only what git holds; one made before may have had its setup cut short.
    if (s.gitMode === 'worktree') for (const r of p.repos) await this.ctx.setUpWorktree({ state: s, config, repo: r.repo, made: r.status === 'created' });
    this.ctx.prepared.add(s.taskId);
  }
}
