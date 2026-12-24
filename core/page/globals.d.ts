// What the dashboard scripts share. They are plain scripts loaded one after the other (markdown.js, stream.js, score.js, app.js,
// home.js, tasks.js, scenarios.js, setup.js, task.js, diagram-model.js, diagram-canvas.js, diagram-side.js, diagram.js, start.js, config.js), not modules: markdown.js,
// stream.js and score.js set functions on `window`, app.js publishes the shell API on `window.CS`, the diagram-*.js scripts each a
// `const` the next ones read (dgModel, dgCanvas, dgSide), and the views register themselves there. The page is built from HTML strings and DOM events.
// What the host sends comes through the types of src/wire.ts.

type Route = import('../src/wire').Route;
type Overview = import('../src/wire').Overview;
type MachineView = import('../src/wire').MachineView;
type MachineTask = import('../src/wire').MachineTask;
type DefaultsView = import('../src/wire').DefaultsView;
type Chip = import('../src/pipeline').Chip;
type AttachedFile = import('../src/wire').AttachedFile;
type FlowItem = import('../src/flow').FlowItem;
type FlowNode = import('../src/flow').FlowNode;
type Status = import('../src/wire').Status;
type Live = import('../src/wire').Live;
type TaskSource = import('../src/wire').TaskSource;
type PermissionRequest = import('../src/wire').PermissionRequest;
type Card = import('../src/wire').Card;
type RepoStart = import('../src/wire').RepoStart;
type AwakeTool = import('../src/wire').AwakeTool;
type AwakeChoice = import('../src/wire').AwakeChoice;
type TaskSection = import('../src/wire').TaskSection;
type AgentSummary = import('../src/wire').AgentSummary;
type ConfigSummary = import('../src/wire').ConfigSummary;
type HealthSummary = import('../src/wire').HealthSummary;
type StoredLimits = import('../src/wire').StoredLimits;
type LimitWindow = import('../src/wire').LimitWindow;
type Account = import('../src/wire').Account;
type AccountEntry = import('../src/wire').AccountEntry;
type Preview = import('../src/wire').Preview;
type HostMessage = import('../src/wire').HostMessage;
type SoundKind = import('../src/sounds').SoundKind;
type Stage = import('../src/types').Stage;
type ScenarioStep = import('../src/types').ScenarioStep;
type LoopRule = import('../src/types').LoopRule;
type Severity = import('../src/types').Severity;
type StepWhen = import('../src/types').StepWhen;
type Condition = import('../src/types').Condition;
type GitMode = import('../src/types').GitMode;
type GroupType = import('../src/types').GroupType;
type TaskGroup = import('../src/types').TaskGroup;
type TaskInstruction = import('../src/types').TaskInstruction;
type FoundRepo = import('../src/wire').FoundRepo;
type SuggestedGate = import('../src/wire').SuggestedGate;
type AddedRepo = import('../src/wire').AddedRepo;
type ConfigData = import('../src/wire').ConfigData;
type LibraryView = import('../src/wire').LibraryView;
type PluginRunView = import('../src/wire').PluginRunView;
type PluginCatalogView = import('../src/wire').PluginCatalogView;
type PluginDetailsView = import('../src/wire').PluginDetailsView;
type CatalogPluginView = import('../src/wire').CatalogPluginView;
type PluginUpdates = import('../src/wire').PluginUpdates;
type PluginState = import('../src/wire').PluginState;
type PluginMenu = import('../src/wire').PluginMenu;
type PluginPageOpen = import('../src/wire').PluginPageOpen;
type PluginPageOpen = import('../src/wire').PluginPageOpen;
type PluginSettingView = import('../src/wire').PluginSettingView;
type ReviewStart = import('../src/wire').ReviewStart;
type Snapshot = import('../src/wire').ConfigSnapshot;
type PendingService = import('../src/wire').PendingService;
type DiffLine = import('../src/lines').DiffLine;
type AgentView = import('../src/wire').AgentView;
type Effective = import('../src/wire').Effective;
type ReposData = import('../src/wire').ReposData;
type RepoView = import('../src/wire').RepoView;
type PickedRepos = import('../src/wire').PickedRepos;
type RepoGates = import('../src/wire').RepoGates;
type GateConfig = import('../src/wire').GateConfig;
type SettingsData = import('../src/wire').SettingsData;
type TelegramSettings = import('../src/wire').TelegramSettings;
type TunnelChoice = import('../src/wire').TunnelChoice;
type PhoneNews = import('../src/wire').PhoneNews;
type ServerTunnel = import('../src/wire').ServerTunnel;
type SkillView = import('../src/wire').SkillView;
type McpData = import('../src/wire').McpData;
type McpServerView = import('../src/wire').McpServerView;
type Output = import('../src/types').Output;
type Effort = import('../src/types').Effort;
type TaskScreen = import('../src/wire').TaskScreen;
type TaskComment = import('../src/wire').TaskComment;
type TaskPush = import('../src/wire').TaskPush;
type TaskResult = import('../src/wire').Result;
type TranscriptItem = import('../src/wire').TranscriptItem;
type UsageItem = import('../src/wire').UsageItem;
type StepItem = import('../src/wire').StepItem;
type FeedEvent = import('../src/wire').FeedEvent;
type PipelineEdit = import('../src/wire').PipelineEdit;
type CheckpointContext = import('../src/wire').CheckpointContext;
type ReviewItemView = import('../src/wire').ReviewItemView;
type PlanQuestion = import('../src/types').PlanQuestion;
type SyncRun = import('../src/wire').SyncRun;
type RepoSync = import('../src/wire').RepoSync;
type MergedBranch = import('../src/wire').MergedBranch;
type Deleted = import('../src/wire').Deleted;
type BlockedRepo = import('../src/wire').BlockedRepo;

