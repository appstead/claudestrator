// What the extension host and the dashboard page say to each other. The page cannot load Node modules, so this file
// holds only types and imports only other type-only modules: the host annotates what its handlers return with these
// types, and the page (page/*.ts) reads replies through them, so the compiler catches a field renamed on one side.
import type { SecretFinding } from './secrets';
import type {
  Agent,
  Answer,
  AuditFinding,
  Checkpoint,
  Config,
  Criterion,
  Effort,
  Finding,
  Gap,
  GatesStatus,
  GitMode,
  GroupType,
  IntakeSettings,
  Output,
  Pipeline,
  PlanMeta,
  Readiness,
  ReadinessVerdict,
  Runs,
  Scope,
  ScenarioStep,
  Source,
  SpecLink,
  Step,
  StoredPipeline,
  TaskGroup,
  TaskInstruction,
  TaskState,
} from './types';
import type { Chip } from './pipeline';
import type { FlowItem } from './flow';
import type { TermSession } from './terminals';
import type { Reason } from './explain';
import type { SoundKind, SoundLevel } from './sounds';
import type { DiffLine } from './lines';

// ---------- where the dashboard is ----------

/** A screen of the dashboard and what to show on it. */
export interface Route {
  name: string;
  taskId?: string | undefined;
  compose?: string;
  scenario?: string | undefined;
  /** A scenario's diagram to look at, not to edit (`scenario-diagram`). */
  view?: boolean;
  focus?: string;
  section?: string;
  /** A task's screen opened in a tab of its own ("Open in Tab"). */
  tab?: boolean;
}

export interface Boot {
  route: Route | null;
  platform: string;
  version: string;
}

// ---------- models and effort ----------

/** The model and effort a model choice resolves to. */
export interface Resolved {
  model: string | undefined;
  effort: string | null;
}

export interface ModelInfo {
  value: string;
  model: string;
  name: string;
  efforts: string[];
}

/** The CLI's own answer about its models and defaults. */
export interface Defaults {
  byModel: Record<string, Resolved | null>;
  models: ModelInfo[];
  account: unknown;
  at: number;
}

/** The part of the defaults the page needs. */
export interface DefaultsView {
  models: ModelInfo[];
  byModel: Record<string, Resolved | null>;
}

/** What an agent runs with, with null parts when unknown. */
export interface Effective {
  model: string | null | undefined;
  modelName: string;
  modelIsDefault: boolean;
  effort: string | null | undefined;
  effortIsDefault: boolean;
  defaultEffort: string | null;
}

// ---------- the Claude Code account and machine ----------

/** The Claude Code account the agents run as, and where that choice comes from. */
export interface Account {
  loggedIn?: boolean;
  plan?: string;
  dir: string | null;
  shownDir: string;
  label: string;
  email?: string;
  source: string;
  sourceText: string;
}

/** An account in the switcher. */
export interface AccountEntry {
  dir: string;
  label: string;
  email?: string;
  current: boolean;
  loggedIn?: boolean;
  /** Its subscription (`max`, `team`, …), once `claude auth status` said. */
  plan?: string;
}

/** One window of the account's limits. */
export interface LimitWindow {
  pct: number;
  resetsAt?: number | undefined;
  reset?: boolean;
  status?: string | undefined;
}

/** The newest limits seen: reported by agents, or read from a status line. */
export interface StoredLimits {
  fiveHour?: LimitWindow | undefined;
  sevenDay?: LimitWindow | undefined;
  at?: number;
  source?: string;
  model?: string;
  effort?: string;
}

export interface HealthChecking {
  checking: true;
}

export interface HealthReport {
  checking?: undefined;
  checkedAt: string | undefined;
  claude: { ok: boolean; version: string | undefined; path: string | null | undefined; error: string | undefined };
  git: { ok: boolean | undefined; version: string | undefined };
  gh: { ok: boolean | undefined; version: string | undefined; account: string | undefined; error: string | undefined; installed: boolean };
  glab: { ok: boolean | undefined; version: string | undefined; account: string | undefined; error: string | undefined; installed: boolean };
  account: Account;
  atlassian: boolean;
  atlassianMcp: string | null;
  linearMcp: string | null;
  /** Whether Bitbucket Cloud's API token is there: its pull requests are read and commented on with it. */
  bitbucket: boolean;
}

export type HealthSummary = HealthChecking | HealthReport;

// ---------- MCP servers ----------

/**
 * installed: configured, not checked yet (or disabled / awaiting approval) · connected: working ·
 * needs_auth: needs a (re)login · failed: cannot connect.
 */
export type McpState = 'installed' | 'connected' | 'needs_auth' | 'failed';

export interface McpServer {
  name: string;
  scope: string;
  state: McpState | string;
  transport?: string;
  target?: string;
  detail?: string;
  disabled?: boolean;
  pending?: boolean;
  missing?: boolean;
}

export interface McpServerView extends McpServer {
  canLogin: boolean;
  login: { since: number } | null;
}

export interface McpData {
  servers: McpServerView[];
  checking: boolean;
  checkedAt: string | null;
  error: string | null;
  /** The servers you hid: listed apart, and left out of every count and warning. */
  hidden: string[];
  /** Missing while the machine check has not finished. */
  account: Account | undefined;
}

export interface McpSummary {
  total: number;
  connected: number;
  problems: number;
  installed: number;
  checking: boolean;
}

// ---------- tasks in lists ----------

/**
 * Why a repo was not ready: no git repository where it was looked for, its task branch holds another task's work, a
 * worktree's folder is taken, or the checkout branch mode would switch has uncommitted changes.
 */
export type BlockedKind = 'not_repo' | 'branch_taken' | 'folder_taken' | 'dirty';

/** A repo that was not ready for a task, and why. */
export interface BlockedRepo {
  kind: BlockedKind;
  repo: string;
  dir: string;
  problem: string;
  files?: string[];
}

/** Why a task's last run failed. */
export interface TaskError {
  code?: string;
  message: string | undefined;
  blocked?: BlockedRepo[];
  at?: string;
}

