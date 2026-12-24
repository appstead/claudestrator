// The engine: drives tasks through the state machine, runs each agent as a Claude Code session, runs gates, and hands
// the finished work to the publisher. Independent of any editor; a host listens to its events.
//
// Beside it: what a tool call may do (tool-policy.ts), what the running agents do now (live.ts), commits, pushes and
// PRs (publisher.ts), Jira comments (jira-comment.ts).
import * as os from 'os';
import * as path from 'path';
import { EventEmitter } from 'events';
import { loadConfig, pendingProjectApproval, approveProjectConfig } from './config';
import { fixedFlow, taskPipeline, fitsScenario } from './pipeline';
import { editableFrom, TASK_FILES } from './machine';
import { type Remote, type Run } from './forge';
import { type ReviewPost } from './review';
import type { BitbucketClient } from './bitbucket';
import { TaskService, type DispatchResult } from './store';
import { exec, getChildEnv, removeWorktrees, taskRepos } from './git';
import { setupDue, setUpWorktree, type TaskWorktree } from './worktree-setup';
import type { StateLayout } from './state';
import { legacyState, moveLegacyState, type MoveResult } from './state-move';
import { Services, ServiceApprovals, processRunner, type ServiceRunner, type ServiceStatus } from './services';
import { type PromptRepo, type StageReport } from './prompt';
import { renderReport, jiraText } from './report';
import type { AgentMessage, Live, PendingService, PermissionRequest, RepoStart, RepoStatus } from './wire';
import type { ClaudeRunner, ClaudeSession, SessionRequest, TurnResult } from './runner';
import { type HookServer, type Decision, type ToolCall } from './hookserver';
import { GITHUB_TOKENS } from './settings';
import { sandboxLauncher, type Launcher, type SandboxPolicy } from './sandbox';
import { EngineError } from './errors';
import { LiveTracker } from './live';
import { JiraCommenter, type HelperSession } from './jira-comment';
import { Publisher, type Stoppable } from './publisher';
import type { Classified } from './intake';
import type { AtlassianClient } from './atlassian';
import type { StageSource } from './pipeline';
import type { StartPoint } from './git';
import type { AttachedFile, BlockedRepo, CheckpointContext, CommentResult, ComposerArgs, FilePatch, Preview, Started, TranscriptItem } from './wire';
import type { Checkpoint, Config, EventBody, EventOf, Pipeline, PlanMeta, PlanRepo, ProtectedChange, Source, Spec, Step, StepRef, TaskGroup, TaskInstruction, TaskState } from './types';
import type { Holds } from './explain';
import { SeenTasks, memorySeen } from './seen';
import { Permissions, type DecideArgs, type PendingPermission } from './engine-permissions';
import { AgentSandbox, type AgentSettingsArgs } from './engine-sandbox';
import { Composer, type ExtrasArgs, type ScenarioChoice, type ScenarioDefaults } from './engine-composer';
import { Repos } from './engine-repos';
import { Tickets } from './engine-intake';
import { ReviewInputs } from './engine-review';
import { ProtectedChanges, type KeepProposalsArgs } from './engine-protected';
import { StepSessions, type StartSessionArgs } from './engine-step-session';
import { StepEnd, type CompleteStepArgs } from './engine-step-end';
import { Stops } from './engine-stop';
import { Checkpoints, type AnswerArgs } from './engine-checkpoint';
import { Steps, type StepReposArgs, type StepWorkRepos } from './engine-step';
import { Runs, type RunFailure } from './engine-run';
import type { ReadReport, RunStepOptions, StepAgent, StepNext, StepRun, StepSession } from './engine-step-types';
import { Turns, type ProgressArgs, type RecordStoppedArgs } from './engine-turns';
import { RepoChecks, type PrepareServicesArgs, type ServiceEnv } from './engine-services';
import { stepLabel, transcriptKey, usedUpWindow, type EngineLimits, type McpIntake, type PermissionAnswer, type Tracker, type TurnWatch } from './engine-shared';

/** An agent that shows no sign of work this long is stopped. Longer than any one tool call (Bash allows 10 minutes). */
const STALL_MS = 20 * 60000;
/** The first pause before a turn that failed on the API side is tried again; it doubles each time. */
const RETRY_DELAY_MS = 20000;

