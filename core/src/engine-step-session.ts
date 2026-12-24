// The start of an agent's step: the agent as the task runs it, what it reads, the prompt it gets, the guard in front of
// its tool calls, and its session (its sandbox, its budget, how a turn that fails on the API side is tried again).
import * as fs from 'fs';
import * as path from 'path';
import { contentAfter, isProtectedFile, refusedSettings } from './protected';
import { inside } from './guard';
import { activeGates } from './gates';
import { atStart, taskRepos } from './git';
import { memoryLeftBehind } from './memory';
import { runOf, sameStep } from './machine';
import { buildAgentPrompt, withStepInstructions, workTurn, type PromptRepo } from './prompt';
import { CLAUDE_AUTH } from './jira-comment';
import { REPORT_SCHEMAS } from './schemas';
import { realInside, realPath, filterAsync, type Propose } from './tool-policy';
import { settingSourcesFor } from './claude-cli';
import type { Decision, HookServer } from './hookserver';
import type { LiveTracker } from './live';
import type { ClaudeRunner, ClaudeSession, SessionRequest, TurnResult } from './runner';
import type { TaskService } from './store';
import type { DecideArgs } from './engine-permissions';
import type { ProgressArgs } from './engine-turns';
import type { Repos } from './engine-repos';
import type { AgentSettingsArgs } from './engine-sandbox';
import type { Proposal } from './engine-protected';
import { REPORT_OUTPUTS, type StepAgent, type StepNext, type StepRun, type StepSession } from './engine-step-types';
import { type Emits, type EngineLimits, type Logs } from './engine-shared';
import type { Config, ProtectedChange, Step, TaskState } from './types';
import type { StateLayout } from './state';

/** How often a turn that failed on the API side (overloaded, a dropped connection) is tried again. */
const TRANSIENT_RETRIES = 2;
/** What an API error that passes looks like; not a sign-in, a used-up limit, the budget or the turns, which do not. */
const TRANSIENT = /\b(529|overloaded|50[0234]|internal server error|bad gateway|service unavailable|gateway timeout|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|socket hang up|connection error|request timed out|network error|fetch failed)\b/i;
const transientError = (error: string | undefined): boolean => Boolean(error && TRANSIENT.test(error) && !CLAUDE_AUTH.test(error) && !/limit is used up|budget|maxTurns|schema/i.test(error));

/** What a step's session is started with besides its run. */
export interface StartSessionArgs {
  agent: StepAgent;
  next: StepNext;
  review: { diffPath: string; redChecks: string | undefined } | undefined;
  budgetUsd: number | undefined;
  proposals: Map<string, Proposal>;
  tried: Map<string, ProtectedChange>;
}

/** What starting a step's session reads of the engine. */
export interface StepSessionsContext extends Logs, Emits {
  readonly workspace: string;
  readonly layout: StateLayout;
  readonly svc: TaskService;
  readonly hooks: HookServer;
  readonly runner: Pick<ClaudeRunner, 'start'>;
  readonly tracker: LiveTracker;
  /** The first pause before a turn that failed on the API side is tried again; it doubles each time. */
  readonly retryDelayMs: number;
  /** Each account's latest limits, as agents last saw them, by its config folder. */
  readonly limitsBy: Map<string, EngineLimits>;
  account(): string;
  decide(args: DecideArgs): Promise<Decision>;
  guardListening(): Promise<void>;
  addSession(taskId: string, session: ClaudeSession): void;
  turnOf(taskId: string, session: Pick<ClaudeSession, 'turn' | 'interrupt'>, by: { key: string; step: Step }): Promise<TurnResult>;
  progress(taskId: string, args: ProgressArgs): Pick<SessionRequest, 'transcript' | 'onOutput' | 'onSession'>;
  stopped(taskId: string): Promise<boolean>;
  pause(taskId: string, ms: number): Promise<boolean>;
  ensureSandbox(config: Config): Promise<void>;
  runsOutside(dirs: string[]): Promise<string[]>;
  webHosts(s: TaskState, config: Config): Promise<string[]>;
  envFiles(dirs: string[]): Promise<string[]>;
  agentSettings(args: AgentSettingsArgs): Record<string, unknown>;
  refreshHidden(): Promise<void>;
  agentEnv(hookEnv: Record<string, string>, config: Config, sandbox?: boolean): Record<string, string>;
  listPrs: Repos['listPrs'];
  startPoints: Repos['startPoints'];
  workedOnRepos: Repos['workedOnRepos'];
}

interface StepAgentArgs {
  s: TaskState;
  step: Step;
  config: Config;
}

export class StepSessions {
  constructor(private readonly ctx: StepSessionsContext) {}

