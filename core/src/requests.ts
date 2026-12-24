// What the dashboard page may ask the host: every request's parameters are checked here, at the boundary, so a
// handler only ever sees the shape `Rpc` promises it.
import * as path from 'path';
import { T, CONDITION, EFFORTS, GROUP_TYPES, OUTPUTS, type Check } from './protocol';
import { MODEL_ID } from './fix';
import { PHONE_NEWS } from './remote/pairing';
import { realpathLoose } from './files';
import type { Rpc } from './wire';

/** A request from the page, checked: its id, its method and parameters of the shape that method takes. */
type PageRequest = { [M in keyof Rpc]: { id: number; method: M; params: Rpc[M]['params'] } }[keyof Rpc];

type Parsed = { ok: true; request: PageRequest } | { ok: false; id: number | null; error: string };

/** Extra fields are left to the handler to ignore: the page may send more than a handler reads. */
const obj = (shape: Record<string, Check>): Check => T.obj(shape, { strict: false });
const none: Check = (v, p) => (v === undefined || (typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).length === 0) ? [] : [`${p || '(root)'}: takes no parameters`]);
const anything: Check = () => [];
const nullable = (check: Check): Check => (v, p) => (v === null ? [] : check(v, p));

const id = T.str(1);
/** The blocks a scenario's step is in: its Parallel, its Branch, its Loop. */
const stepBlocks = { 'parallel?': T.int(1), 'when?': obj({ on: T.str(1), if: CONDITION, 'else?': T.oneOf([true]) }), 'loop?': obj({ 'rounds?': T.int(1, 20), 'until?': obj({ 'blocker?': T.int(0, 1000), 'major?': T.int(0, 1000), 'minor?': T.int(0, 1000) }), 'fix?': T.arr(T.oneOf(['blocker', 'major', 'minor']), 1, 3) }), 'approve?': obj({ 'text?': T.str() }) };
const named = obj({ name: id });
const byId = obj({ id });
const task = obj({ taskId: id });
const gate = obj({ name: T.str(1), cmd: T.str(1), 'enabled?': T.bool(), 'dir?': T.str(), 'when?': T.str(), 'timeout?': T.int(1, 24 * 60 * 60) });
const addedRepo = obj({ name: T.str(1), path: T.str(1), 'role?': T.str(), 'baseBranch?': T.str(), 'stack?': T.arr(T.str()), 'gates?': T.arr(gate) });
const composerShape = {
  'text?': T.str(),
  'auto?': T.bool(),
  'no?': T.arr(T.str()),
  'key?': T.str(),
  'effort?': T.rec(T.str(), T.str()),
  'model?': T.rec(T.str(1), T.str(1)),
  'repos?': T.arr(T.str(1)),
  'scenario?': T.str(),
  'group?': T.str(),
  'groupOf?': T.str(1),
  'instructions?': T.arr(T.str(1)),
  'base?': T.str(),
};
const composer = obj(composerShape);
/** A config snapshot: whose config, and its file's name as snapshots.ts makes it. */
const snapshot = obj({ scope: T.oneOf(['project', 'user']), name: T.re(/^config-\d{8}T\d{9}Z\.yaml$/, 'a snapshot name, e.g. config-20261130T100000000Z.yaml') });
/** At most a week; null: as long as the task runs. */
const awake = obj({ minutes: nullable(T.int(1, 7 * 24 * 60)) });