// ---------- requests ----------

type Rpc = import('../src/wire').Rpc;

/** The arguments after the method name: none when the request takes none, optional when `undefined` is allowed. */
type RpcArgs<P> = 0 extends 1 & P ? [params?: P] : [P] extends [void] ? [] : undefined extends P ? [params?: P] : [params: P];
interface SaveArgs<M extends keyof Rpc> {
  method: M;
  params: Rpc[M]['params'];
  ok?: string | null | undefined;
}

/** What `attempt` resolves to: the result, `true` for a request without one, `undefined` on failure. */
type Attempted<R> = (R extends void ? true : R) | undefined;

// ---------- DOM ----------

/** The data-* attributes the templates set; a handler reads only the ones its own template wrote. */
type DataKey =
  | 'name' | 'id' | 'repo' | 'path' | 'i' | 'j' | 'field' | 'file' | 'preview' | 'tab' | 'url' | 'pipe' | 'tool' | 'since'
  | 'sev' | 'scenario' | 'level' | 'kind' | 'dir' | 'allow' | 'text' | 'seq' | 'runs' | 'option' | 'cmd' | 'key' | 'action'
  | 'change' | 'input' | 'href' | 'q' | 'news' | 'lane' | 'lanes' | 'model' | 'page' | 'value';
interface WithData {
  readonly dataset: Readonly<Record<DataKey, string>>;
}
/** An element a click handler was bound to; `disabled` is there for the buttons. */
type ActionEl = HTMLElement & WithData & { disabled?: boolean };
/** An input, textarea or select a change or input handler was bound to; `type` stays a plain string. */
type FieldEl = Omit<HTMLInputElement & HTMLTextAreaElement & HTMLSelectElement, 'type' | 'dataset'> & { type: string } & WithData;
type ActionFn = (el: ActionEl, e: Event) => unknown;
type FieldFn = (el: FieldEl, e: Event) => unknown;

// ---------- state ----------

interface Draft {
  text: string;
  no: string[];
  auto: boolean;
  key: string;
  effort: Record<string, string>;
  /** The models of this task's agents, by name; one not here plays as configured. */
  model: Record<string, string>;
  /** The only repos the task may change; empty: every one. */
  repos: string[];
  scenario: string;
  /** The id of the group the task goes into; empty for none. */
  group: string;
  /** The ids of the instructions the task's agents follow. */
  instructions: string[];
  /** Whether the task keeps the computer awake while it runs, and how long at most. */
  awake: AwakeChoice | null;
  /** The branch the task starts from; empty: each repo's base (main unless configured). */
  base: string;
  /** The readiness check this task closes the gaps of: its tab closes once the task starts; empty for none. */
  closes: string;
}

