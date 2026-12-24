// What the extension host and the dashboard page say to each other. The page cannot load Node modules, so this file
// holds only types and imports only other type-only modules: the host annotates what its handlers return with these
// types, and the page (page/*.ts) reads replies through them, so the compiler catches a field renamed on one side.
// The requests and the messages are here; what they carry is in wire-task.ts (tasks), wire-config.ts (the workspace)
// and wire-settings.ts (the settings), all of it re-exported from here.
import type { Checkpoint, Effort, Output, Pipeline, PrWish, ScenarioStep, TaskState } from './types';
import type { Chip } from './pipeline';
import type { SoundKind } from './sounds';
import type { DiffLine } from './lines';
import type { Account, AccountEntry, AddedRepo, AwakeChoice, AwakeTool, BackupRestoreResult, ConfigData, Deleted, DetectData, GateConfig, HealthSummary, McpData, Overview, PickedRepos, PluginCatalogView, PluginDetailsView, PluginPageOpen, PluginRunView, PluginState, PluginUpdates, RepoGates, ReposData, SaveGroupParams, SaveInstructionParams, SaveScenarioParams, SetupParams, SkillScope, SkillView, StoredLimits, SyncRun } from './wire-config';
import type { AtlassianUser, PhoneNews, SettingsData, TelegramCode } from './wire-settings';
import type { AgentMessage, AttachedFile, BlockedRepo, CommentResult, ComposerArgs, FilePatch, Live, Moved, PermissionRequest, Preview, ReviewStart, TaskScreen, TranscriptItem, WorktreeResult } from './wire-task';

export type * from './wire-task';
export type * from './wire-config';
export type * from './wire-settings';

// ---------- where the dashboard is ----------

/** A screen of the dashboard and what to show on it. */
export interface Route {
  name: string;
  taskId?: string | undefined;
  compose?: string;
  /** The finished task `compose` came from, whose tab closes once the new one starts. */
  closes?: string;
  scenario?: string | undefined;
  /** The start screen as the app opens on it: passed by when you ticked Remember. */
  launch?: boolean;
  /** A scenario's diagram to look at, not to edit (`scenario-diagram`). */
  view?: boolean;
  focus?: string;
  section?: string;
  /** A task's screen opened in a tab of its own ("Open in Tab"). */
  tab?: boolean;
  /** A plugin's page (`plugin-page`): the plugin by its library file, and the page's id. */
  plugin?: string;
  page?: string;
  /** What to show on it: an item of its news, by the plugin's own id. */
  item?: string;
}