/** What the engine is doing for a task right now. */
export interface Live {
  phase: string;
  text: string;
  step?: Step;
  key?: string;
  since?: number | undefined;
}

export interface PermissionRequest {
  requestId: string;
  taskId: string;
  agent: string;
  repo?: string;
  tool: string;
  input: unknown;
  at: number;
}

export interface Status {
  key: string;
  label: string;
  tone: string;
  group: string;
  /** Whether Resume runs it from where it is (stopped, failed, interrupted or ready). */
  resumable: boolean;
}

export interface TaskSource {
  kind: string;
  label: string;
  url?: string | undefined;
}

/** A compact task card for lists and the tree. A card of an unreadable task carries only what the catch-all branch of `summary` sets. */
export interface Card {
  taskId: string;
  title: string;
  source: TaskSource | null;
  scenario: string;
  scenarioLabel?: string;
  group?: TaskGroup;
  result?: { kind: string; verdict?: string; met?: number; total?: number; counts?: Record<string, number> };
  status: Status;
  checkpoint: { id: string; title: string | undefined; hint: string | undefined } | null;
  live: Live | null;
  error: TaskError | null | undefined;
  stopReason: string | undefined;
  /** It finished since you last opened it: its result is new to you. */
  unseen: boolean;
  round: number;
  maxRounds: number;
  phase: string;
  outcome: string | undefined;
  prs: Record<string, string>;
  branch: string | null;
  repos: string[];
  cost: number;
  createdAt: string;
  updatedAt: string;
  progress: { done: number; total: number };
  mini: { kind: string; agent: string | undefined; repo: string | undefined; label: string | undefined; status: string }[];
}

// ---------- one task ----------

/** One line of an agent's live output, as the runner emits it and the transcript file keeps it. */
export interface UsageItem {
  type: 'usage';
  t?: number;
  model: string | undefined;
  effort: string | null | undefined;
  ctxTokens: number;
  ctxWindow?: number;
  ctxPct?: number;
  tokens: number;
  costUsd: number;
}

export type TranscriptItem = (
  | { type: 'prompt'; text: string }
  | { type: 'text'; text: string }
  | { type: 'text_delta'; text: string }
  | { type: 'thinking' }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; id: string; isError: boolean; text: string }
  | { type: 'blocked'; tool: string; reason: string; input?: unknown }
  | { type: 'user'; text: string; from?: string | undefined }
  | { type: 'gates'; status: GatesStatus; attempt: number; summary: string; results?: Pick<GateResult, 'gate' | 'status' | 'ms'>[] }
  | { type: 'turn_end'; ok: boolean; costUsd: number; turns: number }
  | UsageItem
) & { t?: number };

/** One row of a task's timeline. Which fields are set depends on `kind`. */
export interface StepItem {
  kind: string;
  status: string;
  key?: string;
  id?: string;
  label?: string;
  agent?: string;
  repo?: string | undefined;
  round?: number;
  mode?: string;
  allRepos?: boolean;
  perRepo?: boolean;
  startedAt?: string;
  endedAt?: string;
  artifact?: string;
  gates?: string | undefined;
  verdict?: { status: string; findings: number; blocking: number };
  readiness?: { verdict: string; met: number; total: number };
  audit?: { findings: number; serious: number };
  error?: string;
  gateRuns?: { attempt: number; status: string }[];
  costUsd?: number;
  turns?: number;
  sessionId?: string;
  cwd?: string;
  configDir?: string;
  model?: string;
  effort?: string;
  ctxPct?: number;
  tokens?: number;
}

type ReportSummary = { agent: string; text: string; artifact: string };

export type AuditResult = {
  kind: 'audit';
  summaries: ReportSummary[];
  scope: string[];
  counts: Record<string, number>;
  findings: (AuditFinding & { agent: string })[];
};

export type ReadinessResult = {
  kind: 'readiness';
  verdict: ReadinessVerdict;
  summaries: ReportSummary[];
  criteria: (Criterion & { agent: string })[];
  met: number;
  gaps: (Gap & { agent: string })[];
  work: Readiness['work'];
  derivedCriteria: boolean;
};

/**
 * What the task's agents reported, merged: `{ kind: 'readiness', verdict, criteria, gaps, work, ... }` or
 * `{ kind: 'audit', counts, findings, ... }`; null until an agent reported.
 */
export type Result = AuditResult | ReadinessResult;

export interface TaskComment {
  seq: number | undefined;
  at: string;
  key: string;
  what: string;
  ok: boolean;
  via: string | undefined;
  error?: string;
}

/** A line of the activity feed. */
export interface FeedEvent {
  seq: number | undefined;
  at: string;
  type: string;
  tone: string;
  icon: string;
  text: string;
  artifact?: string;
}

/** Everything the task screen shows, before the checkpoint and ticket the panel adds. */
export type TaskDetail = Omit<Card, 'result'> & {
  /** Why it is where it is: what it waits for, what holds it back, what a Resume would run into. Main reason first. */
  why: Reason[];
  /** The background engine runs it (its status is `elsewhere`). */
  inBackground: boolean;
  input: string;
  auto: boolean;
  gitMode: GitMode;
  effort: Record<string, Effort>;
  model: Record<string, string>;
  instructions: TaskInstruction[];
  pipeline: StoredPipeline;
  plan: PlanMeta | null;
  spec: { title: string; acceptanceCriteria: string[]; links: SpecLink[] } | null;
  openFindings: Finding[];
  result: Result | null;
  comments: TaskComment[];
  answers: Answer[];
  steps: StepItem[];
  events: FeedEvent[];
  files: { path: string; size: number; mtime: number }[];
  taskDir: string;
  permissions: PermissionRequest[];
  canMessage: boolean;
  liveUsage: (UsageItem & { key: string }) | null;
};

/** A finding of a pull request's review, as the question before it is posted lists it. */
export interface ReviewItemView {
  id: string;
  agent: string;
  severity: string;
  problem: string;
  fix?: string;
  path?: string;
  line?: number;
  inline: boolean;
}

