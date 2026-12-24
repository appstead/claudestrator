// What the host and the page say about the workspace (wire.ts): its config, agents, repos and gates, the account and
// its limits, MCP servers, skills. Types only, like wire.ts: the page reads them too.
import type { PageColors, PageTheme } from './colors';
import type { TaskWay } from './task-way';
import type {
  Agent,
  Config,
  Effort,
  GatesStatus,
  GitMode,
  GroupType,
  IntakeSettings,
  Output,
  Pipeline,
  Runs,
  ScenarioStep,
  TaskGroup,
  TaskInstruction,
} from './types';
import type { Chip } from './pipeline';
import type { Card, PendingService, PermissionRequest } from './wire-task';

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

export interface SaveGroupParams {
  id?: string | undefined;
  type: GroupType;
  label: string;
  jira?: string | undefined;
  instructions?: string | undefined;
  defaultInstructions?: string[] | undefined;
  baseBranch?: string | undefined;
  oneBranch?: boolean | undefined;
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
      /** What a task may spend before it pauses; 0: no budget. */
      budgetUsd: number;
    }
  | { ok: false; errors: string[]; warnings: string[] };

/** A section of the task tree: its tasks by id, in the order the tree lists them (the cards are in `Overview.tasks`). */
export interface TaskSection {
  /** Stable across refreshes, so a section stays folded the way the user left it. */
  key: string;
  /** `active`: the tasks not finished, of any group; the others hold finished ones. */
  kind: GroupType | 'active' | 'ungrouped';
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
  checkpoint: { id: string; options: string[]; text: string; at: string } | null;
  /** Offered back to that machine, which takes it when it reaches this one; null when not. */
  offeredTo: string | null;
}

/** Another machine (`~/.claudestrator/machines.yaml`, the desktop app's), reached over ssh. */
export interface MachineView {
  name: string;
  /** Its host as ssh knows it, and the workspace folder there. */
  ssh: string;
  workspace: string;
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
  /** The tasks not finished, then the finished ones by their epic, story or group, as the sidebar tree lists them: the rail of the dashboard shows the same. */
  sections: TaskSection[];
  /** The page's colours (`claudestrator.colors`). */
  colors: PageColors;
  /** The colour `custom` is made of (`claudestrator.themeColor`). */
  themeColor: string;
  /** Your own colour of the buttons (`claudestrator.buttonColor`), or empty. */
  buttonColor: string;
  /** Dark or light (`claudestrator.theme`). */
  theme: PageTheme;
  /** Which way a task's steps go on its screen (`claudestrator.taskWay`). */
  taskWay: TaskWay;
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
  /** The pages of the plugins this project loads, for the side rail: an item for each plugin. */
  pluginMenus: PluginMenu[];
  /** What the plugins have for you, by library file: of those whose program you allowed, and that have any. */
  pluginNews: Record<string, PluginNews>;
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
  /** Whether it has a log to follow: one started in a terminal writes there. */
  log: boolean;
  /** The round its log last named, and its log's last line. */
  round: number | null;
  last: string;
}

/** A setting of a plugin's form: a value of its library.yaml, at `path`, or yours over it. */
export interface PluginSettingView {
  label: string;
  path: string;
  type: 'number' | 'text' | 'boolean' | 'severities' | 'model' | 'effort' | 'choice';
  /** What a `choice` picks from. */
  options?: string[];
  help?: string;
  /** What counts now: yours, else what library.yaml has there; undefined: nothing. */
  value: unknown;
  /** Set when the value is yours, from the config that lists the plugin: `base` is what library.yaml has there. */
  own?: { base?: unknown };
}

/** A library's plugin manifest, as its page shows it. */
/**
 * A plugin of the catalog, as Add plugin lists it: what it is, where it comes from, what installing it runs (each step
 * as a command line). `listed`: a library of this project already; `cloned`: in ~/.claudestrator/plugins, not listed here.
 */
export interface CatalogPluginView {
  name: string;
  /** What it is called here (Git, for githor). */
  title: string;
  /** What the machine must have for it (gh, Node.js 22). */
  needs: string[];
  /** What it adds, each with an icon of the page's. */
  gets: { icon: string; text: string }[];
  description: string;
  repo: string;
  setup: string[];
  /** listed: this project uses it; cloned: installed for another project, to list here; null: not installed. */
  installed: 'listed' | 'cloned' | null;
  /** The repository's owner on GitHub; null elsewhere. */
  publisher: string | null;
  /** Its picture, as a data: URI. */
  icon: string | null;
}