/** One checker per request; the compiler makes sure a new request gets one. */
const PARAMS: { [M in keyof Rpc]: Check } = {
  boot: none,
  view: obj({ taskId: nullable(id) }),
  overview: none,
  health: obj({ 'refresh?': T.bool() }),
  detect: none,
  accounts: none,
  setAccount: obj({ 'dir?': nullable(T.str()), 'keep?': T.bool() }),
  claudeLogin: none,
  addAccount: none,
  setAccountOrder: obj({ order: T.arr(T.str(1, 320), 0, 100) }),
  setAccountAlias: obj({ key: T.str(1, 320), alias: T.str(0, 40) }),
  removeAccount: obj({ dirs: T.arr(T.str(1), 1, 20) }),
  cancelClaudeLogin: none,
  config: none,
  updateAgent: obj({ name: id, patch: T.rec(T.str(1), anything) }),
  resetAgent: named,
  setPipeline: obj({ pipeline: T.arr(T.str(1)) }),
  setScenario: obj({ scenario: id, agents: T.arr(T.str(1)) }),
  newAgent: obj({ 'name?': T.str(), 'base?': T.str(), 'description?': T.str(), 'output?': T.oneOf(OUTPUTS), 'model?': T.str(), 'effort?': T.oneOf(EFFORTS), 'standalone?': T.bool() }),
  editInstructions: named,
  setValue: obj({ keyPath: T.arr(T.str(1), 1), 'value?': anything }),
  openConfig: obj({ which: id }),
  openFile: obj({ 'taskId?': id, file: T.str(1), 'preview?': T.bool() }),
  repos: none,
  saveRepo: obj({ 'name?': T.str(), 'oldName?': T.str(), layer: obj({ 'role?': T.str(), 'path?': T.str(), 'baseBranch?': T.str(), 'gates?': T.arr(gate), 'worktreeSetup?': T.arr(T.str(1)) }) }),
  removeRepo: named,
  pickRepos: (v, p) => (v === undefined ? [] : obj({ 'forSetup?': T.bool() })(v, p)),
  pickWorkspace: none,
  revealState: none,
  moveState: none,
  addDetected: obj({ repos: T.arr(addedRepo) }),
  runGates: obj({ name: id, 'force?': T.bool() }),
  addContext: none,
  removeContext: obj({ file: T.str(1) }),
  createWorkspaceMap: none,
  settings: none,
  updateSetting: obj({ key: id, 'value?': anything }),
  pickClaude: none,
  saveAtlassian: obj({ 'site?': T.str(), 'email?': T.str(), 'token?': T.str() }),
  testAtlassian: none,
  saveBitbucket: obj({ 'email?': T.str(), 'token?': T.str() }),
  testBitbucket: none,
  saveTelegram: obj({ token: T.str() }),
  telegramPair: none,
  telegramUnpair: none,
  telegramNews: obj({ news: T.oneOf(PHONE_NEWS), on: T.bool() }),
  telegramTest: none,
  saveMachine: obj({ 'was?': id, machine: obj({ name: T.str(1, 40), ssh: T.str(1, 200), workspace: T.str(1), 'cli?': T.str() }) }),
  removeMachine: named,
  ghAccount: none,
  mcp: obj({ 'refresh?': T.bool() }),
  mcpLogin: named,
  setMcpHidden: obj({ name: T.str(1, 200), hidden: T.bool() }),
  mcpShowLogin: named,
  mcpCancelLogin: named,
  mcpDetails: named,
  task,
  editPipeline: obj({ taskId: id, names: T.arr(T.str(1)) }),
  transcript: obj({ taskId: id, key: id }),
  run: task,
  stop: task,
  useWorktree: obj({ taskId: id, 'bases?': T.rec(T.str(1), T.str(1)) }),
  repoStarts: task,
  answer: obj({ taskId: id, checkpointId: id, option: id, 'feedback?': T.str(), 'at?': T.str(1), 'omit?': T.arr(T.str(1)), 'pr?': obj({ 'title?': T.str(), 'summary?': T.str(), 'draft?': T.bool() }), 'model?': T.re(MODEL_ID, 'a model alias or id, e.g. opus'), 'confirmed?': T.bool() }),
  postReport: task,
  retryComment: obj({ taskId: id, seq: T.int(1) }),
  message: obj({ taskId: id, text: T.str(1), 'key?': id }),
  permission: obj({ requestId: id, allow: T.bool(), 'message?': T.str() }),
  openDiff: task,
  fileDiff: obj({ taskId: id, repo: id, file: T.str(1) }),
  openRepo: obj({ taskId: id, repo: id }),
  revealTask: task,
  deleteTask: obj({ taskId: id, 'confirmed?': T.bool() }),
  offerTask: task,
  cleanup: task,
  resumeTerminal: obj({ taskId: id, key: id }),
  fixInChat: obj({ taskId: id, 'model?': T.re(MODEL_ID, 'a model alias or id, e.g. opus'), 'effort?': T.oneOf(EFFORTS) }),
  fixReview: obj({ taskId: id, 'model?': T.re(MODEL_ID, 'a model alias or id, e.g. opus'), 'effort?': T.oneOf(EFFORTS) }),
  refinePlan: obj({ taskId: id }),
  showTerminal: byId,
  approveServices: task,
  // Only web links leave the editor: never a command: or file: URI.
  openExternal: obj({ url: T.re(/^https?:\/\//i, 'only http(s) links open outside the editor') }),
  copy: obj({ text: T.str() }),
  claudeTerminal: none,
  syncRepos: obj({ repos: T.arr(T.str(1), 1) }),
  syncDelete: obj({ runId: T.str(1), ids: T.arr(T.str(1), 1) }),
  syncResolve: obj({ runId: T.str(1), repo: T.str(1) }),
  preview: composer,
  start: obj({ ...composerShape, 'awake?': awake, 'files?': T.arr(obj({ name: T.str(1), data: T.str() })), 'later?': T.bool() }),
  startBranches: none,
  startReviews: obj({ text: T.str(1, 20000), scenario: id, once: T.bool() }),
  setAwake: obj({ taskId: id, awake: nullable(awake) }),
  machineAnswer: obj({ machine: id, taskId: id, option: id }),
  machineStop: obj({ machine: id, taskId: id }),
  machineResume: obj({ machine: id, taskId: id }),
  handoffTask: obj({ taskId: id, machine: id }),
  machineTake: obj({ machine: id, taskId: id }),
  checkAwake: none,
  skills: none,
  addSkill: obj({ name: id, scope: T.oneOf(['user', 'project']) }),
  removeSkill: obj({ name: id, scope: T.oneOf(['user', 'project']) }),
  openSkill: obj({ name: id, scope: T.oneOf(['user', 'project']) }),
  installAwake: none,
  saveScenario: obj({ 'id?': T.str(), 'label?': T.str(), 'description?': T.str(), 'agents?': T.arr(obj({ name: T.str(1), 'model?': T.str(), 'effort?': T.oneOf(EFFORTS), 'instructions?': T.str(), 'instructionsFile?': T.str(1), ...stepBlocks })), 'intake?': obj({ 'model?': T.str(1), 'effort?': T.oneOf(EFFORTS) }) }),
  editStepInstructions: obj({ scenario: id, agent: T.str(1) }),
  previewScenario: obj({ agents: T.arr(obj({ name: T.str(1), ...stepBlocks })), 'auto?': T.bool() }),
  deleteScenario: byId,
  restoreScenario: byId,
  saveGroup: obj({ 'id?': T.str(), type: T.oneOf(GROUP_TYPES), label: T.str(), 'jira?': T.str(), 'instructions?': T.str(), 'defaultInstructions?': T.arr(T.str(1)), 'baseBranch?': T.str(), 'oneBranch?': T.bool() }),
  deleteGroup: byId,
  saveInstruction: obj({ 'id?': T.str(), label: T.str(), text: T.str() }),
  deleteInstruction: byId,
  backupConfig: none,
  restoreConfigBackup: none,
  configSnapshots: none,
  configSnapshotDiff: snapshot,
  restoreConfigSnapshot: snapshot,
  addLibrary: none,
  pluginCatalog: none,
  pluginDetails: obj({ name: T.str(1) }),
  installPlugin: obj({ from: T.oneOf(['catalog', 'url']), value: T.str(1) }),
  pluginUpdates: none,
  pluginStates: none,
  updatePlugin: obj({ file: T.str(1) }),
  removeLibrary: obj({ file: T.str(1), scope: T.oneOf(['user', 'project']) }),
  setLibraryEnabled: obj({ file: T.str(1), scope: T.oneOf(['user', 'project']), enabled: T.bool() }),
  // The value's type is the setting's, checked against its manifest where it is written.
  setPluginSetting: obj({ file: T.str(1), path: T.str(1) }),
  resetPluginSetting: obj({ file: T.str(1), path: T.str(1) }),
  moveToLibrary: obj({ library: T.str(1), 'agents?': T.arr(T.str(1)), 'scenarios?': T.arr(T.str(1)) }),
  pluginRuns: none,
  pluginPage: obj({ file: T.str(1), page: T.re(/^[a-z][a-z0-9-]*$/, 'a page id'), 'item?': T.str(1, 300) }),
  pluginNews: obj({ file: T.str(1) }),
  pluginLog: obj({ file: T.str(1) }),
  allowPluginBackend: obj({ file: T.str(1) }),
  pluginRunLog: obj({ id: T.str(1), from: nullable(T.int(0)) }),
  stopPluginRun: obj({ id: T.str(1) }),
  runPluginRunAgain: obj({ id: T.str(1) }),
  dismissPluginRun: obj({ id: T.str(1) }),
  setup: obj({ 'repos?': T.arr(addedRepo), 'language?': T.str(), 'gitMode?': T.oneOf(['branch', 'worktree']), 'map?': T.bool(), 'baseBranch?': T.str() }),
};

const isMethod = (m: string): m is keyof Rpc => Object.prototype.hasOwnProperty.call(PARAMS, m);

/** Narrows a message from the page to a request with valid parameters; anything else is rejected with the reason. */
function parsePageRequest(msg: unknown): Parsed | null {
  if (typeof msg !== 'object' || msg === null) return null;
  const m = msg as Record<string, unknown>;
  if (m.type !== 'req' || typeof m.id !== 'number') return null;
  if (typeof m.method !== 'string' || !isMethod(m.method)) return { ok: false, id: m.id, error: `unknown request ${String(m.method)}` };
  const issues = PARAMS[m.method](m.params, '');
  if (issues.length) return { ok: false, id: m.id, error: `${m.method}: ${issues.join('; ')}` };
  return { ok: true, request: { id: m.id, method: m.method, params: m.params } as PageRequest };
}

/**
 * What the page may ask from the phone (the Telegram Mini App): look at tasks and answer them, start, stop and resume
 * them, edit a task's steps, and pick which signed-in Claude account the agents run as. Nothing that writes config,
 * policy, gates, services, agents, scenarios or instructions (`setValue` takes any key path, so one write of
 * `policy.sandbox` or a gate's `cmd` would be code run on the computer), nothing that approves services to run or
 * deletes a task (its confirmation is the page's own, which a client skips), and not what opens something on the
 * computer (a file, a terminal, a dialog), installs, signs in, or reaches a token: whoever holds the phone is not at
 * the computer. The page hides what it cannot ask (`body.cs-phone`, app.css).
 */
const REMOTE_METHODS: ReadonlySet<keyof Rpc> = new Set<keyof Rpc>([
  'boot', 'view', 'overview', 'health', 'detect', 'config', 'settings', 'skills', 'checkAwake', 'configSnapshots', 'pluginStates', 'setAccount',
  'task', 'transcript', 'run', 'stop', 'useWorktree', 'repoStarts', 'answer', 'fileDiff', 'message', 'permission', 'setAwake', 'postReport', 'retryComment', 'editPipeline',
  'preview', 'start', 'startBranches', 'previewScenario', 'offerTask', 'deleteTask',
]);

/** A Claude Code session id as the CLI makes them; anything else never reaches a terminal's command line. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/;

/**
 * Whether the page may open a file the host did not name itself: one inside the workspace, a configured repo or the
 * config's own files. The page shows paths agents wrote (their tool calls), so a click must not open just anything.
 * Links are followed first: an agent's `docs/x -> ~/.ssh/id_ed25519` in a repo is where it points, outside.
 */
async function openable(file: string, roots: string[]): Promise<boolean> {
  const [abs, ...real] = await Promise.all([file, ...roots].map(realpathLoose));
  return real.some((r) => abs === r || abs!.startsWith(r + path.sep));
}

/**
 * The task a command is run for: a task id, the sidebar tree's row, or a task right-clicked on the dashboard (VS Code
 * passes the row's `data-vscode-context`). Undefined from the command palette: the command asks which task.
 */
function commandTaskId(arg: unknown): string | undefined {
  if (typeof arg === 'string') return arg || undefined;
  if (typeof arg !== 'object' || arg === null) return undefined;
  const { card, taskId } = arg as { card?: unknown; taskId?: unknown };
  if (typeof taskId === 'string' && taskId) return taskId;
  return typeof card === 'object' && card !== null ? commandTaskId((card as { taskId?: unknown }).taskId) : undefined;
}

export type { PageRequest };
export { parsePageRequest, openable, commandTaskId, SESSION_ID, REMOTE_METHODS };