interface EngineOptions {
  workspace: string;
  /**
   * Where the tasks, worktrees and logs are (state.ts `resolveLayout`). Always said: an engine that fell back to `.orch`
   * would write a task there and take a project whose tasks are in the work directory back.
   */
  layout: StateLayout;
  home?: string | undefined;
  runner: Pick<ClaudeRunner, 'start'>;
  hooks: HookServer;
  /** The account agents start under now: its config folder (CLAUDE_CONFIG_DIR), '' for Claude Code's default. */
  account?: (() => string) | undefined;
  atlassian?: (() => AtlassianClient | null) | undefined;
  mcpIntake?: ((tracker: Tracker) => Promise<McpIntake | null>) | undefined;
  /** How gh and glab run (issues, PRs and MRs); tests pass a fake. */
  cli?: Run | undefined;
  /** Bitbucket Cloud's REST client, when a token is saved: its repos' PRs. */
  bitbucket?: (() => BitbucketClient | null) | undefined;
  askPermissions?: (() => boolean) | undefined;
  now?: (() => Date) | undefined;
  /** How long an agent may show no sign of work before it is stopped. */
  stallMs?: number | undefined;
  /** How often a running task's lease is renewed (LEASE_RENEW_MS); tests renew faster. */
  leaseRenewMs?: number | undefined;
  /** Files of the extension's own that agents never read (the MCP config it writes for them, with the servers' tokens). */
  secretFiles?: (() => string[]) | undefined;
  /** How a command starts in the sandbox (srt); tests pass one that records the policy. */
  sandbox?: ((policy: SandboxPolicy) => Launcher) | undefined;
  /** Which finished tasks you have opened since they finished, as the host keeps it; none kept past the process without one. */
  seen?: SeenTasks | undefined;
  /** How a repo's services start, end and are reached; tests pass fakes. */
  serviceRunner?: ServiceRunner | undefined;
}

/** Where a task's run goes on once it is started, resumed or answered. */
export interface TaskLauncher {
  launch(taskId: string): void;
}

interface ResolveScenarioArgs {
  inv: { input: string; key?: string | undefined; scenario?: string | undefined };
  scenario: string | undefined;
  config: Config;
}

interface PrProblemArgs {
  source: Source;
  pipeline: Pick<Pipeline, 'stages' | 'reviewLoop'>;
  scenario: string;
  config: Config;
}

interface ReposWithoutPlanArgs {
  named: string[] | undefined;
  config: Config;
  pipeline: Pick<Pipeline, 'stages'>;
}

interface EffortForArgs {
  config: Config;
  pipeline: Pick<Pipeline, 'stages'>;
  fromText?: Record<string, string> | undefined;
  fromUi?: Record<string, string> | undefined;
  defaults?: Record<string, string> | undefined;
}

interface WatchTurnArgs {
  taskId: string;
  session: Pick<ClaudeSession, 'turn' | 'interrupt'>;
  by: TurnWatch;
}

interface RemoteOfArgs {
  name: string;
  dir: string;
  config: Config;
}

interface AskArgs {
  taskId: string;
  step: Step;
  call: ToolCall;
}

interface PermissionReplyArgs {
  requestId: string;
  allow: boolean;
  message?: string | undefined;
}

interface WriteProtectedArgs {
  dir: string;
  file: string;
  content: string;
}

interface EngineAnswerArgs {
  taskId: string;
  checkpointId: string;
  option: string;
  args?: AnswerArgs | undefined;
}

/**
 * Events: 'changed' (taskId), 'output' ({ taskId, key, item }), 'live' ({ taskId, live }),
 * 'log' ({ level, message, taskId }), 'checkpoint' ({ taskId, checkpoint, title }), 'finished' ({ taskId, state }),
 * 'permission' (request), 'permissionDone' (requestId).
 */
class Engine extends EventEmitter {
  workspace: string;
  readonly layout: StateLayout;
  home: string | undefined;
  runner: Pick<ClaudeRunner, 'start'>;
  hooks: HookServer;
  atlassian: () => AtlassianClient | null;
  mcpIntake: (tracker: Tracker) => Promise<McpIntake | null>;
  cli: Run;
  bitbucket: () => BitbucketClient | null;
  askPermissions: () => boolean;
  secretFiles: () => string[];
  sandbox: (policy: SandboxPolicy) => Launcher;
  /** Whether the sandbox started here once: it is not probed again. */
  sandboxReady = false;
  /** The agent sessions each task runs now: one, or one per member of a parallel group. */
  sessions: Map<string, ClaudeSession[]>;
  /** The first pause before a turn that failed on the API side is tried again; it doubles each time. */
  retryDelayMs = RETRY_DELAY_MS;
  readonly #stops = new Stops(this);
  readonly #runs = new Runs(this, this.#stops);
  readonly #policy = new Permissions(this);
  readonly #sandbox = new AgentSandbox(this);
  readonly #checks = new RepoChecks(this);
  readonly #repos = new Repos(this);
  readonly #composer = new Composer(this);
  readonly #turns = new Turns(this);
  readonly #tickets = new Tickets(this);
  readonly #review = new ReviewInputs(this);
  readonly #protected = new ProtectedChanges(this);
  readonly #sessions = new StepSessions(this);
  readonly #stepEnd = new StepEnd(this);
  readonly #steps = new Steps(this);
  readonly #checkpoints = new Checkpoints(this);
  /** What the agents of the running tasks are doing now. */
  readonly tracker: LiveTracker;
  readonly #account: () => string;
  readonly #jira: JiraCommenter;
  readonly #publisher: Publisher;
  /** The review diffs being collected, by task and file: the reviewers of a Parallel share one. */
  reviewDiffs = new Map<string, Promise<{ path: string; empty: boolean }>>();
  /** Each task's report being written: the next write waits for it. */
  reportWrites = new Map<string, Promise<void>>();
  /** Each running task's run, which settles once it has recorded its last event. */
  runEnds = new Map<string, Promise<void>>();
  /** The tasks asked to run while their run was still there: each goes on once it ended, if there is something to do. */
  readonly runAgain = new Set<string>();
  running: Set<string>;
  /** The background engine's process, once the host has heard from it: a task its lease names runs there. */
  backgroundPid: number | null = null;
  /** Where a task's run goes on: in this process by default; a host may hand it to another (the background engine). */
  launcher: TaskLauncher = { launch: (taskId) => this.runHere(taskId) };
  prepared: Set<string>;
  /** The confirm-push question's context per task, with the checkpoint it was made for (`at`). */
  questionContext = new Map<string, { id: string; at: string; value: CheckpointContext }>();
  errors: Map<string, { code: string; message: string; blocked?: BlockedRepo[]; at: string }>;
  permissions: Map<string, PendingPermission>;
  /** Each account's latest 5-hour and weekly limits, as agents last saw them, by its config folder. */
  limitsBy = new Map<string, EngineLimits>();
  svc: TaskService;
  stallMs: number;
  seen: SeenTasks;
  /** The repos' services that run now, shared by the tasks that need them. */
  services: Services;
  /** Which services you let run outside the sandbox, as they are: in your own folder, never the project's. */
  serviceApprovals: ServiceApprovals;
  /** The services a task's checks wait for your approval of, by task. */
  serviceWaits = new Map<string, PendingService[]>();