export interface Boot {
  route: Route | null;
  platform: string;
  version: string;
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
/** Where a task's branch starts in a repo (`base`), and the branches the repo's origin has, as last fetched. */
export interface RepoStart {
  repo: string;
  base: string;
  branches: string[];
}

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
  accounts: { params: void; result: { current: Account; accounts: AccountEntry[]; signingIn: boolean; order: string[]; aliases: Record<string, string>; limits: Record<string, StoredLimits>; kept: boolean } };
  setAccountOrder: { params: { order: string[] }; result: Void };
  /** An empty alias takes it off. */
  setAccountAlias: { params: { key: string; alias: string }; result: Void };
  /** Signs out of an account in each of its folders and leaves it off the lists, after you confirm; the folders stay. */
  removeAccount: { params: { dirs: string[] }; result: { removed: boolean } };
  setAccount: { params: { dir?: string | null; keep?: boolean }; result: Account };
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
  saveRepo: { params: { name?: string; oldName?: string; layer: { role?: string; path?: string; baseBranch?: string; gates?: GateConfig[]; /** None: they stay as the config has them. */ worktreeSetup?: string[] } }; result: Void };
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
  /** Has the bot write about something by itself, or not. */
  telegramNews: { params: { news: PhoneNews; on: boolean }; result: Void };
  /** A message to the paired phone, to see that it arrives. */
  telegramTest: { params: void; result: Void };
  /** Adds one of your other machines, or changes the one named `was`; in machines.yaml. */
  saveMachine: { params: { was?: string; machine: { name: string; ssh: string; workspace: string; cli?: string } }; result: Void };
  removeMachine: { params: { name: string }; result: Void };
  /** `gh auth switch` in a terminal, or `gh auth login` while no account is signed in. */
  ghAccount: { params: void; result: Void };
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
  /** A queued task: into worktrees of its own (a repo in `bases` from the branch named there, the others where they would start anyway), and started. */
  useWorktree: { params: { taskId: string; bases?: Record<string, string> | undefined }; result: Void };
  /** Where each repo of a task would start, and what it could start from instead. */
  repoStarts: { params: { taskId: string }; result: RepoStart[] };
  /** `at`: when the question the page showed was asked; another one asked since (a new plan) is not answered by it. */
  answer: { params: { taskId: string; checkpointId: string; option: string; feedback?: string | undefined; at?: string | undefined; omit?: string[] | undefined; pr?: PrWish | undefined; model?: string | undefined; confirmed?: boolean | undefined }; result: Void };
  postReport: { params: { taskId: string }; result: CommentResult };
  retryComment: { params: { taskId: string; seq: number }; result: CommentResult };
  message: { params: { taskId: string } & AgentMessage; result: Void };
  permission: { params: { requestId: string; allow: boolean; message?: string | undefined }; result: Void };
  openDiff: { params: { taskId: string }; result: Void };
  /** One file's part of the change a question is about: before a push, or before a review is posted. */
  fileDiff: { params: { taskId: string; repo: string; file: string }; result: FilePatch };
  openRepo: { params: { taskId: string; repo: string }; result: Void };
  revealTask: { params: { taskId: string }; result: Void };
  /** Deletes a task after your yes: the computer's modal, or the phone's own dialog, which sends `confirmed`. */
  deleteTask: { params: { taskId: string; confirmed?: boolean | undefined }; result: { deleted: boolean } };
  /** Offers a task that came from another machine back to it: stopped here, it goes on there once that machine takes it. */
  offerTask: { params: { taskId: string }; result: { to: string } };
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
  /** `awake`: the task keeps the computer awake while it runs. `files`: its agents read them with the ticket. `later`: made, not run. */
  start: { params: ComposerArgs & { awake?: AwakeChoice; files?: AttachedFile[]; later?: boolean }; result: { taskId: string; created: boolean } };
  /** The branches origin has in the configured repos, as last fetched: what the composer offers to start a task from. */
  startBranches: { params: void; result: string[] };
  /** Starts a scenario on every pull request `text` links to: what became of each. */
  startReviews: { params: { text: string; scenario: string; once: boolean }; result: ReviewStart[] };
  /** Keeps the computer awake while the task runs, or stops (null). */
  /** Answers, stops or resumes a task of another machine. */
  machineAnswer: { params: { machine: string; taskId: string; option: string }; result: Void };
  machineStop: { params: { machine: string; taskId: string }; result: Void };
  machineResume: { params: { machine: string; taskId: string }; result: Void };
  /** Hands a stopped task, with its branches and history, to another machine (after your yes); it goes on there and no longer runs here. */
  handoffTask: { params: { taskId: string; machine: string }; result: Moved };
  /** Brings a task of another machine here: it offers it to this one, which takes it in; one that ran goes on here. */
  machineTake: { params: { machine: string; taskId: string }; result: { goesOn: boolean } };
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
  pluginCatalog: { params: void; result: PluginCatalogView };
  pluginDetails: { params: { name: string }; result: PluginDetailsView };
  installPlugin: { params: { from: 'catalog' | 'url'; value: string }; result: { added: string | null } };
  pluginUpdates: { params: void; result: PluginUpdates };
  /** The listed libraries' pictures and whether their programs run, by file. */
  pluginStates: { params: void; result: Record<string, PluginState> };
  updatePlugin: { params: { file: string }; result: { updated: boolean } };
  removeLibrary: { params: { file: string; scope: 'user' | 'project' }; result: { removed: boolean } };
  setLibraryEnabled: { params: { file: string; scope: 'user' | 'project'; enabled: boolean }; result: { changed: boolean } };
  setPluginSetting: { params: { file: string; path: string; value: unknown }; result: { changed: boolean } };
  resetPluginSetting: { params: { file: string; path: string }; result: { changed: boolean } };
  moveToLibrary: { params: { library: string; agents?: string[]; scenarios?: string[] }; result: { moved: boolean; agents: string[]; scenarios: string[] } };
  /** The reviews plugins run by themselves on this machine. */
  pluginRuns: { params: void; result: PluginRunView[] };
  /** A plugin's page: where its backend serves it (started if need be), or what you would allow to run first. */
  pluginPage: { params: { file: string; page: string; item?: string }; result: PluginPageOpen };
  /** You did something in a plugin: what it has for you is asked again. */
  pluginNews: { params: { file: string }; result: Void };
  /** The end of what the plugin's program wrote to its log. */
  pluginLog: { params: { file: string }; result: { text: string } };
  /** Lets a plugin's backend run, after the computer's own dialog says yes. */
  allowPluginBackend: { params: { file: string }; result: Void };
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