/** A service a task's checks wait for your approval of, to run outside the sandbox as it is now. */
export interface PendingService {
  repo: string;
  name: string;
  run: string;
  stop?: string;
  /** Its files the agents changed (none: it waits because the project's config names it). */
  inputs: string[];
  /** What they changed, as `git diff` from the task's base shows it, cut to a few KB. */
  diff?: string;
  reason: string;
  /** What the approval is for: this command, with these files as they are. */
  hash: string;
}

export interface CheckpointContext {
  format: 'markdown' | 'log';
  text: string;
  /** Red checks that wait for your approval of the services they need. */
  services?: PendingService[];
  /** After a split: the tasks the ticket's sub-tasks became. */
  children?: string[];
  file?: string | undefined;
  repos?: { name: string; branch: string | null; base: string; files: number; dir: string }[];
  /** Before a push: what looks like a credential in what it would publish. */
  secrets?: (SecretFinding & { repo: string })[];
  /** Before a push: changed files git runs as hooks, here or on your machine later. */
  hooks?: { repo: string; file: string }[];
  /**
   * Changes agents made to the repos' settings, kept for you: the file as it is now (null: not there yet) and as written
   * (null: tried with a command the sandbox refused, its content not known).
   */
  protectedChanges?: { repo: string; file: string; before: string | null; after: string | null; instructionsOnly: boolean }[];
  /** Whether Claudestrator applies them when you say so (`policy.protectedChanges` is not `off`). */
  canApply?: boolean;
  /**
   * Before a pull request's review is posted: each finding, and whether it would be a comment on its line; the repo it
   * is in and the branch it comes from, where a task that fixes the findings starts.
   */
  /** `single`: the review goes as one comment, in place of the last one a review of yours posted (`pr.post: summary`, or fixes pushed). */
  review?: { url: string; repo: string; head: string; items: ReviewItemView[]; single?: true };
  /** A review whose blocking findings are all about files no agent changes: those files. */
  humanFiles?: string[];
}

/** What the task's pipeline editor shows: its stages, from which one they can change, and the agents to add. */
export interface PipelineEdit {
  from: number;
  stages: { agent: string; output: Output; scope: Scope; color: string | undefined }[];
  choices: { name: string; output: Output; runs: Runs | undefined; color: string | undefined; description: string; enabled: boolean }[];
  warnings: string[];
}

/** Where the task screen shows a failure Claude Code can be asked to fix: the question it waits at, or its last run's error. */
export type FixSource = 'checkpoint' | 'error';

export type TaskScreen = TaskDetail & {
  checkpointContext?: CheckpointContext;
  checkpointFull?: Checkpoint;
  /** Where the screen shows a failure Claude Code can be asked to fix ("Fix in chat"), or null. */
  fix: FixSource | null;
  ticket: string;
  pipelineEdit: PipelineEdit | null;
  /** The pipeline as its diagram draws it: where each step is, the branch taken, the round of the loop. */
  flow: FlowItem[];
  /** Whether it keeps the computer awake while it runs: until when (ms), or null for as long as it runs. */
  awake: { until: number | null } | null;
  /** Claude Code sessions in terminals opened for it (Fix in chat, Continue in terminal) and still open, oldest first. */
  terminals: TermSession[];
  /** The machine this task was being handed to when the link dropped, and whether it arrived is not known yet; else null. */
  handoffPending: string | null;
};

// ---------- skills ----------

/** Where a skill goes: the account's skills folder (every project), or the project's `.claude/skills`. */
export type SkillScope = 'user' | 'project';

/** A skill in one skills folder: not there, the version Claudestrator brings, or different (older, or edited). */
export interface SkillPlace {
  dir: string;
  state: 'absent' | 'current' | 'differs';
}

/** A skill Claudestrator brings for Claude Code, and where it is. */
export interface SkillView {
  name: string;
  label: string;
  about: string;
  user: SkillPlace;
  /** Null without a workspace folder. */
  project: SkillPlace | null;
}

// ---------- keeping the computer awake ----------

/** What keeps the computer awake on this machine (core/src/awake.ts). */
export interface AwakeTool {
  /** caffeinate on macOS, systemd-inhibit on Linux; null where neither applies (Windows). */
  name: 'caffeinate' | 'systemd-inhibit' | null;
  /** Where it was found; null when it is not installed. */
  path: string | null;
  /** What installs it, typed into a terminal (Linux, when it is missing). */
  install: string | null;
  /** The tool in a line: what it is, or why it is missing. */
  about: string;
}

/** How long a task keeps the computer awake: at most `minutes` while it runs, or as long as it runs (null). */
export interface AwakeChoice {
  minutes: number | null;
}

export interface CommentResult {
  ok: boolean;
  error?: string;
  id?: string;
}

export interface WorktreeResult {
  repo: string;
  status: string;
  error?: string;
}

/** What the composer sends to start a task or preview one. */
export interface ComposerArgs {
  text?: string;
  auto?: boolean;
  no?: string[];
  key?: string | undefined;
  effort?: Record<string, string>;
  scenario?: string | undefined;
  /** The id of the group the task belongs to. */
  group?: string | undefined;
  /** The ids of the instructions every agent of the task gets. */
  instructions?: string[] | undefined;
  /** The branch the task starts from, in each repo where origin has it (`--base` in the text says the same); empty: each repo's base. */
  base?: string | undefined;
  /**
   * A pull request's review started by a trigger (a hook when the PR is opened, `claudestrator start --once`): none is
   * started when one of the same scenario still runs on it, or one already reviewed the commit it is at.
   */
  once?: boolean | undefined;
}

/** What `start` did: `created` false, a task that was there; `skipped`, why a `once` start made none. */
export interface Started {
  taskId: string;
  created: boolean;
  skipped?: 'running' | 'reviewed';
}