  /**
   * Why this step's attempt before failed, for its retry: the error it ended with, or the checks still red after the
   * attempts it had. A fresh session knows nothing of the one before.
   */
  async lastFailure(taskId: string, step: Step): Promise<string | null> {
    const events = await this.ctx.svc.events(taskId);
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]!;
      if (e.type === 'stage_failed' && sameStep(e, step)) return e.error;
      if (e.type === 'gates_ran' && e.agent === step.agent && (e.repo ?? undefined) === step.repo) return e.status === 'fail' ? `Checks were still red after ${e.attempt} attempt${e.attempt === 1 ? '' : 's'}:\n${e.summary}` : null;
      // Run again after it tried to change the settings with a command: what to do differently.
      const tried = e.type === 'stage_completed' && sameStep(e, step) ? (e.protectedChanges ?? []).filter((c) => !c.artifact) : [];
      if (tried.length) return `Your last attempt changed ${tried.map((c) => `${c.repo}/${c.file}`).join(', ')} with a shell command, which the sandbox refused, so nothing of it was kept. Make those changes with the Write or Edit tool: Claudestrator refuses the write, keeps the change and puts it to the user.`;
      // An attempt that ended well (its checks too): what failed before it is not this retry's.
      if (e.type === 'stage_completed' && sameStep(e, step) && e.gates !== 'fail') return null;
    }
    return null;
  }

  /** The step's agent as the task runs it: its scenario's or the composer's model, effort and instructions on top of the config's. */
  stepAgent({ s, step, config }: StepAgentArgs): Config['agents'][string] | undefined {
    const configured = config.agents[step.agent];
    if (!configured) return undefined;
    const effort = s.effort && s.effort[step.agent];
    const model = s.model && s.model[step.agent];
    // What the scenario's step adds goes after the agent's own instructions, as the task started with it.
    const extra = s.stepInstructions && s.stepInstructions[step.agent];
    return { ...configured, ...(effort && { effort }), ...(model && { model }), ...(extra && { instructions: withStepInstructions({ own: configured.instructions, step: extra, scenario: s.scenarioLabel }) }) };
  }

  /**
   * The workspace's CLAUDE.md files that a step in a worktree of the work directory would not read, as it would in the
   * workspace's `.orch`. None for a pull request's: its sessions load only your own settings and instructions.
   */
  async memoryFor({ state, cwd, repos, config }: { state: TaskState; cwd: string; repos: string[]; config: Config }): Promise<string[]> {
    const sources = settingSourcesFor(state.source);
    if (!inside(path.resolve(cwd), this.ctx.layout.root) || (sources && !sources.includes('project'))) return [];
    const checkouts = taskRepos({ workspace: this.ctx.workspace, layout: this.ctx.layout, state, config, names: repos }).map((r) => r.checkout);
    return memoryLeftBehind({ workspace: this.ctx.workspace, cwd, checkouts });
  }

  /**
   * The repos a step's agent reads besides the ones it writes: a planner names the repos its plan works in, and
   * readiness and audit agents read them, so each gets every configured repo (a report only those the task was limited to), where it is (also outside the
   * workspace folder), by the name the plan must use; a pull request's reviewers read its repo where its head is checked out.
   */
  async readRepos(run: StepRun): Promise<PromptRepo[]> {
    const { state, config, stage, step, taskId } = run;
    const pr = state.spec && state.spec.pr;
    const prRepo = pr && config.repos[pr.repo];
    const repos: PromptRepo[] =
      REPORT_OUTPUTS.has(stage.output) || stage.output === 'plan'
        ? Object.values(config.repos).filter((r) => stage.output === 'plan' || !state.knownRepos.length || state.knownRepos.includes(r.name)).map((r) => ({ name: r.name, dir: path.resolve(this.ctx.workspace, r.path), baseBranch: r.baseBranch, ...(r.role && { role: r.role }) }))
        : pr
          ? [{ name: pr.repo, dir: this.ctx.layout.worktree(taskId, pr.repo), baseBranch: pr.base, ...(prRepo && prRepo.role && { role: prRepo.role }) }]
          : [];
    // A planner before the task works in its repos reads them as they are checked out, and the task branch starts from
    // origin's base later: it is told where that is and whether the checkout is it. After the work, the checkouts are
    // the task's (branch mode) and that is what a planner reads.
    if (stage.output === 'plan' && repos.length && !pr && !(await this.ctx.workedOnRepos(state))) {
      run.live({ phase: 'preparing', step, text: 'Fetching where the task branches start' });
      const points = await this.ctx.startPoints(state, config, repos.map((r) => r.name));
      for (const r of repos) {
        const p = points.get(r.name);
        if (p) Object.assign(r, { baseBranch: p.base, start: p.start });
      }
      const apart = repos.filter((r) => r.start && !atStart(r.start));
      if (apart.length) await this.ctx.svc.record(taskId, { type: 'note', message: `Planned with ${apart.map((r) => `${r.name} on ${r.start!.branch || 'a detached HEAD'}`).join(', ')}, not where the task branch starts (${apart.map((r) => r.start!.ref).filter((x, i, a) => a.indexOf(x) === i).join(', ')}); the planner was told to read the start` });
    }
    return repos;
  }

  /**
   * Starts the step's agent session: its prompt, its guard (what it may write, and the settings changes it proposes),
   * its sandbox and its budget. Null when it did not start: the step failed, to retry.
   */
  async startStepSession(run: StepRun, { agent, next, review, budgetUsd, proposals, tried }: StartSessionArgs): Promise<(StepSession & { cwd: string; end(): void }) | null> {
    const { taskId, step, stage, config, label, key, state, repoDir, workRepos } = run;
    const readRepos = await this.readRepos(run);
    let prsPath: string | undefined;
    if (stage.output === 'readiness' && (run.s.source.kind === 'jira' || run.s.source.kind === 'linear') && readRepos.length) {
      run.live({ phase: 'preparing', step, text: `Listing the PRs and MRs for ${run.s.source.key}` });
      prsPath = await this.ctx.listPrs(taskId, run.s.source.key, readRepos, config);
    }
    const action = next.kind === 'run' ? next : runOf(state, step);
    const failed = action.mode === 'retry' ? await this.lastFailure(taskId, step) : null;
    const pr = state.spec && state.spec.pr;
    // A stage that writes starts in the repo it writes (the first of them for a stage across repos): Claude Code's
    // sandbox lets a session write its working directories, so the workspace around the repos is never one of them.
    const cwd = repoDir || (workRepos.length ? workRepos[0]!.dir : this.ctx.workspace);
    const memory = await this.memoryFor({ state, cwd, repos: repoDir && step.repo ? [step.repo] : workRepos.map((r) => r.name), config });
    const prompt = buildAgentPrompt({ state, next: action, taskDir: this.ctx.svc.dir(taskId), language: config.language, ...(repoDir && { repoDir }), ...(workRepos.length && { workRepos }), ...(review && { diffPath: review.diffPath }), ...(prsPath && { prsPath }), ...(next.kind === 'running' && { rerun: true }), ...(readRepos.length && { repos: readRepos }), ...(pr && { pullRequest: { url: pr.url, repo: pr.repo, base: pr.base, head: pr.head } }), ...(failed && { failed }), ...(review && review.redChecks && { redChecks: review.redChecks }), ...(config.policy.sandbox && { sandboxed: true, autoWiden: config.policy.autoWiden }), ...(config.policy.checkEnv.length > 0 && { checkEnv: config.policy.checkEnv }), ...(memory.length && { memory }) });
    // A rerun of an interrupted step says so in its transcript too.
    run.emitItem({ type: 'prompt', text: prompt });

    const writeRoots = stage.scope === 'repo' ? [repoDir as string] : workRepos.map((r) => r.dir);
    // The folders the agent's own config names come on top of the stage's repos: a report agent writes only there.
    const allowWrite = [...writeRoots, ...(agent.writable ?? [])];
    const sandboxed = config.policy.sandbox && agent.sandbox !== false;
    const gated = (stage.scope === 'repo' ? [step.repo] : workRepos.map((r) => r.name)).some((n) => n && config.repos[n] && activeGates(config.repos[n]!).length);
    // An agent in a sandbox that cannot start has every command refused, and plans or codes blind: it fails here first.
    if (gated || sandboxed) await this.ctx.ensureSandbox(config);
    const runsOutside = await this.ctx.runsOutside(writeRoots);
    const webHosts = await this.ctx.webHosts(state, config);
    // The file tools' changes, as each file would read after them.
    const workDirs = stage.scope === 'repo' ? [{ name: step.repo as string, dir: repoDir as string }] : workRepos;
    const propose: Propose = async ({ outside, abs, tool, input }) => {
      const repo = workDirs.find((r) => path.dirname(outside) === r.dir);
      if (!repo) return false;
      const rel = path.relative(await realPath(outside), await realPath(abs));
      const file = [path.basename(outside), ...(rel ? rel.split(path.sep) : [])].join('/');
      if (!isProtectedFile(file) || file.split('/').includes('..')) return false;
      const id = `${repo.name}/${file}`;
      const was = proposals.get(id);
      const now = was ? was.content : await fs.promises.readFile(abs, 'utf8').catch(() => null);
      const content = contentAfter({ tool, input, now });
      if (content === null) return false;
      proposals.set(id, { repo: repo.name, dir: repo.dir, file, content });
      return true;
    };
    /** A failed command's output that names a settings file the sandbox refused (`git apply`, `cp` into `.claude/`). */
    const noteRefused = (output: string): void => {
      for (const named of refusedSettings(output)) {
        const abs = path.resolve(cwd, named);
        const repo = workDirs.find((r) => inside(abs, r.dir));
        const file = repo && path.relative(repo.dir, abs).split(path.sep).join('/');
        if (repo && file && isProtectedFile(file)) tried.set(`${repo.name}/${file}`, { repo: repo.name, file });
      }
    };
    await this.ctx.guardListening();
    await this.ctx.refreshHidden();
    const hook = this.ctx.hooks.register((call) => {
      // A tool call is a sign of work, also one of a subagent the agent started.
      this.ctx.tracker.touch({ taskId, key });
      return this.ctx.decide({ taskId, step, writeRoots: allowWrite, runsOutside, webHosts, config, call, emitItem: run.emitItem, propose });
    });
    let session: ClaudeSession;
    try {
      session = await this.ctx.runner.start({
        agent,
        prompt,
        cwd,
        settings: this.ctx.agentSettings({ writeRoots: allowWrite, cwd, config, runsOutside, sandbox: sandboxed, envFiles: await this.ctx.envFiles([...writeRoots, ...Object.values(config.repos).map((r) => path.resolve(this.ctx.workspace, r.path))]) }),
        ...(REPORT_SCHEMAS[stage.output] && { jsonSchema: REPORT_SCHEMAS[stage.output] }),
        // The code of a pull request is someone else's: its own settings (hooks, env, an MCP file) are not loaded.
        settingSources: settingSourcesFor(state.source),
        // Only the repos a stage writes are working directories; it reads the task folder, the workspace and other repos
        // through the guard, which allows reading.
        additionalDirectories: await filterAsync([...new Set(allowWrite)], async (d) => !(await realInside(cwd, d))),
        env: this.ctx.agentEnv(hook.env, config, sandboxed),
        name: `claudestrator ${taskId} · ${label}`,
        ...this.ctx.progress(taskId, {
          agent: step.agent,
          transcript: key,
          cwd,
          onOutput: (item) => {
            run.emitItem(item);
            if (item.type === 'tool_result' && item.isError) noteRefused(item.text);
          },
        }),
        onActivity: () => this.ctx.tracker.touch({ taskId, key }),
        onWarn: (message) => this.ctx.log('warn', `${label}: ${message}`, taskId),
        // The account the session started under: switching accounts meanwhile does not move its limits to the other.
        onLimits: ((account) => (limits: EngineLimits) => {
          this.ctx.limitsBy.set(account, limits);
          this.ctx.emit('limits', limits);
        })(this.ctx.account()),
        ...(budgetUsd !== undefined && { maxBudgetUsd: Math.max(0.01, budgetUsd) }),
      });
    } catch (e) {
      // It did not start (a CLI too old to be guarded, its MCP config not written): a failed step to retry, not a task
      // left "running" with its guard token still registered.
      this.ctx.hooks.unregister(hook.token);
      await run.fail(`the agent did not start: ${(e as Error).message}`);
      return null;
    }
    this.ctx.addSession(taskId, session);
    run.live({ phase: 'agent', step, key, text: `${label} is working` });
    const ss: StepSession & { cwd: string; end(): void } = {
      session,
      cwd,
      t: { ok: false, report: '' },
      /** A message from Claudestrator into the session. One whose CLI has ended is not sent: the next turn says why it ended. */
      say: (text) => {
        try {
          session.send(text, { from: 'orchestrator' });
        } catch {
          // the session ended; its turn() returns the reason
        }
      },
      /**
       * The agent's turn; null when the task was stopped meanwhile. An overloaded API or a dropped connection, past
       * Claude Code's own retries, goes on in the same session after a pause (its context kept, and cached), on any
       * turn: the first, one fixing red checks or one correcting its report.
       */
      turn: async () => {
        let r = await this.ctx.turnOf(taskId, session, { key, step });
        if (await this.ctx.stopped(taskId)) return null;
        for (let n = 1; !r.ok && n <= TRANSIENT_RETRIES && transientError(r.error) && !session.ended; n++) {
          const wait = this.ctx.retryDelayMs * 2 ** (n - 1);
          this.ctx.log('warn', `${label}: ${r.error}; trying again in ${Math.round(wait / 1000)}s`, taskId);
          run.live({ phase: 'agent', step, key, text: `${label} waits ${Math.round(wait / 1000)}s after an API error` });
          if (await this.ctx.pause(taskId, wait)) return null;
          ss.say('The last request failed on the API side. Continue where you left off; what you did before it is kept.');
          r = await this.ctx.turnOf(taskId, session, { key, step });
          if (await this.ctx.stopped(taskId)) return null;
        }
        ss.t = workTurn(stage.output, r);
        return ss.t;
      },
      end: () => this.ctx.hooks.unregister(hook.token),
    };
    return ss;
  }
}