/** A plugin of the catalog as its popup shows it: its card, its README with its pictures, what its repository says. */
export interface PluginDetailsView extends CatalogPluginView {
  /** The repository's page, to open outside; null when it is not on GitHub. */
  web: string | null;
  /** Markdown, its pictures as `![alt](cs-img:N)` for `images[N]` (a data: URI; empty when it could not be read). */
  readme: string | null;
  images: string[];
  version: string | null;
  /** When it last changed, as an ISO time. */
  updated: string | null;
  license: string | null;
  stars: number | null;
  /** Where it is (or would be) cloned. */
  dir: string;
}

export interface PluginCatalogView {
  plugins: CatalogPluginView[];
  /** False: it could not be read online, and this is the list this build carries. */
  online: boolean;
}

/** What the page shows of a listed library beside its manifest. */
export interface PluginState {
  /** Its picture, as a data: URI. */
  icon: string | null;
  /** What the catalog calls it, and whose it is there; null for one the catalog has not. */
  title: string | null;
  publisher: string | null;
  /** Its program runs now, for its pages. */
  running: boolean;
}

/** The libraries installed from git, by file: how many commits upstream has that the clone has not (null: not known now). */
export type PluginUpdates = Record<string, { behind: number | null }>;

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
  /** Its pages in the dashboard, served by its backend: a program of the plugin, run only once you allow it. */
  pages: { id: string; title: string; icon?: string }[];
  backend?: { script: string; args: string[] };
  /** The side rail's item its pages sit under (Git); without it, the plugin's name. */
  menu?: { title: string; icon?: string };
}

/** A plugin's pages, as the side rail lists them: an item of their own, the plugin by its library file, each page by its id. */
export interface PluginMenu {
  file: string;
  /** Whose list it is on: this workspace's or yours. */
  scope: 'user' | 'project';
  plugin: string;
  title: string;
  icon?: string;
  pages: { page: string; title: string; icon?: string }[];
}

/** One thing a plugin has for you: a row on Home, which opens `page` at it (`id` is the plugin's own, given back to it). */
export interface PluginNewsItem {
  page: string;
  id?: string;
  title: string;
  text?: string;
  /** What its button says; it opens the page either way. */
  action?: string;
}

/** What a plugin has for you: a line on what it is, how much, whose turn (`you`, `run`: it works), and the first of it. */
export interface PluginNews {
  title: string;
  count: number;
  tone: 'you' | 'run' | 'plain';
  items: PluginNewsItem[];
}

/** What opening a plugin's page gives: where its backend serves it, or what you would allow to run first. */
export type PluginPageOpen = { url: string } | { approve: { plugin: string; dir: string; script: string; args: string[] } };

export type ConfigData =
  | (ConfigBase & {
      ok: true;
      warnings: string[];
      config: Omit<Config, 'agents'> & { agents?: undefined };
      agents: AgentView[];
      pipeline: Pipeline;
      outline: Chip[];
      defaults: DefaultsView | null;
      /** The scenarios of `config.custom` that take a pull request's link (pipeline.ts: takesPr). */
      prScenarios: string[];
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

/** `lastCommit`: when its branch last got one; null when git cannot tell (no commits yet). */
export type FoundRepo = RepoGuess & { name: string; path: string; dir: string; lastCommit: string | null };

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
  /** Why git could not say what is not committed; `dirty` is then not there. */
  dirtyError?: string;
  last?: { hash: string | undefined; subject: string | undefined; when: string | undefined } | null;
  sync?: { ahead: number | undefined; behind: number | undefined } | null;
}

export interface GateConfig {
  name: string;
  cmd: string;
  /** `false`: it stays in the config and does not run. */
  enabled?: boolean;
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

/** How a check went the last time it ran, in a task or by hand. */
export interface LastCheck {
  status: 'pass' | 'fail';
  ms: number;
  at: string;
}

export interface RepoView {
  name: string;
  role?: string;
  path: string;
  baseBranch: string;
  gates: GateConfig[];
  status: RepoStatus | undefined;
  suggested: SuggestedGate[];
  /** What it is made with, as its files say (Node.js, TypeScript). */
  stack: string[];
  /** The commands that ready a task's worktree of it, before the first step. */
  worktreeSetup: string[];
  /** By check: its last run. */
  lastRuns: Record<string, LastCheck>;
  /** Its services as the config names them (without their variables, which may hold a password), and how each runs now. */
  services: { name: string; run: string; from: 'user' | 'project'; state: 'starting' | 'ready' | 'failed' | null }[];
  /** Those that Run checks now found waiting for your approval. */
  servicesWaiting: PendingService[];
}

export interface ContextFile {
  file: string;
  rel: string;
  exists: boolean;
  /** About how many tokens each agent reads it as; none for a missing file. */
  tokens?: number;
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
  /** The sandbox refused it a local port. */
  needsLocalPorts?: true;
}

export interface RepoGates {
  repo: string;
  status: GatesStatus;
  results: GateResult[];
  summary: string;
}