/** The group or instruction being written in the composer; without `id` it is a new one. */
interface ExtraEdit {
  kind: 'group' | 'instruction';
  id?: string;
  type: GroupType;
  label: string;
  jira: string;
  /** An instruction's text, or a group's instructions for every task in it. */
  text: string;
  /** A group's: the instructions it ticks when picked. */
  defaults: string[];
  /** A group's: the branch its tasks start from where a repo's origin has it. */
  baseBranch: string;
  /** A group's: its tasks share one branch and one PR per repo. */
  oneBranch: boolean;
}

/** Small interface state that survives a reload: which groups are folded, which scenario is open. */
interface UiState {
  /** The scenario picked on the Scenarios page. */
  scEdit?: string | null;
  /** How it shows there: its diagram (unless you chose otherwise) or its agents as chips. */
  scForm?: 'diagram' | 'list';
  /** A new scenario not saved yet: it reaches config.yaml with its first agent. */
  scDraft?: { label: string; description: string } | null;
  /** The Scenarios page lists the earlier versions of config.yaml. */
  scVersions?: boolean;
  extraEdit?: ExtraEdit | null;
  /** The first run was put off: Home no longer opens on it. */
  setupSkipped?: boolean;
  /** All tasks: which of them it lists, what they are grouped by, and the groups folded by hand, by key. */
  tasksShow?: 'all' | 'attention' | 'running' | 'stopped' | 'done';
  tasksBy?: 'group' | 'status' | 'none';
  tasksFolded?: Record<string, boolean>;
  /** Setup and the plugins that have a tab over the screen, each at the page it was last on. */
  screenTabs?: ScreenTab[] | undefined;
  /** The rail is folded to its icons (a wide panel; a narrow one opens it as a sheet anyway). */
  railCollapsed?: boolean;
  /** A scenario diagram's right column is hidden: the canvas takes the width. */
  dgSideCollapsed?: boolean;
  /** The page's colours as the overview last said. */
  look?: PageLook;
  /** The rail's width in pixels, drawn by its edge; unset, its own. */
  railWidth?: number | undefined;
  /** The rail's tree by hand, by key: Active and Finished are folded unless opened here, a section inside is open while it holds unfinished tasks. */
  treeOpen?: Record<string, boolean>;
  /** The cards of the Integrations page opened by hand, by key (atlassian, bitbucket); the rest are folded. */
  integrationsOpen?: Record<string, boolean>;
  /** The plugins of the Plugins page opened by hand, by their library file; the rest are one row each. */
  pluginsOpen?: Record<string, boolean>;
  /** The repos Sync picked last. */
  syncRepos?: string[];
  /** The merged branches of the last sync unticked, by id. */
  syncSkip?: string[];
  /** The Integrations page lists the MCP servers you hid. */
  mcpHiddenOpen?: boolean;
  /** The rail shows the field that finds a task. */
  treeSearch?: boolean;
  /** What the rail's tree is filtered by. */
  treeFilter?: string;
  /** The tasks with a tab over the screen, in the order they got one. */
  taskTabs?: string[];
  pipeEdit?: boolean;
  /** The task screen says why the task is where it is (the header's Why?). */
  whyOpen?: boolean;
  /** A narrow task screen: the pipeline's steps listed, not only as segments. */
  stepsOpen?: boolean;
  /** What "Fix in chat" runs Claude Code with: a model alias or id (`inherit`: the account's default), an effort or ''. */
  fixModel?: string;
  fixEffort?: string;
  /** What "Fix in terminal" after a pull request's review runs Claude Code with; unset: Opus at high effort. */
  reviewFixModel?: string;
  reviewFixEffort?: string;
  [flag: string]: unknown;
}

/** A tab of a screen that is no task: Setup, or a plugin's pages. */
interface ScreenTab {
  key: string;
  route: Route;
}

/** The page's look: which palette, what `custom` is made of, your own colour of the buttons, and dark or light. */
type PageLook = Pick<Overview, 'colors' | 'themeColor' | 'buttonColor' | 'theme'>;

interface AppState {
  route: Route;
  overview: Overview | null;
  draft: Draft;
  ui: UiState;
}

interface PersistedState {
  route?: Route;
  draft?: Partial<Draft>;
  ui?: UiState;
}

declare function acquireVsCodeApi(): { postMessage(message: unknown): void; getState(): PersistedState | undefined; setState(state: PersistedState): void };