/** What a composer input would do, without creating anything. */
export type Preview =
  | { ok: false; error: string }
  | { ok: true; empty: true }
  | {
      ok: true;
      empty?: undefined;
      source: Source;
      taskId: string;
      exists: boolean;
      scenario: string;
      scenarioName: string;
      scenarioDetected: boolean;
      pipeline: Pipeline;
      effort: Record<string, string>;
      warnings: string[];
      problem?: string;
      outline?: Chip[];
    };

export interface SaveGroupParams {
  id?: string | undefined;
  type: GroupType;
  label: string;
  jira?: string | undefined;
  instructions?: string | undefined;
  defaultInstructions?: string[] | undefined;
  baseBranch?: string | undefined;
}

export interface SaveInstructionParams {
  id?: string | undefined;
  label: string;
  text: string;
}

export interface SaveScenarioParams {
  id?: string | undefined;
  label?: string | undefined;
  description?: string | undefined;
  agents?: ScenarioStep[] | undefined;
  /** The model and effort that read its tickets, over the config's; left out: the config's. */
  intake?: Partial<IntakeSettings> | undefined;
}

/** What "Restore from backup" did: what was written, and what was left out with the reason. */
export interface BackupRestoreResult {
  cancelled: boolean;
  agents: string[];
  pipeline: boolean;
  scenarios: string[];
  skipped: { kind: 'agent' | 'pipeline' | 'scenario'; id: string; reason: string }[];
}

export interface SetupParams {
  repos?: AddedRepo[] | undefined;
  language?: string | undefined;
  gitMode?: GitMode | undefined;
  map?: boolean | undefined;
  baseBranch?: string | undefined;
}

/** What the engine emits, as the orchestrator hands it on to the editor and the page. */
export type EngineEvent =
  | { name: 'changed'; data: string }
  | { name: 'output'; data: { taskId: string; key: string; item: TranscriptItem } }
  | { name: 'live'; data: { taskId: string; live: Live | null } }
  | { name: 'log'; data: { level: string; message: string; taskId?: string } }
  | { name: 'checkpoint'; data: { taskId: string; checkpoint: Checkpoint; title: string } }
  | { name: 'finished'; data: { taskId: string; state: TaskState } }
  | { name: 'permission'; data: PermissionRequest }
  | { name: 'permissionDone'; data: string }
  | { name: 'limits'; data: StoredLimits }
  | { name: 'mcpLogin'; data: { ok: boolean; kind: string; message: string; server?: string } };

/** What the host pushes to a task screen while an agent works. */
export type TaskPush =
  | { type: 'output'; taskId: string; key: string; item: TranscriptItem }
  | { type: 'live'; taskId: string; live: Live | null };

// ---------- the workspace: config, repos, gates ----------

/** One agent of a scenario as the composer lists it, with the scenario's own model and effort when it sets them. */
export interface AgentSummary {
  name: string;
  scenario: string;
  color: string | undefined;
  output: Output;
  runs: Runs | undefined;
  enabled: boolean;
  description: string;
  model: string;
  effort: Effort | undefined;
  ownModel?: true;
  ownEffort?: true;
  /** A custom scenario's step: what it adds to the agent's instructions, and the file they are in. */
  instructions?: string;
  instructionsFile?: string;
  actual: Effective;
}

export interface CatalogEntry {
  name: string;
  output: Output;
  runs: Runs | undefined;
  color: string | undefined;
  enabled: boolean;
  description: string;
}

export interface CustomScenarioSummary {
  id: string;
  label: string;
  description: string | undefined;
  kind: string | null;
  /** The layer that defines it: `project`, `user` or `library:<name>`. */
  source?: string;
  /** The model and effort that read its tickets, where it sets them over the config's. */
  intake?: Partial<IntakeSettings>;
}

export type ConfigSummary =
  | {
      ok: true;
      warnings: string[];
      agents: AgentSummary[];
      custom: CustomScenarioSummary[];
      /** The built-in scenarios this config removed, with what the Scenarios page offers to bring back. */
      removedScenarios: { id: string; label: string; description?: string }[];
      catalog: CatalogEntry[];
      pipelineWarnings: string[];
      repos: string[];
      language: string;
      gitMode: GitMode;
      jiraProjects: string[];
      groups: TaskGroup[];
      instructions: TaskInstruction[];
    }
  | { ok: false; errors: string[]; warnings: string[] };

/** A section of the task tree: its tasks by id, in the order the tree lists them (the cards are in `Overview.tasks`). */
export interface TaskSection {
  /** Stable across refreshes, so a section stays folded the way the user left it. */
  key: string;
  kind: GroupType | 'ungrouped';
  label: string;
  jira?: string;
  taskIds: string[];
}

/** A task of another machine as the dashboard lists it; the question it waits at, when it does. */
export interface MachineTask {
  taskId: string;
  title: string;
  status: string;
  /** Its status's key: `waiting`, `running`, `done`, `stopped`… */
  state: string;
  updatedAt: string;
  checkpoint: { id: string; options: string[]; text: string } | null;
}

/** Another machine (`~/.claudestrator/machines.yaml`, the desktop app's), reached over ssh. */
export interface MachineView {
  name: string;
  state: 'connecting' | 'connected' | 'unreachable';
  /** Why it is unreachable, as ssh or its engine said. */
  error: string | null;
  /** When it tries again (ms since the epoch), while unreachable. */
  retryAt: number | null;
  tasks: MachineTask[];
}

export interface Overview {
  root: string | null;
  rootName: string | null;
  /** Whether the workspace folder is itself a git repository (it has a `.git`), not a folder of them. */
  rootIsRepo: boolean;
  hasConfig: boolean;
  config: ConfigSummary | null;
  health: HealthSummary;
  tasks: Card[];
  /** The tasks by their epic, story or group, as the sidebar tree lists them: the rail of the dashboard shows the same. */
  sections: TaskSection[];
  limits: StoredLimits | null;
  account: Account;
  accounts: AccountEntry[];
  /** The short names given to accounts on the start screen, by its tiles' key (the email, lowercase, or `dir:<folder>`). */
  accountAliases: Record<string, string>;
  mcp: McpSummary;
  /** What keeps the computer awake here; null until it has been looked for. */
  awake: AwakeTool | null;
  defaults: DefaultsView | null;
  permissions: PermissionRequest[];
  /** Languages offered for plans, reports and PR texts. */
  languages: string[];
  /** Your other machines and their tasks, where the host reaches them (the desktop app); null elsewhere. */
  machines: MachineView[] | null;
}