  constructor(opts: EngineOptions) {
    super();
    this.workspace = opts.workspace;
    this.layout = opts.layout;
    this.home = opts.home;
    this.runner = opts.runner;
    this.hooks = opts.hooks;
    this.#account = opts.account ?? (() => '');
    this.atlassian = opts.atlassian || (() => null);
    /** `(tracker) => ({ server, site }) | null`: the MCP server to read a ticket of that tracker with. */
    this.mcpIntake = opts.mcpIntake || (async () => null);
    this.cli = opts.cli || exec;
    this.bitbucket = opts.bitbucket || (() => null);
    this.askPermissions = opts.askPermissions || (() => false);
    this.secretFiles = opts.secretFiles || (() => []);
    this.sandbox = opts.sandbox || sandboxLauncher;
    this.sessions = new Map();
    this.running = new Set();
    this.prepared = new Set();
    this.errors = new Map();
    this.permissions = new Map();
    this.tracker = new LiveTracker((taskId, live) => this.emit('live', { taskId, live }));
    // A task folder gone under a write: deleted, or another window's Move took the tasks. The host looks again (`gone`).
    this.svc = new TaskService({ layout: this.layout, now: opts.now, onAppend: (taskId) => this.emit('changed', taskId), onGone: (taskId) => this.emit('gone', taskId), onFreed: (taskId) => this.emit('changed', taskId), leaseRenewMs: opts.leaseRenewMs, log: (level, message, taskId) => this.log(level, message, taskId) });
    this.stallMs = opts.stallMs ?? STALL_MS;
    this.seen = opts.seen ?? new SeenTasks(memorySeen(), opts.now);
    this.services = new Services({
      runner: opts.serviceRunner ?? processRunner(),
      logDir: this.layout.services,
      // Yours, as a terminal of yours has it: a service is a command you approved. Without GitHub's tokens, which none needs.
      env: () => {
        const env = { ...getChildEnv() };
        for (const name of GITHUB_TOKENS) delete env[name];
        return env;
      },
    });
    this.serviceApprovals = new ServiceApprovals(path.join(opts.home ?? os.homedir(), '.claudestrator', 'services-approved.json'), opts.workspace);
    this.#jira = new JiraCommenter({
      svc: this.svc,
      atlassian: () => this.atlassian(),
      mcpIntake: (tracker) => this.mcpIntake(tracker),
      usedUp: () => usedUpWindow(this.limits, Date.now()),
      log: (level, message, taskId) => this.log(level, message, taskId),
      helperSession: (req) => this.helperSession(req),
    });
    this.#publisher = new Publisher({
      workspace: this.workspace,
      layout: this.layout,
      svc: this.svc,
      cli: () => this.cli,
      config: () => this.config(),
      dispatch: (taskId, body) => this.dispatch(taskId, body),
      ensureSandbox: (config) => this.ensureSandbox(config),
      sandboxFor: (config, allowWrite, o) => this.sandboxFor(config, allowWrite, o),
      runsOutside: (dirs) => this.runsOutside(dirs),
      remoteOf: (name, dir, config) => this.remoteOf({ name, dir, config }),
      bitbucket: () => this.bitbucket(),
      setLive: (taskId, live) => this.tracker.set(taskId, live),
      log: (level, message, taskId) => this.log(level, message, taskId),
      stoppable: (taskId) => this.stoppable(taskId),
      comment: (s, text, what) => this.comment(s, text, what),
      reviewToPost: (s, config) => this.reviewToPost(s, config),
    });
    // The checks of Repos & checks run before any session reads the other projects; this read is theirs.
    this.#sandbox.refreshHidden().catch((e: Error) => this.log('warn', `Listing the work directory's projects failed: ${e.message}`));
  }

  /** Always read fresh: an edited instruction applies to the very next agent run. */
  async config(flags?: { no?: string[] | undefined; only?: string[] | undefined }): Promise<Config> {
    const r = await loadConfig({ workspace: this.workspace, ...(this.home && { home: this.home }), flags });
    if (!r.ok) throw new EngineError('config_invalid', r.errors.map((e) => e.message).join('\n'));
    return r.config;
  }

  /**
   * What the workspace's config (and the libraries it lists) loosens or brings that is not applied yet, in words: a repo
   * someone else wrote can carry that file, so none of it counts before the user approved it. Empty: nothing waits.
   */
  pendingConfigApproval(): Promise<string[]> {
    return pendingProjectApproval({ workspace: this.workspace, ...(this.home && { home: this.home }) });
  }

  /** The user's yes to what `pendingConfigApproval` lists, as the config says it now; how many settings it approved. */
  approveConfig(): Promise<number> {
    return approveProjectConfig({ workspace: this.workspace, ...(this.home && { home: this.home }) });
  }

  log(level: string, message: string, taskId?: string): void {
    this.emit('log', { level, message, ...(taskId && { taskId }) });
  }

  live(taskId: string): Live | null {
    return this.tracker.get(taskId);
  }

  /**
   * Registers something Stop ends for the task besides its agents (a step's checks, a hook, a pause): its signal, and its
   * end, after which Stop no longer reaches it.
   */
  stoppable(taskId: string): Stoppable {
    return this.#stops.stoppable(taskId);
  }

  stoppableRunning(taskId: string): boolean {
    return this.#stops.stoppableRunning(taskId);
  }

  async dispatch(taskId: string, body: EventBody): Promise<Extract<DispatchResult, { ok: true }>> {
    const r = await this.svc.dispatch(taskId, body);
    if (!r.ok) throw new EngineError(r.error.code, `${body.type} rejected: ${r.error.message}`);
    return r;
  }

  // ---------- starting ----------

  resolveScenario({ inv, scenario, config }: ResolveScenarioArgs): ScenarioChoice {
    return this.#composer.resolveScenario({ inv, scenario, config });
  }

  remotes(config: Config): Promise<{ repo: string; remote: Remote }[]> {
    return this.#repos.remotes(config);
  }

  resolveSource(classified: Classified, config: Config, opts?: { pr?: boolean }): Promise<Source> {
    return this.#repos.resolveSource(classified, config, opts);
  }

  repoOfPr(src: Extract<Source, { kind: 'pr' }>, config: Config): Promise<string | null> {
    return this.#repos.repoOfPr(src, config);
  }

  forgeHostKnown(forge: 'github' | 'gitlab', host: string, config: Config): Promise<boolean> {
    return this.#repos.forgeHostKnown(forge, host, config);
  }

  prProblem({ source, pipeline, scenario, config }: PrProblemArgs): Promise<string | null> {
    return this.#composer.prProblem({ source, pipeline, scenario, config });
  }

  scenarioDefaults(config: Config, name: string): ScenarioDefaults {
    return this.#composer.scenarioDefaults(config, name);
  }

  reposWithoutPlan({ named, config, pipeline }: ReposWithoutPlanArgs): { ok: true; repos: string[] } | { ok: false; error: string } {
    return this.#composer.reposWithoutPlan({ named, config, pipeline });
  }

  branchTaken(state: TaskState, config: Config, branch: string, names: string[]): Promise<string[]> {
    return this.#repos.branchTaken(state, config, branch, names);
  }

  basesMissing(state: TaskState, config: Config, repos: PlanRepo[]): Promise<PlanRepo[]> {
    return this.#repos.basesMissing(state, config, repos);
  }

  withStartBase(state: TaskState, config: Config, repos: PlanRepo[]): Promise<PlanRepo[]> {
    return this.#repos.withStartBase(state, config, repos);
  }

  startPoints(state: TaskState, config: Config, names: string[]): Promise<Map<string, { base: string; start: StartPoint | null }>> {
    return this.#repos.startPoints(state, config, names);
  }

  startBranches(): Promise<string[]> {
    return this.#repos.startBranches();
  }

  checkedBase(config: Config, base: string | undefined, opts?: { origin?: boolean }): Promise<string | undefined> {
    return this.#repos.checkedBase(config, base, opts);
  }

  workedOnRepos(s: TaskState): Promise<boolean> {
    return this.#repos.workedOnRepos(s);
  }

  planWithoutPlanner(s: TaskState, spec: Spec): Promise<PlanMeta | undefined> {
    return this.#composer.planWithoutPlanner(s, spec);
  }

  /** What a composer input would do, without creating anything. */
  preview(args: ComposerArgs = {}): Promise<Preview> {
    return this.#composer.preview(args);
  }

  effortFor({ config, pipeline, fromText, fromUi, defaults }: EffortForArgs): Record<string, string> {
    return this.#composer.effortFor({ config, pipeline, fromText, fromUi, defaults });
  }

  extras(args: ExtrasArgs): { group?: TaskGroup; instructions: TaskInstruction[] } {
    return this.#composer.extras(args);
  }

  start(args: ComposerArgs & { files?: AttachedFile[] } = {}): Promise<Started> {
    return this.#composer.start(args);
  }

  create(args: ComposerArgs, extrasOf: (config: Config) => { group?: TaskGroup; instructions: TaskInstruction[]; title?: string; baseBranches?: Record<string, string> }): Promise<{ taskId: string; created: boolean }> {
    return this.#composer.create(args, extrasOf);
  }

  isRunning(taskId: string): boolean {
    return this.running.has(taskId);
  }

  lastError(taskId: string) {
    return this.errors.get(taskId) || null;
  }

  guardListening(): Promise<void> {
    return this.#turns.guardListening();
  }

  /** The account agents start under now: its config folder, '' for Claude Code's default. */
  account(): string {
    return this.#account();
  }

  /** The limits of the account agents start under now: another account's used-up window does not hold this one back. */
  get limits(): EngineLimits | null {
    return this.limitsBy.get(this.account()) ?? null;
  }

  set limits(limits: EngineLimits | null) {
    if (limits) this.limitsBy.set(this.account(), limits);
    else this.limitsBy.delete(this.account());
  }

  /** Starts a task's run (a start, a resume, an answer): where `launcher` says it goes on. */
  launch(taskId: string): void {
    this.launcher.launch(taskId);
  }

  /** Runs in this process, in the background, and reports failures as events instead of throwing. */
  runHere(taskId: string): void {
    this.#runs.runHere(taskId);
  }

  runFailed(taskId: string, e: RunFailure): Promise<void> {
    return this.#runs.runFailed(taskId, e);
  }

  /** What the task's run waits for in the queue (another task holds its checkouts, or the cap), or null. */
  queued(taskId: string): string | null {
    return this.#runs.queued(taskId);
  }

  /** Whether a queued task could start now in worktrees of its own. */
  canUseWorktree(taskId: string): Promise<boolean> {
    return this.#runs.canUseWorktree(taskId);
  }

  /** Moves a queued task to worktrees of its own and starts it, instead of waiting for the checkouts; `bases`: the repos you picked another start branch for. */
  useWorktree(taskId: string, bases?: Record<string, string>): Promise<void> {
    return this.#runs.useWorktree(taskId, bases);
  }

  /** Where each repo of the task would start, and the branches it could start from instead. */
  async repoStarts(taskId: string): Promise<RepoStart[]> {
    return this.#repos.repoStarts(await this.svc.state(taskId));
  }

  checkedBases(state: TaskState, config: Config, bases: Record<string, string>): Promise<Record<string, string> | undefined> {
    return this.#repos.checkedBases(state, config, bases);
  }

  /** What holds the task back beside its state, for `explain`. */
  holds(taskId: string): Promise<Holds> {
    return this.#runs.holds(taskId);
  }

  /** Drives the task until it is done, stopped or waiting for you. */
  run(taskId: string): Promise<TaskState | undefined> {
    return this.#runs.run(taskId);
  }

  groupRuns(s: TaskState, next: StepNext): StepNext[] {
    return this.#runs.groupRuns(s, next);
  }

  runGroup(s: TaskState, runs: StepNext[]): Promise<void> {
    return this.#runs.runGroup(s, runs);
  }

  /** Reads the task's source into its ticket (engine-intake.ts). */
  intake(s: TaskState): Promise<void> {
    return this.#tickets.intake(s);
  }

  splitTicket(s: TaskState, spec: Spec): Promise<{ group: TaskGroup; children: string[] } | null> {
    return this.#tickets.splitTicket(s, spec);
  }

  /** Streams an agent session's output to the UI and its transcript. */
  emitter(taskId: string, key: string): (item: TranscriptItem) => void {
    return this.#turns.emitter(taskId, key);
  }

  progress(taskId: string, args: ProgressArgs): Pick<SessionRequest, 'transcript' | 'onOutput' | 'onSession'> {
    return this.#turns.progress(taskId, args);
  }

  turnOf(taskId: string, session: Pick<ClaudeSession, 'turn' | 'interrupt'>, by: TurnWatch): Promise<TurnResult> {
    return this.#turns.turnOf({ taskId, session, by });
  }

  watchTurn({ taskId, session, by }: WatchTurnArgs): Promise<TurnResult> {
    return this.#turns.watchTurn({ taskId, session, by });
  }

  readTicket(s: TaskState): Promise<Spec> {
    return this.#tickets.readTicket(s);
  }

  intakeOverRest(s: TaskState, client: AtlassianClient | null): Promise<Spec> {
    return this.#tickets.intakeOverRest(s, client);
  }

  intakeViaMcp(s: TaskState, via: McpIntake): Promise<Spec> {
    return this.#tickets.intakeViaMcp(s, via);
  }

  helperSession(req: HelperSession): Promise<{ session: ClaudeSession; end(t: TurnResult): Promise<void> }> {
    return this.#turns.helperSession(req);
  }

  recordStopped(args: RecordStoppedArgs): Promise<void> {
    return this.#turns.recordStopped(args);
  }

  agentSettings(args: AgentSettingsArgs): Record<string, unknown> {
    return this.#sandbox.agentSettings(args);
  }

  refreshHidden(): Promise<void> {
    return this.#sandbox.refreshHidden();
  }

  envFiles(dirs: string[]): Promise<string[]> {
    return this.#sandbox.envFiles(dirs);
  }

  sandboxFor(config: Config, allowWrite: string[], opts?: { git?: boolean; runsOutside?: string[] }): Launcher | undefined {
    return this.#sandbox.sandboxFor(config, allowWrite, opts);
  }

  webHosts(s: TaskState, config: Config): Promise<string[]> {
    return this.#sandbox.webHosts(s, config);
  }

  runsOutside(dirs: string[]): Promise<string[]> {
    return this.#sandbox.runsOutside(dirs);
  }

  ensureSandbox(config: Config): Promise<void> {
    return this.#sandbox.ensureSandbox(config);
  }

  agentEnv(hookEnv: Record<string, string>, config: Config, sandbox?: boolean): Record<string, string> {
    return this.#sandbox.agentEnv({ hookEnv, config, sandbox });
  }

  lastFailure(taskId: string, step: Step): Promise<string | null> {
    return this.#sessions.lastFailure(taskId, step);
  }

  redChecks(s: TaskState): Promise<string | null> {
    return this.#review.redChecks(s);
  }

  spentUsd(taskId: string): Promise<number> {
    return this.#runs.spentUsd(taskId);
  }

  reviewDiff(s: TaskState, config: Config): Promise<{ path: string; empty: boolean }> {
    return this.#review.reviewDiff(s, config);
  }

  prWorktree(s: TaskState, config: Config): Promise<void> {
    return this.#review.prWorktree(s, config);
  }

  async dropPrWorktree(s: TaskState): Promise<void> {
    await this.#review.dropWorktree(s, await this.config());
  }

  /**
   * Gives a task's worktree of a repo what its checks need that git does not hold, until it has it: `repos.<name>.worktree`'s
   * files from your checkout, and its commands, run as the checks are (in the sandbox, without credentials). What went
   * wrong is a note on the task. `made`: the worktree is new.
   */
  async setUpWorktree({ state: s, config, repo: name, made }: TaskWorktree): Promise<void> {
    const setup = config.repos[name] && config.repos[name].worktree;
    if (!setup) return;
    const r = taskRepos({ workspace: this.workspace, layout: this.layout, state: s, config, names: [name] })[0]!;
    // Every reviewer of a pull request that is fixed reads it in its worktree, before any step works on it.
    const worked = async (): Promise<boolean> => (s.source.kind === 'pr' ? (await this.svc.events(s.taskId)).some((e) => e.type === 'stage_started') : this.workedOnRepos(s));
    if (!(await setupDue({ dir: r.dir, made, worked }))) return;
    const stop = this.stoppable(s.taskId);
    try {
      // A Stop just before found nothing to end.
      if (await this.stopped(s.taskId)) throw new EngineError('stopped', `${s.taskId} was stopped`);
      const notes = await setUpWorktree({ setup, checkout: r.checkout, dir: r.dir, signal: stop.signal, launch: this.sandboxFor(config, [r.dir], { runsOutside: await this.runsOutside([r.dir]) }), keepEnv: config.policy.checkEnv });
      for (const n of notes) await this.svc.record(s.taskId, { type: 'note', message: `${name}: ${n}` });
    } finally {
      stop.release();
    }
  }

  prDiff(s: TaskState, config: Config): Promise<{ text: string; empty: boolean }> {
    return this.#review.prDiff(s, config);
  }

  reviewToPost(s: TaskState, config: Config): Promise<ReviewPost> {
    return this.#review.reviewToPost(s, config);
  }

  /** Where a reviewed pull request is fixed by hand: its worktree, made again at the pull request's tip if it is gone. */
  async prFixWorktree(taskId: string): Promise<string> {
    const s = await this.svc.state(taskId);
    if (s.source.kind !== 'pr' || !s.spec || !s.spec.pr) throw new EngineError('pr_review', `${taskId} is not the review of a pull request`);
    return this.#review.fixWorktree(s, await this.config());
  }

  stopOnBudget(taskId: string, args: { budget: number; spent: number }): Promise<void> {
    return this.#runs.stopOnBudget(taskId, args);
  }

  /** Runs one step of the task (engine-step.ts): its agent's session, then its checks and its report. */
  runStep(s: TaskState, next: StepNext, opts?: RunStepOptions): Promise<void> {
    return this.#steps.runStep(s, next, opts);
  }

  stopped(taskId: string): Promise<boolean> {
    return this.#stops.stopped(taskId);
  }

  stepAgent(s: TaskState, step: Step, config: Config): StepAgent | undefined {
    return this.#sessions.stepAgent({ s, step, config });
  }

  stepRepos(s: TaskState, args: StepReposArgs): Promise<StepWorkRepos> {
    return this.#steps.stepRepos(s, args);
  }

  readRepos(run: StepRun): Promise<PromptRepo[]> {
    return this.#sessions.readRepos(run);
  }

  startStepSession(run: StepRun, args: StartSessionArgs): Promise<(StepSession & { cwd: string; end(): void }) | null> {
    return this.#sessions.startStepSession(run, args);
  }

  stepGates(run: StepRun, ss: StepSession): Promise<'none' | 'pass' | 'fail' | null> {
    return this.#stepEnd.stepGates(run, ss);
  }

  stepReport(run: StepRun, ss: StepSession): Promise<ReadReport | null> {
    return this.#stepEnd.stepReport(run, ss);
  }

  checkReport(run: StepRun, t: TurnResult): Promise<StageReport> {
    return this.#stepEnd.checkReport(run, t);
  }

  completeStep(run: StepRun, t: TurnResult, args: CompleteStepArgs): Promise<void> {
    return this.#stepEnd.completeStep(run, t, args);
  }

  remoteOf({ name, dir, config }: RemoteOfArgs): Promise<Remote | null> {
    return this.#repos.remoteOf({ name, dir, config });
  }

  listPrs(taskId: string, key: string, repos: { name: string; dir: string }[], config: Config): Promise<string> {
    return this.#repos.listPrs(taskId, key, repos, config);
  }

  /** The permission policy of an agent session (engine-permissions.ts). */
  decide(args: DecideArgs): Promise<Decision> {
    return this.#policy.decide(args);
  }

  ask({ taskId, step, call }: AskArgs): Promise<PermissionAnswer> {
    return this.#policy.ask(taskId, step, call);
  }

  pendingPermissions(taskId?: string): PermissionRequest[] {
    return this.#policy.pending(taskId);
  }

  permissionReply({ requestId, allow, message }: PermissionReplyArgs): boolean {
    return this.#policy.reply({ requestId, allow, message });
  }

  denyPermissions(taskId: string, message: string, step?: StepRef): void {
    this.#policy.deny({ taskId, message, step });
  }

  addSession(taskId: string, session: ClaudeSession): void {
    this.#turns.addSession(taskId, session);
  }

  dropSession(taskId: string, session: ClaudeSession): void {
    this.#turns.dropSession(taskId, session);
  }

  // ---------- finishing ----------

  commit(s: TaskState): Promise<void> {
    return this.#publisher.commit(s);
  }

  publish(s: TaskState): Promise<void> {
    return this.#publisher.publish(s);
  }

  postPr(s: TaskState): Promise<void> {
    return this.#publisher.postPr(s);
  }

  /**
   * `report.md`: every readiness or audit agent's result in one document. Writes the task's report from its state as it is when the write's turn comes: the members of a parallel group end
   * at about the same time, and one after another the last write has every member's report.
   */
  async writeReport(taskId: string, language?: string): Promise<void> {
    const write = (this.reportWrites.get(taskId) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const text = renderReport(await this.svc.state(taskId), language);
      if (text) await this.svc.writeArtifact(taskId, TASK_FILES.report, text);
    });
    this.reportWrites.set(taskId, write);
    try {
      await write;
    } finally {
      if (this.reportWrites.get(taskId) === write) this.reportWrites.delete(taskId);
    }
  }

  /** Posts a comment on the task's Jira issue (jira-comment.ts). Never throws: the outcome is in the task's log. */
  comment(s: TaskState, text: string, what = 'note'): Promise<CommentResult> {
    return this.#jira.comment({ s, text, what });
  }

  /** Posts a finished readiness check or audit on the task's Jira issue. */
  async postReport(taskId: string): Promise<CommentResult> {
    const s = await this.svc.state(taskId);
    if (!(s.reports || []).length) throw new EngineError('no_report', 'There is no report to post yet');
    if (s.source.kind !== 'jira') throw new EngineError('not_jira', 'This task did not come from a Jira issue');
    return this.comment(s, jiraText({ state: s, language: (await this.config()).language }), 'report');
  }

  /** Posts a comment that failed again, with the same text. */
  async retryComment(taskId: string, seq: number): Promise<CommentResult> {
    const e = (await this.svc.events(taskId)).find((x): x is EventOf<'jira_comment'> => x.type === 'jira_comment' && x.seq === seq);
    if (!e) throw new EngineError('no_comment', 'That comment is not in the task log');
    return this.comment(await this.svc.state(taskId), e.text!, e.what);
  }

  // ---------- commands from the UI ----------

  /**
   * Reshapes what is still to come in a task: `names` is the whole new order. Stages that ran keep their place;
   * an agent the task already has keeps its role, a new one comes from the config. A running task carries on with it.
   */
  async editPipeline(taskId: string, names: string[]): Promise<{ warnings: string[] }> {
    const s = await this.svc.state(taskId);
    if (editableFrom(s) === -1) throw new EngineError('pipeline_locked', 'The stages of this task are through; its pipeline can no longer change');
    // Its Parallel, Branch and Loop are the scenario's: a list of agents would lose them.
    if (fixedFlow(s.pipeline)) throw new EngineError('pipeline_fixed', 'This task runs a scenario with Parallel, Branch or Loop steps, which a list of agents cannot keep; change the scenario, and start a new task with it');
    const config = await this.config();
    const agents: StageSource[] = names.map((name) => {
      const kept = s.pipeline.stages.find((st) => st.agent === name);
      // An agent the task has keeps its place and scope, also one from before a scope changed meaning.
      if (kept) return { name, output: kept.output, scope: kept.scope };
      const a = config.agents[name];
      if (!a) throw new EngineError('unknown_agent', `There is no agent "${name}"`);
      if (!fitsScenario(a.output, s.scenario)) throw new EngineError('wrong_scenario', `"${name}" writes a ${a.output} report and cannot join this task`);
      return { name, output: a.output, runs: a.runs };
    });
    const pipeline = taskPipeline(agents, { scenario: s.scenario, auto: s.auto, maxRounds: s.limits.reviewRounds });
    await this.dispatch(taskId, { type: 'pipeline_changed', pipeline: { mode: pipeline.mode, stages: pipeline.stages, reviewLoop: pipeline.reviewLoop } });
    pipeline.warnings.forEach((w) => this.log('warn', w.message, taskId));
    return { warnings: pipeline.warnings.map((w) => w.message) };
  }

  /** Has the task go on from where it is; one just stopped, once its run has ended (engine-run.ts). */
  resume(taskId: string): Promise<void> {
    return this.#runs.resume(taskId);
  }

  keepProposals(args: KeepProposalsArgs): Promise<ProtectedChange[]> {
    return this.#protected.keepProposals(args);
  }

  applyProposed(s: TaskState): Promise<void> {
    return this.#protected.applyProposed(s);
  }

  writeProtected({ dir, file, content }: WriteProtectedArgs): Promise<void> {
    return this.#protected.writeProtected({ dir, file, content });
  }

  /** Answers the open question (engine-checkpoint.ts). */
  answer({ taskId, checkpointId, option, args }: EngineAnswerArgs): Promise<void> {
    return this.#checkpoints.answer(taskId, checkpointId, option, args);
  }

  /** One file's part of the change the task asks about. */
  fileDiff(taskId: string, of: { repo: string; file: string }): Promise<FilePatch> {
    return this.#checkpoints.fileDiff(taskId, of);
  }

  sendMessage(taskId: string, message: AgentMessage): void {
    this.#turns.sendMessage(taskId, message);
  }

  /** Stops the running agent (if any) and the task; resuming later re-runs the same step. */
  stop(taskId: string, reason?: string): Promise<void> {
    // A queued run does not start once what held it ends, nor a resume that waits for the run before it.
    this.#runs.unqueue(taskId);
    this.#runs.dropResume(taskId);
    return this.#stops.stop(taskId, reason);
  }

  changedElsewhere(taskId: string): Promise<void> {
    return this.#stops.changedElsewhere(taskId);
  }

  stopAll(graceMs?: number, reason?: string): Promise<void> {
    return this.#stops.stopAll(graceMs, reason);
  }

  /** What a human needs to decide a checkpoint: `{ format: 'markdown'|'log', text, files? }`. */
  checkpointContext(s: TaskState, cp: Checkpoint | null): Promise<CheckpointContext> {
    return this.#checkpoints.context(s, cp);
  }

  /**
   * Moves this project's tasks out of the workspace's `.orch` into its folder in the work directory. Not while a task
   * runs, here or in another window: its log and worktree would move under it. The host makes an engine for the new
   * folder after it.
   */
  async moveState(): Promise<MoveResult> {
    const left = await legacyState(this.workspace);
    if (!left.tasks.length && !left.worktrees.length && !left.snapshots.length) throw new EngineError('state_moved', "This project's tasks are in the work directory already");
    const busy = [...this.running][0] ?? (await this.svc.runningElsewhere())[0];
    if (busy) throw new EngineError('busy', `${busy} is running: move the tasks once it stops or waits for you`);
    return moveLegacyState({ workspace: this.workspace, home: this.home ?? os.homedir() });
  }

  async cleanup(taskId: string, force?: boolean) {
    const s = await this.svc.state(taskId);
    const r = await loadConfig({ workspace: this.workspace, ...(this.home && { home: this.home }) });
    return removeWorktrees({ workspace: this.workspace, layout: this.layout, state: s, config: r.ok ? r.config : null, force });
  }

  pause(taskId: string, ms: number): Promise<boolean> {
    return this.#stops.pause(taskId, ms);
  }

  settled(taskId: string, timeoutMs?: number): Promise<void> {
    return this.#stops.settled(taskId, timeoutMs);
  }

  async remove(taskId: string): Promise<void> {
    this.#runs.unqueue(taskId);
    this.#runs.dropResume(taskId);
    const s = await this.svc.current(taskId).catch(() => null);
    await this.#stops.remove(taskId);
    // Its branch stays, and is no task's: the pull request's next review gets this task's id again.
    if (s?.spec?.pr) await this.config().then((c) => this.#review.disownBranch(s, c)).catch((e: Error) => this.log('warn', `the branch of ${taskId} still names it: ${e.message}`));
  }

  /** Runs one repo's gates on its current changes, outside any task. */
  runGatesNow(repoName: string, force?: boolean) {
    return this.#checks.runGatesNow(repoName, force);
  }

  prepareServices(args: PrepareServicesArgs): Promise<ServiceEnv> {
    return this.#checks.prepareServices(args);
  }

  approveServices(taskId: string): Promise<void> {
    return this.#checks.approveServices(taskId);
  }

  serviceStatus(): ServiceStatus[] {
    return this.#checks.serviceStatus();
  }

  repoStatus(): Promise<RepoStatus[]> {
    return this.#repos.repoStatus();
  }
}

export type { CheckpointContext, ComposerArgs, EngineOptions, Live, McpIntake, PermissionRequest };
export { Engine, EngineError, stepLabel, transcriptKey };