// ---------- views ----------

/** A screen. The shell calls these; each view adds its own members. */
interface View {
  enter(route: Route): unknown;
  leave?(): void;
  refresh?(): unknown;
  load?(refresh?: boolean): unknown;
  onConfig?(): void;
  onPermission?(): void;
  onPush?(msg: TaskPush): void;
  onSubmit?(e: KeyboardEvent): void;
  actions?: Record<string, ActionFn>;
  changes?: Record<string, FieldFn>;
  inputs?: Record<string, FieldFn>;
}

/** Screens by route name; each script declares its own with `interface Views { … }`. */
interface Views {
  [name: string]: View;
}

// ---------- the shell's API ----------

interface PipeStage {
  agent: string;
  output: string;
  color?: string | undefined;
  scope?: string | undefined;
  runs?: string | undefined;
  enabled?: boolean | undefined;
  model?: string | undefined;
  effort?: string | undefined;
  ownModel?: boolean | undefined;
  ownEffort?: boolean | undefined;
}

interface PipeChoice {
  name: string;
  output: string;
  enabled?: boolean | undefined;
  color?: string | undefined;
  description?: string | undefined;
}

interface PipeRowOptions {
  stages: PipeStage[];
  from?: number;
  choices?: PipeChoice[];
  empty?: string;
  runsToggle?: boolean;
  extras?: ((st: PipeStage) => string) | null;
}

/** An editor of an ordered list of agents shown as chips; each is registered under the id of its row. */
interface PipeEditor {
  names(): string[];
  from(): number;
  save(names: string[]): unknown;
  redraw?(): void;
  setRuns?(name: string, runs: string): unknown;
}

interface ScenarioInfo {
  label: string;
  icon: string;
  hint: string;
  placeholder: string;
}

interface ToastAction {
  label: string;
  run(): void;
}

