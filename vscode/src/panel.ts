// The dashboard: a page session (what the page asks and hears, over any transport) and the webview panel VS Code shows
// it in: one panel, routed inside (home, task, agents, repos, settings, setup). The page asks with
// `{ type: 'req', id, method, params }`; pushes are `changed`, `output`, `live`, `permission`, `toast`.
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as os from 'os';
import * as view from '../../core/src/view';
import type { OutputPush } from '../../core/src/view';
import { exists } from '../../core/src/files';
import { summarizeMcp } from '../../core/src/mcp';
import * as skills from '../../core/src/skills';
import * as cfg from '../../core/src/config';
import * as backups from '../../core/src/backup';
import * as libraries from '../../core/src/library';
import { buildPipeline, fixedFlow, outline, scenarioPipeline, taskPipeline, fitsScenario } from '../../core/src/pipeline';
import { editableFrom } from '../../core/src/machine';
import { flowOf } from '../../core/src/flow';
import { soundFor, soundLevel, type SoundLevel } from '../../core/src/sounds';
import { snapshotTime } from '../../core/src/snapshots';
import { taskRepos, taskDiff } from '../../core/src/git';
import { findRepos, describeRepo, reposFromFolders, repoLayerOf, WORKSPACE_MAP, safeName } from '../../core/src/setup';
import { expand } from '../../core/src/env';
import { effectiveFor } from '../../core/src/defaults';
import { AGENT_COLORS, OUTPUTS, EFFORTS, publishes, validateSetting } from '../../core/src/protocol';
import { parsePageRequest, openable, SESSION_ID } from '../../core/src/requests';
import { fixProblem, fixableCheckpoint, fixDirs, fixPrompt, fixArgs, reviewFindings, reviewFixPrompt, refinePlanPrompt } from '../../core/src/fix';
import { settingSourcesFor } from '../../core/src/claude-cli';
import { conflictPrompt, deleteMerged, syncRepo } from '../../core/src/sync';
import type { Orchestrator } from './orchestrator';
import { settings } from './settings';
import type { Engine } from '../../core/src/engine';
import type { BlockedRepo, ComposerArgs, ConfigData, HostMessage, ConfigSummary, HealthSummary, NewAgentParams, PipelineEdit, Preview, ReposData, Route, Rpc, RpcHandlers, SaveGroupParams, SaveInstructionParams, SaveScenarioParams, SettingsData, SetupParams, SkillScope, SyncRun, TaskScreen, Deleted } from '../../core/src/wire';
import type { Agent, Effort, ScenarioStep, Gate, TaskState } from '../../core/src/types';
import type { ConfigLayer, RepoLayer } from '../../core/src/config';
import { legacyState } from '../../core/src/state-move';
import { projectLayout } from '../../core/src/state';

/** A repo as the page sends it back from the setup wizard or the detected list. */
interface PickedRepo {
  name: string;
  path: string;
  role?: string | undefined;
  baseBranch?: string | undefined;
  gates?: Gate[] | undefined;
}

type Handler = (params: unknown) => Promise<unknown>;

/** How often streamed agent output goes to the page. */
const OUTPUT_MS = 50;
/**
 * The dashboard's scripts, in the order they load: each uses what the ones before it put on the page (task.js the
 * transcript of stream.js, diagram.js the draft, canvas and right column of the three diagram-*.js before it). The JetBrains plugin builds its page from the same files (PageHtml.kt, `SCRIPTS`), and the
 * release script checks that it lists these, in this order.
 */
const PAGE_SCRIPTS = ['markdown.js', 'stream.js', 'app.js', 'task.js', 'diagram-model.js', 'diagram-canvas.js', 'diagram-side.js', 'diagram.js', 'start.js', 'config.js'];
/** Where the order of the start screen's account tiles, and their short names, are kept (globalState). */
const ACCOUNT_ORDER = 'claudestrator.accountOrder';
const ACCOUNT_ALIASES = 'claudestrator.accountAliases';
/** The MCP servers hidden on the Integrations page, by name (globalState): this machine's, as its servers are. */
const MCP_HIDDEN = 'claudestrator.mcpHidden';
const LANGUAGES = ['English', 'Ukrainian', 'German', 'French', 'Spanish', 'Polish', 'Portuguese', 'Italian', 'Japanese', 'Chinese'];

/** Where a page session's page is: whether it is in view, and how a message gets to it. */
interface PageView {
  readonly visible: boolean;
  post(msg: HostMessage): Thenable<boolean>;
}

interface DeleteEntryArgs {
  section: cfg.EntrySection;
  id: string;
  detail: string;
}

/**
 * One page's session: its requests, answered over the orchestrator, and what it hears of the engine. The webview panel
 * is one (DashboardPanel); the preview harness and the phone's page (remote-page.ts) are others.
 */
class PageSession implements RpcHandlers {
  context: vscode.ExtensionContext;
  orch: Orchestrator;
  initialRoute: Route | undefined;
  disposables: vscode.Disposable[];
  view: PageView;
  missedChange = false;
  /** Streamed output not posted yet, and the timer that posts it. */
  outputQueue: OutputPush[] = [];
  outputTimer: NodeJS.Timeout | undefined;
  /** Steps (task and key) whose text pieces went unposted while the panel was hidden: none goes until their message ends. */
  missedText = new Set<string>();
  /** The `sound` setting, read when the panel starts listening and again when a setting changes, not on every event. */
  sound: SoundLevel = 'off';

  /** Whether the page has asked where to start: before that, a screen to show is where it starts. */
  booted = false;

  /**
   * Shows a screen. A page still loading would get the message before it listens, or go there and then to where it
   * was opened for (two quick "Open Task" clicks ended on the first task): it starts on the latest one instead.
   */
  navigate(route: Route): void {
    if (this.booted) void this.post({ type: 'navigate', route });
    else this.initialRoute = route;
  }

  constructor({ context, orch, view, route }: { context: vscode.ExtensionContext; orch: Orchestrator; view: PageView; route?: Route | undefined }) {
    this.context = context;
    this.orch = orch;
    this.initialRoute = route;
    this.disposables = [];
    this.view = view;
    this.listen();
  }

  /** A question for the computer, as a modal there: whether `action` was chosen. */
  confirm(q: Question): Promise<boolean> {
    return askModal(q);
  }

  /** What changed while the page was out of view is refreshed once, as it shows again. */
  shown(): void {
    if (!this.missedChange) return;
    this.missedChange = false;
    void this.post({ type: 'changed' });
  }

