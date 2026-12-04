// The dashboard: a page session (what the page asks and hears, over any transport) and the webview panel VS Code shows
// it in: one panel, routed inside (home, task, agents, repos, settings, setup). The page asks with
// `{ type: 'req', id, method, params }`, answered by the handlers of rpc/; pushes are `changed`, `output`, `live`,
// `permission`, `toast`.
import * as vscode from 'vscode';
import * as path from 'path';
import * as crypto from 'crypto';
import * as view from '../../core/src/view';
import type { OutputPush } from '../../core/src/view';
import { exists } from '../../core/src/files';
import { summarizeMcp } from '../../core/src/mcp';
import * as cfg from '../../core/src/config';
import { buildPipeline, fixedFlow, taskPipeline, fitsScenario } from '../../core/src/pipeline';
import { editableFrom } from '../../core/src/machine';
import { soundFor, soundLevel, type SoundLevel } from '../../core/src/sounds';
import { effectiveFor } from '../../core/src/defaults';
import { parsePageRequest } from '../../core/src/requests';
import type { Orchestrator } from './orchestrator';
import { askModal, LANGUAGES, ACCOUNT_ALIASES, MCP_HIDDEN, type PageView, type Question, type RpcContext } from './rpc/context';
import { taskRpc, deleteTask } from './rpc/task';
import { terminalRpc } from './rpc/terminal';
import { configRpc, openConfig } from './rpc/config';
import { reposRpc, moveState } from './rpc/repos';
import { settingsRpc } from './rpc/settings';
import { skillsRpc } from './rpc/skills';
import { settings } from './settings';
import type { Engine } from '../../core/src/engine';
import type { BlockedRepo, HostMessage, ConfigSummary, HealthSummary, PipelineEdit, Route, RpcHandlers, SyncRun } from '../../core/src/wire';
import type { Agent, ScenarioStep, TaskState } from '../../core/src/types';

type Handler = (params: unknown) => Promise<unknown>;

/** Each session's request handlers, made the first time the page asks. */
const HANDLERS = new WeakMap<object, RpcHandlers>();

/** How often streamed agent output goes to the page. */
const OUTPUT_MS = 50;
/**
 * The dashboard's scripts, in the order they load: each uses what the ones before it put on the page (task.js the
 * transcript of stream.js, diagram.js the draft, canvas and right column of the three diagram-*.js before it). The JetBrains plugin builds its page from the same files (PageHtml.kt, `SCRIPTS`), and the
 * release script checks that it lists these, in this order.
 */
const PAGE_SCRIPTS = ['markdown.js', 'stream.js', 'app.js', 'task.js', 'diagram-model.js', 'diagram-canvas.js', 'diagram-side.js', 'diagram.js', 'start.js', 'config.js'];

/**
 * One page's session: its requests, answered over the orchestrator, and what it hears of the engine. The webview panel
 * is one (DashboardPanel); the preview harness and the phone's page (remote-page.ts) are others.
 */
class PageSession implements RpcContext {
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
    const handlers = this.rpc;
    const handler = handlers[`$${method}`] as Handler;
    try {
      const data = await handler.call(handlers, params ?? {});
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

  /** A task deleted elsewhere (from the sidebar) while its screen is open: the page leaves it. */
  taskDeleted(taskId: string): void {
    if (this.viewing === taskId) this.navigate({ name: 'home' });
  }

  /** The short names given to the start screen's tiles, by their key. */
  accountAliases(): Record<string, string> {
    const stored: unknown = this.context.globalState.get(ACCOUNT_ALIASES);
    if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return {};
    return Object.fromEntries(Object.entries(stored).filter((e): e is [string, string] => typeof e[1] === 'string'));
  }

  mcpHidden(): string[] {
    const stored: unknown = this.context.globalState.get(MCP_HIDDEN);
    return Array.isArray(stored) ? stored.filter((n): n is string => typeof n === 'string') : [];
  }

  /**
   * What the machine would run is changed here only with your yes, in VS Code's own dialog: a page that a ticket's
   * text or a report got into must not be able to say yes for you. Without it nothing is saved.
   */
  async confirmRun({ message, detail }: { message: string; detail: string }): Promise<void> {
    const yes = 'Allow';
    if ((await vscode.window.showWarningMessage(message, { modal: true, detail }, yes)) !== yes) throw new Error('Not saved: you did not allow it');
  }
  /**
   * What the page may ask, each request by its handler: the session's own (where the page is, the overview, the
   * tools' health) and each page's group. `RpcHandlers` makes sure every request has one.
   */
  get rpc(): RpcHandlers {
    let handlers = HANDLERS.get(this);
    if (!handlers) {
      handlers = {
        $view: (p) => this.$view(p),
        $boot: () => this.$boot(),
        $overview: () => this.$overview(),
        $health: (p) => this.$health(p),
        ...taskRpc(this),
        ...terminalRpc(this),
        ...configRpc(this),
        ...reposRpc(this),
        ...settingsRpc(this),
        ...skillsRpc(this),
      };
      HANDLERS.set(this, handlers);
    }
    return handlers;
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

export type { Route, PageView, Question };
export { PageSession, DashboardPanel, PAGE_SCRIPTS, deleteTask, moveState, openConfig };