/** An agent in the agents page, without its (long) instructions. */
export type AgentView = Omit<Agent, 'instructions'> & {
  instructions?: undefined;
  instructionsPreview: string;
  instructionsLength: number;
  overridden: boolean;
  actual: Effective;
  builtin: boolean;
};

interface ConfigBase {
  root: string | null;
  hasConfig: boolean;
  files: { project: string | null; user: string };
  /** The workspace's config.yaml as written, layer by layer; the page only looks keys up in it. */
  layer: object;
  colors: readonly string[];
  outputs: readonly string[];
  efforts: readonly string[];
  builtins: string[];
  languages: string[];
  /** The libraries the user config and this project's config list. */
  libraries: LibraryView[];
}

/** A library as the Agents page lists it (core/library.ts builds it). */
export interface LibraryView {
  /** The library.yaml (or the .yaml file the entry names). */
  file: string;
  label: string;
  /** Which config lists it: the user's (all projects) or this project's (shared with the team). */
  scope: 'user' | 'project';
  /** As the config writes it. */
  entry: string;
  /** False: listed, `enabled: false`, and not loaded. */
  enabled: boolean;
  exists: boolean;
  agents: string[];
  scenarios: string[];
  /** Why it could not be read, when it exists but does not parse. */
  error?: string;
  /** Its plugin manifest, when it has one. */
  plugin?: PluginView;
}

/**
 * A review a plugin runs by itself on this machine (prowl's, ccpr's), outside Claudestrator's tasks: as
 * core/plugin-runs.ts lists it. `ended`: its process is gone without saying it stopped.
 */
export interface PluginRunView {
  /** Its entry in ~/.claudestrator/runs. */
  id: string;
  plugin: string;
  pr: number;
  url: string;
  title: string;
  /** owner/name. */
  repo: string;
  repoRoot: string;
  scenario: string;
  startedAt: string;
  endedAt?: string;
  state: 'running' | 'stopped' | 'ended';
  /** The round its log last named, and its log's last line. */
  round: number | null;
  last: string;
}

/** A setting of a plugin's form: a value of its library.yaml, at `path`. */
export interface PluginSettingView {
  label: string;
  path: string;
  type: 'number' | 'text' | 'boolean' | 'severities' | 'model' | 'effort';
  help?: string;
  /** What library.yaml has there now; undefined: nothing. */
  value: unknown;
}

/** A library's plugin manifest, as its page shows it. */
export interface PluginView {
  name: string;
  version?: string;
  description?: string;
  /** What it needs of the engine; `missing`, what this one does not have: it is then not loaded. */
  requires: string[];
  missing: string[];
  /** What starts it: a hook acts on these, the engine watches nothing. */
  triggers: { on: 'pr-created'; scenario: string; drafts?: boolean }[];
  settings: PluginSettingView[];
}

export type ConfigData =
  | (ConfigBase & {
      ok: true;
      warnings: string[];
      config: Omit<Config, 'agents'> & { agents?: undefined };
      agents: AgentView[];
      pipeline: Pipeline;
      outline: Chip[];
      defaults: DefaultsView | null;
    })
  | (ConfigBase & { ok: false; errors: string[]; warnings: string[] });

/** A check suggested for a repo from what it uses. */
export interface SuggestedGate {
  name: string;
  cmd: string;
}

export interface RepoGuess {
  gates: SuggestedGate[];
  stack: string[];
  role: string | undefined;
  baseBranch: string | undefined;
}

export type FoundRepo = RepoGuess & { name: string; path: string; dir: string };

export interface PickedRepos {
  repos: (FoundRepo & { outside: boolean })[];
  notRepos: string[];
}

export interface DetectData {
  root?: string;
  repos: FoundRepo[];
}

export interface RepoStatus {
  name: string;
  dir: string;
  exists: boolean;
  isRepo: boolean;
  branch?: string | null;
  dirty?: number;
  last?: { hash: string | undefined; subject: string | undefined; when: string | undefined } | null;
  sync?: { ahead: number | undefined; behind: number | undefined } | null;
}

export interface GateConfig {
  name: string;
  cmd: string;
  dir?: string;
  when?: string;
  /** Its own time limit, in seconds; none: the default of 15 minutes. */
  timeout?: number;
}

/** A repo as the page sends it back from the setup wizard or the detected list. */
export interface AddedRepo {
  name: string;
  path: string;
  role?: string | undefined;
  baseBranch?: string | undefined;
  stack?: string[] | undefined;
  gates?: GateConfig[] | undefined;
}

export interface RepoView {
  name: string;
  role?: string;
  path: string;
  baseBranch: string;
  gates: GateConfig[];
  status: RepoStatus | undefined;
  suggested: SuggestedGate[];
  /** Its services as the config names them (without their variables, which may hold a password), and how each runs now. */
  services: { name: string; run: string; from: 'user' | 'project'; state: 'starting' | 'ready' | 'failed' | null }[];
  /** Those that Run checks now found waiting for your approval. */
  servicesWaiting: PendingService[];
}

export interface ContextFile {
  file: string;
  rel: string;
  exists: boolean;
  ref: string;
}

export interface ReposData {
  ok: boolean;
  errors: string[];
  repos: RepoView[];
  detected: FoundRepo[];
  context: ContextFile[];
  baseBranch: string;
  /** Lists of repos kept under a name, for syncing them together. */
  repoSets: Record<string, string[]>;
}

/** A sync of repos: what each one's pull did, and its merged branches; `runId` names it for the deletion that follows. */
export interface SyncRun {
  runId: string;
  repos: RepoSync[];
}