  /**
   * What the page hears of the engine and the config: streamed output in batches, the rest as it comes.
   */
  listen(): void {
    const orch = this.orch;
    this.sound = soundLevel(settings().get('sound'));
    orch.onEngine((e) => {
      const sound = soundFor(e, this.sound);
      if (sound) void this.post({ type: 'sound', kind: sound });
      switch (e.name) {
        case 'output':
          // Only the task on screen streams; a Write's whole file of another task need not cross to the page.
          if (e.data.taskId !== this.viewing) return;
          return this.queueOutput({ type: 'output', ...e.data });
        case 'live':
          return void this.post({ type: 'live', ...e.data });
        case 'permission':
          return void this.post({ type: 'permission', request: e.data });
        case 'permissionDone':
          return void this.post({ type: 'permissionDone', requestId: e.data });
        case 'mcpLogin':
          return void this.post({ type: 'toast', kind: e.data.kind, text: e.data.message });
        case 'log':
          if (e.data.level !== 'info') this.post({ type: 'toast', kind: e.data.level === 'error' ? 'error' : 'warn', text: e.data.message, taskId: e.data.taskId });
          return;
        case 'changed':
        case 'checkpoint':
        case 'finished':
        case 'limits':
          return; // the page reads these again on `changed`
        default: {
          const unhandled: never = e;
          return unhandled;
        }
      }
    }, null, this.disposables);
    // A hidden panel keeps its page (retainContextWhenHidden), but reloading it on every change would be wasted work.
    orch.onDidChange(() => {
      if (this.view.visible) this.post({ type: 'changed' });
      else this.missedChange = true;
    }, null, this.disposables);
    orch.onDidChangeConfig(() => this.post({ type: 'config' }), null, this.disposables);
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('claudestrator')) return;
      this.sound = soundLevel(settings().get('sound'));
      void this.post({ type: 'config' });
    }, null, this.disposables);
  }

  /**
   * Streamed output goes to the page every OUTPUT_MS, text pieces of a step merged. A hidden panel gets no text
   * pieces: the transcript keeps the whole text, which the page gets as the agent finishes the message.
   */
  queueOutput(push: OutputPush): void {
    // Steps of different tasks may have the same key.
    const step = `${push.taskId}\n${push.key}`;
    if (push.item.type === 'text_delta') {
      // Pieces missed while hidden would leave the next ones mid-sentence; the step's whole text comes next anyway.
      if (!this.view.visible) this.missedText.add(step);
      if (this.missedText.has(step)) return;
    } else if (push.item.type !== 'usage' && push.item.type !== 'user') this.missedText.delete(step); // the message ended (or a new one starts)
    view.queueOutput(this.outputQueue, push);
    if (!this.outputTimer) this.outputTimer = setTimeout(() => this.flushOutput(), OUTPUT_MS);
  }

  flushOutput(): void {
    this.outputTimer = undefined;
    const batch = this.outputQueue;
    this.outputQueue = [];
    for (const push of batch) this.post(push);
  }

  dispose(): void {
    clearTimeout(this.outputTimer);
    this.disposables.forEach((d) => d.dispose());
  }

  post(msg: HostMessage): Thenable<boolean> {
    return this.view.post(msg);
  }

  async onMessage(msg: unknown): Promise<void> {
    // What arrives from the page is untyped: only a known request with parameters of its shape reaches a handler.
    const parsed = parsePageRequest(msg);
    if (!parsed) return;
    if (!parsed.ok) {
      if (parsed.id !== null) this.post({ type: 'res', id: parsed.id, ok: false, error: parsed.error });
      return;
    }
    const { id, method, params } = parsed.request;
    // `implements RpcHandlers` makes sure every request has its `$` handler.
    const handler = (this as RpcHandlers)[`$${method}`] as Handler;
    try {
      const data = await handler.call(this, params ?? {});
      this.post({ type: 'res', id, ok: true, data });
    } catch (err) {
      const e = err as Error & { code?: string; blocked?: BlockedRepo[] };
      this.post({ type: 'res', id, ok: false, error: e.message || String(e), code: e.code, ...(e.blocked && { blocked: e.blocked }) });
    }
  }

  get engine(): Engine {
    if (!this.orch.engine) throw new Error('Open a folder to use Claudestrator');
    return this.orch.engine;
  }

  /** The workspace folder. Null without one; everything that needs it goes through `engine`, which throws first. */
  get root(): string {
    return this.orch.root as string;
  }

  // ---------- overview ----------

  /** The route the panel was opened with, once: a reload of the page goes back to where you were, not to it. */
  /** The task the page shows, whose agent's output it gets. */
  viewing: string | null = null;
  /** The last sync of repos, for the deletion that follows it. */
  syncRun: SyncRun | null = null;

  async $view({ taskId }: { taskId: string | null }) {
    this.viewing = taskId;
    return null;
  }

  async $boot() {
    const route = this.initialRoute || null;
    this.initialRoute = undefined;
    this.booted = true;
    return { route, platform: process.platform, version: this.context.extension.packageJSON.version };
  }

  async configSummary(): Promise<ConfigSummary> {
    const r = await this.orch.config();
    if (!r.ok) return { ok: false, errors: r.errors.map((e) => e.message), warnings: (r.warnings || []).map((w) => w.message) };
    const c = r.config;
    type Entry = [string, string, Partial<ScenarioStep>?];
    return {
      ok: true,
      warnings: r.warnings.map((w) => w.message),
      // The delivery pipeline's agents, then each report scenario's, then each custom scenario's with its own model and
      // effort; `scenario` says which composer mode shows them.
      agents: ([
        ...c.pipeline.map((n): Entry => [n, 'deliver']),
        ...Object.entries(c.scenarios).flatMap(([sc, names]) => names.map((n): Entry => [n, sc])),
        ...Object.values(c.custom).flatMap((sc) => sc.agents.map((st): Entry => [st.name, sc.id, st])),
      ] as Entry[])
        .filter(([n]) => c.agents[n])
        .map(([n, scenario, st = {}]) => {
          const a: Agent = { ...c.agents[n]!, ...(st.model && { model: st.model }), ...(st.effort && { effort: st.effort }) };
          return { name: n, scenario, color: a.color, output: a.output, runs: a.runs, enabled: a.enabled, description: a.description, model: a.model, effort: a.effort, ...(st.model && { ownModel: true }), ...(st.effort && { ownEffort: true }), ...(st.instructions && { instructions: st.instructions }), ...(st.instructionsFile && { instructionsFile: st.instructionsFile }), actual: effectiveFor({ agent: a, defaults: this.orch.health.defaults }) };
        }),
      // Custom scenarios for the composer's menu and the Scenarios page, and the built-in ones that were removed.
      custom: Object.values(c.custom).map((sc) => ({ id: sc.id, label: sc.label, description: sc.description, kind: sc.kind, ...(sc.source && { source: sc.source }), ...(sc.intake && { intake: sc.intake }) })),
      removedScenarios: c.removedScenarios.map((id) => ({ id, ...cfg.builtinScenarioInfo(id) })),
      // Every agent, for the composer's scenario editor to add from.
      catalog: Object.values(c.agents).map((a) => ({ name: a.name, output: a.output, runs: a.runs, color: a.color, enabled: a.enabled, description: a.description })),
      pipelineWarnings: buildPipeline(c).warnings.map((w) => w.message),
      repos: Object.keys(c.repos),
      language: c.language,
      gitMode: c.git.mode,
      jiraProjects: c.jira.allowedProjects,
      groups: Object.values(c.groups),
      instructions: Object.values(c.instructions),
    };
  }

  async healthSummary(): Promise<HealthSummary> {
    const h = this.orch.health.current;
    if (!h) {
      // The dashboard is the first to need them: start the checks; the page refreshes when they are done.
      void this.orch.health.ensureReady();
      return { checking: true };
    }
    const account = await this.orch.accounts.current();
    return {
      checkedAt: h.checkedAt,
      claude: { ok: h.claude.ok, version: h.claude.version, path: h.claude.path, error: h.claude.error },
      git: { ok: h.git.ok, version: h.git.version },
      gh: { ok: h.gh.ok, version: h.gh.version, account: h.gh.account, error: h.gh.error, installed: Boolean(h.gh.path) },
      glab: { ok: h.glab.ok, version: h.glab.version, account: h.glab.account, error: h.glab.error, installed: Boolean(h.glab.path) },
      account,
      atlassian: Boolean(this.orch.credentials.atlassianAuth()),
      atlassianMcp: ((await this.orch.mcp.intakeServer('atlassian')) || ({} as { server?: string })).server || null,
      linearMcp: ((await this.orch.mcp.intakeServer('linear')) || ({} as { server?: string })).server || null,
      bitbucket: Boolean(this.orch.credentials.bitbucketAuth()),
    };
  }

  async $overview() {
    const tasks = await this.orch.cards();
    return {
      root: this.root,
      rootName: this.root ? path.basename(this.root) : null,
      rootIsRepo: this.root ? await exists(path.join(this.root, '.git')) : false,
      languages: LANGUAGES,
      hasConfig: await this.orch.hasProjectConfig(),
      config: this.root ? await this.configSummary() : null,
      health: await this.healthSummary(),
      tasks,
      sections: view.sectionIndex(tasks),
      limits: await this.orch.accounts.limits(),
      account: await this.orch.accounts.current(),
      accounts: await this.orch.accounts.list(),
      accountAliases: this.accountAliases(),
      mcp: summarizeMcp({ servers: this.orch.mcp.state.servers, hidden: this.mcpHidden(), checking: this.orch.mcp.state.checking }),
      awake: this.orch.health.awakeTool,
      defaults: this.orch.health.defaults ? { models: this.orch.health.defaults.models, byModel: this.orch.health.defaults.byModel } : null,
      permissions: this.orch.pendingPermissions(),
      machines: this.orch.machines ? this.orch.machines.list() : null,
    };
  }

  async $health({ refresh }: { refresh?: boolean }) {
    if (refresh) await this.orch.health.refresh();
    else await this.orch.health.ensureReady();
    return this.healthSummary();
  }

  // ---------- tasks ----------

  async $preview(p: ComposerArgs): Promise<Preview> {
    const r = await this.engine.preview(p);
    return r.ok && !r.empty ? { ...r, outline: outline(r.pipeline, { pr: r.source.kind === 'pr' }) } : r;
  }

  async $start({ awake, ...p }: Rpc['start']['params']) {
    await this.orch.health.ensureReady();
    const health = this.orch.health.current;
    if (!(health && health.claude.ok)) {
      const problem = (health && health.claude.error) || 'Claude Code CLI was not found';
      const go = await this.confirm({ message: `${problem}, so agents cannot run.`, detail: 'Install or update Claude Code, or set its path in Claudestrator → Settings. The task is created either way and you can run it later.', action: 'Create Task Anyway' });
      if (!go) throw Object.assign(new Error(problem), { code: 'cancelled' });
    }
    const r = await this.engine.start(p);
    this.engine.launch(r.taskId);
    if (awake) this.orch.setAwake(r.taskId, awake);
    return r;
  }

  async $startBranches() {
    return this.engine.startBranches();
  }

  // ---------- other machines (the desktop app's) ----------

  machines() {
    if (!this.orch.machines) throw new Error('This app reaches no other machine');
    return this.orch.machines;
  }

  async $machineAnswer({ machine, taskId, option }: Rpc['machineAnswer']['params']) {
    const m = this.machines();
    const task = m.list().find((x) => x.name === machine)?.tasks.find((t) => t.taskId === taskId);
    // A push, its PRs, a review on a PR or a Jira comment goes out from that machine: said first, as the command line does.
    if (task && task.checkpoint && publishes(task.checkpoint.id, option)) {
      const go = await vscode.window.showWarningMessage(`${option} on ${machine}: ${taskId} sends this out.`, { modal: true, detail: task.checkpoint.text.slice(0, 2000) }, 'Send');
      if (go !== 'Send') throw Object.assign(new Error('cancelled'), { code: 'cancelled' });
    }
    await m.answer({ machine, taskId, option });
  }

  async $machineStop({ machine, taskId }: Rpc['machineStop']['params']) {
    await this.machines().stop(machine, taskId);
  }

  async $machineResume({ machine, taskId }: Rpc['machineResume']['params']) {
    await this.machines().resume(machine, taskId);
  }

  async $setAwake({ taskId, awake }: Rpc['setAwake']['params']) {
    this.orch.setAwake(taskId, awake ?? null);
  }

  // ---------- skills ----------

  /** The skills folders a skill can go to: the account's the agents use (as you see it in the rail), and the project's. */
  skillDirs(): { userDir: string; projectDir: string | null } {
    const accountDir = this.orch.accounts.choice().dir ?? path.join(os.homedir(), '.claude');
    return { userDir: skills.skillsDirOf('user', { accountDir, workspace: null }), projectDir: this.root ? skills.skillsDirOf('project', { accountDir, workspace: this.root }) : null };
  }

  skillsDir(scope: SkillScope): string {
    const { userDir, projectDir } = this.skillDirs();
    if (scope === 'user') return userDir;
    if (!projectDir) throw new Error('Open a folder to add a skill to its project');
    return projectDir;
  }

  async $skills() {
    return skills.listSkills(this.skillDirs());
  }

  async $addSkill({ name, scope }: { name: string; scope: SkillScope }) {
    await skills.addSkill({ name, skillsDir: this.skillsDir(scope) });
  }

  async $removeSkill({ name, scope }: { name: string; scope: SkillScope }) {
    const dir = path.join(this.skillsDir(scope), name);
    const ok = await vscode.window.showWarningMessage(`Remove the skill ${name}?`, { modal: true, detail: `Its folder ${dir.replace(os.homedir(), '~')} is deleted, with any change you made to it. Add it again any time from Settings.` }, 'Remove');
    if (ok !== 'Remove') return { removed: false };
    await skills.removeSkill({ name, skillsDir: this.skillsDir(scope) });
    return { removed: true };
  }

  async $openSkill({ name, scope }: { name: string; scope: SkillScope }) {
    const file = path.join(this.skillsDir(scope), name, 'SKILL.md');
    if (!(await exists(file))) throw new Error(`${name} is not added there`);
    await vscode.window.showTextDocument(vscode.Uri.file(file), { viewColumn: vscode.ViewColumn.Beside });
  }

  async $checkAwake() {
    return this.orch.health.checkAwake();
  }

  async $installAwake() {
    this.orch.health.installAwake();
  }

  async $task({ taskId }: { taskId: string }): Promise<TaskScreen> {
    const engine = this.engine;
    // Deleted from the sidebar, another window or the CLI while its screen was open: the page goes home.
    if (!(await engine.svc.exists(taskId))) throw Object.assign(new Error(`${taskId} was deleted`), { code: 'no_task' });
    const state = await engine.svc.state(taskId);
    const detail = await view.detail(engine, taskId);
    const context = state.checkpoint ? await engine.checkpointContext(state, state.checkpoint) : null;
    const problem = fixProblem({ status: detail.status.key, error: detail.error, checkpoint: state.checkpoint, checkpointText: context ? context.text : '' });
    // Its screen in view: a finished task's result is no longer new (the page reads this again as the task changes).
    if (state.status === 'done' && this.view.visible) engine.seen.see(taskId, state.updatedAt);
    return {
      ...detail,
      unseen: false,
      ...(state.checkpoint && context && { checkpointContext: context, checkpointFull: state.checkpoint }),
      fix: problem ? problem.source : null,
      ticket: await engine.svc.readArtifact(taskId, 'ticket.md'),
      pipelineEdit: await this.pipelineEdit(state),
      flow: flowOf(state),
      awake: this.orch.health.keepAwake.of(taskId),
      terminals: this.orch.terminals.list(taskId),
      // Also those of the background engine's agents.
      permissions: this.orch.pendingPermissions().filter((p) => p.taskId === taskId),
    };
  }

  /** What the task's pipeline editor shows: its stages, from which one they can change, and the agents to add. */
  async pipelineEdit(state: TaskState): Promise<PipelineEdit | null> {
    const from = editableFrom(state);
    // A scenario's Parallel, Branch or Loop is changed in the scenario, not as this list.
    if (from === -1 || fixedFlow(state.pipeline)) return null;
    const r = await this.orch.config();
    const agents: Record<string, Agent> = r.ok ? r.config.agents : {};
    const stages = state.pipeline.stages.map((st) => ({ agent: st.agent, output: st.output, scope: st.scope, color: agents[st.agent] && agents[st.agent]!.color }));
    const { warnings } = taskPipeline(stages.map((st) => ({ name: st.agent, output: st.output, scope: st.scope })), { scenario: state.scenario, auto: state.auto, maxRounds: state.limits.reviewRounds });
    const choices = Object.values(agents)
      .filter((a) => fitsScenario(a.output, state.scenario) && !stages.some((st) => st.agent === a.name))
      .map((a) => ({ name: a.name, output: a.output, runs: a.runs, color: a.color, description: a.description, enabled: a.enabled }));
    return { from, stages, choices, warnings: warnings.map((w) => w.message) };
  }

  async $editPipeline({ taskId, names }: { taskId: string; names: string[] }) {
    return this.engine.editPipeline(taskId, names);
  }

  async $transcript({ taskId, key }: { taskId: string; key: string }) {
    return await this.engine.svc.readTranscript({ taskId, key });
  }

  async $run({ taskId }: { taskId: string }) {
    await this.orch.health.ensureReady();
    await this.engine.resume(taskId);
  }

  async $stop({ taskId }: { taskId: string }) {
    // A task of a replaced engine (the workspace folder changed) still runs there.
    await (this.orch.engineOf(taskId) ?? this.engine).stop(taskId);
  }

  async $answer({ taskId, checkpointId, option, feedback, at, omit }: Rpc['answer']['params']) {
    await this.orch.health.ensureReady();
    // The page is the person's own: its button is the yes. The phone's page reaches this only after the server asked
    // for `confirmed` (core/src/remote/server.ts), and the engine refuses a publishing answer without it for every other caller.
    await this.engine.answer({ taskId, checkpointId, option, args: { feedback, at, omit, confirmed: true } });
  }

  async $postReport({ taskId }: { taskId: string }) {
    await this.orch.health.ensureReady();
    return this.engine.postReport(taskId);
  }

  async $retryComment({ taskId, seq }: { taskId: string; seq: number }) {
    await this.orch.health.ensureReady();
    return this.engine.retryComment(taskId, seq);
  }

  async $message({ taskId, text }: { taskId: string; text: string }) {
    await this.orch.sendMessage(taskId, text);
  }

  async $permission({ requestId, allow, message }: Rpc['permission']['params']) {
    if (!(await this.orch.permissionReply({ requestId, allow, message }))) throw new Error('That request is no longer waiting');
  }

  async $openFile({ taskId, file, preview }: { taskId?: string; file: string; preview?: boolean }): Promise<unknown> {
    const abs = taskId ? this.engine.svc.artifactFile(taskId, file) : file;
    if (!taskId && !openable(abs, await this.openableRoots())) throw new Error(`${file} is outside the workspace and its repos; open it yourself if you need it`);
    if (!(await exists(abs))) throw new Error(`${path.basename(abs)} does not exist (yet)`);
    const uri = vscode.Uri.file(abs);
    // An agent's report that would load images from the web opens as text: the preview would fetch them.
    if (preview && abs.endsWith('.md')) {
      if (!view.loadsRemote(await fs.promises.readFile(abs, 'utf8').catch(() => ''))) return vscode.commands.executeCommand('markdown.showPreviewToSide', uri);
      vscode.window.setStatusBarMessage(`${path.basename(abs)} links images on the web: opened as text, so viewing it loads none`, 8000);
    }
    const doc = await vscode.workspace.openTextDocument(uri);
    if (abs.endsWith('.patch') || abs.endsWith('.diff')) await vscode.languages.setTextDocumentLanguage(doc, 'diff');
    await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: true });
    return undefined;
  }

  /** Where a path the page sends may lead: the workspace, the configured repos, and the files the config comes from. */
  async openableRoots(): Promise<string[]> {
    const r = await this.orch.config();
    if (!r.ok) return [this.root];
    return [this.root, ...Object.values(r.config.repos).map((repo) => path.resolve(this.root, repo.path)), ...r.config.sources];
  }

  /** The task's current combined diff, freshly computed, in a diff-highlighted editor. */
  async $openDiff({ taskId }: { taskId: string }) {
    const engine = this.engine;
    const state = await engine.svc.state(taskId);
    if (!state.repos.length) throw new Error('No repos have changes yet');
    const r = await this.orch.config();
    const diff = await taskDiff(taskRepos({ workspace: this.root, layout: this.engine.layout, state, config: r.ok ? r.config : null, names: state.repos.map((x) => x.name) }));
    await engine.svc.writeArtifact(taskId, 'diff.patch', diff.text);
    await this.$openFile({ taskId, file: 'diff.patch' });
  }

  async $openRepo({ taskId, repo }: { taskId: string; repo: string }) {
    const state = await this.engine.svc.state(taskId);
    const r = await this.orch.config();
    const [tr] = taskRepos({ workspace: this.root, layout: this.engine.layout, state, config: r.ok ? r.config : null, names: [repo] });
    await vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(tr!.dir));
  }

  async $revealTask({ taskId }: { taskId: string }) {
    await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(path.join(this.engine.svc.dir(taskId), 'events.ndjson')));
  }

  async $deleteTask({ taskId }: { taskId: string }) {
    return deleteTask({ engine: this.engine, taskId, confirm: (q) => this.confirm(q) });
  }

  /** A task deleted elsewhere (from the sidebar) while its screen is open: the page leaves it. */
  taskDeleted(taskId: string): void {
    if (this.viewing === taskId) this.navigate({ name: 'home' });
  }

  async $cleanup({ taskId }: { taskId: string }) {
    const r = await this.engine.cleanup(taskId, false);
    const kept = r.filter((x) => x.status === 'kept');
    if (kept.length) {
      const force = await vscode.window.showWarningMessage(`${kept.map((k) => k.repo).join(', ')}: the worktree has uncommitted work.`, { modal: true, detail: kept.map((k) => k.error).join('\n') }, 'Remove Anyway');
      if (force) return this.engine.cleanup(taskId, true);
    }
    return r;
  }

  async $resumeTerminal({ taskId, key }: { taskId: string; key: string }) {
    const d = await view.detail(this.engine, taskId);
    const step = d.steps.find((s) => s.key === key);
    if (!step || !step.sessionId) throw new Error('This step has no Claude session to continue');
    // It comes from the task log, and goes on a shell's command line.
    if (!SESSION_ID.test(step.sessionId)) throw new Error('This step\'s session id is not one Claude Code makes');
    // The account the step ran under keeps its session; the one chosen now may be another (ctx-man switched it).
    const dir = step.configDir ?? this.orch.accounts.choice().dir;
    // Claude itself runs in the terminal, as for the sign-in, not a command line typed into a shell: each shell quotes
    // differently (PowerShell reads `"C:\Program Files\…\claude.cmd" --resume` as a string and an error). An npm shim
    // runs its target, as the agents do.
    const sessionId = step.sessionId;
    const sources = settingSourcesFor((await this.engine.svc.state(taskId)).source);
    await this.orch.terminals.open({
      kind: 'continue',
      title: `Claude · ${step.agent}${step.repo ? `@${step.repo}` : ''}`,
      taskId,
      repo: step.repo,
      command: this.orch.health.claudeCommand(),
      args: (settings) => ['--resume', sessionId, '--settings', settings, ...(sources ? ['--setting-sources', sources.join(',')] : [])],
      cwd: step.cwd && (await exists(step.cwd)) ? step.cwd : this.root,
      env: this.orch.accounts.terminalEnv(dir),
      icon: 'sparkle',
    });
  }

  /**
   * "Fix in chat": Claude Code in a terminal, started with the failure the task screen shows, in the repo it is in, under
   * the agents' account, with the model and effort picked on the button. The task stays where it is: you retry it there.
   */
  async $fixInChat({ taskId, model, effort }: { taskId: string; model?: string | undefined; effort?: Effort | undefined }) {
    const state = await this.engine.svc.state(taskId);
    const detail = await view.detail(this.engine, taskId);
    const context = fixableCheckpoint(state.checkpoint) ? await this.engine.checkpointContext(state, state.checkpoint) : null;
    const problem = fixProblem({ status: detail.status.key, error: detail.error, checkpoint: state.checkpoint, checkpointText: context ? context.text : '' });
    if (!problem) throw new Error(`${taskId} has no failure to fix right now`);
    const r = await this.orch.config();
    const repos = taskRepos({ workspace: this.root, layout: this.engine.layout, state, config: r.ok ? r.config : null, names: state.repos.map((x) => x.name) }).map((x) => ({ name: x.name, dir: x.dir }));
    const { cwd, addDirs } = fixDirs({ root: this.root, repos, problem });
    const prompt = fixPrompt({ taskId, title: detail.title, branch: detail.branch, repos, taskDir: detail.taskDir, problem });
    // Claude runs in the terminal itself, as for Continue in terminal: the prompt is an argument, never shell text.
    // A pull request's own settings (hooks, env, an MCP file) are not loaded, as for its agents.
    const sources = settingSourcesFor(state.source);
    await this.orch.terminals.open({
      kind: 'fix',
      title: `Fix · ${taskId}`,
      taskId,
      repo: problem.step?.repo,
      command: this.orch.health.claudeCommand(),
      args: (settings) => [...fixArgs({ prompt, model, effort, addDirs, settings }), ...(sources ? ['--setting-sources', sources.join(',')] : [])],
      cwd: (await exists(cwd)) ? cwd : this.root,
      env: this.orch.accounts.terminalEnv(),
      icon: 'sparkle',
    });
  }

  /**
   * "Fix in terminal" after a pull request's review: Claude Code in a worktree of the pull request at its tip (the
   * review's own is gone once it is done), told what the review found (what you left out of the post stays out), to fix
   * it on the PR's branch and push it there. You review it again after.
   */
  async $fixReview({ taskId, model, effort }: { taskId: string; model?: string | undefined; effort?: Effort | undefined }) {
    const state = await this.engine.svc.state(taskId);
    const pr = state.source.kind === 'pr' ? state.spec && state.spec.pr : undefined;
    if (!pr) throw new Error(`${taskId} is not the review of a pull request`);
    const dir = await this.engine.prFixWorktree(taskId);
    const r = await this.orch.config();
    const prompt = reviewFixPrompt({ taskId, pr, dir, taskDir: this.engine.svc.dir(taskId), findings: reviewFindings(state.review.verdicts, state.reviewOmit), noAttribution: r.ok ? r.config.policy.forbidAiAttribution : true });
    // The pull request's own settings (hooks, env, an MCP file) are not loaded, as for its reviewers.
    const sources = settingSourcesFor(state.source);
    await this.orch.terminals.open({
      kind: 'review-fix',
      title: `Fix review · ${taskId}`,
      taskId,
      repo: pr.repo,
      command: this.orch.health.claudeCommand(),
      args: (settings) => [...fixArgs({ prompt, model, effort, addDirs: [], settings }), ...(sources ? ['--setting-sources', sources.join(',')] : [])],
      cwd: dir,
      env: this.orch.accounts.terminalEnv(),
      icon: 'sparkle',
    });
  }

  /**
   * "Refine in terminal" on a plan that waits for your approval: the planner's own session again (it knows what it read),
   * else a new one, told to talk the plan over with you and change its file. You approve it on the task's screen after.
   */
  async $refinePlan({ taskId }: { taskId: string }) {
    const state = await this.engine.svc.state(taskId);
    const cp = state.checkpoint;
    if (!cp || cp.id !== 'approve-plan' || !cp.step) throw new Error(`${taskId} has no plan waiting for your approval`);
    const context = await this.engine.checkpointContext(state, cp);
    if (!context.file) throw new Error(`${taskId}'s plan has no file to refine`);
    const taskDir = this.engine.svc.dir(taskId);
    const prompt = refinePlanPrompt({ taskId, planFile: path.join(taskDir, context.file), ticketFile: path.join(taskDir, 'ticket.md') });
    const planner = cp.step.agent;
    const step = (await view.detail(this.engine, taskId)).steps.filter((s) => s.agent === planner && s.sessionId && SESSION_ID.test(s.sessionId)).at(-1);
    const sources = settingSourcesFor(state.source);
    const tail = sources ? ['--setting-sources', sources.join(',')] : [];
    const r = await this.orch.config();
    const repos = taskRepos({ workspace: this.root, layout: this.engine.layout, state, config: r.ok ? r.config : null, names: state.repos.map((x) => x.name) }).map((x) => x.dir);
    // A session is found again only from the folder it ran in, under the account it ran as.
    const resume = step && step.sessionId && step.cwd && (await exists(step.cwd)) ? { sessionId: step.sessionId, cwd: step.cwd, configDir: step.configDir } : null;
    await this.orch.terminals.open({
      kind: 'plan',
      title: `Plan · ${taskId}`,
      taskId,
      command: this.orch.health.claudeCommand(),
      args: (settings) => (resume ? [prompt, '--resume', resume.sessionId, '--settings', settings, ...tail] : [...fixArgs({ prompt, addDirs: repos, settings }), ...tail]),
      cwd: resume ? resume.cwd : this.root,
      env: this.orch.accounts.terminalEnv(resume ? (resume.configDir ?? this.orch.accounts.choice().dir) : undefined),
      icon: 'sparkle',
    });
  }

  async $showTerminal({ id }: { id: string }) {
    this.orch.terminals.show(id);
  }

  /** You read what the services would run, and let them: the next run of the checks starts them. */
  async $approveServices({ taskId }: { taskId: string }) {
    await this.engine.approveServices(taskId);
  }

  async $claudeTerminal() {
    await this.orch.claudeTerminals.open();
  }

  async $openExternal({ url }: { url: string }) {
    if (!view.isWebLink(url)) throw new Error('not a web link');
    await vscode.env.openExternal(vscode.Uri.parse(url));
  }

  async $copy({ text }: { text: string }) {
    await vscode.env.clipboard.writeText(text);
  }

  // ---------- MCP ----------

  async $accounts() {
    const stored: unknown = this.context.globalState.get(ACCOUNT_ORDER);
    const order = Array.isArray(stored) ? stored.filter((k): k is string => typeof k === 'string') : [];
    return { current: await this.orch.accounts.current(), accounts: await this.orch.accounts.list(), signingIn: this.orch.accounts.signingIn, order, aliases: this.accountAliases() };
  }

  /** The short names given to the start screen's tiles, by their key. */
  accountAliases(): Record<string, string> {
    const stored: unknown = this.context.globalState.get(ACCOUNT_ALIASES);
    if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return {};
    return Object.fromEntries(Object.entries(stored).filter((e): e is [string, string] => typeof e[1] === 'string'));
  }

  async $setAccountAlias({ key, alias }: { key: string; alias: string }) {
    const { [key]: _old, ...rest } = this.accountAliases();
    const name = alias.trim();
    await this.context.globalState.update(ACCOUNT_ALIASES, name ? { ...rest, [key]: name } : rest);
  }

  async $removeAccount({ dirs }: { dirs: string[] }) {
    const accounts = (await this.orch.accounts.list()).filter((a) => dirs.includes(a.dir));
    if (!accounts.length) throw new Error('No such Claude Code account here');
    const name = accounts.find((a) => a.email)?.email ?? accounts[0]!.label;
    const folders = accounts.map((a) => a.dir.replace(os.homedir(), '~')).join(', ');
    const ok = await vscode.window.showWarningMessage(`Sign out of ${name} and remove it?`, { modal: true, detail: `Claude Code signs out in ${folders}: that covers your own claude in a terminal there too. The folders stay on disk, with their sessions and settings. To use the account again, add it with +.` }, 'Sign Out and Remove');
    if (ok !== 'Sign Out and Remove') return { removed: false };
    await this.orch.accounts.remove(accounts.map((a) => a.dir));
    return { removed: true };
  }

  /** The start screen's tiles, as you arranged them: this machine's, kept with the extension's other state. */
  async $setAccountOrder({ order }: { order: string[] }) {
    await this.context.globalState.update(ACCOUNT_ORDER, order);
  }

  async $claudeLogin() {
    this.orch.accounts.login();
  }

  async $addAccount() {
    await this.orch.accounts.add();
  }

  async $cancelClaudeLogin() {
    this.orch.accounts.cancelLogin();
  }

  /**
   * Picks the agents' account. A config folder carries a settings.json whose hooks run as the agents start, so only a
   * folder this host found itself (the list the page shows) is taken, from whoever asks; none picks the default one.
   */
  async $setAccount({ dir }: { dir?: string | null }) {
    if (dir && !(await this.orch.accounts.list()).some((a) => a.dir === dir)) throw new Error('That is not one of the Claude Code accounts found on this machine');
    await this.orch.accounts.set(dir);
    return this.orch.accounts.current();
  }

  async $mcp({ refresh }: { refresh?: boolean }) {
    const { checkedAt } = this.orch.mcp.state;
    const stale = !checkedAt || Date.now() - new Date(checkedAt).getTime() > 2 * 60000;
    if (refresh || stale) await this.orch.mcp.refresh();
    const health = await this.healthSummary();
    return { ...this.orch.mcp.view(), hidden: this.mcpHidden(), account: health.checking ? undefined : health.account };
  }

  mcpHidden(): string[] {
    const stored: unknown = this.context.globalState.get(MCP_HIDDEN);
    return Array.isArray(stored) ? stored.filter((n): n is string => typeof n === 'string') : [];
  }

  async $setMcpHidden({ name, hidden }: { name: string; hidden: boolean }) {
    const rest = this.mcpHidden().filter((n) => n !== name);
    await this.context.globalState.update(MCP_HIDDEN, hidden ? [...rest, name] : rest);
  }

  async $mcpLogin({ name }: { name: string }) {
    this.orch.mcp.login(name);
  }

  async $mcpShowLogin({ name }: { name: string }) {
    this.orch.mcp.showLogin(name);
  }

  async $mcpCancelLogin({ name }: { name: string }) {
    this.orch.mcp.cancelLogin(name);
  }

  async $mcpDetails({ name }: { name: string }) {
    return this.orch.mcp.details(name);
  }

  // ---------- agents & pipeline ----------

  async $config(): Promise<ConfigData> {
    const r = await this.orch.config();
    const layer: ConfigLayer = this.root ? cfg.layerWithoutServiceEnv(await cfg.readProjectLayer(this.root)) : {};
    const base = { root: this.root, hasConfig: await this.orch.hasProjectConfig(), files: { project: this.root && cfg.projectConfigFile(this.root), user: cfg.userConfigFile() }, layer, colors: AGENT_COLORS, outputs: OUTPUTS, efforts: EFFORTS, builtins: cfg.builtinAgentNames(), languages: LANGUAGES, libraries: this.root ? await libraries.listLibraries({ workspace: this.root }) : [] };
    if (!r.ok) return { ...base, ok: false, errors: r.errors.map((e) => e.message), warnings: (r.warnings || []).map((w) => w.message) };
    const pipeline = buildPipeline(r.config);
    const agents = Object.values(r.config.agents).map((a) => ({
      ...a,
      instructions: undefined,
      instructionsPreview: a.instructions.slice(0, 600),
      instructionsLength: a.instructions.length,
      overridden: Boolean(layer.agents && layer.agents[a.name]),
      actual: effectiveFor({ agent: a, defaults: this.orch.health.defaults }),
      builtin: cfg.builtinAgentNames().includes(a.name),
    }));
    const defaults = this.orch.health.defaults ? { models: this.orch.health.defaults.models, byModel: this.orch.health.defaults.byModel } : null;
    return { ...base, ok: true, warnings: [...r.warnings, ...pipeline.warnings].map((w) => w.message), config: { ...cfg.withoutServiceEnv(r.config), agents: undefined }, agents, pipeline, outline: outline(pipeline), defaults };
  }

  async $updateAgent({ name, patch }: { name: string; patch: Record<string, unknown> }) {
    await cfg.updateAgentConfig({ workspace: this.root, agent: name, patch });
  }

  async $resetAgent({ name }: { name: string }) {
    const ok = await vscode.window.showWarningMessage(`Reset "${name}" to its default definition?`, { modal: true, detail: 'Removes what this workspace\'s config.yaml says about the agent (model, tools, instructions…). Its instructions file, if any, stays on disk.' }, 'Reset');
    if (ok) await cfg.resetAgentConfig(this.root, name);
  }

  async $setPipeline({ pipeline }: { pipeline: string[] }) {
    await cfg.setPipeline(this.root, pipeline);
  }

  async $setScenario({ scenario, agents }: { scenario: string; agents: string[] }) {
    await cfg.setScenario({ workspace: this.root, scenario, agents });
  }

  /**
   * Creates or changes a custom scenario. `agents`: `[{ name, model?, effort? }]`; without `id` a new one is named after
   * its label. Returns its id.
   */
  async $saveScenario({ id, label, description, agents = [], intake }: SaveScenarioParams) {
    return { id: await cfg.saveCustomScenario({ workspace: this.root, id, label, description, agents, intake }) };
  }

  async $deleteScenario({ id }: { id: string }) {
    const r = await this.orch.config();
    const label = (r.ok && r.config.custom[id] && r.config.custom[id]!.label) || ({ readiness: 'Check readiness', audit: 'Audit' } as Record<string, string>)[id] || id;
    const builtin = cfg.builtinScenarioIds().includes(id);
    const ok = await vscode.window.showWarningMessage(`Delete the scenario "${label}"?`, { modal: true, detail: builtin ? 'It disappears from the menu. You can bring it back from the same menu.' : 'Its agents stay; only this scenario (their order, models and effort) is removed from config.yaml. Tasks already started keep running.' }, 'Delete');
    if (!ok) return { deleted: false };
    await cfg.removeScenario(this.root, id);
    return { deleted: true };
  }

  async $restoreScenario({ id }: { id: string }) {
    await cfg.restoreScenario(this.root, id);
  }

  // ---------- task groups and instructions ----------

  async $saveGroup({ id, type, label, jira, instructions, defaultInstructions, baseBranch }: SaveGroupParams) {
    return { id: await cfg.saveGroup({ workspace: this.root, id, type, label, jira, instructions, defaultInstructions, baseBranch }) };
  }

  async $deleteGroup({ id }: { id: string }) {
    return { deleted: await this.deleteEntry({ section: 'groups', id, detail: 'Tasks already in it keep showing it.' }) };
  }

  async $saveInstruction({ id, label, text }: SaveInstructionParams) {
    return { id: await cfg.saveInstruction({ workspace: this.root, id, label, text }) };
  }

  async $deleteInstruction({ id }: { id: string }) {
    return { deleted: await this.deleteEntry({ section: 'instructions', id, detail: 'Tasks that picked it keep following it.' }) };
  }

  private async deleteEntry({ section, id, detail }: DeleteEntryArgs): Promise<boolean> {
    const r = await this.orch.config();
    const label = (r.ok && r.config[section][id] && r.config[section][id]!.label) || id;
    const ok = await vscode.window.showWarningMessage(`Delete the ${section === 'groups' ? 'group' : 'instruction'} "${label}"?`, { modal: true, detail: `It is removed from config.yaml. ${detail}` }, 'Delete');
    if (!ok) return false;
    await cfg.removeEntry({ workspace: this.root, section, id });
    return true;
  }

  /** Saves the project's agents, pipeline and scenarios (with the agents' instruction files) to a file you pick. */
  async $backupConfig() {
    const now = new Date();
    const backup = await backups.createBackup({ workspace: this.root, now });
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(this.root, `claudestrator-backup-${now.toISOString().slice(0, 10)}.yaml`)),
      filters: { 'Claudestrator backup': ['yaml', 'yml'] },
      saveLabel: 'Save backup',
      title: 'Save backup of agents, pipeline and scenarios',
    });
    if (!uri) return { saved: false };
    await fs.promises.writeFile(uri.fsPath, backup.text);
    return { saved: true, file: uri.fsPath, agents: backup.agents, scenarios: backup.scenarios, pipeline: backup.pipeline };
  }

  /** Reads a backup you pick and, after you confirm, writes its agents, pipeline and scenarios into the project. */
  async $restoreConfigBackup() {
    const nothing = { cancelled: true, agents: [], pipeline: false, scenarios: [], skipped: [] };
    const [uri] = (await vscode.window.showOpenDialog({ canSelectMany: false, defaultUri: vscode.Uri.file(this.root), openLabel: 'Restore', title: 'Restore from backup', filters: { 'Claudestrator backup': ['yaml', 'yml', 'json'] } })) || [];
    if (!uri) return nothing;
    const parsed = backups.parseBackup(await fs.promises.readFile(uri.fsPath, 'utf8'));
    if (!parsed.ok) throw new Error(parsed.error);
    const plan = await backups.previewRestore({ workspace: this.root, backup: parsed.backup });
    const count = plan.agents.add.length + plan.agents.replace.length + plan.scenarios.add.length + plan.scenarios.replace.length + (plan.pipeline ? 1 : 0);
    const left = plan.skipped.map((x) => `${x.kind === 'pipeline' ? 'the pipeline' : `${x.kind} ${x.id}`} (${x.reason})`).join('; ');
    if (!count) throw new Error(`Nothing can be restored from this backup: ${left}`);
    const line = (label: string, ids: string[]): string | false => ids.length > 0 && `${label}: ${ids.join(', ')}.`;
    const detail = [
      line('Agents added', plan.agents.add),
      line('Agents replaced, with their instructions', plan.agents.replace),
      plan.pipeline && "The pipeline is replaced with the backup's.",
      line('Scenarios added', plan.scenarios.add),
      line('Scenarios replaced', plan.scenarios.replace),
      left && `Left out: ${left}.`,
      'Everything else in this project stays as it is.',
    ].filter(Boolean).join('\n\n');
    const ok = await vscode.window.showWarningMessage(`Restore ${count} item${count === 1 ? '' : 's'} from the backup?`, { modal: true, detail }, 'Restore');
    if (!ok) return nothing;
    const done = await backups.restoreBackup({ workspace: this.root, backup: parsed.backup });
    return { cancelled: false, agents: [...done.agents.add, ...done.agents.replace], pipeline: done.pipeline, scenarios: [...done.scenarios.add, ...done.scenarios.replace], skipped: done.skipped };
  }

  async $configSnapshots() {
    return cfg.configSnapshots({ workspace: this.root });
  }

  async $configSnapshotDiff({ scope, name }: { scope: 'project' | 'user'; name: string }) {
    return cfg.configSnapshotDiff({ workspace: this.root, scope, name });
  }

  /** Puts an earlier version of a config.yaml back, after you confirm. */
  async $restoreConfigSnapshot({ scope, name }: { scope: 'project' | 'user'; name: string }) {
    const at = snapshotTime(name);
    const when = at ? new Date(at).toLocaleString() : name;
    const which = scope === 'project' ? "this project's config.yaml" : 'your own config.yaml';
    const ok = await vscode.window.showWarningMessage(`Put ${which} back as it was on ${when}?`, { modal: true, detail: 'The whole file is replaced: what changed in it since is undone. It is kept as a snapshot first, so you can put it back the same way. Running tasks keep their settings.' }, 'Restore');
    if (!ok) return { restored: false };
    await cfg.restoreConfigSnapshot({ workspace: this.root, scope, name });
    return { restored: true };
  }

  // ---------- libraries ----------

  /** Picks a folder, offers to start a library in it when it has no library.yaml, and asks who uses it. */
  async $addLibrary() {
    const none = { added: null };
    const [uri] = (await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false, defaultUri: vscode.Uri.file(this.root), openLabel: 'Use as a library', title: 'A folder of agents and scenarios (library.yaml)' })) || [];
    if (!uri) return none;
    const name = path.basename(uri.fsPath);
    const create = !(await exists(path.join(uri.fsPath, cfg.LIBRARY_FILE)));
    if (create) {
      const start = await vscode.window.showInformationMessage(`${name} has no ${cfg.LIBRARY_FILE}. Start a library there?`, { modal: true, detail: `An empty ${cfg.LIBRARY_FILE} is written; move agents and scenarios into it from the Agents page, or write them as in config.yaml.` }, 'Start a library');
      if (!start) return none;
    }
    const scope = await vscode.window.showInformationMessage(`Use ${name} in…`, { modal: true, detail: 'All my projects: listed in ~/.claudestrator/config.yaml.\n\nThis project: listed in its .claudestrator/config.yaml, so teammates get it too (a folder inside the project is listed by a relative path).' }, 'All my projects', 'This project');
    if (!scope) return none;
    const info = await libraries.addLibrary({ workspace: this.root, dir: uri.fsPath, scope: scope === 'This project' ? 'project' : 'user', create });
    return { added: info.label };
  }

  async $removeLibrary({ file, scope }: { file: string; scope: 'user' | 'project' }) {
    const label = cfg.libraryLabel(file);
    const ok = await vscode.window.showWarningMessage(`Stop using the library ${label}?`, { modal: true, detail: `It is taken out of ${scope === 'user' ? '~/.claudestrator/config.yaml' : 'this project\'s config.yaml'}; the folder stays on disk. If this project still runs one of its agents, nothing changes and you are told which.` }, 'Stop using it');
    if (!ok) return { removed: false };
    await libraries.removeLibrary({ workspace: this.root, file, scope });
    return { removed: true };
  }

  async $moveToLibrary({ library, agents = [], scenarios = [] }: { library: string; agents?: string[]; scenarios?: string[] }) {
    const what = [...scenarios.map((s) => `scenario ${s}`), ...agents.map((a) => `agent ${a}`)].join(', ');
    const ok = await vscode.window.showInformationMessage(`Move ${what} to the library ${cfg.libraryLabel(library)}?`, { modal: true, detail: 'It leaves this project\'s config.yaml and is kept in the library, with its instructions file; a scenario takes along the agents of this project it runs. The project keeps using it through the library. The same names in the library are replaced.' }, 'Move');
    if (!ok) return { moved: false, agents: [], scenarios: [] };
    return { moved: true, ...(await libraries.moveToLibrary({ workspace: this.root, library, agents, scenarios })) };
  }

  async $newAgent({ name, base, description, output, model, effort, standalone }: NewAgentParams) {
    const file = await cfg.addAgent({ workspace: this.root, name, base, description, output, model, effort, standalone });
    await vscode.window.showTextDocument(vscode.Uri.file(file), { viewColumn: vscode.ViewColumn.Beside });
  }


  async $editInstructions({ name }: { name: string }) {
    const r = await this.orch.config();
    if (!r.ok) throw new Error(r.errors[0]!.message);
    const file = await cfg.ensureInstructionsFile({ workspace: this.root, agentName: name, resolved: r.config.agents[name] });
    await vscode.window.showTextDocument(vscode.Uri.file(file), { viewColumn: vscode.ViewColumn.Beside });
  }

  /** What a scenario with these steps would run (approvals, review loop, warnings), before it is saved. */
  async $previewScenario({ agents, auto }: Rpc['previewScenario']['params']) {
    const r = await this.orch.config();
    if (!r.ok) throw new Error(r.errors[0]!.message);
    const pipeline = scenarioPipeline({ config: r.config, steps: agents, opts: { auto } });
    return { pipeline, outline: outline(pipeline) };
  }

  /** Opens what a scenario's step adds to its agent's instructions, moved into a file of its own first. */
  async $editStepInstructions({ scenario, agent }: { scenario: string; agent: string }) {
    const file = await cfg.ensureStepInstructionsFile({ workspace: this.root, scenario, agent });
    await vscode.window.showTextDocument(vscode.Uri.file(file), { viewColumn: vscode.ViewColumn.Beside });
  }

  async $setValue({ keyPath, value }: { keyPath: string[]; value: unknown }) {
    // The value itself is checked by the config validator when it is written.
    if (!Array.isArray(keyPath) || !keyPath.length || !keyPath.every((k) => typeof k === 'string' && k.length > 0)) throw new Error('invalid config path');
    const what = runsWhat(keyPath);
    if (what) await this.confirmRun({ message: `Change ${what}?`, detail: `${keyPath.join('.')}\n\nThis decides what agents and checks may do on your machine.` });
    await cfg.setProjectValue({ workspace: this.root, keyPath, value });
  }

  async $openConfig({ which }: { which: string }) {
    await openConfig(this.root, which);
  }

  // ---------- repos ----------

  async $repos(): Promise<ReposData> {
    const r = await this.orch.config();
    const configured = r.ok ? r.config.repos : {};
    const status = r.ok ? await this.engine.repoStatus() : [];
    const running = this.engine.serviceStatus();
    const known = new Set(Object.values(configured).map((x) => path.resolve(this.root, x.path)));
    const detected = this.root ? (await findRepos(this.root)).filter((d) => !known.has(d.dir)) : [];
    const ctxDir = path.join(this.root, cfg.CONFIG_DIR);
    return {
      ok: r.ok,
      errors: r.ok ? [] : r.errors.map((e) => e.message),
      repos: await Promise.all(
        Object.values(configured).map(async ({ services, ...x }) => ({
          ...x,
          status: status.find((s) => s.name === x.name),
          suggested: (await describeRepo(path.resolve(this.root, x.path))).gates,
          services: services.map((s) => ({ name: s.name, run: s.run, from: s.from, state: running.find((y) => y.repo === x.name && y.name === s.name)?.state ?? null })),
          servicesWaiting: this.engine.serviceWaits.get(`checks:${x.name}`) ?? [],
        }))
      ),
      detected,
      context: r.ok ? await Promise.all(r.config.context.map(async (f) => ({ file: f, rel: path.relative(this.root, f), exists: await exists(f), ref: path.relative(ctxDir, f) }))) : [],
      baseBranch: r.ok ? r.config.baseBranch : 'main',
      repoSets: r.ok ? r.config.repoSets : {},
    };
  }

  // ---------- sync ----------

  /**
   * Pulls origin's default branch into each named repo, side by side, and finds its merged branches. The run is kept
   * for the deletion that follows: the page names what to delete by id, and only what this run found can go.
   */
  /** Whether a task is not finished (its branch is not for Sync to delete), as of the engine at hand. */
  taskUnfinished(): (taskId: string) => Promise<boolean> {
    const engine = this.engine;
    return async (taskId) => {
      const s = await engine.svc.state(taskId).catch(() => null);
      return Boolean(s && s.status !== 'done');
    };
  }

  async $syncRepos({ repos }: { repos: string[] }): Promise<SyncRun> {
    const r = await this.orch.config();
    if (!r.ok) throw new Error(`The config has errors: ${r.errors.map((e) => e.message).join('; ')}`);
    const unknown = repos.filter((name) => !r.config.repos[name]);
    if (unknown.length) throw new Error(`${unknown.join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not configured here`);
    const taskUnfinished = this.taskUnfinished();
    const results = await Promise.all(repos.map((name) => syncRepo({ repo: name, dir: path.resolve(this.root, r.config.repos[name]!.path) }, { taskUnfinished })));
    this.syncRun = { runId: crypto.randomUUID(), repos: results };
    return this.syncRun;
  }

  /** The run the page answers: the last one, by its id. */
  syncRunOf(runId: string): SyncRun {
    if (!this.syncRun || this.syncRun.runId !== runId) throw new Error('This sync is no longer the last one: run it again');
    return this.syncRun;
  }

  async $syncDelete({ runId, ids }: { runId: string; ids: string[] }): Promise<Deleted[]> {
    const run = this.syncRunOf(runId);
    const out: Deleted[] = [];
    // Checked again now: a task may have taken a branch between the sync and this delete.
    const taskUnfinished = this.taskUnfinished();
    for (const repo of run.repos) {
      const chosen = repo.merged.filter((b) => ids.includes(b.id));
      if (chosen.length) out.push(...(await deleteMerged({ dir: repo.dir, branches: chosen, opts: { taskUnfinished } })));
    }
    // What is gone is not offered again.
    const gone = new Set(out.filter((d) => d.ok).map((d) => d.id));
    this.syncRun = { ...run, repos: run.repos.map((x) => ({ ...x, merged: x.merged.filter((b) => !gone.has(b.id)) })) };
    return out;
  }

  async $syncResolve({ runId, repo }: { runId: string; repo: string }) {
    const x = this.syncRunOf(runId).repos.find((y) => y.repo === repo);
    if (!x || x.pull.kind !== 'conflict') throw new Error(`${repo} has no merge waiting on conflicts`);
    const prompt = conflictPrompt({ repo, dir: x.dir, branch: x.pull.branch, base: x.pull.base, files: x.pull.files });
    // Claude runs in the terminal itself, as for Fix in chat: the prompt is an argument, never shell text.
    await this.orch.terminals.open({
      kind: 'merge',
      title: `Merge · ${repo}`,
      repo,
      command: this.orch.health.claudeCommand(),
      args: (settings) => [prompt, '--settings', settings],
      cwd: x.dir,
      env: this.orch.accounts.terminalEnv(),
      icon: 'git-merge',
    });
  }

  async $saveRepo({ name, oldName, layer }: { name?: string; oldName?: string; layer: RepoLayer }) {
    if (!name || !/^[A-Za-z0-9._-]+$/.test(name)) throw new Error('Repo names use letters, digits, dots, dashes and underscores');
    const clean: RepoLayer = {
      ...(layer.role && { role: layer.role }),
      ...(layer.path && layer.path !== name && { path: layer.path }),
      ...(layer.baseBranch && { baseBranch: layer.baseBranch }),
      gates: (layer.gates || []).filter((g) => g.name && g.cmd).map((g) => ({ name: g.name, cmd: g.cmd, ...(g.dir && { dir: g.dir }), ...(g.when && { when: g.when }), ...(g.timeout !== undefined && { timeout: g.timeout }) })),
    };
    if (!clean.gates!.length) delete clean.gates;
    const before = await this.orch.config();
    const added = newCommands({ before: before.ok ? before.config.repos[oldName || name]?.gates ?? [] : [], after: clean.gates ?? [] });
    if (added.length) {
      await this.confirmRun({ message: `Run ${added.length === 1 ? 'this check' : 'these checks'} in ${name}?`, detail: `${added.join('\n')}\n\nThe checks run on your machine when an agent finishes.` });
    }
    await cfg.setRepo({ workspace: this.root, name, layer: clean, oldName });
  }

  async $removeRepo({ name }: { name: string }) {
    const ok = await vscode.window.showWarningMessage(`Remove "${name}" from Claudestrator?`, { modal: true, detail: 'Only the config entry is removed; the folder and its git history stay as they are.' }, 'Remove');
    if (ok) await cfg.setRepo({ workspace: this.root, name, layer: undefined });
  }

  /** Folder picker anywhere on disk: picked repos, or the repos inside picked folders, ready to confirm. */
  async $pickRepos({ forSetup }: { forSetup?: boolean } = {}) {
    const picked = await vscode.window.showOpenDialog({
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: true,
      defaultUri: vscode.Uri.file(path.dirname(this.root)),
      openLabel: 'Add repositories',
      title: 'Pick a git repository, several, or a folder that contains repositories',
    });
    if (!picked || !picked.length) return null;
    const r = await this.orch.config();
    const existing = !forSetup && r.ok ? Object.values(r.config.repos) : [];
    return reposFromFolders({ root: this.root, folders: picked.map((u) => u.fsPath), taken: { names: existing.map((x) => x.name), dirs: existing.map((x) => path.resolve(this.root, x.path)) } });
  }

  /** Where the project's tasks are, and what Move would take from `.orch`: also what turned up there since they moved. */
  private async stateSummary(): Promise<SettingsData['state']> {
    const engine = this.orch.engine;
    if (!engine) return null;
    const { tasks, worktrees, snapshots } = await legacyState(engine.workspace);
    const legacy = tasks.length || worktrees.length || snapshots.length ? { tasks: tasks.length, worktrees: worktrees.length, snapshots: snapshots.length } : null;
    return { root: engine.layout.root, inOrch: engine.layout.legacy, legacy };
  }

  async $revealState() {
    await this.engine.layout.ensure();
    await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(path.join(this.engine.layout.root, path.basename(this.engine.layout.own))));
  }

  async $moveState() {
    return moveState({ orch: this.orch, confirm: (q) => this.confirm(q) });
  }

  async $pickWorkspace() {
    const [uri] = (await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, defaultUri: vscode.Uri.file(this.root || os.homedir()), openLabel: 'Use as Claudestrator workspace', title: 'The folder that holds your repos and .claudestrator/config.yaml' })) || [];
    if (!uri) return null;
    await settings().update('workspaceFolder', uri.fsPath, vscode.ConfigurationTarget.Global);
    await this.orch.rebuild();
    return uri.fsPath;
  }

  async $addDetected({ repos }: { repos: PickedRepo[] }) {
    for (const d of repos) await cfg.setRepo({ workspace: this.root, name: safeName(d.name), layer: repoLayerOf(d) });
  }

  async $runGates({ name, force }: { name: string; force?: boolean }) {
    return this.engine.runGatesNow(name, force);
  }

  async $addContext() {
    const picked = await vscode.window.showOpenDialog({ canSelectMany: true, defaultUri: vscode.Uri.file(this.root), openLabel: 'Give to every agent', filters: { 'Text files': ['md', 'txt', 'yaml', 'yml', 'json'] } });
    if (!picked) return;
    const r = await this.orch.config();
    const current = r.ok ? r.config.context : [];
    const all = [...new Set([...current, ...picked.map((u) => u.fsPath)])].map((f) => cfg.configRelative(this.root, f));
    await cfg.setProjectValue({ workspace: this.root, keyPath: ['context'], value: all });
  }

  async $removeContext({ file }: { file: string }) {
    const r = await this.orch.config();
    const rest = (r.ok ? r.config.context : []).filter((f) => f !== file).map((f) => cfg.configRelative(this.root, f));
    await cfg.setProjectValue({ workspace: this.root, keyPath: ['context'], value: rest.length ? rest : undefined });
  }

  async $createWorkspaceMap() {
    const file = path.join(this.root, cfg.CONFIG_DIR, 'workspace.md');
    const r = await this.orch.config();
    if (!(await exists(file))) {
      const repos = r.ok ? await Promise.all(Object.values(r.config.repos).map(async (x) => ({ name: x.name, path: x.path, ...(await describeRepo(path.resolve(this.root, x.path))) }))) : [];
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await fs.promises.writeFile(file, WORKSPACE_MAP(repos));
    }
    const current = r.ok ? r.config.context : [];
    if (!current.includes(file)) {
      await cfg.setProjectValue({ workspace: this.root, keyPath: ['context'], value: [...current, file].map((f) => cfg.configRelative(this.root, f)) });
    }
    await vscode.window.showTextDocument(vscode.Uri.file(file));
  }

  // ---------- setup ----------

  async $detect() {
    if (!this.root) return { repos: [] };
    return { root: this.root, repos: await findRepos(this.root) };
  }

  async $setup({ repos, language, gitMode, map, baseBranch }: SetupParams) {
    const layer: ConfigLayer = {
      ...(language && language !== 'English' && { language }),
      ...(baseBranch && baseBranch !== 'main' && { baseBranch }),
      ...(gitMode && gitMode !== 'branch' && { git: { mode: gitMode } }),
      repos: Object.fromEntries((repos || []).map((d) => [safeName(d.name), repoLayerOf(d, baseBranch || 'main')])),
      ...(map && { context: ['./workspace.md'] }),
    };
    if (!Object.keys(layer.repos!).length) delete layer.repos;
    const file = await cfg.createProjectConfig({ workspace: this.root, layer, header: ' Claudestrator workspace config. Edit it here or in the Claudestrator dashboard.\n Layers: built-in defaults → ~/.claudestrator/config.yaml → this file.' });
    if (map) {
      const mapFile = path.join(this.root, cfg.CONFIG_DIR, 'workspace.md');
      if (!(await exists(mapFile))) await fs.promises.writeFile(mapFile, WORKSPACE_MAP(repos || []));
    }
    return { file };
  }

  // ---------- settings ----------

  async $settings(): Promise<SettingsData> {
    const s = settings();
    const credentials = this.orch.credentials;
    const auth = credentials.atlassianAuth();
    return {
      claudePath: s.get<string>('claudePath'),
      claudeConfigDir: s.get<string>('claudeConfigDir'),
      claudeConfigDirResolved: s.get('claudeConfigDir') ? path.resolve(expand(s.get<string>('claudeConfigDir')!)) : '',
      settingSources: s.get<string[]>('settingSources'),
      askPermissions: s.get<boolean>('askPermissions'),
      notifications: s.get<string>('notifications'),
      sound: soundLevel(s.get('sound')),
      workspaceFolder: s.get<string>('workspaceFolder'),
      root: this.root,
      state: await this.stateSummary(),
      accounts: await this.orch.accounts.list(),
      account: await this.orch.accounts.current(),
      atlassian: { site: s.get('atlassian.site') || '', email: s.get('atlassian.email') || '', hasToken: credentials.hasAtlassianToken, fromEnv: !credentials.hasAtlassianToken && Boolean(process.env.ATLASSIAN_API_TOKEN), connected: Boolean(auth), mcp: await this.orch.mcp.intakeServer() },
      bitbucket: { email: s.get('bitbucket.email') || '', hasToken: credentials.hasBitbucketToken, fromEnv: !credentials.hasBitbucketToken && Boolean(process.env.BITBUCKET_API_TOKEN), connected: Boolean(credentials.bitbucketAuth()) },
      telegram: await this.orch.telegram.settings(),
      health: await this.healthSummary(),
    };
  }

  /**
   * What the machine would run is changed here only with your yes, in VS Code's own dialog: a page that a ticket's
   * text or a report got into must not be able to say yes for you. Without it nothing is saved.
   */
  async confirmRun({ message, detail }: { message: string; detail: string }): Promise<void> {
    const yes = 'Allow';
    if ((await vscode.window.showWarningMessage(message, { modal: true, detail }, yes)) !== yes) throw new Error('Not saved: you did not allow it');
  }

  async $updateSetting({ key, value }: { key: string; value: unknown }) {
    const issues = validateSetting(key, value);
    if (issues.length) throw new Error(`invalid setting: ${issues.join('; ')}`);
    if (key === 'claudePath' && typeof value === 'string' && value.trim() && value !== settings().get<string>('claudePath')) {
      await this.confirmRun({ message: `Run ${value} as Claude Code?`, detail: 'Every agent starts this program, with your permissions.' });
    }
    await settings().update(key, value, vscode.ConfigurationTarget.Global);
    if (key === 'claudePath') await this.orch.health.refresh();
    else if (key === 'settingSources') this.orch.runAside(this.orch.health.refreshDefaults(true), 'Reading the models and defaults');
  }

  async $pickClaude() {
    const [uri] = (await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: 'Use this Claude Code CLI' })) || [];
    if (!uri) return null;
    await this.$updateSetting({ key: 'claudePath', value: uri.fsPath });
    return uri.fsPath;
  }

  async $saveAtlassian({ site, email, token }: { site?: string; email?: string; token?: string }) {
    await this.orch.credentials.saveAtlassian({ site: (site || '').trim().replace(/^https?:\/\//, '').replace(/\/+$/, ''), email: (email || '').trim(), token });
  }

  async $testAtlassian() {
    const client = this.orch.credentials.atlassian();
    if (!client) throw new Error('Fill in the site, email and API token first');
    return client.myself();
  }

  async $saveBitbucket({ email, token }: { email?: string; token?: string }) {
    await this.orch.credentials.saveBitbucket({ email: (email || '').trim(), token });
  }

  async $testBitbucket() {
    const client = this.orch.credentials.bitbucket();
    if (!client) throw new Error('Fill in the email and API token first');
    return client.myself();
  }

  async $saveTelegram({ token }: { token: string }) {
    await this.orch.telegram.save(token);
  }

  async $telegramPair() {
    return this.orch.telegram.pair();
  }

  async $telegramUnpair() {
    await this.orch.telegram.unpair();
  }
}

interface ShowArgs {
  context: vscode.ExtensionContext;
  orch: Orchestrator;
  route?: Route | undefined;
}

/** The dashboard in a VS Code webview panel: one, shown again rather than opened twice. */
class DashboardPanel extends PageSession {
  static current: DashboardPanel | undefined;
  panel: vscode.WebviewPanel;

  static show({ context, orch, route }: ShowArgs): DashboardPanel {
    if (DashboardPanel.current) {
      DashboardPanel.current.panel.reveal(DashboardPanel.current.panel.viewColumn);
      if (route) DashboardPanel.current.navigate(route);
      return DashboardPanel.current;
    }
    DashboardPanel.current = new DashboardPanel(context, orch, route);
    return DashboardPanel.current;
  }

  constructor(context: vscode.ExtensionContext, orch: Orchestrator, route?: Route) {
    // The page (core/page) as the build lays it out: its compiled scripts, stylesheet and tab icon.
    const page = vscode.Uri.joinPath(context.extensionUri, 'dist', 'page');
    const panel = vscode.window.createWebviewPanel('claudestrator.dashboard', 'Claudestrator', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [page],
    });
    super({ context, orch, route, view: { get visible() { return panel.visible; }, post: (msg) => panel.webview.postMessage(msg) } });
    this.panel = panel;
    panel.iconPath = vscode.Uri.joinPath(page, 'tab-icon-orchestra.svg');
    panel.webview.html = this.html(page);
    panel.onDidDispose(() => this.dispose(), null, this.disposables);
    panel.onDidChangeViewState((e) => e.webviewPanel.visible && this.shown(), null, this.disposables);
    panel.webview.onDidReceiveMessage((msg) => this.onMessage(msg), null, this.disposables);
  }

  override dispose(): void {
    super.dispose();
    DashboardPanel.current = undefined;
  }

  html(page: vscode.Uri): string {
    const webview = this.panel.webview;
    const nonce = crypto.randomBytes(16).toString('base64');
    const css = webview.asWebviewUri(vscode.Uri.joinPath(page, 'app.css'));
    const tags = PAGE_SCRIPTS.map((name) => `  <script nonce="${nonce}" src="${webview.asWebviewUri(vscode.Uri.joinPath(page, name))}"></script>`).join('\n');
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; img-src ${webview.cspSource} data:; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${css}">
  <title>Claudestrator</title>
</head>
<body>
  <div id="app"><div class="boot"><div class="spinner"></div></div></div>
  <div id="toasts" aria-live="polite"></div>
  <div id="modal-root"></div>
${tags}
</body>
</html>`;
  }
}

/** Agent fields that widen what an agent may run, reach or write. */
const AGENT_POWERS = new Set(['sandbox', 'tools', 'writable', 'mcpServers']);

/**
 * What a config key decides about the machine, when it is one that needs your yes before the page may write it: the
 * policy, a repo's checks and services (a whole repo or agent too, which holds them), an agent's sandbox, tools,
 * writable folders and MCP servers. Undefined for the rest.
 */
function runsWhat(keyPath: readonly string[]): string | undefined {
  const [section, , field] = keyPath;
  if (section === 'policy') return 'the sandbox and policy';
  if (section === 'repos' && (keyPath.length < 3 || field === 'gates' || field === 'services')) return 'what a repo runs';
  if (section === 'agents' && (keyPath.length < 3 || (field !== undefined && AGENT_POWERS.has(field)))) return 'what an agent may do';
  return undefined;
}

/** The commands of `after` that `before` did not have (or had in another folder), as they would be typed. */
function newCommands({ before, after }: { before: readonly { cmd: string; dir?: string | undefined }[]; after: readonly { cmd: string; dir?: string | undefined }[] }): string[] {
  const key = (g: { cmd: string; dir?: string | undefined }): string => `${g.dir ?? ''}\0${g.cmd}`;
  const had = new Set(before.map(key));
  return after.filter((g) => !had.has(key(g))).map((g) => (g.dir ? `${g.dir}: ${g.cmd}` : g.cmd));
}

// What the dashboard and the sidebar's commands both do; a command does it without opening the dashboard.

/** A yes-or-no question before something is done: its text, more about it, and the button that says yes. */
interface Question {
  message: string;
  detail: string;
  action: string;
}

/** A question as a modal of the editor: whether its action was chosen. */
async function askModal({ message, detail, action }: Question): Promise<boolean> {
  return (await vscode.window.showWarningMessage(message, { modal: true, detail }, action)) === action;
}

/**
 * Moves the project's tasks out of the workspace's `.orch` once `confirm` says yes, then makes the engine anew on
 * their new folder.
 */
async function moveState({ orch, confirm = askModal }: { orch: Pick<Orchestrator, 'engine' | 'rebuild'>; confirm?: (q: Question) => Promise<boolean> }): Promise<{ moved: boolean; unrepaired: string[]; kept: string[] }> {
  const engine = orch.engine;
  if (!engine) throw new Error('Open a folder to use Claudestrator');
  const { tasks, worktrees } = await legacyState(engine.workspace);
  const to = (await projectLayout({ workspace: engine.workspace })).root;
  const what = tasks.length ? 'Their logs, plans, reports and transcripts' : 'The earlier versions of its config';
  const yes = await confirm({
    message: tasks.length ? `Move ${tasks.length === 1 ? 'this project\'s task' : `this project's ${tasks.length} tasks`} out of .orch?` : "Move what this project's .orch still holds?",
    detail: `${what}${worktrees.length ? `, and ${worktrees.length} worktree${worktrees.length === 1 ? '' : 's'}` : ''}, go to the project's folder in the work directory, ${to}, out of your repos; git is told where each worktree went. The logs of checks run outside a task are dropped. A step's "Continue in terminal" may no longer find its session in a worktree that moved.`,
    action: 'Move',
  });
  if (!yes) return { moved: false, unrepaired: [], kept: [] };
  const r = await engine.moveState();
  await orch.rebuild();
  return { moved: true, unrepaired: r.unrepaired, kept: r.kept };
}

/**
 * Deletes a task once `confirm` says yes (the editor's modal, unless the phone asked already), with its worktrees when
 * they hold no uncommitted work.
 */
async function deleteTask({ engine, taskId, confirm = askModal }: { engine: Engine; taskId: string; confirm?: (q: Question) => Promise<boolean> }): Promise<{ deleted: boolean }> {
  const state = await engine.svc.state(taskId);
  const worktrees = state.gitMode === 'worktree' && state.repos.length;
  const yes = await confirm({
    message: `Delete task ${taskId}?`,
    detail: `This removes ${engine.svc.dir(taskId)} (its log, plan, reports and transcripts). Branches and commits in your repos stay.${worktrees ? ' Its worktrees are removed too, if they have no uncommitted work.' : ''}`,
    action: 'Delete',
  });
  if (!yes) return { deleted: false };
  if ((await engine.svc.runsElsewhere(taskId)) !== null) throw new Error(`${taskId} runs in another VS Code window; stop it there first`);
  // Stopped first, and its run ended: a worktree is never removed under an agent that still works in it.
  if (engine.isRunning(taskId)) {
    await engine.stop(taskId);
    await engine.settled(taskId);
  }
  if (worktrees) await engine.cleanup(taskId, false);
  await engine.remove(taskId);
  return { deleted: true };
}

/** Opens your (`user`) or the workspace's config.yaml in an editor, written first with a comment when there is none. */
async function openConfig(root: string, which: string): Promise<void> {
  const file = which === 'user' ? cfg.userConfigFile() : cfg.projectConfigFile(root);
  if (!(await exists(file))) {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, `# Claudestrator ${which === 'user' ? 'user' : 'workspace'} config. Later layers override earlier ones field by field:\n# built-in defaults → ~/.claudestrator/config.yaml → <workspace>/.claudestrator/config.yaml\n{}\n`);
  }
  await vscode.window.showTextDocument(vscode.Uri.file(file));
}

export type { Route, PageView, Question };
export { PageSession, DashboardPanel, PAGE_SCRIPTS, deleteTask, moveState, openConfig };