interface CSApi {
  vscode: ReturnType<typeof acquireVsCodeApi>;
  /** The page is the phone's (the Telegram Mini App). */
  PHONE: boolean;
  /** Whether this page may ask the host for the request: always, but on the phone, which may ask only what the page server allowed it. */
  phoneMay(method: keyof Rpc): boolean;
  /** Markup as the page puts it on screen: without the controls the phone may not ask for, and with its links in reach of Tab. */
  drawable(html: string): string;
  /** Forgets what is typed in the fields whose `data-draft` starts so. */
  dropTyped(prefix: string): void;
  /** The brand mark (an inline SVG), as the rail shows it. */
  LOGO: string;
  /** An account's key, as the start screen's tiles and the aliases know it: its email, lowercase, or `dir:<folder>`. */
  accountKey(a: { email?: string | undefined; dir: string }): string;
  call<M extends keyof Rpc>(method: M, ...params: RpcArgs<Rpc[M]['params']>): Promise<Rpc[M]['result']>;
  attempt<M extends keyof Rpc>(method: M, params?: Rpc[M]['params'], okText?: string | null): Promise<Attempted<Rpc[M]['result']>>;
  /** Sends a change; `ok` is the toast on success, `null` for none. Resolves to whether it went through. */
  save<M extends keyof Rpc>(args: SaveArgs<M>): Promise<boolean>;
  /** The config's errors, as the banner a config page shows above what it could read. */
  errorsHtml(errors: readonly string[]): string;
  toast(text: string, kind?: string, action?: ToastAction): void;
  icon(name: string, cls?: string): string;
  esc(s: unknown): string;
  md(text: string, images?: readonly string[]): string;
  $<T extends HTMLElement = HTMLElement>(sel: string, root?: ParentNode): T | null;
  $$<T extends HTMLElement = HTMLElement>(sel: string, root?: ParentNode): T[];
  ago(iso: string | undefined | null): string;
  clock(t: string | number | Date): string;
  dur(ms: number): string;
  tilde(dir: string): string;
  money(n: number): string;
  fmtTokens(n: number | undefined | null): string;
  resetIn(unix: number | undefined | null): string;
  meter(pct: number | undefined | null): string;
  level(pct: number | undefined | null): string;
  EFFORT_LABEL: Record<string, string>;
  /** What each effort level is for, as a choice of one says it. */
  EFFORT_HINT: Record<string, string>;
  ALL_EFFORTS: Effort[];
  effortTag(e: string | undefined | null): string;
  size(n: number): string;
  plural(n: number, one: string, many?: string): string;
  /** Warnings as one chip with their count; all of them in full on hover or focus. */
  warnTip(warnings: readonly string[] | undefined): string;
  stepName(s: { agent?: string | undefined; label?: string | undefined; repo?: string | undefined; perRepo?: boolean | undefined }): string;
  OUTPUT_INFO: Record<string, { label: string; hint: string }>;
  SCENARIO_INFO: Record<string, ScenarioInfo>;
  scInfo(id: string): ScenarioInfo & { kind: string; custom?: true };
  modelChoices(defaults: DefaultsView | null | undefined): [string, string][];
  scenarioChip(sc: string | undefined, label: string | undefined): string;
  groupChip(g: TaskGroup | undefined): string;
  sevCounts(counts: Record<string, number>): string;
  loopLimits(rule: Pick<LoopRule, 'until' | 'fix'> | undefined): string;
  agentColor(c: string | undefined | null): string;
  /** An agent's picture: what it produces, in its colour. `size`: `lg` in lists, `xl` over its settings. */
  agentAv(a: { output: string; color?: string | undefined }, size?: 'lg' | 'xl'): string;
  OUTPUT_ICON: Record<string, string>;
  S: AppState;
  views: Views;
  pipeRowHtml(id: string, opts: PipeRowOptions): string;
  libraryMove(kind: 'agent' | 'scenario', id: string, libs: LibraryView[]): string;
  pipeEditors: Record<string, PipeEditor | undefined>;
  /** Whether a chip of a pipeline (of the one `id` names, when given) is being dragged. */
  pipeDragging(id?: string): boolean;
  go(route: Route): Promise<void>;
  patch(name: string | HTMLElement, html: string): boolean;
  debounce(key: string, fn: () => unknown, ms?: number): void;
  persist(): void;
  statusBadge(st: Pick<Status, 'key' | 'tone' | 'label'>, live: Live | null | undefined): string;
  miniSteps(mini: { kind: string; agent: string | undefined; repo: string | undefined; label: string | undefined; status: string }[]): string;
  sourceChip(src: TaskSource | null | undefined): string;
  outlineHtml(items: Chip[] | null | undefined, colors?: Record<string, string | undefined>): string;
  permissionCard(p: PermissionRequest): string;
  /** Services that wait for your yes to run outside the sandbox, with the button (`action`) that lets them. */
  servicesWaitHtml(list: PendingService[], action: string, repo?: string): string;
  loadOverview(): Promise<Overview>;
  /** Gets a plugin from the catalog or a repository once you allow it; whether it was added. */
  /** A plugin's picture, or its menu's icon, as the rail and its tab show it. */
  menuMark(m: PluginMenu): string;
  /** The account the agents work under, over its menu, and its limits. */
  accountFoot(o: Overview | null): string;
  /** The phone: its bar, drawn as the rail is (mini.ts). */
  drawPhone(): void;
  /** How much a plugin has for you, as a count; nothing when it has none. */
  newsBadge(file: string): string;
  installPlugin(from: 'catalog' | 'url', value: string): Promise<boolean>;
  /** A plugin's picture, or its initial. */
  pluginIcon(p: { name: string; icon: string | null }, size?: 'md' | 'lg'): string;
  LOOK: PageLook;
  PALETTE_BUTTONS: Partial<Record<PageLook['colors'], string>>;
  hexOf(text: string): string | null;
  setColors(look: Pick<PageLook, 'colors' | 'themeColor'>): void;
  setButtons(hex: string): void;
  closeTab(taskId: string): void;
  autosize(ta: HTMLElement | null): void;
  shake(el: HTMLElement | null): void;
  refreshSoon(): void;
  /** The menu that keeps the computer awake while a task runs; its actions are `<scope>-awake` and `<scope>-awake-hours`. */
  /** Draws the options of the task being written on the screen that shows them. */
  drawDraft(): void;
  /** A repo in or out of the task being written. */
  pickRepo(name: string): void;
  /** Takes a screen's tab away, without leaving the screen. */
  dropScreen(key: string): void;
  emptyDraft(): Draft;
  awakeMenu(opts: { scope: 'draft' | 'task'; choice: AwakeChoice | null; until?: number | null }): string;
  /** A pick of that menu (`off`, `run` or minutes) as a choice. */
  awakePick(v: string | undefined): AwakeChoice | null;
  /** Hours typed in that menu as a choice; null for none or nonsense. */
  awakeHours(v: string): AwakeChoice | null;
  closeMenus(): void;
  actions: Record<string, ActionFn>;
  changes: Record<string, FieldFn>;
  inputs: Record<string, FieldFn>;
  EFFORT_LEVELS: Effort[];
  GROUP_TYPES: Record<GroupType, string>;
  /** The config when it is valid; the dashboard offers nothing to change in a broken one. */
  okConfig(): Extract<ConfigSummary, { ok: true }> | null;
  /** The task's status as one icon: the cards and the rail's tree draw the same. */
  statusMark(t: Card): string;
  /** A finished task whose result you have not opened since: a dot, as an unread message has. */
  newDot(t: Pick<Card, 'unseen'>): string;
  /** The health line for home: only when something needs you. */
  homeHealth(h: HealthSummary | null | undefined): string;
  /** After a scenario changed: the screen that shows scenarios draws them again. */
  scRefresh(): void;
  /** The tasks of another machine, each with what it can be asked (home.ts); the phone's page shows them too. */
  machineTasks(m: MachineView): string;
  /** The bell over the screen, with what waits for you and what is new under it (tasks.ts). */
  newsMenu(o: Overview): string;
  /** The sections of Setup this host has. */
  SETUP: { name: string; label: string; icon: string; group: string; phone: boolean }[];
  /** How a group of finished tasks is headed, by its kind. */
  SECTION_LOOK: Record<Exclude<TaskSection['kind'], 'active'>, { prefix: string; icon: string }>;
  /** What can be done with a task, under a "…". */
  taskActions(t: Card): string;
  /** What the editor's right-click menu on a task gets (`data-vscode-context`). */
  taskMenu(t: Card): string;
  /** Whether the screen is the one shown: one left while it loaded does not draw over the next. */
  onScreen(v: View): boolean;
  boot(): Promise<void>;
}