// ---------- sync repos ----------

/** What pulling the default branch did in a repo. */
export type PullOutcome =
  | { kind: 'updated'; branch: string; from: string; to: string }
  | { kind: 'up-to-date'; branch: string }
  /** origin's default branch merged into the feature branch checked out. */
  | { kind: 'merged'; branch: string; from: string; to: string }
  /** The merge stopped on conflicts, left in progress for them to be resolved. */
  | { kind: 'conflict'; branch: string; base: string; files: string[] }
  | { kind: 'skipped'; branch: string; reason: string }
  | { kind: 'failed'; branch: string; reason: string };

/** A branch the run may delete. */
export interface MergedBranch {
  /** `<repo>:<local|origin>:<branch>`: what the page sends back to delete it. */
  id: string;
  repo: string;
  scope: 'local' | 'origin';
  branch: string;
  /** A local branch's tip: `git branch <name> <tip>` brings it back. */
  tip?: string;
  /** The linked worktree that holds it and goes with it. */
  worktree?: string;
  /** It is checked out in the repo: the repo switches to this branch first. */
  switchTo?: string;
}

/** A merged branch that is kept, and why. */
export interface KeptBranch {
  repo: string;
  branch: string;
  reason: string;
}

export interface RepoSync {
  repo: string;
  dir: string;
  base: string | null;
  pull: PullOutcome;
  /** A fetch that failed: the run went on with the refs already there. */
  warning?: string;
  merged: MergedBranch[];
  kept: KeptBranch[];
}

/** What deleting one branch came to. */
export interface Deleted {
  id: string;
  ok: boolean;
  /** What was done on the way (a switch, a worktree removed), or why it failed. */
  note?: string;
}


/** One gate's outcome. */
export interface GateResult {
  repo: string;
  gate: string;
  status: GatesStatus;
  log?: string;
  ms?: number | undefined;
  tail?: string;
  /** Why the agent cannot fix this failure (the check ran out of time, its folder is not there): it goes to you. */
  unfixable?: string;
}

export interface RepoGates {
  repo: string;
  status: GatesStatus;
  results: GateResult[];
  summary: string;
}

// ---------- settings ----------

export interface SettingsData {
  claudePath: string | undefined;
  claudeConfigDir: string | undefined;
  claudeConfigDirResolved: string;
  settingSources: string[] | undefined;
  askPermissions: boolean | undefined;
  notifications: string | undefined;
  /** `claudestrator.sound`: off, needsYou or all. */
  sound: SoundLevel;
  workspaceFolder: string | undefined;
  root: string | null;
  /**
   * Where the project's tasks are (`inOrch`: in its workspace's `.orch`, not moved yet); `legacy`: what that `.orch`
   * still holds, for Move: its tasks, also once the project is in the work directory, worktrees and config versions.
   */
  state: { root: string; inOrch: boolean; legacy: { tasks: number; worktrees: number; snapshots: number } | null } | null;
  accounts: AccountEntry[];
  account: Account;
  atlassian: { site: string; email: string; hasToken: boolean; fromEnv: boolean; connected: boolean; mcp: { server: string; site: string | undefined } | null };
  bitbucket: { email: string; hasToken: boolean; fromEnv: boolean; connected: boolean };
  telegram: TelegramSettings;
  health: HealthSummary;
}

/**
 * Where this process's Telegram bot is: asking Telegram who it is, polling, another Claudestrator process polling it,
 * something else polling it (`conflict`), a token Telegram does not know, or stopped.
 */
export type RemoteState = 'starting' | 'polling' | 'elsewhere' | 'conflict' | 'rejected' | 'stopped';

/** The program that opens the way from the phone to the computer (`claudestrator.telegramTunnel`). */
export type TunnelChoice = 'cloudflared' | 'ngrok' | 'ssh';

/** Your own server, for the `ssh` tunnel: where ssh goes, the https address it serves, the port it forwards from. */
export interface ServerTunnel {
  host: string;
  url: string;
  port: number;
}

/** The Telegram bot, as the settings show it. */
export interface TelegramSettings {
  hasToken: boolean;
  /** The bot's @username, once Telegram said it. */
  bot: string | null;
  /** The person it answers. */
  paired: string | null;
  /** A code made to pair, not yet sent. */
  code: TelegramCode | null;
  /** This process's bot; null without a token. */
  state: RemoteState | null;
  /** The dashboard's address for the phone, while this process serves it (its tunnel is up). */
  app: string | null;
  tunnel: TunnelChoice;
  server: ServerTunnel;
}

export interface TelegramCode {
  code: string;
  expiresAt: number;
}

export interface AtlassianUser {
  name: string | undefined;
  email: string | undefined;
}

// ---------- the requests ----------

type Void = void;

export interface NewAgentParams {
  name?: string | undefined;
  base?: string | undefined;
  description?: string | undefined;
  output?: Output | undefined;
  model?: string | undefined;
  effort?: Effort | undefined;
  /** Only the agent: a scenario's diagram puts it where it goes, not the pipeline. */
  standalone?: boolean | undefined;
}

/** An earlier version of a config.yaml (snapshots.ts): its file's name, its id, and when it was taken. */
export interface ConfigSnapshot {
  name: string;
  at: string;
}