/** The message each step's agent is writing (stream.ts). */
interface LiveTexts {
  /** Takes in an item pushed for a step. */
  take(key: string, item: TranscriptItem): void;
  /** Its text so far: '' before its first words, null when the page missed its start, undefined when it writes none. */
  writing(key: string): string | null | undefined;
}

/** A plan in its parts (plan.ts), each as Markdown. */
interface PlanParts {
  summary: string;
  /** What changes in each repo, in the plan's order: what it says before its list, its steps, and what comes after. */
  repos: { name: string; intro: string; steps: string[]; after: string }[];
  /** Its other sections, headings and all: contracts, the test plan, what is out of scope. */
  rest: string;
}

/** An agent's transcript as HTML (transcript.ts). */
interface Transcripts {
  /** A transcript as it was read, and the calls in it that still wait for their result. `cwd`: the folder its files are named from. */
  itemsHtml(items: TranscriptItem[], cwd: string | undefined): { html: string; open: Map<string, Extract<TranscriptItem, { type: 'tool_use' }>> };
  /** One more item, under what is shown already. */
  nextHtml(item: TranscriptItem, cwd: string | undefined): string;
  /** What came of a tool call, at the end of its line. */
  stateHtml(use: Extract<TranscriptItem, { type: 'tool_use' }>, result: Extract<TranscriptItem, { type: 'tool_result' }>): string;
  resultHtml(result: Extract<TranscriptItem, { type: 'tool_result' }>): string;
}

/** One card: whose it is, and the transcript in it. */
interface LaneSpec {
  /** The transcript's key, or for a step that has not run what else tells its card apart. */
  id: string;
  key?: string | undefined;
  cwd: string | undefined;
  head: string;
  foot: string;
  /** What stands in place of a transcript with nothing in it. */
  empty: string;
}

/** The agents' cards on the task screen (lanes.ts). */
interface Lanes {
  /** Another task's screen: the cards of the one before are forgotten. */
  open(taskId: string): void;
  draw(specs: LaneSpec[]): Promise<void>;
  /** An item pushed for a step: on its card, when it has one (whether it does). */
  take(key: string, item: TranscriptItem): boolean;
  waiting(text: string): string;
}