/** Every request the page can make: its parameters and what comes back. */
export interface Rpc {
  boot: { params: void; result: Boot };
  /** Which task the page shows (null: none): only its agent's output is sent. */
  view: { params: { taskId: string | null }; result: null };
  overview: { params: void; result: Overview };
  health: { params: { refresh?: boolean }; result: HealthSummary };
  detect: { params: void; result: DetectData };
  /**
   * `signingIn`: a Claude sign-in runs in a terminal now. The start screen's tiles are keyed by an account's email,
   * lowercase, or `dir:<folder>`: `order` has the keys in the order you put them (the rest follow), `aliases` the
   * short names you gave them.
   */
  accounts: { params: void; result: { current: Account; accounts: AccountEntry[]; signingIn: boolean; order: string[]; aliases: Record<string, string> } };
  setAccountOrder: { params: { order: string[] }; result: Void };
  /** An empty alias takes it off. */
  setAccountAlias: { params: { key: string; alias: string }; result: Void };
  /** Signs out of an account in each of its folders and leaves it off the lists, after you confirm; the folders stay. */
  removeAccount: { params: { dirs: string[] }; result: { removed: boolean } };
  setAccount: { params: { dir?: string | null }; result: Account };
  claudeLogin: { params: void; result: Void };
  /** A new account: a folder of its own, chosen, and signed in to in a terminal. */
  addAccount: { params: void; result: Void };
  cancelClaudeLogin: { params: void; result: Void };
  config: { params: void; result: ConfigData };
  updateAgent: { params: { name: string; patch: Record<string, unknown> }; result: Void };
  resetAgent: { params: { name: string }; result: Void };
  setPipeline: { params: { pipeline: string[] }; result: Void };
  setScenario: { params: { scenario: string; agents: string[] }; result: Void };
  newAgent: { params: NewAgentParams; result: Void };
  editInstructions: { params: { name: string }; result: Void };
  editStepInstructions: { params: { scenario: string; agent: string }; result: Void };
  previewScenario: { params: { agents: Pick<ScenarioStep, 'name' | 'parallel' | 'when' | 'loop' | 'approve'>[]; auto?: boolean }; result: { pipeline: Pipeline; outline: Chip[] } };
  setValue: { params: { keyPath: string[]; value: unknown }; result: Void };
  openConfig: { params: { which: string }; result: Void };
  openFile: { params: { taskId?: string; file: string; preview?: boolean }; result: unknown };
  repos: { params: void; result: ReposData };
  saveRepo: { params: { name?: string; oldName?: string; layer: { role?: string; path?: string; baseBranch?: string; gates?: GateConfig[] } }; result: Void };
  removeRepo: { params: { name: string }; result: Void };
  pickRepos: { params: { forSetup?: boolean } | undefined; result: PickedRepos | null };
  pickWorkspace: { params: void; result: string | null };
  /** Opens the folder of the project's tasks in the file manager. */
  revealState: { params: void; result: Void };
  /**
   * Moves the project's tasks out of its workspace's `.orch` into the work directory, once you say yes. `kept`: what
   * stayed, with why (a task of the same id is in the work directory already).
   */
  moveState: { params: void; result: { moved: boolean; unrepaired: string[]; kept: string[] } };
  addDetected: { params: { repos: AddedRepo[] }; result: Void };
  runGates: { params: { name: string; force?: boolean }; result: RepoGates };
  addContext: { params: void; result: Void };
  removeContext: { params: { file: string }; result: Void };
  createWorkspaceMap: { params: void; result: Void };
  settings: { params: void; result: SettingsData };
  updateSetting: { params: { key: string; value: unknown }; result: Void };
  pickClaude: { params: void; result: string | null };
  saveAtlassian: { params: { site?: string; email?: string; token?: string }; result: Void };
  testAtlassian: { params: void; result: AtlassianUser };
  saveBitbucket: { params: { email?: string; token?: string }; result: Void };
  testBitbucket: { params: void; result: AtlassianUser };
  /** Saves the bot token (checked with Telegram first); empty: forgets it, and the bot stops. */
  saveTelegram: { params: { token: string }; result: Void };
  /** A code to send the bot as `/start <code>`; whoever it answered before, it answers no more. */
  telegramPair: { params: void; result: TelegramCode };
  telegramUnpair: { params: void; result: Void };
  mcp: { params: { refresh?: boolean }; result: McpData };
  mcpLogin: { params: { name: string }; result: Void };
  /** Hides a server from the counts and warnings, or shows it again; kept on this machine. */
  setMcpHidden: { params: { name: string; hidden: boolean }; result: Void };
  mcpShowLogin: { params: { name: string }; result: Void };
  mcpCancelLogin: { params: { name: string }; result: Void };
  mcpDetails: { params: { name: string }; result: string };
  task: { params: { taskId: string }; result: TaskScreen };
  editPipeline: { params: { taskId: string; names: string[] }; result: { warnings: string[] } };
  transcript: { params: { taskId: string; key: string }; result: TranscriptItem[] };
  run: { params: { taskId: string }; result: Void };
  stop: { params: { taskId: string }; result: Void };
  /** `at`: when the question the page showed was asked; another one asked since (a new plan) is not answered by it. */
  answer: { params: { taskId: string; checkpointId: string; option: string; feedback?: string | undefined; at?: string | undefined; omit?: string[] | undefined; confirmed?: boolean | undefined }; result: Void };
  postReport: { params: { taskId: string }; result: CommentResult };
  retryComment: { params: { taskId: string; seq: number }; result: CommentResult };
  message: { params: { taskId: string; text: string }; result: Void };
  permission: { params: { requestId: string; allow: boolean; message?: string | undefined }; result: Void };
  openDiff: { params: { taskId: string }; result: Void };
  openRepo: { params: { taskId: string; repo: string }; result: Void };
  revealTask: { params: { taskId: string }; result: Void };
  deleteTask: { params: { taskId: string }; result: { deleted: boolean } };
  cleanup: { params: { taskId: string }; result: WorktreeResult[] };
  resumeTerminal: { params: { taskId: string; key: string }; result: Void };
  fixInChat: { params: { taskId: string; model?: string | undefined; effort?: Effort | undefined }; result: Void };
  /** Claude Code in a terminal, in a reviewed pull request's worktree, to fix what the review found and push it to the PR. */
  fixReview: { params: { taskId: string; model?: string | undefined; effort?: Effort | undefined }; result: Void };
  /** "Refine in terminal" on a plan that waits for approval: Claude Code in a terminal to talk it over and change its file. */
  refinePlan: { params: { taskId: string }; result: Void };
  /** Brings a Claude Code session's terminal to the front; a finished turn there is no longer new. */
  showTerminal: { params: { id: string }; result: Void };
  /**
   * Lets the services a task's red checks (or the repo's Run checks now, as `checks:<repo>`) wait for run outside the
   * sandbox, as they are: with these commands and these files.
   */
  approveServices: { params: { taskId: string }; result: Void };
  openExternal: { params: { url: string }; result: Void };
  copy: { params: { text: string }; result: Void };
  /** Pulls origin's default branch into each repo and finds its merged branches. */
  syncRepos: { params: { repos: string[] }; result: SyncRun };
  /** Deletes the chosen merged branches of a sync, by their ids. */
  syncDelete: { params: { runId: string; ids: string[] }; result: Deleted[] };
  /** Claude Code in a terminal, in a repo whose merge of the default branch stopped on conflicts. */
  syncResolve: { params: { runId: string; repo: string }; result: Void };
  /** Claude Code in a terminal, with Claudestrator in context: its agents as subagents, and the bridge to run tasks. */
  claudeTerminal: { params: void; result: Void };
  preview: { params: ComposerArgs; result: Preview };
  /** `awake`: the task keeps the computer awake while it runs. */
  start: { params: ComposerArgs & { awake?: AwakeChoice }; result: { taskId: string; created: boolean } };
  /** The branches origin has in the configured repos, as last fetched: what the composer offers to start a task from. */
  startBranches: { params: void; result: string[] };
  /** Keeps the computer awake while the task runs, or stops (null). */
  /** Answers, stops or resumes a task of another machine. */
  machineAnswer: { params: { machine: string; taskId: string; option: string }; result: Void };
  machineStop: { params: { machine: string; taskId: string }; result: Void };
  machineResume: { params: { machine: string; taskId: string }; result: Void };
  /** Hands a stopped task, with its branches and history, to another machine (after your yes); it goes on there and no longer runs here. */
  handoffTask: { params: { taskId: string; machine: string }; result: Void };
  setAwake: { params: { taskId: string; awake: AwakeChoice | null }; result: Void };
  skills: { params: void; result: SkillView[] };
  /** Writes the skill into the scope's skills folder, over an older version. */
  addSkill: { params: { name: string; scope: SkillScope }; result: Void };
  /** Takes it out, once you confirm. */
  removeSkill: { params: { name: string; scope: SkillScope }; result: { removed: boolean } };
  /** Opens its SKILL.md in an editor. */
  openSkill: { params: { name: string; scope: SkillScope }; result: Void };
  /** Looks for the tool again (after installing it). */
  checkAwake: { params: void; result: AwakeTool };
  /** Opens a terminal with the command that installs the tool, for you to run. */
  installAwake: { params: void; result: Void };
  saveScenario: { params: SaveScenarioParams; result: { id: string } };
  deleteScenario: { params: { id: string }; result: { deleted: boolean } };
  restoreScenario: { params: { id: string }; result: Void };
  saveGroup: { params: SaveGroupParams; result: { id: string } };
  deleteGroup: { params: { id: string }; result: { deleted: boolean } };
  saveInstruction: { params: SaveInstructionParams; result: { id: string } };
  deleteInstruction: { params: { id: string }; result: { deleted: boolean } };
  backupConfig: { params: void; result: { saved: boolean; file?: string; agents?: number; scenarios?: number; pipeline?: boolean } };
  restoreConfigBackup: { params: void; result: BackupRestoreResult };
  /** Earlier versions of this project's config.yaml and of yours, newest first. */
  configSnapshots: { params: void; result: { project: ConfigSnapshot[]; user: ConfigSnapshot[] } };
  /** What restoring a snapshot would change in the config as it is now. */
  configSnapshotDiff: { params: { scope: 'project' | 'user'; name: string }; result: DiffLine[] };
  /** Puts a snapshot back, once you confirm; the config as it is now is kept as a snapshot first. */
  restoreConfigSnapshot: { params: { scope: 'project' | 'user'; name: string }; result: { restored: boolean } };
  addLibrary: { params: void; result: { added: string | null } };
  removeLibrary: { params: { file: string; scope: 'user' | 'project' }; result: { removed: boolean } };
  setLibraryEnabled: { params: { file: string; scope: 'user' | 'project'; enabled: boolean }; result: { changed: boolean } };
  setPluginSetting: { params: { file: string; path: string; value: unknown }; result: { changed: boolean } };
  moveToLibrary: { params: { library: string; agents?: string[]; scenarios?: string[] }; result: { moved: boolean; agents: string[]; scenarios: string[] } };
  /** The reviews plugins run by themselves on this machine. */
  pluginRuns: { params: void; result: PluginRunView[] };
  /** A run's log from `from` (the `next` of the last look), or its end without it; `reset`: it started over. */
  pluginRunLog: { params: { id: string; from: number | null }; result: { text: string; next: number; reset: boolean } };
  stopPluginRun: { params: { id: string }; result: Void };
  runPluginRunAgain: { params: { id: string }; result: Void };
  dismissPluginRun: { params: { id: string }; result: Void };
  setup: { params: SetupParams; result: { file: string } };
}

/** What `DashboardPanel` implements: one `$method` per request. */
export type RpcHandlers = { [M in keyof Rpc as `$${M}`]: (params: Rpc[M]['params']) => Promise<Rpc[M]['result']> };

/** Everything the host posts to the page: replies to requests, navigation, notices and live task output. */
export type HostMessage =
  | { type: 'res'; id: number; ok: true; data: unknown }
  | { type: 'res'; id: number; ok: false; error: string; code?: string | undefined; blocked?: BlockedRepo[] }
  | { type: 'navigate'; route: Route }
  | { type: 'changed' }
  | { type: 'config' }
  | { type: 'toast'; kind: string; text: string; taskId?: string | undefined }
  | { type: 'permission'; request: PermissionRequest }
  | { type: 'permissionDone'; requestId: string }
  /** A task needs you or finished, and the sound setting asks for it: the page plays it. */
  | { type: 'sound'; kind: SoundKind }
  | TaskPush;