type ChangedFile = import('../src/wire').ChangedFile;
type FilePatch = import('../src/wire').FilePatch;
type GateTry = import('../src/wire').GateTry;
type RepoFile = NonNullable<import('../src/wire').CheckpointContext['changes']>[number];

/** What a push would send, drawn (change.ts). */
interface ChangeFilesArgs {
  changes: readonly RepoFile[];
  repos: readonly { name: string; base: string }[];
  open: Pick<RepoFile, 'repo' | 'path'> | undefined;
  icon: (name: string) => string;
}
interface ChangePatchArgs {
  file: RepoFile;
  patch: FilePatch | { error: string } | undefined;
}
interface ChangeView {
  files: (args: ChangeFilesArgs) => string;
  patch: (args: ChangePatchArgs) => string;
}

/** What a task's way is drawn from (score.ts). */
interface ScoreArgs {
  steps: StepItem[];
  stages: readonly Stage[];
  reviewLoop: { restartAt: number; end: number } | null;
  /** The plan goes on without your approval. */
  auto: boolean;
  /** What you answered, the oldest first. */
  answers: readonly { id: string; at: string }[];
  /** How many columns fit in a row. */
  fits: number;
}

/** One card of the way: an agent's run (in one repo), the ticket, your decision. */
interface ScoreNode {
  step: StepItem;
  /** Its runs of earlier rounds and tries, the oldest first. */
  past: StepItem[];
}

interface ScoreCol {
  head: string;
  nodes: ScoreNode[];
  /** The pipeline's stages it shows, by index: none for the ticket, your decisions and the push. */
  stages: number[];
  /** It is in the review loop, and a fix round has begun. */
  loop: boolean;
}

interface Score {
  /** The finished columns that did not fit, shown as one card. */
  before: ScoreCol[];
  cols: ScoreCol[];
  /** Those far ahead that did not fit, one card before the last column. */
  ahead: ScoreCol[];
  round: number;
}

/** What a transcript just loaded holds of the items pushed while it was read (stream.ts). */
interface LoadedEdge {
  /** Whether the item is in the transcript already; each item it holds is found once. */
  has(item: TranscriptItem): boolean;
}

/** As much of Telegram's Mini App API (telegram-web-app.js) as the phone's shim (telegram.ts) uses. */
interface TelegramWebApp {
  initData: string;
  initDataUnsafe: { start_param?: string };
  colorScheme: 'light' | 'dark';
  ready(): void;
  expand(): void;
  disableVerticalSwipes?: () => void;
  setBackgroundColor?: (color: string) => void;
  setHeaderColor?: (color: string) => void;
  setBottomBarColor?: (color: string) => void;
  BackButton?: { show(): void; hide(): void; onClick(fn: () => void): void };
  onEvent(event: 'themeChanged', fn: () => void): void;
  openLink(url: string): void;
  showConfirm(message: string, callback: (ok: boolean) => void): void;
}

interface Window {
  /**
   * Set before these scripts run by a host that is not VS Code: the desktop app's page, or the phone's (Telegram's Mini
   * App, telegram.ts). VS Code and JetBrains leave it out.
   */
  __csHost?: 'desktop' | 'telegram';
  /** The phone: the folders open in Claudestrator on the computer, and the one this page is of (telegram.ts). */
  /** The requests the phone's page may ask (told at sign-in by the page server: REMOTE_METHODS); set by telegram.ts. */
  __csMethods?: ReadonlySet<string>;
  __csWorkspaces?: { current: string; list: { id: string; name: string }[] };
  /** The phone: opens the page of another of those folders. */
  __csSwitchWorkspace?: (id: string) => void;
  Telegram?: { WebApp?: TelegramWebApp };
  escapeHtml: (s: unknown) => string;
  renderMarkdown: (text: string, images?: readonly string[]) => string;
  stripJsonBlock: (text: string) => string;
  changes: ChangeView;
  planParts: (text: string, repos: readonly string[]) => PlanParts | null;
  transcripts: Transcripts;
  lanes: Lanes;
  liveTexts: () => LiveTexts;
  loadedEdge: (items: TranscriptItem[]) => LoadedEdge;
  scoreOf: (args: ScoreArgs) => Score;
  CS: CSApi;
}
